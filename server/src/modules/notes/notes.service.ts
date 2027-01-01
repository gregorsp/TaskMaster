import { and, eq, inArray, sql } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { getDb } from "../../db/client.js";
import {
  noteTranscriptVersions,
  notes,
  recordings,
  transcriptRevisions,
  transcriptionJobs,
  transcriptSegments,
} from "../../db/schema.js";
import { cleanupKnowledgeForDeletedNote } from "../knowledge/knowledge.cleanup.js";
import { maybeAutoEvaluateNote } from "../knowledge/knowledge.jobs.js";
import { releaseRecordingStorage } from "../vault/vault.audio.js";
import { rebuildVaultIndex } from "../vault/vault.index.js";
import { getMigratedLegacyIds, isLegacyMigrated } from "../vault/vault.legacy.js";
import {
  readArchivedNote,
  readArchivedNotes,
  type ArchivedNote,
  type ArchivedNoteLegacyMeta,
} from "./notes.archive.js";

export type NoteKind = "text" | "audio";
export type TranscriptState = "none" | "pending" | "running" | "done" | "failed";
export type NoteRow = typeof notes.$inferSelect;

export interface NoteInput {
  kind: NoteKind;
  title?: string;
  body?: string;
  isMitschnitt?: boolean;
  occasion?: string | null;
  participants?: string[];
}

export interface NotePatch {
  title?: string;
  body?: string | null;
  isMitschnitt?: boolean;
  occasion?: string | null;
  participants?: string[];
}

export interface NoteListRecordings {
  recordings: Array<typeof recordings.$inferSelect>;
  jobs: Array<typeof transcriptionJobs.$inferSelect>;
  segments: Array<typeof transcriptSegments.$inferSelect>;
}

export interface ListNotesOptions {
  limit: number;
  cursor?: number;
  q?: string;
  filter: "all" | "open";
  mitschnitt?: boolean;
}

function deriveTitle(body: string): string {
  const firstLine = body.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return "Notiz";
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine;
}

function parseParticipants(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((name): name is string => typeof name === "string");
  } catch {
    return [];
  }
}

function normalizeOccasion(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeParticipants(names: string[] | undefined): string[] {
  return (names ?? [])
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
    .slice(0, 50);
}

function legacyNoteMeta(row: NoteRow): ArchivedNoteLegacyMeta {
  return {
    isMitschnitt: row.isMitschnitt,
    occasion: row.occasion,
    participants: parseParticipants(row.participantsJson),
  };
}

function listPageRecordings(noteIds: string[]): {
  recordings: Array<typeof recordings.$inferSelect>;
  jobs: Array<typeof transcriptionJobs.$inferSelect>;
} {
  if (noteIds.length === 0) return { recordings: [], jobs: [] };
  const pageRecordings = getDb()
    .select()
    .from(recordings)
    .where(and(eq(recordings.ownerType, "note"), inArray(recordings.ownerId, noteIds)))
    .all();
  const recordingIds = pageRecordings.map((recording) => recording.id);
  const jobs = recordingIds.length
    ? getDb().select().from(transcriptionJobs).where(inArray(transcriptionJobs.recordingId, recordingIds)).all()
    : [];
  return { recordings: pageRecordings, jobs };
}

function buildRecordingDetails(
  userId: string,
  noteId: string
): NoteListRecordings {
  const db = getDb();
  const owned = db
    .select()
    .from(recordings)
    .where(and(eq(recordings.ownerType, "note"), eq(recordings.ownerId, noteId)))
    .all()
    .filter((recording) => recording.userId === userId)
    .sort((a, b) => a.ordinal - b.ordinal);
  const recordingIds = owned.map((recording) => recording.id);
  const segments = recordingIds.length
    ? db.select().from(transcriptSegments).where(inArray(transcriptSegments.recordingId, recordingIds)).all()
    : [];
  const jobs = recordingIds.length
    ? db.select().from(transcriptionJobs).where(inArray(transcriptionJobs.recordingId, recordingIds)).all()
    : [];
  return { recordings: owned, jobs, segments };
}

function recordingsDto(
  owned: Array<typeof recordings.$inferSelect>,
  jobs: Array<typeof transcriptionJobs.$inferSelect>,
  segments: Array<typeof transcriptSegments.$inferSelect>
) {
  return owned.map((recording) => ({
    id: recording.id,
    ordinal: recording.ordinal,
    mimeType: recording.mimeType,
    byteSize: recording.byteSize,
    durationMs: recording.durationMs,
    language: recording.language,
    status: recording.status,
    backend: recording.backend,
    privacy: recording.privacy,
    transcriptRawPath: recording.transcriptRawPath,
    backendModel: recording.backendModel,
    startedAt: recording.startedAt,
    createdAt: recording.createdAt,
    job: jobs.find((job) => job.recordingId === recording.id) ?? null,
    segments: segments
      .filter((segment) => segment.recordingId === recording.id)
      .sort((a, b) => a.idx - b.idx),
  }));
}

/** API-Form einer Notiz: `participants` als Array statt `participantsJson` als Rohtext. */
export function serializeNote(note: NoteRow) {
  const { participantsJson, ...rest } = note;
  return { ...rest, participants: parseParticipants(participantsJson) };
}

function transcriptState(statuses: string[]): TranscriptState {
  if (statuses.length === 0) return "none";
  if (statuses.some((s) => s === "running" || s === "claimed")) return "running";
  if (statuses.some((s) => s === "pending")) return "pending";
  if (statuses.every((s) => s === "done")) return "done";
  if (statuses.some((s) => s === "failed")) return "failed";
  return "pending";
}

export function findNote(userId: string, noteId: string) {
  const row = getDb()
    .select()
    .from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.userId, userId)))
    .get();
  // Bereits in den Vault migrierte Notizen sind in der Alt-Ansicht ausgeblendet.
  if (!row || isLegacyMigrated(userId, "note", row.id)) return undefined;
  return row;
}

