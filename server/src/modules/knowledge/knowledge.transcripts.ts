import { and, desc, eq, inArray } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { getDb } from "../../db/client.js";
import {
  noteTranscriptVersions,
  notes,
  recordings,
  transcriptSegments,
} from "../../db/schema.js";
import { isLegacyMigrated } from "../vault/vault.legacy.js";
import { parseVaultMarkdown, sha256Hex } from "../vault/vault.markdown.js";
import { rawPathExists, readRawBuffer } from "../vault/vault.store.js";
import { VaultError } from "../vault/vault.types.js";
import type { KnowledgeSourceSegment } from "./knowledge.types.js";

/**
 * Kanonische Transkriptfassungen für Audio-Notizen.
 *
 * Pro Audio-Notiz existiert genau eine kanonische, versionierte Fassung
 * (`note_transcript_versions`), die aus den aktuell bearbeitbaren Segmenten
 * (inkl. Sprecher) gebildet wird. Rohtranskripte unter `raw/transcripts/`
 * bleiben als Audit-/Versionsbeleg unangetastet und dienen nur als Fallback,
 * wenn noch keine Segmente existieren.
 */

export type NoteTranscriptVersionRow = typeof noteTranscriptVersions.$inferSelect;
export type NoteTranscriptOrigin = "transcription" | "edit";

export interface CanonicalTranscript {
  version: number | null;
  text: string | null;
  createdAt: string | null;
  hasTranscript: boolean;
  segments: KnowledgeSourceSegment[];
  speakerLabels: string[];
  sha256: string | null;
  origin: string | null;
}

const transcriptLocks = new Map<string, Promise<unknown>>();

function withTranscriptLock<T>(noteId: string, task: () => Promise<T>): Promise<T> {
  const previous = transcriptLocks.get(noteId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  transcriptLocks.set(noteId, tail);
  return run.finally(() => {
    if (transcriptLocks.get(noteId) === tail) {
      void tail.then(() => {
        if (transcriptLocks.get(noteId) === tail) transcriptLocks.delete(noteId);
      });
    }
  });
}

export function formatTranscriptTimestamp(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0;
  const totalSeconds = Math.floor(safe / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/** Eine Transkriptzeile mit Zeitstempel (und optional Sprecher) – auch für Chunks/Belege. */
export function formatTranscriptSegmentLine(segment: {
  startMs: number;
  endMs: number;
  speaker?: string | null;
  text: string;
}): string {
  const speaker = segment.speaker && segment.speaker.trim() ? ` ${segment.speaker.trim()}:` : "";
  return `[${formatTranscriptTimestamp(segment.startMs)}–${formatTranscriptTimestamp(segment.endMs)}]${speaker} ${segment.text.trim()}`;
}

export function buildCanonicalTranscriptText(segments: KnowledgeSourceSegment[]): string {
  return segments
    .filter((segment) => segment.text.trim().length > 0)
    .map((segment) => formatTranscriptSegmentLine(segment))
    .join("\n");
}

export function speakerLabelsOf(segments: KnowledgeSourceSegment[]): string[] {
  const labels = new Set<string>();
  for (const segment of segments) {
    const label = segment.speaker?.trim();
    if (label) labels.add(label);
  }
  return [...labels].sort((a, b) => a.localeCompare(b, "de"));
}

function parseSegmentsJson(raw: string): KnowledgeSourceSegment[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: KnowledgeSourceSegment[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const value = item as Record<string, unknown>;
    if (typeof value.text !== "string") continue;
    const startMs = typeof value.startMs === "number" && Number.isFinite(value.startMs) ? value.startMs : 0;
    const endMs = typeof value.endMs === "number" && Number.isFinite(value.endMs) ? value.endMs : startMs;
    out.push({
      recordingId: typeof value.recordingId === "string" ? value.recordingId : "unknown",
      idx: typeof value.idx === "number" && Number.isInteger(value.idx) ? value.idx : out.length,
      startMs,
      endMs: Math.max(startMs, endMs),
      speaker: typeof value.speaker === "string" && value.speaker.trim() ? value.speaker.trim() : null,
      text: value.text,
    });
  }
  return out;
}

const RAW_LINE_RE = /^\[(\d+):(\d{2})[–—\-](\d+):(\d{2})\]\s*(.*)$/;
const SPEAKER_PREFIX_RE = /^(SPEAKER[_ ]?\d+|Sprecher[_ ]?\d+|[^\s:]{1,24})$/iu;

/**
 * Parst die Zeilen eines unveränderlichen Rohtranskripts
 * (`[mm:ss–mm:ss] [Sprecher:] Text`) in Segmente. Unpassende Zeilen werden
 * ignoriert; ist nichts parsebar, bleibt die Liste leer (Aufrufer nutzt dann
 * den Rohtext als Fallback).
 */
export function parseRawTranscriptBody(body: string, recordingId: string): KnowledgeSourceSegment[] {
  const segments: KnowledgeSourceSegment[] = [];
  for (const line of body.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = RAW_LINE_RE.exec(trimmed);
    if (!match) continue;
    const startMs = Number(match[1]) * 60_000 + Number(match[2]) * 1000;
    const endMs = Math.max(startMs, Number(match[3]) * 60_000 + Number(match[4]) * 1000);
    let rest = match[5] ?? "";
    let speaker: string | null = null;
    const speakerMatch = /^([^:]{1,40}):\s*(.*)$/.exec(rest);
    if (speakerMatch && SPEAKER_PREFIX_RE.test(speakerMatch[1].trim())) {
      speaker = speakerMatch[1].trim();
      rest = speakerMatch[2];
    }
    const text = rest.trim();
    if (!text) continue;
    segments.push({
      recordingId,
      idx: segments.length,
      startMs,
      endMs,
      speaker,
      text,
    });
  }
  return segments;
}

function getNoteRow(userId: string, noteId: string) {
  return getDb()
    .select()
    .from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.userId, userId)))
    .get();
}

