import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  parseEntryFromMarkdown,
  sha256Hex,
  type ParsedEntryContext,
} from "./vault.markdown.js";
import {
  assertDerivedPath,
  assertRawPath,
  resolveUserVaultPath,
  userVaultDir,
} from "./vault.paths.js";
import {
  VaultError,
  type RawManifestEntry,
  type VaultKind,
  type VaultVerifyResult,
} from "./vault.types.js";

/**
 * Rohdaten-Store des Vaults.
 *
 * `raw/` ist Write-once: eine vorhandene Datei wird niemals überschrieben.
 * Jede neu angelegte Datei wird mit SHA-256 und Größe in `.manifest.jsonl`
 * festgehalten. Ein erneuter Lauf mit identischem Inhalt ist idempotent; ein
 * abweichender Inhalt an derselben Rohdatei ist ein Konflikt (409).
 */

export interface RawWriteInput {
  path: string;
  content: string | Buffer;
  kind: VaultKind;
  sourceId?: string | null;
  source?: "legacy" | "vault" | "system";
  /** Fachliches Erstellungsdatum (ISO), z. B. `created_at`/`started_at`. */
  createdAt?: string;
}

export interface RawWriteResult {
  path: string;
  sha256: string;
  bytes: number;
  created: boolean;
}

export function ensureVaultDirs(userId: string): void {
  const dir = userVaultDir(userId);
  for (const sub of [
    "raw/notes",
    "raw/journal/answers",
    "raw/meditation",
    "raw/audio",
    "raw/transcripts",
    "raw/reflections",
    "raw/documents",
    "wiki/people",
    "wiki/places",
    "wiki/organizations",
    "wiki/events",
    "wiki/themes",
    "wiki/patterns",
    "wiki/timeline",
    "reviews",
    "index",
  ]) {
    mkdirSync(path.join(dir, ...sub.split("/")), { recursive: true });
  }
}

function manifestPath(userId: string): string {
  return path.join(userVaultDir(userId), ".manifest.jsonl");
}

export function readManifest(userId: string): RawManifestEntry[] {
  const file = manifestPath(userId);
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const entries: RawManifestEntry[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<RawManifestEntry>;
      if (
        typeof parsed.path === "string" &&
        typeof parsed.sha256 === "string" &&
        typeof parsed.bytes === "number" &&
        typeof parsed.kind === "string"
      ) {
        entries.push({
          path: parsed.path,
          sha256: parsed.sha256,
          bytes: parsed.bytes,
          kind: parsed.kind as VaultKind,
          sourceId: parsed.sourceId ?? null,
          source: parsed.source === "legacy" || parsed.source === "system" ? parsed.source : "vault",
          createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
          recordedAt: typeof parsed.recordedAt === "string" ? parsed.recordedAt : "",
        });
      }
    } catch {
      // Abgeschnittene/defekte Zeile (z. B. Absturz während Append) ignorieren;
      // die Datei selbst bleibt über den Rebuild/Verify prüfbar.
    }
  }
  return entries;
}

function appendManifest(userId: string, entry: RawManifestEntry): void {
  appendFileSync(manifestPath(userId), `${JSON.stringify(entry)}\n`, "utf8");
}

/**
 * Schreibt eine Datei exklusiv und atomar: erst Temp-Datei, dann Hardlink auf
 * das Ziel (schlägt bei existierender Datei mit EEXIST fehl). Auf Dateisystemen
 * ohne Hardlinks Fallback auf exklusives Kopieren.
 */
