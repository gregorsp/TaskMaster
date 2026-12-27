import { createHash } from "node:crypto";
import YAML from "yaml";
import { VAULT_KINDS, type VaultEntryDetail, type VaultEntrySummary, type VaultKind } from "./vault.types.js";

/**
 * Markdown mit YAML-Frontmatter – das gemeinsame Format für Rohdaten, Wiki und
 * Reviews. Raw-Dateien werden nur einmal geschrieben; ihr Inhalt (inklusive
 * Frontmatter) ist damit die verlässliche Quelle für den Index-Rebuild.
 */

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export interface ParsedVaultMarkdown {
  frontmatter: Record<string, unknown>;
  body: string;
}

export function stripUndefined(value: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) result[key] = entry;
  }
  return result;
}

export function serializeVaultMarkdown(frontmatter: Record<string, unknown>, body: string): string {
  const yaml = YAML.stringify(stripUndefined(frontmatter), { lineWidth: 0 }).trimEnd();
  const normalizedBody = body.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  return `---\n${yaml}\n---\n\n${normalizedBody}\n`;
}

export function parseVaultMarkdown(content: string): ParsedVaultMarkdown {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) {
    return {
      frontmatter: {},
      body: content.replace(/\r\n/g, "\n").replace(/\s+$/, ""),
    };
  }
  let frontmatter: Record<string, unknown> = {};
  try {
    const parsed = YAML.parse(match[1]);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      frontmatter = parsed as Record<string, unknown>;
    }
  } catch {
    // Defektes Frontmatter: Datei bleibt lesbar, Rohtext wandert in den Body.
    return {
      frontmatter: {},
      body: content.replace(/\r\n/g, "\n").replace(/\s+$/, ""),
    };
  }
  const rest = content.slice(match[0].length);
  return {
    frontmatter,
    body: rest.replace(/^\r?\n/, "").replace(/\r\n/g, "\n").replace(/\s+$/, ""),
  };
}

function asString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

function inferFromPath(rawPath: string): { kind: VaultKind; id: string | null; date: string | null } {
  const normalized = rawPath.replace(/\\/g, "/");
  let kind: VaultKind = "document";
  if (normalized.startsWith("raw/notes/")) kind = "note";
  else if (normalized.startsWith("raw/journal/answers/")) kind = "journal_answer";
  else if (normalized.startsWith("raw/journal/")) kind = "journal_entry";
  else if (normalized.startsWith("raw/meditation/")) kind = "meditation";
  else if (normalized.startsWith("raw/reflections/")) kind = "reflection";
  else if (normalized.startsWith("raw/transcripts/")) kind = "transcript";
  else if (normalized.startsWith("raw/audio/")) kind = "audio";
  else if (normalized.startsWith("wiki/people/") || normalized.startsWith("wiki/events/") ||
    normalized.startsWith("wiki/themes/") || normalized.startsWith("wiki/patterns/") ||
    normalized.startsWith("wiki/timeline/")) kind = "wiki_page";
  else if (normalized === "wiki/index.md") kind = "wiki_index";
  else if (normalized === "wiki/log.md") kind = "wiki_log";
  else if (normalized === "wiki/purpose.md") kind = "wiki_purpose";
  else if (normalized === "reviews/pending-cards.md") kind = "pending_cards";
  else if (normalized.startsWith("raw/")) kind = "document";

  const base = normalized.split("/").pop() ?? "";
  const withoutExt = base.replace(/\.[a-z0-9]+$/i, "");
  const dateMatch = /^(\d{4}-\d{2}-\d{2})/.exec(withoutExt);
  let id: string | null = null;
  if (normalized.startsWith("raw/")) {
    const idMatch = /_([A-Za-z0-9-]{6,64})$/.exec(withoutExt);
    // `YYYY-MM-DD_HHmmss_<id>` → ID ist das letzte Segment; bei Journal-Antworten
    // kann der Dateiname zusätzlich die Frage enthalten, die ID bleibt das Ende.
    if (idMatch) id = idMatch[1];
  }
  return { kind, id, date: dateMatch ? dateMatch[1] : null };
}

function isVaultKind(value: unknown): value is VaultKind {
  return typeof value === "string" && (VAULT_KINDS as readonly string[]).includes(value);
}

function deriveTitle(body: string, fallback: string): string {
  const heading = /^#\s+(.+)$/m.exec(body);
  if (heading?.[1]?.trim()) return heading[1].trim().slice(0, 200);
  const firstLine = body.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
  if (firstLine) return firstLine.length > 120 ? `${firstLine.slice(0, 117)}…` : firstLine;
  return fallback;
}

export function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export interface ParsedEntryContext {
  frontmatter: Record<string, unknown>;
  body: string;
  summary: VaultEntrySummary;
}

export function parseEntryFromMarkdown(rawPath: string, content: string, bytes?: number): ParsedEntryContext {
  const normalizedPath = rawPath.replace(/\\/g, "/");
  const { frontmatter, body } = parseVaultMarkdown(content);
  const inferred = inferFromPath(normalizedPath);
  const kind = isVaultKind(frontmatter.kind) ? frontmatter.kind : inferred.kind;
  const sourceId = asString(frontmatter.source_id) ?? null;
  const apiId = sourceId ?? inferred.id ?? normalizedPath;
  const base = normalizedPath.split("/").pop()?.replace(/\.[a-z0-9]+$/i, "") ?? normalizedPath;
  const title = asString(frontmatter.title)?.trim() || deriveTitle(body, base);
  const rawSource = asString(frontmatter.source);
  const source: VaultEntrySummary["source"] =
    rawSource === "legacy" || rawSource === "vault" || rawSource === "system"
      ? rawSource
      : normalizedPath.startsWith("raw/")
        ? "vault"
        : "system";
  const date =
    asString(frontmatter.date) ??
    inferred.date ??
    null;
  const buffer = Buffer.from(content, "utf8");
  const summary: VaultEntrySummary = {
    id: apiId,
    kind,
    title,
    date,
    source,
    sourceId: sourceId ?? (normalizedPath.startsWith("raw/") ? inferred.id : null),
    rawPath: normalizedPath,
    sha256: sha256Hex(buffer),
    bytes: bytes ?? buffer.byteLength,
    createdAt: asString(frontmatter.created_at) ?? asString(frontmatter.started_at) ?? null,
    updatedAt: asString(frontmatter.updated_at) ?? null,
  };
  return { frontmatter, body, summary };
}

export function parseEntryDetailFromMarkdown(rawPath: string, content: string, bytes?: number): VaultEntryDetail {
  const { frontmatter, body, summary } = parseEntryFromMarkdown(rawPath, content, bytes);
  return { ...summary, frontmatter, body };
}