export function getNoteRecordings(userId: string, noteId: string) {
  return getDb()
    .select()
    .from(recordings)
    .where(and(eq(recordings.ownerType, "note"), eq(recordings.ownerId, noteId), eq(recordings.userId, userId)))
    .all()
    .sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id));
}

/** Aktuelle bearbeitbare Segmente aller Aufnahmen einer Notiz (inkl. Sprecher). */
export function getCurrentTranscriptSegments(
  recordingRows: Array<typeof recordings.$inferSelect>
): KnowledgeSourceSegment[] {
  if (recordingRows.length === 0) return [];
  const order = new Map(recordingRows.map((row, index) => [row.id, index]));
  const rows = getDb()
    .select()
    .from(transcriptSegments)
    .where(inArray(transcriptSegments.recordingId, recordingRows.map((row) => row.id)))
    .all();
  return rows
    .filter((row) => order.has(row.recordingId))
    .sort(
      (a, b) =>
        (order.get(a.recordingId) ?? 0) - (order.get(b.recordingId) ?? 0) ||
        a.idx - b.idx ||
        a.id.localeCompare(b.id)
    )
    .map((row) => ({
      recordingId: row.recordingId,
      idx: row.idx,
      startMs: row.startMs,
      endMs: Math.max(row.startMs, row.endMs),
      speaker: typeof row.speaker === "string" && row.speaker.trim() ? row.speaker.trim() : null,
      text: row.text,
    }));
}

interface RawFallback {
  segments: KnowledgeSourceSegment[];
  rawText: string | null;
}

function readRawFallback(userId: string, recordingRows: Array<typeof recordings.$inferSelect>): RawFallback {
  const segments: KnowledgeSourceSegment[] = [];
  const textParts: string[] = [];
  for (const recording of recordingRows) {
    const rawPath = recording.transcriptRawPath;
    if (!rawPath) continue;
    try {
      if (!rawPathExists(userId, rawPath)) continue;
      const buffer = readRawBuffer(userId, rawPath);
      if (!buffer) continue;
      const { body } = parseVaultMarkdown(buffer.toString("utf8"));
      const parsed = parseRawTranscriptBody(body, recording.id);
      if (parsed.length > 0) {
        segments.push(...parsed);
      } else if (body.trim()) {
        textParts.push(body.trim());
      }
    } catch {
      // Defekter/verschwundener Raw-Pfad: Fallback bleibt leer.
    }
  }
  return { segments, rawText: textParts.length > 0 ? textParts.join("\n\n") : null };
}

export function getNotePrivacy(
  userId: string,
  noteId: string
): { privacy: "cloud" | "local_only" | "mixed" | null; localOnly: boolean } {
  const rows = getDb()
    .select({ privacy: recordings.privacy })
    .from(recordings)
    .where(and(eq(recordings.ownerType, "note"), eq(recordings.ownerId, noteId), eq(recordings.userId, userId)))
    .all();
  if (rows.length === 0) return { privacy: null, localOnly: false };
  const local = rows.filter((row) => row.privacy === "local_only").length;
  const privacy = local === rows.length ? "local_only" : local === 0 ? "cloud" : "mixed";
  return { privacy, localOnly: local > 0 };
}

function emptyCanonical(): CanonicalTranscript {
  return {
    version: null,
    text: null,
    createdAt: null,
    hasTranscript: false,
    segments: [],
    speakerLabels: [],
    sha256: null,
    origin: null,
  };
}

export function getLatestCanonicalTranscriptVersion(
  userId: string,
  noteId: string
): NoteTranscriptVersionRow | null {
  const row = getDb()
    .select()
    .from(noteTranscriptVersions)
    .where(and(eq(noteTranscriptVersions.noteId, noteId), eq(noteTranscriptVersions.userId, userId)))
    .orderBy(desc(noteTranscriptVersions.version))
    .limit(1)
    .get();
  return row ?? null;
}

