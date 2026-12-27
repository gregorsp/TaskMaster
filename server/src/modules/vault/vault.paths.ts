import path from "node:path";
import { config } from "../../config.js";
import { VaultError } from "./vault.types.js";

/**
 * Pfad- und Datumshelfer für den Vault.
 *
 * Jeder Nutzer besitzt genau einen Namespace `<VAULT_DIR>/users/<userId>/`.
 * Alle vom Client kommenden Pfadbestandteile werden strikt validiert; Dateipfade
 * entstehen ausschließlich serverseitig aus IDs und Datumswerten.
 */

let vaultRootOverride: string | null = null;

/** Nur für Tests: Vault-Wurzel umbiegen (null setzt auf die Konfiguration zurück). */
export function configureVaultRootForTests(root: string | null): void {
  vaultRootOverride = root;
}

export function getVaultRoot(): string {
  return vaultRootOverride ?? config.vaultDir;
}

const USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export function assertSafeUserId(userId: string): string {
  if (typeof userId !== "string" || !USER_ID_RE.test(userId) || userId === "." || userId === "..") {
    throw new VaultError(400, "VAULT_USER_INVALID", "Ungültige Nutzerkennung für den Vault.");
  }
  return userId;
}

export function userVaultDir(userId: string): string {
  assertSafeUserId(userId);
  const root = path.resolve(getVaultRoot());
  const base = path.resolve(root, "users", userId);
  if (!base.startsWith(root + path.sep)) {
    throw new VaultError(400, "VAULT_PATH_INVALID", "Ungültiger Vault-Pfad.");
  }
  return base;
}

/**
 * Normalisiert und validiert einen vault-relativen Pfad (`raw/...`, `wiki/...`).
 * Erlaubt nur einfache ASCII-Segmente – keine `..`, keine absoluten Pfade,
 * keine Backslashes, keine versteckten Sonderfälle.
 */
export function assertSafeRelativePath(relPath: string): string {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 500) {
    throw new VaultError(400, "VAULT_PATH_INVALID", "Ungültiger Vault-Pfad.");
  }
  if (relPath.includes("\0") || relPath.includes("\\")) {
    throw new VaultError(400, "VAULT_PATH_INVALID", "Ungültiger Vault-Pfad.");
  }
  if (relPath.startsWith("/") || /^[A-Za-z]:/.test(relPath)) {
    throw new VaultError(400, "VAULT_PATH_INVALID", "Ungültiger Vault-Pfad.");
  }
  const segments = relPath.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || !SAFE_SEGMENT_RE.test(segment)) {
      throw new VaultError(400, "VAULT_PATH_INVALID", "Ungültiger Vault-Pfad.");
    }
  }
  return segments.join("/");
}

/** Vault-relativer Pfad → absoluter Pfad, mit Containment-Prüfung. */
export function resolveUserVaultPath(userId: string, relPath: string): string {
  const safe = assertSafeRelativePath(relPath);
  const dir = userVaultDir(userId);
  const resolved = path.resolve(dir, ...safe.split("/"));
  if (!resolved.startsWith(dir + path.sep)) {
    throw new VaultError(400, "VAULT_PATH_INVALID", "Ungültiger Vault-Pfad.");
  }
  return resolved;
}

export function assertRawPath(relPath: string): string {
  const safe = assertSafeRelativePath(relPath);
  if (!safe.startsWith("raw/")) {
    throw new VaultError(400, "VAULT_RAW_PATH_INVALID", "Nur Pfade unter raw/ sind Rohdaten.");
  }
  return safe;
}

export function assertDerivedPath(relPath: string): string {
  const safe = assertSafeRelativePath(relPath);
  // `.gitignore` gehört zum versionierten Gerüst; abgeleitete Inhalte liegen
  // ausschließlich unter wiki/ oder reviews/.
  if (safe !== ".gitignore" && !safe.startsWith("wiki/") && !safe.startsWith("reviews/")) {
    throw new VaultError(400, "VAULT_PATH_INVALID", "Abgeleitete Dateien müssen unter wiki/ oder reviews/ liegen.");
  }
  return safe;
}