function writeExclusive(dest: string, buffer: Buffer): boolean {
  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = path.join(path.dirname(dest), `.tmp-${process.pid}-${randomUUID()}`);
  writeFileSync(tmp, buffer);
  try {
    try {
      linkSync(tmp, dest);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      try {
        copyFileSync(tmp, dest, fsConstants.COPYFILE_EXCL);
        return true;
      } catch (copyError) {
        if ((copyError as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw copyError;
      }
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // Temp-Datei bereits weg
    }
  }
}

export function readRawBuffer(userId: string, relPath: string): Buffer | null {
  const safe = assertRawPath(relPath);
  const file = resolveUserVaultPath(userId, safe);
  if (!existsSync(file)) return null;
  return readFileSync(file);
}

export function rawPathExists(userId: string, relPath: string): boolean {
  try {
    const safe = assertRawPath(relPath);
    return existsSync(resolveUserVaultPath(userId, safe));
  } catch {
    return false;
  }
}

/**
 * Legt eine Rohdatei write-once an. Existiert sie bereits mit identischem
 * SHA-256, ist der Aufruf idempotent (`created: false`). Existiert sie mit
 * anderem Inhalt, wird sie niemals überschrieben → 409 `VAULT_RAW_CONFLICT`.
 */
export function writeRaw(userId: string, input: RawWriteInput): RawWriteResult {
  const safe = assertRawPath(input.path);
  const buffer = typeof input.content === "string" ? Buffer.from(input.content, "utf8") : input.content;
  const hash = sha256Hex(buffer);
  const bytes = buffer.byteLength;
  const dest = resolveUserVaultPath(userId, safe);
  ensureVaultDirs(userId);

  const created = writeExclusive(dest, buffer);
  let effectiveHash = hash;
  if (!created) {
    const existing = readFileSync(dest);
    effectiveHash = sha256Hex(existing);
    if (effectiveHash !== hash) {
      throw new VaultError(
        409,
        "VAULT_RAW_CONFLICT",
        "Rohdatei existiert bereits mit anderem Inhalt. Raw-Daten sind unveränderlich (Write-once)."
      );
    }
  }

  const entries = readManifest(userId);
  const known = entries.some((entry) => entry.path === safe);
  if (!known) {
    appendManifest(userId, {
      path: safe,
      sha256: effectiveHash,
      bytes,
      kind: input.kind,
      sourceId: input.sourceId ?? null,
      source: input.source ?? "vault",
      createdAt: input.createdAt ?? new Date().toISOString(),
      recordedAt: new Date().toISOString(),
    });
  } else if (created) {
    // Sehr unwahrscheinlicher Fall: Datei fehlte, Manifest-Eintrag existierte
    // bereits (z. B. manuell gelöschte Datei). Hash muss zum Manifest passen.
    const knownEntry = entries.find((entry) => entry.path === safe);
    if (knownEntry && knownEntry.sha256 !== effectiveHash) {
      throw new VaultError(
        409,
        "VAULT_RAW_CONFLICT",
        "Rohdatei wurde neu angelegt, weicht aber vom Manifest-Hash ab."
      );
    }
  }

  return { path: safe, sha256: effectiveHash, bytes, created };
}

/**
 * Liest alle Markdown-Rohdateien (sortiert) inklusive Frontmatter und Body.
 * Optional lässt sich der Scan auf einen Raw-Unterordner begrenzen (z. B.
 * `raw/meditation`), damit die Meditationsansicht nicht bei jedem Aufruf alle
 * Transkripte und Notizen mitliest.
 */
export function listRawMarkdown(userId: string, under?: string): ParsedEntryContext[] {
  const startRel = under === undefined ? "raw" : assertRawPath(under).replace(/\/+$/, "");
  const dir = resolveUserVaultPath(userId, startRel);
  if (!existsSync(dir)) return [];
  const results: ParsedEntryContext[] = [];

  const walk = (absolute: string, relative: string): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) continue;
      const childAbs = path.join(absolute, entry.name);
      const childRel = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(childAbs, childRel);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        try {
          const buffer = readFileSync(childAbs);
          results.push(parseEntryFromMarkdown(childRel, buffer.toString("utf8"), buffer.byteLength));
        } catch {
          // Unlesbare Datei überspringen – Index/Listing bleiben robust.
        }
      }
    }
  };

  walk(dir, startRel);
  return results.sort((a, b) => a.summary.rawPath.localeCompare(b.summary.rawPath));
}

/** Alle Markdown-Dateien unter `wiki/` und `reviews/` (für Index/Rebuild). */
export function listDerivedMarkdown(userId: string): ParsedEntryContext[] {
  const root = userVaultDir(userId);
  const results: ParsedEntryContext[] = [];
  const walk = (absolute: string, relative: string): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) continue;
      const childAbs = path.join(absolute, entry.name);
      const childRel = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(childAbs, childRel);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        try {
          const buffer = readFileSync(childAbs);
          results.push(parseEntryFromMarkdown(childRel, buffer.toString("utf8"), buffer.byteLength));
        } catch {
          // Unlesbare Datei überspringen
        }
      }
    }
  };
  for (const top of ["wiki", "reviews"]) {
    const absolute = path.join(root, top);
    if (existsSync(absolute)) walk(absolute, top);
  }
  return results.sort((a, b) => a.summary.rawPath.localeCompare(b.summary.rawPath));
}

