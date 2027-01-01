import { eq, inArray } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import {
  journalAnswers,
  journalEntries,
  journalQuestions,
  meditationComments,
  meditationSessions,
  notes,
  recordings,
} from "../../db/schema.js";
import { getMigratedLegacyIds } from "../vault/vault.legacy.js";
import { isValidIsoDate, localDateKey } from "../vault/vault.paths.js";
import { sha256Hex } from "../vault/vault.markdown.js";
import { listRawMarkdown } from "../vault/vault.store.js";
import {
  buildCanonicalTranscriptText,
  getCanonicalTranscriptForNote,
  getNotePrivacy,
  parseRawTranscriptBody,
} from "./knowledge.transcripts.js";
import {
  KNOWLEDGE_SOURCE_TYPES,
  type KnowledgeSource,
  type KnowledgeSourceSegment,
  type KnowledgeSourceType,
  type KnowledgeSourceView,
} from "./knowledge.types.js";

/**
 * Quellen-Enumeration der Wissens-KI.
 *
 * Auswertbar sind:
 *  - alle Raw-Markdown-Quellen im Vault außer Reflexionen, Audio-Dateien und
 *    Rohtranskripten, die zu einer Notiz gehören (diese werden über das
 *    kanonische Transkript der Audio-Notiz abgebildet),
 *  - noch nicht migrierte Notizen, Tagebucheinträge, Tagebuchantworten und
 *    Meditationen aus der DB,
 *  - Audio-Notizen über ihre kanonische Transkriptfassung.
 *
 * `localOnly` wird über `recordings.privacy` aufgelöst; bei Transkripten einer
 * Notiz gilt: sobald eine Aufnahme `local_only` ist, ist die Quelle lokal-only.
 */

export interface KnowledgeSourceCollection {
  /** Alle auswertbaren Quellen inklusive lokal-only. */
  all: KnowledgeSource[];
  /** Quellen, die mit der aktuellen Einstellung an die KI gehen dürfen. */
  sources: KnowledgeSource[];
  excludedLocalOnly: number;
}

export interface ParsedKnowledgeSourceKey {
  sourceType: KnowledgeSourceType;
  value: string;
}

/** Zerlegt einen Source-Key; `null` bei unbekanntem Format. */
export function parseKnowledgeSourceKey(key: string): ParsedKnowledgeSourceKey | null {
  if (typeof key !== "string" || key.length === 0 || key.length > 1000) return null;
  const separator = key.indexOf(":");
  if (separator <= 0) return null;
  const prefix = key.slice(0, separator);
  const value = key.slice(separator + 1);
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (!(KNOWLEDGE_SOURCE_TYPES as readonly string[]).includes(prefix)) return null;
  return { sourceType: prefix as KnowledgeSourceType, value };
}

export function isKnowledgeSourceKey(key: string): boolean {
  return parseKnowledgeSourceKey(key) !== null;
}

function isoDateOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return match && isValidIsoDate(match[1]) ? match[1] : null;
}

function deriveRawDate(entry: ReturnType<typeof listRawMarkdown>[number]): string | null {
  const fm = entry.frontmatter;
  const direct = isoDateOf(fm.date);
  if (direct) return direct;
  for (const key of ["created_at", "started_at", "updated_at"]) {
    const value = isoDateOf(fm[key]);
    if (value) return value;
  }
  return isoDateOf(entry.summary.date) ?? isoDateOf(entry.summary.createdAt) ?? isoDateOf(entry.summary.updatedAt);
}

/** Kanonischer Inhalts-Hash einer Quelle (Titel, Datum, Art, Text, Segmente). */
export function computeSourceHash(input: {
  title: string;
  date: string | null;
  kind: string;
  text: string;
  segments: KnowledgeSourceSegment[];
}): string {
  return sha256Hex(
    JSON.stringify({
      title: input.title,
      date: input.date,
      kind: input.kind,
      text: input.text,
      segments: input.segments.map((segment) => [
        segment.recordingId,
        segment.idx,
        segment.startMs,
        segment.endMs,
        segment.speaker,
        segment.text,
      ]),
    })
  );
}