export function assertEntryId(id: string): string {
  if (typeof id !== "string" || !USER_ID_RE.test(id)) {
    throw new VaultError(400, "VAULT_ENTRY_ID_INVALID", "Ungültige Eintragskennung.");
  }
  return id;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** Lokales Datum `YYYY-MM-DD` (Server-Zeitzone, wie die bestehenden Journaleinträge). */
export function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Lokale Uhrzeit `HHmmss`. */
export function localTimeKey(date: Date): string {
  return `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** Lokaler Dateinamen-Zeitstempel `YYYY-MM-DD_HHmmss`. */
export function localDateTimeKey(date: Date): string {
  return `${localDateKey(date)}_${localTimeKey(date)}`;
}

export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00`);
  return !Number.isNaN(parsed.getTime());
}

export function rawNotePath(id: string, createdAt: Date): string {
  return `raw/notes/${createdAt.getFullYear()}/${localDateKey(createdAt)}_${assertEntryId(id)}.md`;
}

export function rawJournalEntryPath(id: string, entryDate: string): string {
  if (!isValidIsoDate(entryDate)) {
    throw new VaultError(400, "VAULT_DATE_INVALID", "Datum muss dem Format YYYY-MM-DD entsprechen.");
  }
  return `raw/journal/${entryDate.slice(0, 4)}/${entryDate}_${assertEntryId(id)}.md`;
}

export function rawJournalAnswerPath(id: string, answerDate: string): string {
  if (!isValidIsoDate(answerDate)) {
    throw new VaultError(400, "VAULT_DATE_INVALID", "Datum muss dem Format YYYY-MM-DD entsprechen.");
  }
  return `raw/journal/answers/${answerDate.slice(0, 4)}/${answerDate}_${assertEntryId(id)}.md`;
}

export function rawMeditationPath(id: string, startedAt: Date): string {
  return `raw/meditation/${startedAt.getFullYear()}/${localDateKey(startedAt)}_${assertEntryId(id)}.md`;
}

/** Reflexions-Chats (Phase 6): `raw/reflections/YYYY/<timestamp>_<id>.md`. */
export function rawReflectionPath(id: string, createdAt: Date): string {
  return `raw/reflections/${createdAt.getFullYear()}/${localDateTimeKey(createdAt)}_${assertEntryId(id)}.md`;
}

/** Audio-Rohdaten (Phase 4): `raw/audio/YYYY/YYYY-MM-DD_HHmmss_<id>.<ext>`. */
export function rawAudioPath(id: string, startedAt: Date, extension: string): string {
  const ext = extension.replace(/^\./, "").toLowerCase();
  if (!/^[a-z0-9]{2,5}$/.test(ext)) {
    throw new VaultError(400, "VAULT_EXTENSION_INVALID", "Ungültige Dateiendung.");
  }
  return `raw/audio/${startedAt.getFullYear()}/${localDateTimeKey(startedAt)}_${assertEntryId(id)}.${ext}`;
}

/** Rohdokumente (Phase 6): `raw/documents/YYYY/YYYY-MM-DD_<id>.<ext>`. */
export function rawDocumentPath(id: string, createdAt: Date, extension: string): string {
  const ext = extension.replace(/^\./, "").toLowerCase();
  if (!/^[a-z0-9]{2,5}$/.test(ext)) {
    throw new VaultError(400, "VAULT_EXTENSION_INVALID", "Ungültige Dateiendung.");
  }
  return `raw/documents/${createdAt.getFullYear()}/${localDateKey(createdAt)}_${assertEntryId(id)}.${ext}`;
}

/** Unveränderliches Rohtranskript als Markdown: `raw/transcripts/YYYY/YYYY-MM-DD_HHmmss_<recordingId>.md`. */
export function rawTranscriptPath(recordingId: string, createdAt: Date, revision?: number): string {
  const suffix = revision !== undefined ? `_r${revision}` : "";
  return `raw/transcripts/${createdAt.getFullYear()}/${localDateTimeKey(createdAt)}_${assertEntryId(recordingId)}${suffix}.md`;
}

/** Erwarteter Vault-relativer Pfad aus Frontmatter/Index (nur `raw/...`). */
export function isRawMarkdownPath(relPath: string): boolean {
  try {
    const safe = assertRawPath(relPath);
    return safe.endsWith(".md");
  } catch {
    return false;
  }
}