/**
 * Liefert die kanonische Fassung einer Audio-Notiz: bevorzugt die höchste
 * gespeicherte Version, sonst eine flüchtige Fassung aus den aktuellen
 * Segmenten bzw. dem Rohtranskript-Fallback (ohne DB-Schreibzugriff).
 */
export function getCanonicalTranscriptForNote(userId: string, noteId: string): CanonicalTranscript {
  const note = getNoteRow(userId, noteId);
  if (!note || note.kind !== "audio") return emptyCanonical();
  if (isLegacyMigrated(userId, "note", noteId)) return emptyCanonical();

  const latest = getLatestCanonicalTranscriptVersion(userId, noteId);
  if (latest) {
    const segments = parseSegmentsJson(latest.segmentsJson);
    return {
      version: latest.version,
      text: latest.text,
      createdAt: latest.createdAt instanceof Date ? latest.createdAt.toISOString() : null,
      hasTranscript: latest.text.trim().length > 0 || segments.some((segment) => segment.text.trim().length > 0),
      segments,
      speakerLabels: speakerLabelsOf(segments),
      sha256: latest.sha256,
      origin: latest.origin,
    };
  }

  const recordingRows = getNoteRecordings(userId, noteId);
  const currentSegments = getCurrentTranscriptSegments(recordingRows);
  let segments: KnowledgeSourceSegment[] = [];
  let text: string | null = null;
  if (currentSegments.some((segment) => segment.text.trim().length > 0)) {
    segments = currentSegments;
    text = buildCanonicalTranscriptText(segments);
  } else {
    const fallback = readRawFallback(userId, recordingRows);
    if (fallback.segments.length > 0) {
      segments = fallback.segments;
      text = buildCanonicalTranscriptText(segments);
    } else if (fallback.rawText) {
      text = fallback.rawText;
    }
  }
  if (!text || !text.trim()) return emptyCanonical();
  return {
    version: null,
    text,
    createdAt: null,
    hasTranscript: true,
    segments,
    speakerLabels: speakerLabelsOf(segments),
    sha256: null,
    origin: null,
  };
}

interface CanonicalContent {
  text: string;
  segments: KnowledgeSourceSegment[];
}

function deriveCanonicalContent(
  userId: string,
  noteId: string
): CanonicalContent | null {
  const recordingRows = getNoteRecordings(userId, noteId);
  const currentSegments = getCurrentTranscriptSegments(recordingRows);
  if (currentSegments.length > 0) {
    const text = buildCanonicalTranscriptText(currentSegments);
    if (text.trim()) return { text, segments: currentSegments };
  }
  const fallback = readRawFallback(userId, recordingRows);
  if (fallback.segments.length > 0) {
    const text = buildCanonicalTranscriptText(fallback.segments);
    if (text.trim()) return { text, segments: fallback.segments };
  }
  if (fallback.rawText && fallback.rawText.trim()) {
    return { text: fallback.rawText.trim(), segments: [] };
  }
  return null;
}

/**
 * Legt bei geändertem Inhalt eine neue kanonische Transkriptversion an.
 * Idempotent: Ist der Hash identisch zur höchsten Version, wird diese
 * unverändert zurückgegeben. `null`, wenn die Notiz keine Audio-Notiz ist,
 * nicht dem Nutzer gehört oder (noch) keinen Transkriptinhalt hat.
 */
export async function createCanonicalTranscriptVersion(
  userId: string,
  noteId: string,
  origin: NoteTranscriptOrigin
): Promise<NoteTranscriptVersionRow | null> {
  if (origin !== "transcription" && origin !== "edit") {
    throw new VaultError(400, "KNOWLEDGE_TRANSCRIPT_ORIGIN_INVALID", "Unbekannter Ursprung der Transkriptversion.");
  }
  return withTranscriptLock(noteId, async () => {
    const note = getNoteRow(userId, noteId);
    if (!note || note.kind !== "audio") return null;
    if (isLegacyMigrated(userId, "note", noteId)) return null;

    const content = deriveCanonicalContent(userId, noteId);
    if (!content) return null;
    const segmentsJson = JSON.stringify(content.segments);
    const hash = sha256Hex(JSON.stringify({ text: content.text, segments: content.segments }));

    const latest = getLatestCanonicalTranscriptVersion(userId, noteId);
    if (latest && latest.sha256 === hash) return latest;

    const row: NoteTranscriptVersionRow = {
      id: uuid(),
      noteId,
      userId,
      version: (latest?.version ?? 0) + 1,
      text: content.text,
      segmentsJson,
      sha256: hash,
      origin,
      createdAt: new Date(),
    };
    getDb().insert(noteTranscriptVersions).values(row).run();
    return row;
  });
}