function buildSource(input: {
  key: string;
  sourceType: KnowledgeSourceType;
  kind: string;
  title: string;
  date: string | null;
  createdAt: string | null;
  text: string;
  segments: KnowledgeSourceSegment[];
  isTranscript: boolean;
  noteId: string | null;
  localOnly: boolean;
  transcriptVersion: number | null;
}): KnowledgeSource {
  return {
    ...input,
    canonicalHash: computeSourceHash({
      title: input.title,
      date: input.date,
      kind: input.kind,
      text: input.text,
      segments: input.segments,
    }),
  };
}

function enumerateRawVaultSources(
  userId: string,
  recordingIndex: Map<string, typeof recordings.$inferSelect>
): KnowledgeSource[] {
  const sources: KnowledgeSource[] = [];
  for (const entry of listRawMarkdown(userId)) {
    const kind = entry.summary.kind;
    // Reflexions-Chats und Audio-Dateien sind keine Wissensquellen.
    if (kind === "reflection" || kind === "audio") continue;
    const rawPath = entry.summary.rawPath;
    let isTranscript = false;
    let segments: KnowledgeSourceSegment[] = [];
    let localOnly = false;
    let text = entry.body.trim();

    if (kind === "transcript") {
      isTranscript = true;
      const fmRecordingId =
        typeof entry.frontmatter.recording_id === "string"
          ? entry.frontmatter.recording_id
          : entry.summary.sourceId ?? null;
      const recording = fmRecordingId ? recordingIndex.get(fmRecordingId) : undefined;
      // Rohtranskripte von Notizen werden über das kanonische Transkript der
      // Audio-Notiz abgebildet – nie doppelt als Vault-Quelle.
      if (recording && recording.ownerType === "note") continue;
      const recordingId = recording?.id ?? fmRecordingId ?? "raw";
      segments = parseRawTranscriptBody(entry.body, recordingId);
      if (recording && recording.privacy === "local_only") localOnly = true;
      if (!text && segments.length > 0) text = buildCanonicalTranscriptText(segments);
    }

    if (!text.trim() && segments.length === 0) continue;
    if (!text.trim() && segments.length > 0) text = buildCanonicalTranscriptText(segments);

    sources.push(
      buildSource({
        key: `vault:${rawPath}`,
        sourceType: "vault",
        kind,
        title: entry.summary.title,
        date: deriveRawDate(entry),
        createdAt: entry.summary.createdAt ?? null,
        text,
        segments,
        isTranscript,
        noteId: null,
        localOnly,
        transcriptVersion: null,
      })
    );
  }
  return sources;
}

function enumerateNoteSources(userId: string): KnowledgeSource[] {
  const db = getDb();
  const migrated = new Set(getMigratedLegacyIds(userId, "note"));
  const rows = db.select().from(notes).where(eq(notes.userId, userId)).all();
  const sources: KnowledgeSource[] = [];
  for (const note of rows) {
    if (migrated.has(note.id)) continue;
    if (note.kind === "audio") {
      const canonical = getCanonicalTranscriptForNote(userId, note.id);
      if (!canonical.hasTranscript || !canonical.text || !canonical.text.trim()) continue;
      const privacy = getNotePrivacy(userId, note.id);
      sources.push(
        buildSource({
          key: `note:${note.id}`,
          sourceType: "note",
          kind: "audio",
          title: note.title,
          date: localDateKey(note.createdAt),
          createdAt: note.createdAt.toISOString(),
          text: canonical.text,
          segments: canonical.segments,
          isTranscript: true,
          noteId: note.id,
          localOnly: privacy.localOnly,
          transcriptVersion: canonical.version,
        })
      );
      continue;
    }
    if (note.kind !== "text") continue;
    const text = (note.body ?? "").trim();
    if (!text) continue;
    sources.push(
      buildSource({
        key: `note:${note.id}`,
        sourceType: "note",
        kind: "note",
        title: note.title,
        date: localDateKey(note.createdAt),
        createdAt: note.createdAt.toISOString(),
        text,
        segments: [],
        isTranscript: false,
        noteId: note.id,
        localOnly: false,
        transcriptVersion: null,
      })
    );
  }
  return sources;
}