/** Schreibt eine abgeleitete Datei (Wiki/Reviews). Diese darf ersetzt werden. */
export function writeDerivedFile(userId: string, relPath: string, content: string): void {
  const safe = assertDerivedPath(relPath);
  const dest = resolveUserVaultPath(userId, safe);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, content, "utf8");
}

/**
 * Entfernt eine vom Compiler erzeugte abgeleitete Datei unter `wiki/` oder
 * `reviews/` (z. B. eine verwaiste Themen-Seite). Die `.gitignore` bleibt
 * unangetastet. Raw-Dateien sind hier grundsätzlich nicht erreichbar.
 */
export function deleteDerivedFile(userId: string, relPath: string): boolean {
  const safe = assertDerivedPath(relPath);
  if (safe === ".gitignore") {
    throw new VaultError(400, "VAULT_PATH_INVALID", "Die .gitignore darf nicht entfernt werden.");
  }
  const dest = resolveUserVaultPath(userId, safe);
  if (!existsSync(dest)) return false;
  unlinkSync(dest);
  return true;
}

export function derivedFileExists(userId: string, relPath: string): boolean {
  try {
    const safe = assertDerivedPath(relPath);
    return existsSync(resolveUserVaultPath(userId, safe));
  } catch {
    return false;
  }
}

export function readDerivedFile(userId: string, relPath: string): string | null {
  const safe = assertDerivedPath(relPath);
  const dest = resolveUserVaultPath(userId, safe);
  return existsSync(dest) ? readFileSync(dest, "utf8") : null;
}

/** Zählt Markdown-Einträge und Bytes unter `raw/` (inklusive Audio in Phase 4). */
export function getRawStats(userId: string): { entries: number; rawBytes: number } {
  const dir = path.join(userVaultDir(userId), "raw");
  if (!existsSync(dir)) return { entries: 0, rawBytes: 0 };
  let entries = 0;
  let rawBytes = 0;
  const walk = (absolute: string): void => {
    let children: import("node:fs").Dirent[];
    try {
      children = readdirSync(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children) {
      if (child.name.startsWith(".") || child.isSymbolicLink()) continue;
      const childAbs = path.join(absolute, child.name);
      if (child.isDirectory()) walk(childAbs);
      else if (child.isFile()) {
        try {
          rawBytes += statSync(childAbs).size;
          if (child.name.toLowerCase().endsWith(".md")) entries += 1;
        } catch {
          // Datei zwischenzeitlich entfernt
        }
      }
    }
  };
  walk(dir);
  return { entries, rawBytes };
}

/**
 * Prüft alle Manifest-Einträge gegen die Dateien: Existenz, Größe und SHA-256.
 * Grundlage für die Verifikation vor dem Ausblenden/Löschen von Alt-Daten.
 */
export function verifyVaultIntegrity(userId: string): VaultVerifyResult {
  const entries = readManifest(userId);
  const mismatches: VaultVerifyResult["mismatches"] = [];
  const missing: VaultVerifyResult["missing"] = [];
  for (const entry of entries) {
    let buffer: Buffer;
    try {
      buffer = readFileSync(resolveUserVaultPath(userId, assertRawPath(entry.path)));
    } catch {
      missing.push({ path: entry.path, expected: entry.sha256 });
      continue;
    }
    const actual = sha256Hex(buffer);
    if (actual !== entry.sha256 || buffer.byteLength !== entry.bytes) {
      mismatches.push({ path: entry.path, expected: entry.sha256, actual });
    }
  }
  return {
    checked: entries.length,
    ok: mismatches.length === 0 && missing.length === 0,
    mismatches,
    missing,
  };
}

/**
 * Entfernt eine Rohdatei samt Manifest-Eintrag. Ausschließlich für deduplizierte
 * Audio-Blobs gedacht, deren Referenzzähler auf 0 gefallen ist (GC). Normale
 * Raw-Dateien sind write-once und werden nie auf diesem Weg verändert.
 */
export function deleteRawFile(userId: string, relPath: string): boolean {
  const safe = assertRawPath(relPath);
  const file = resolveUserVaultPath(userId, safe);
  let deleted = false;
  if (existsSync(file)) {
    unlinkSync(file);
    deleted = true;
  }
  const remaining = readManifest(userId).filter((entry) => entry.path !== safe);
  writeFileSync(
    manifestPath(userId),
    remaining.length > 0 ? `${remaining.map((entry) => JSON.stringify(entry)).join("\n")}\n` : "",
    "utf8"
  );
  return deleted;
}