export function createNote(userId: string, input: NoteInput) {
  if (
    input.kind === "text" &&
    (input.isMitschnitt !== undefined || input.occasion !== undefined || input.participants !== undefined)
  ) {
    throw Object.assign(new Error("Mitschnitt-Angaben sind nur für Audio-Notizen erlaubt"), {
      statusCode: 400,
      code: "MITSCHNITT_NOT_AUDIO",
    });
  }

  const db = getDb();
  const now = new Date();
  const title =
    input.title?.trim() ||
    (input.kind === "text" ? deriveTitle(input.body ?? "") : "Neue Aufnahme");

  const row = {
    id: uuid(),
    userId,
    kind: input.kind,
    title,
    body: input.kind === "text" ? input.body ?? null : null,
    isMitschnitt: input.kind === "audio" && input.isMitschnitt === true,
    occasion: input.kind === "audio" ? normalizeOccasion(input.occasion) : null,
    participantsJson: JSON.stringify(input.kind === "audio" ? normalizeParticipants(input.participants) : []),
    createdAt: now,
    updatedAt: now,
  };

  db.insert(notes).values(row).run();
  return serializeNote(row);
}

export async function updateNote(userId: string, noteId: string, patch: NotePatch) {
  const db = getDb();
  const existing = findNote(userId, noteId);
  if (!existing) return null;

  if (existing.kind === "audio" && patch.body !== undefined) {
    throw Object.assign(new Error("Aufnahmen haben keinen zusätzlichen Text"), {
      statusCode: 400,
      code: "BODY_NOT_EDITABLE",
    });
  }
  if (
    existing.kind === "text" &&
    (patch.isMitschnitt !== undefined || patch.occasion !== undefined || patch.participants !== undefined)
  ) {
    throw Object.assign(new Error("Mitschnitt-Angaben sind nur für Audio-Notizen erlaubt"), {
      statusCode: 400,
      code: "MITSCHNITT_NOT_AUDIO",
    });
  }

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (patch.title !== undefined) updates.title = patch.title;
  if (patch.body !== undefined) updates.body = patch.body;
  if (patch.isMitschnitt !== undefined) updates.isMitschnitt = patch.isMitschnitt;
  if (patch.occasion !== undefined) updates.occasion = normalizeOccasion(patch.occasion);
  if (patch.participants !== undefined) {
    updates.participantsJson = JSON.stringify(normalizeParticipants(patch.participants));
  }

  db.update(notes)
    .set(updates)
    .where(and(eq(notes.id, noteId), eq(notes.userId, userId)))
    .run();
  const updated = findNote(userId, noteId);
  if (!updated) return null;

  // Markieren oder Bearbeiten einer Mitschnitt-Notiz kann die automatische
  // Auswertung anstoßen; der Hook prüft Einstellung, Transkript und KI-Key.
  if (updated.kind === "audio" && updated.isMitschnitt) {
    try {
      await maybeAutoEvaluateNote(userId, noteId);
    } catch (error) {
      console.error("[notes] Automatische Auswertung des Mitschnitts konnte nicht eingereiht werden:", error);
    }
  }
  return serializeNote(updated);
}