function enumerateJournalEntrySources(userId: string): KnowledgeSource[] {
  const db = getDb();
  const migrated = new Set(getMigratedLegacyIds(userId, "journal_entry"));
  const rows = db.select().from(journalEntries).where(eq(journalEntries.userId, userId)).all();
  const sources: KnowledgeSource[] = [];
  for (const entry of rows) {
    if (migrated.has(entry.id)) continue;
    const text = entry.text.trim();
    if (!text) continue;
    sources.push(
      buildSource({
        key: `journal_entry:${entry.id}`,
        sourceType: "journal_entry",
        kind: "journal_entry",
        title: `Tagebuch ${entry.entryDate}`,
        date: entry.entryDate,
        createdAt: entry.createdAt.toISOString(),
        text,
        segments: [],
        isTranscript: false,
        noteId: null,
        localOnly: false,
        transcriptVersion: null,
      })
    );
  }
  return sources;
}

function enumerateJournalAnswerSources(userId: string): KnowledgeSource[] {
  const db = getDb();
  const migrated = new Set(getMigratedLegacyIds(userId, "journal_answer"));
  const answers = db.select().from(journalAnswers).where(eq(journalAnswers.userId, userId)).all();
  const questions = db
    .select({ id: journalQuestions.id, text: journalQuestions.text })
    .from(journalQuestions)
    .where(eq(journalQuestions.userId, userId))
    .all();
  const questionText = new Map(questions.map((question) => [question.id, question.text]));
  const sources: KnowledgeSource[] = [];
  for (const answer of answers) {
    if (migrated.has(answer.id)) continue;
    const text = answer.text.trim();
    if (!text) continue;
    sources.push(
      buildSource({
        key: `journal_answer:${answer.id}`,
        sourceType: "journal_answer",
        kind: "journal_answer",
        title: questionText.get(answer.questionId)?.trim() || `Tagebuchantwort ${answer.answerDate}`,
        date: answer.answerDate,
        createdAt: answer.createdAt.toISOString(),
        text,
        segments: [],
        isTranscript: false,
        noteId: null,
        localOnly: false,
        transcriptVersion: null,
      })
    );
  }
  return sources;
}

function enumerateMeditationSources(userId: string): KnowledgeSource[] {
  const db = getDb();
  const migrated = new Set(getMigratedLegacyIds(userId, "meditation"));
  const sessions = db.select().from(meditationSessions).where(eq(meditationSessions.userId, userId)).all();
  if (sessions.length === 0) return [];
  const sessionIds = sessions.map((session) => session.id);
  const comments = db
    .select()
    .from(meditationComments)
    .where(inArray(meditationComments.sessionId, sessionIds))
    .all()
    .filter((comment) => comment.userId === userId)
    .sort(
      (a, b) =>
        (a.sessionId === b.sessionId ? a.createdAt.getTime() - b.createdAt.getTime() : a.sessionId.localeCompare(b.sessionId)) ||
        a.id.localeCompare(b.id)
    );
  const bySession = new Map<string, typeof comments>();
  for (const comment of comments) {
    const list = bySession.get(comment.sessionId) ?? [];
    list.push(comment);
    bySession.set(comment.sessionId, list);
  }
  const sources: KnowledgeSource[] = [];
  for (const session of sessions) {
    if (migrated.has(session.id)) continue;
    const parts: string[] = [];
    const note = (session.note ?? "").trim();
    if (note) parts.push(note);
    const sessionComments = bySession.get(session.id) ?? [];
    if (sessionComments.length > 0) {
      const blocks = sessionComments.map((comment) => `### ${comment.createdAt.toISOString()}\n\n${comment.text}`);
      parts.push(`## Kommentare\n\n${blocks.join("\n\n")}`);
    }
    const text = parts.join("\n\n").trim();
    if (!text) continue;
    const date = localDateKey(session.startedAt);
    sources.push(
      buildSource({
        key: `meditation:${session.id}`,
        sourceType: "meditation",
        kind: "meditation",
        title: `Meditation ${date}`,
        date,
        createdAt: session.createdAt.toISOString(),
        text,
        segments: [],
        isTranscript: false,
        noteId: null,
        localOnly: false,
        transcriptVersion: null,
      })
    );
  }
  return sources;
}

