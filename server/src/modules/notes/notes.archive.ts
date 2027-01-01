import { listRawMarkdown } from "../vault/vault.store.js";

/**
 * Schreibgeschützte Notizen aus dem Vault.
 *
 * Die Alt-Ansicht blendet migrierte Legacy-Notizen aus, damit sie nicht doppelt
 * erscheinen. Anders als bei Meditationen gab es für Notizen bisher keine
 * Brücke zurück in die gewohnte Liste: Nach der Migration (insbesondere im
 * Auto-Modus) war eine Notiz in der App schlicht nicht mehr auffindbar.
 * Diese Datei liest deshalb die Raw-Notizen unter `raw/notes/` als
 * `archived`-Einträge ein. Schreibzugriffe bleiben auf Legacy-Zeilen
 * beschränkt; Vault-Rohdaten sind unveränderlich.
 */

export type ArchivedNoteKind = "text" | "audio";

export interface ArchivedNote {
  id: string;
  userId: string;
  kind: ArchivedNoteKind;
  title: string;
  body: string | null;
  isMitschnitt: boolean;
  occasion: string | null;
  participants: string[];
  createdAt: Date;
  updatedAt: Date;
  archived: true;
  /** Vault-relativer Pfad der Rohdatei (nur lesend). */
  rawPath: string;
}

/** Zusatzdaten aus einer noch nicht bereinigten Legacy-Zeile, falls vorhanden. */
export interface ArchivedNoteLegacyMeta {
  isMitschnitt?: boolean;
  occasion?: string | null;
  participants?: string[];
}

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

function parseString(value: unknown): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : null;
}

function parseParticipants(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function deriveTitle(body: string): string {
  const firstLine = body.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return "Notiz";
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine;
}

/**
 * Liest alle Notizen aus `raw/notes/` des angegebenen Nutzers. Nur der
 * übergebene Nutzer-Namespace wird gelesen; ein `userId` aus Requests darf hier
 * niemals ungeprüft eingehen (der Aufrufer setzt ihn aus `request.user.id`).
 *
 * `legacyMeta` liefert Metadaten (Mitschnitt-Markierung, Anlass, Teilnehmende)
 * aus noch vorhandenen Legacy-Zeilen, weil ältere Rohdateien diese Felder noch
 * nicht im Frontmatter tragen.
 */
export function readArchivedNotes(
  userId: string,
  legacyMeta?: Map<string, ArchivedNoteLegacyMeta>
): ArchivedNote[] {
  const entries = listRawMarkdown(userId, "raw/notes");
  const result = new Map<string, ArchivedNote>();

  for (const entry of entries) {
    const frontmatter = asRecord(entry.frontmatter);
    const kindValue = typeof frontmatter.kind === "string" ? frontmatter.kind : entry.summary.kind;
    if (kindValue !== "note") continue;
    if (!entry.summary.rawPath.startsWith("raw/notes/")) continue;

    const id = entry.summary.sourceId ?? entry.summary.id;
    if (!id) continue;
    const createdAt =
      parseDate(frontmatter.created_at) ??
      parseDate(entry.summary.createdAt) ??
      parseDate(entry.summary.date);
    if (!createdAt) continue;

    const kind: ArchivedNoteKind = frontmatter.note_kind === "audio" ? "audio" : "text";
    const title = parseString(frontmatter.title) ?? (kind === "text" ? deriveTitle(entry.body) : "Aufnahme");
    const meta = legacyMeta?.get(id);
    const participants = meta?.participants ?? parseParticipants(frontmatter.participants);
    const occasion = meta?.occasion !== undefined ? meta.occasion : parseString(frontmatter.occasion);
    const isMitschnitt =
      meta?.isMitschnitt !== undefined
        ? meta.isMitschnitt
        : frontmatter.is_mitschnitt === true;

    result.set(id, {
      id,
      userId,
      kind,
      title,
      body: kind === "text" ? (entry.body.length > 0 ? entry.body : null) : null,
      isMitschnitt,
      occasion: typeof occasion === "string" && occasion.trim().length > 0 ? occasion.trim() : null,
      participants,
      createdAt,
      updatedAt: parseDate(frontmatter.updated_at) ?? createdAt,
      archived: true,
      rawPath: entry.summary.rawPath,
    });
  }

  return [...result.values()].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id)
  );
}

export function readArchivedNote(
  userId: string,
  noteId: string,
  legacyMeta?: Map<string, ArchivedNoteLegacyMeta>
): ArchivedNote | null {
  return readArchivedNotes(userId, legacyMeta).find((note) => note.id === noteId) ?? null;
}