export async function deleteNote(userId: string, noteId: string): Promise<boolean> {
  const db = getDb();
  const note = findNote(userId, noteId);
  if (!note) return false;

  const owned = db
    .select()
    .from(recordings)
    .where(and(eq(recordings.ownerType, "note"), eq(recordings.ownerId, noteId)))
    .all()
    .filter((recording) => recording.userId === userId);

  const recordingIds = owned.map((recording) => recording.id);
  const rawPaths = new Set<string>();
  for (const recording of owned) {
    if (recording.transcriptRawPath) rawPaths.add(recording.transcriptRawPath);
  }
  if (recordingIds.length > 0) {
    const revisions = db
      .select({ rawPath: transcriptRevisions.rawPath })
      .from(transcriptRevisions)
      .where(inArray(transcriptRevisions.recordingId, recordingIds))
      .all();
    for (const revision of revisions) {
      if (revision.rawPath) rawPaths.add(revision.rawPath);
    }
  }

  for (const recording of owned) {
    releaseRecordingStorage(userId, recording);
  }

  db.transaction((tx) => {
    if (recordingIds.length > 0) {
      tx.delete(transcriptSegments).where(inArray(transcriptSegments.recordingId, recordingIds)).run();
      tx.delete(transcriptionJobs).where(inArray(transcriptionJobs.recordingId, recordingIds)).run();
      tx.delete(transcriptRevisions).where(inArray(transcriptRevisions.recordingId, recordingIds)).run();
      tx.delete(recordings).where(inArray(recordings.id, recordingIds)).run();
    }
    tx.delete(noteTranscriptVersions).where(eq(noteTranscriptVersions.noteId, noteId)).run();
    tx.delete(notes).where(eq(notes.id, noteId)).run();
  });

  // Rohtranskripte + Manifest, Destillate, KI-Wiki-Seiten/Korrekturen, Jobs und
  // Entitätserwähnungen der Notiz aufräumen (für Text-Notizen mit leeren Pfaden).
  await cleanupKnowledgeForDeletedNote(userId, noteId, [...rawPaths]);

  // Der Vault-Index ist rebuildbar; ein Fehler darf das Löschen nicht rückgängig machen.
  try {
    await rebuildVaultIndex(userId);
  } catch (error) {
    console.error("[notes] Vault-Index konnte nach dem Löschen nicht neu aufgebaut werden:", error);
  }
  return true;
}