function loadRecordingIndex(userId: string): Map<string, typeof recordings.$inferSelect> {
  const rows = getDb().select().from(recordings).where(eq(recordings.userId, userId)).all();
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * Nur die nicht-Vault-Wissensquellen: unmigrierte DB-Notizen (Text + Audio über
 * das kanonische Transkript), Tagebucheinträge/-antworten und Meditationen,
 * deterministisch nach Source-Key sortiert. Für Wiki-Compiler und Entitäts-KI,
 * die Vault-Rohquellen mit ihren bestehenden `raw/...`-Pfaden separat einlesen
 * und die Raw-Enumeration nicht doppelt ausführen wollen.
 */
export function listNonVaultKnowledgeSources(userId: string): KnowledgeSource[] {
  return [
    ...enumerateNoteSources(userId),
    ...enumerateJournalEntrySources(userId),
    ...enumerateJournalAnswerSources(userId),
    ...enumerateMeditationSources(userId),
  ].sort((a, b) => a.key.localeCompare(b.key));
}

/** Alle auswertbaren Quellen inklusive lokal-only, deterministisch sortiert. */
export function listAllKnowledgeSources(userId: string): KnowledgeSource[] {
  const recordingIndex = loadRecordingIndex(userId);
  const all = [
    ...enumerateRawVaultSources(userId, recordingIndex),
    ...enumerateNoteSources(userId),
    ...enumerateJournalEntrySources(userId),
    ...enumerateJournalAnswerSources(userId),
    ...enumerateMeditationSources(userId),
  ];
  return all.sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Quellen unter Berücksichtigung der Lokal-only-Einstellung. `all` enthält
 * weiterhin alle Quellen (für Status/Source-Ansicht), `sources` nur die
 * freigegebenen, `excludedLocalOnly` deren Anzahl.
 */
export function collectKnowledgeSources(
  userId: string,
  includeLocalOnly: boolean
): KnowledgeSourceCollection {
  const all = listAllKnowledgeSources(userId);
  const sources = includeLocalOnly ? all : all.filter((source) => !source.localOnly);
  return { all, sources, excludedLocalOnly: all.length - sources.length };
}

/** Einzelne Quelle per Source-Key (standardmäßig inklusive lokal-only). */
export function getKnowledgeSourceByKey(
  userId: string,
  sourceKey: string,
  options: { includeLocalOnly?: boolean } = {}
): KnowledgeSource | null {
  const parsed = parseKnowledgeSourceKey(sourceKey);
  if (!parsed) return null;
  const collection = collectKnowledgeSources(userId, options.includeLocalOnly ?? true);
  return collection.sources.find((source) => source.key === sourceKey) ?? null;
}

/** Öffentliche Quellenansicht für `GET /api/knowledge/source`. */
export function buildKnowledgeSourceView(source: KnowledgeSource): KnowledgeSourceView {
  return {
    sourceKey: source.key,
    sourceType: source.sourceType,
    title: source.title,
    kind: source.kind,
    date: source.date,
    noteId: source.noteId,
    isTranscript: source.isTranscript,
    text: source.text,
    segments: source.segments.map((segment) => ({ ...segment })),
  };
}
