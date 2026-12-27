import { v7 as uuid } from "uuid";
import { ensureVaultInitialized, getVaultGitLog, getVaultGitSummary } from "./vault.git.js";
import {
  getVaultIndexStatus,
  isVectorSupported,
  rebuildVaultIndex,
  searchVaultIndex,
  type VaultIndexStatus,
  type VaultSearchResult,
} from "./vault.index.js";
import {
  localDateKey,
  rawJournalEntryPath,
  rawMeditationPath,
  rawNotePath,
} from "./vault.paths.js";
import {
  ensureVaultDirs,
  getRawStats,
  listRawMarkdown,
  writeRaw,
} from "./vault.store.js";
import {
  parseEntryDetailFromMarkdown,
  serializeVaultMarkdown,
} from "./vault.markdown.js";
import {
  VAULT_KINDS,
  VaultError,
  type VaultEntryDetail,
  type VaultEntrySummary,
  type VaultKind,
} from "./vault.types.js";

/** Einträge, die über die Vault-Entry-API gelesen/geschrieben werden. */
export const VAULT_ENTRY_KINDS = ["note", "journal_entry", "journal_answer", "meditation", "reflection", "document"] as const;

function deriveTitle(body: string, fallback = "Notiz"): string {
  const firstLine = body.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return fallback;
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine;
}

function assertKind(kind: string): VaultKind {
  if (!(VAULT_KINDS as readonly string[]).includes(kind)) {
    throw new VaultError(400, "VAULT_KIND_INVALID", "Unbekannte Vault-Eintragsart.");
  }
  return kind as VaultKind;
}

/** Git-/Scaffold-Fehler dürfen das Schreiben von Rohdaten nicht verhindern. */
async function ensureReadyForContent(userId: string): Promise<void> {
  try {
    await ensureVaultInitialized(userId);
  } catch {
    ensureVaultDirs(userId);
  }
}

export interface VaultStatus {
  initialized: boolean;
  entries: number;
  rawBytes: number;
  index: VaultIndexStatus;
  git: { initialized: boolean; commits: number; lastCommitAt: string | null };
}

export async function getVaultStatus(userId: string): Promise<VaultStatus> {
  const stats = getRawStats(userId);
  const git = await getVaultGitSummary(userId);
  return {
    initialized: git.initialized,
    entries: stats.entries,
    rawBytes: stats.rawBytes,
    index: getVaultIndexStatus(userId),
    git,
  };
}

export interface ListVaultEntriesOptions {
  kind?: VaultKind;
  limit: number;
  offset: number;
}

export function listVaultEntries(
  userId: string,
  options: ListVaultEntriesOptions
): { items: VaultEntrySummary[]; total: number } {
  if (options.kind) assertKind(options.kind);
  let items = listRawMarkdown(userId).map((entry) => entry.summary);
  if (options.kind) items = items.filter((item) => item.kind === options.kind);
  items.sort(
    (a, b) =>
      (b.date ?? "").localeCompare(a.date ?? "") ||
      (b.createdAt ?? "").localeCompare(a.createdAt ?? "") ||
      a.rawPath.localeCompare(b.rawPath)
  );
  const total = items.length;
  return { items: items.slice(options.offset, options.offset + options.limit), total };
}

export function getVaultEntry(userId: string, kind: string, id: string): VaultEntryDetail | null {
  const vaultKind = assertKind(kind);
  const matches = listRawMarkdown(userId).filter(
    (entry) => entry.summary.kind === vaultKind && (entry.summary.id === id || entry.summary.sourceId === id)
  );
  if (matches.length === 0) return null;
  const entry = matches[0];
  return { ...entry.summary, frontmatter: entry.frontmatter, body: entry.body };
}

export type CreateVaultEntryInput =
  | { kind: "note"; title?: string; body: string }
  | { kind: "journal_entry"; date: string; text: string }
  | { kind: "meditation"; startedAt?: string; durationSec?: number; note?: string; concentration?: number | null };

/**
 * Legt einen neuen, reinen Vault-Eintrag write-once an (Notiz, Tagebucheintrag
 * oder Meditationssitzung). Die ID vergibt der Server; danach wird der Index
 * aus den Dateien neu aufgebaut. Es gibt bewusst kein Update/Delete auf Raw.
 */
export async function createVaultEntry(userId: string, input: CreateVaultEntryInput): Promise<VaultEntryDetail> {
  if (input.kind !== "note" && input.kind !== "journal_entry" && input.kind !== "meditation") {
    throw new VaultError(400, "VAULT_KIND_INVALID", "Diese Eintragsart kann nicht direkt angelegt werden.");
  }
  const id = uuid();
  const now = new Date();
  let rawPath: string;
  let content: string;

  if (input.kind === "note") {
    rawPath = rawNotePath(id, now);
    const body = input.body ?? "";
    const title = input.title?.trim() || deriveTitle(body);
    content = serializeVaultMarkdown(
      {
        kind: "note",
        title,
        source: "vault",
        source_id: id,
        date: localDateKey(now),
        note_kind: "text",
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
      body
    );
  } else if (input.kind === "journal_entry") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || Number.isNaN(new Date(`${input.date}T00:00:00`).getTime())) {
      throw new VaultError(400, "VAULT_DATE_INVALID", "Datum muss dem Format YYYY-MM-DD entsprechen.");
    }
    rawPath = rawJournalEntryPath(id, input.date);
    content = serializeVaultMarkdown(
      {
        kind: "journal_entry",
        title: `Tagebuch ${input.date}`,
        source: "vault",
        source_id: id,
        date: input.date,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
      input.text ?? ""
    );
  } else {
    const startedAt = input.startedAt ? new Date(input.startedAt) : now;
    if (Number.isNaN(startedAt.getTime())) {
      throw new VaultError(400, "VAULT_DATE_INVALID", "Ungültiger Startzeitpunkt.");
    }
    rawPath = rawMeditationPath(id, startedAt);
    content = serializeVaultMarkdown(
      {
        kind: "meditation",
        title: `Meditation ${localDateKey(startedAt)}`,
        source: "vault",
        source_id: id,
        date: localDateKey(startedAt),
        started_at: startedAt.toISOString(),
        ended_at: null,
        planned_duration_sec: null,
        actual_duration_sec: input.durationSec ?? 0,
        concentration: input.concentration ?? null,
        created_at: now.toISOString(),
      },
      input.note ?? ""
    );
  }

  await ensureReadyForContent(userId);
  const result = writeRaw(userId, {
    path: rawPath,
    content,
    kind: input.kind,
    sourceId: id,
    source: "vault",
    createdAt: now.toISOString(),
  });
  try {
    await rebuildVaultIndex(userId);
  } catch {
    // Index bleibt nachholbar; der Eintrag ist geschrieben.
  }
  return parseEntryDetailFromMarkdown(result.path, content, result.bytes);
}

export async function searchVault(userId: string, query: string, limit?: number): Promise<VaultSearchResult[]> {
  return searchVaultIndex(userId, query, limit);
}

export async function rebuildUserVaultIndex(userId: string): Promise<{
  documents: number;
  indexedAt: string;
  vectorEnabled: boolean;
}> {
  return rebuildVaultIndex(userId);
}

export async function getVaultHistory(userId: string, limit?: number) {
  return getVaultGitLog(userId, limit);
}

export { isVectorSupported };