export function listNotes(userId: string, options: ListNotesOptions) {
  const db = getDb();
  const limit = options.limit;
  const migratedIds = new Set(getMigratedLegacyIds(userId, "note"));
  const allLegacyRows = db.select().from(notes).where(eq(notes.userId, userId)).all();
  const visibleLegacyRows = allLegacyRows.filter((row) => !migratedIds.has(row.id));
  // Metadaten bereits migrierter Legacy-Zeilen bleiben nutzbar, solange die
  // Zeile noch nicht aufgeräumt wurde; ältere Raw-Dateien haben sie nicht im
  // Frontmatter.
  const archivedMeta = new Map<string, ArchivedNoteLegacyMeta>();
  for (const row of allLegacyRows) {
    if (migratedIds.has(row.id)) archivedMeta.set(row.id, legacyNoteMeta(row));
  }

  const searchTerm = options.q ? options.q.replace(/[%_\\]/g, " ").trim() : "";
  const searchLower = searchTerm.toLocaleLowerCase("de-DE");
  const pattern = `%${searchTerm}%`;

  // Transkript-Treffer und Offen-Filter gelten für Legacy- und Archivnotizen
  // gleichermaßen. Die Aufnahmezuordnung läuft über `owner_type = 'note'`.
  const transcriptMatchIds = new Set<string>();
  if (options.q) {
    const matches = db
      .select({ ownerId: recordings.ownerId })
      .from(transcriptSegments)
      .innerJoin(recordings, eq(transcriptSegments.recordingId, recordings.id))
      .where(
        and(
          eq(recordings.userId, userId),
          eq(recordings.ownerType, "note"),
          sql`${transcriptSegments.text} LIKE ${pattern}`
        )
      )
      .all();
    for (const match of matches) transcriptMatchIds.add(match.ownerId);
  }

  const notesWithSegments = new Set<string>();
  if (options.filter === "open") {
    const withSegments = db
      .select({ ownerId: recordings.ownerId })
      .from(transcriptSegments)
      .innerJoin(recordings, eq(transcriptSegments.recordingId, recordings.id))
      .where(and(eq(recordings.userId, userId), eq(recordings.ownerType, "note")))
      .all();
    for (const entry of withSegments) notesWithSegments.add(entry.ownerId);
  }

  const matchesQuery = (id: string, title: string, body: string | null): boolean => {
    if (!options.q || searchLower.length === 0) return true;
    const titleLower = title.toLocaleLowerCase("de-DE");
    const bodyLower = (body ?? "").toLocaleLowerCase("de-DE");
    return titleLower.includes(searchLower) || bodyLower.includes(searchLower) || transcriptMatchIds.has(id);
  };

  const visibleLegacy = visibleLegacyRows.filter((row) => {
    if (options.filter === "open" && !(row.kind === "audio" && !notesWithSegments.has(row.id))) return false;
    if (options.mitschnitt !== undefined && row.isMitschnitt !== options.mitschnitt) return false;
    return matchesQuery(row.id, row.title, row.body);
  });

  const visibleLegacyIds = new Set(visibleLegacy.map((row) => row.id));
  const archived = readArchivedNotes(userId, archivedMeta).filter((note) => {
    // Rohdatei und noch sichtbare Legacy-Zeile derselben Notiz nicht doppelt zeigen.
    if (visibleLegacyIds.has(note.id)) return false;
    if (options.filter === "open" && !(note.kind === "audio" && !notesWithSegments.has(note.id))) return false;
    if (options.mitschnitt !== undefined && note.isMitschnitt !== options.mitschnitt) return false;
    return matchesQuery(note.id, note.title, note.body);
  });

  type Candidate =
    | { kind: "legacy"; id: string; createdAt: Date; row: NoteRow }
    | { kind: "archived"; id: string; createdAt: Date; note: ArchivedNote };

  const candidates: Candidate[] = [
    ...visibleLegacy.map((row) => ({
      kind: "legacy" as const,
      id: row.id,
      createdAt: row.createdAt,
      row,
    })),
    ...archived.map((note) => ({
      kind: "archived" as const,
      id: note.id,
      createdAt: note.createdAt,
      note,
    })),
  ];
  candidates.sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id)
  );
  const filtered =
    options.cursor !== undefined
      ? candidates.filter((candidate) => candidate.createdAt.getTime() < options.cursor!)
      : candidates;
  const hasMore = filtered.length > limit;
  const page = filtered.slice(0, limit);
  const { recordings: pageRecordings, jobs } = listPageRecordings(page.map((candidate) => candidate.id));

  const items = page.map((candidate) => {
    const own = pageRecordings.filter((recording) => recording.ownerId === candidate.id);
    const ownJobs = own
      .map((recording) => jobs.find((job) => job.recordingId === recording.id))
      .filter((job): job is (typeof jobs)[number] => Boolean(job));
    const noteFields =
      candidate.kind === "legacy"
        ? {
            kind: candidate.row.kind,
            title: candidate.row.title,
            body: candidate.row.body,
            isMitschnitt: candidate.row.isMitschnitt,
            occasion: candidate.row.occasion,
            participants: parseParticipants(candidate.row.participantsJson),
            createdAt: candidate.row.createdAt,
            updatedAt: candidate.row.updatedAt,
          }
        : {
            kind: candidate.note.kind,
            title: candidate.note.title,
            body: candidate.note.body,
            isMitschnitt: candidate.note.isMitschnitt,
            occasion: candidate.note.occasion,
            participants: candidate.note.participants,
            createdAt: candidate.note.createdAt,
            updatedAt: candidate.note.updatedAt,
          };

    return {
      id: candidate.id,
      ...noteFields,
      recordingCount: own.length,
      durationMs: own.reduce((sum, recording) => sum + recording.durationMs, 0),
      transcriptState: transcriptState(ownJobs.map((job) => job.status)),
      progressMs: ownJobs.reduce((max, job) => Math.max(max, job.progressMs), 0),
      archived: candidate.kind === "archived",
      ...(candidate.kind === "archived" ? { rawPath: candidate.note.rawPath } : {}),
    };
  });

  const last = page[page.length - 1];
  return { items, nextCursor: hasMore && last ? last.createdAt.getTime() : null };
}

export function getNoteDetail(userId: string, noteId: string) {
  const db = getDb();
  const note = findNote(userId, noteId);
  if (note) {
    const { recordings: owned, jobs, segments } = buildRecordingDetails(userId, noteId);
    return {
      ...serializeNote(note),
      archived: false,
      recordings: recordingsDto(owned, jobs, segments),
    };
  }

  // Migrierte (oder direkt im Vault angelegte) Notizen kommen schreibgeschützt
  // aus dem Vault-Archiv. Schreibzugriffe bleiben auf Legacy-Zeilen beschränkt.
  const legacyRow = db
    .select()
    .from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.userId, userId)))
    .get();
  const legacyMeta = legacyRow ? new Map([[legacyRow.id, legacyNoteMeta(legacyRow)]]) : undefined;
  const archived = readArchivedNote(userId, noteId, legacyMeta);
  if (!archived) return null;

  const { recordings: owned, jobs, segments } = buildRecordingDetails(userId, noteId);
  return {
    id: archived.id,
    kind: archived.kind,
    title: archived.title,
    body: archived.body,
    isMitschnitt: archived.isMitschnitt,
    occasion: archived.occasion,
    participants: archived.participants,
    createdAt: archived.createdAt,
    updatedAt: archived.updatedAt,
    archived: true,
    rawPath: archived.rawPath,
    recordings: recordingsDto(owned, jobs, segments),
  };
}
