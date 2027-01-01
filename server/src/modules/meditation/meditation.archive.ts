import { listRawMarkdown } from "../vault/vault.store.js";

/**
 * Schreibgeschützte Meditationssitzungen aus dem Vault.
 *
 * Die Alt-Ansicht blendet migrierte Legacy-Sitzungen aus, damit sie nicht
 * doppelt erscheinen. Ohne diese Brücke wären sie in der App aber gar nicht
 * mehr sichtbar, weil es (noch) keine allgemeine Vault-Oberfläche gibt. Die
 * Meditationsseite mischt deshalb die Vault-Rohdateien unter `raw/meditation/`
 * als `archived`-Sitzungen in die gewohnte Liste. Schreibzugriffe bleiben auf
 * die Legacy-Zeilen beschränkt; Vault-Rohdaten sind unveränderlich.
 */

export interface ArchivedMeditationComment {
  id: string;
  userId: string;
  sessionId: string;
  text: string;
  createdAt: Date;
}

export interface ArchivedMeditation {
  id: string;
  userId: string;
  startedAt: Date;
  endedAt: Date | null;
  plannedDurationSec: number | null;
  actualDurationSec: number;
  note: string | null;
  concentration: number | null;
  createdAt: Date;
  archived: true;
  /** Vault-relativer Pfad der Rohdatei (nur lesend). */
  rawPath: string;
  comments: ArchivedMeditationComment[];
}

/** Kommentar-Abschnitt mit mindestens einem datierten `### <ISO>`-Kopf. */
const COMMENTS_SECTION_RE = /(?:^|\n)## Kommentare\n+(?=### \d{4}-\d{2}-\d{2}T)/g;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Zerlegt den Vault-Body in Notiz und Kommentare. Das Format stammt aus
 * `buildMeditationContent` in `vault.migration.ts`:
 *
 *   <Notiz>
 *
 *   ## Kommentare
 *
 *   ### <ISO-Zeitstempel>
 *
 *   <Kommentar>
 *
 * `### `-Überschriften innerhalb eines Kommentars werden als Fortsetzung
 * desselben Kommentars behandelt, solange die Zeile kein gültiges Datum trägt.
 */
export function parseArchivedMeditationBody(
  body: string,
  userId: string,
  sessionId: string
): { note: string | null; comments: ArchivedMeditationComment[] } {
  const normalized = body.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  let sectionStart = -1;
  let sectionEnd = -1;
  COMMENTS_SECTION_RE.lastIndex = 0;
  for (let match = COMMENTS_SECTION_RE.exec(normalized); match; match = COMMENTS_SECTION_RE.exec(normalized)) {
    sectionStart = match.index;
    sectionEnd = match.index + match[0].length;
  }
  if (sectionStart < 0) {
    return { note: normalized.trim() || null, comments: [] };
  }

  const note = normalized.slice(0, sectionStart).trim() || null;
  const commentPart = normalized.slice(sectionEnd).trim();
  if (!commentPart) return { note, comments: [] };

  const comments: ArchivedMeditationComment[] = [];
  const blocks = commentPart.split(/\n(?=### )/);
  for (const rawBlock of blocks) {
    const block = rawBlock.trim();
    const match = /^###\s+([^\n]+)\n+([\s\S]*)$/.exec(block);
    if (!match) continue;
    const createdAt = parseDate(match[1].trim());
    if (!createdAt) {
      // Kein Kommentar-Kopf, sondern Fließtext: an den vorherigen Kommentar anhängen.
      const previous = comments[comments.length - 1];
      if (previous) previous.text = `${previous.text}\n${block}`;
      continue;
    }
    const text = match[2].trim();
    if (!text) continue;
    comments.push({
      id: `vault-${sessionId}-comment-${comments.length}`,
      userId,
      sessionId,
      text,
      createdAt,
    });
  }

  return { note, comments };
}

/**
 * Liest alle Meditationen aus dem Vault des Nutzers. Nur der übergebene
 * Nutzer-Namespace wird gelesen; ein `userId`-Parameter aus Requests darf hier
 * niemals ungeprüft eingehen (die Routen setzen ihn aus `request.user.id`).
 */
export function readArchivedMeditations(userId: string): ArchivedMeditation[] {
  const entries = listRawMarkdown(userId, "raw/meditation");
  const result: ArchivedMeditation[] = [];

  for (const entry of entries) {
    const frontmatter = asRecord(entry.frontmatter);
    const isVaultKind =
      (typeof frontmatter.kind === "string" ? frontmatter.kind : entry.summary.kind) === "meditation";
    if (!isVaultKind) continue;
    if (!entry.summary.rawPath.startsWith("raw/meditation/")) continue;

    const startedAt = parseDate(frontmatter.started_at) ?? parseDate(entry.summary.createdAt);
    if (!startedAt) continue;
    const createdAt = parseDate(frontmatter.created_at) ?? startedAt;
    const id = entry.summary.sourceId ?? entry.summary.id;
    const { note, comments } = parseArchivedMeditationBody(entry.body, userId, id);

    result.push({
      id,
      userId,
      startedAt,
      endedAt: parseDate(frontmatter.ended_at),
      plannedDurationSec: parseNumber(frontmatter.planned_duration_sec),
      actualDurationSec: parseNumber(frontmatter.actual_duration_sec) ?? 0,
      note,
      concentration: parseNumber(frontmatter.concentration),
      createdAt,
      archived: true,
      rawPath: entry.summary.rawPath,
      comments,
    });
  }

  return result.sort(
    (a, b) => b.startedAt.getTime() - a.startedAt.getTime() || a.id.localeCompare(b.id)
  );
}
