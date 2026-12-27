import { and, asc, eq, inArray } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { config } from "../../config.js";
import { getDb } from "../../db/client.js";
import {
  recordings,
  transcriptRevisions,
  transcriptSegments,
  transcriptionJobs,
} from "../../db/schema.js";
import { getDecryptedAiKey } from "../ai/keyStore.js";
import { acquireAiProviderRequest } from "../ai/queue.js";
import { AudioFailure } from "./audioFailure.js";
import {
  mapTrimmedToOriginalMs,
  preprocessAudioFile,
  type PreprocessResult,
} from "./audioPreprocess.js";
import {
  transcribeLocal,
  transcribeSaia,
  type AsrResult,
  type LocalTranscribeOptions,
  type SaiaTranscribeOptions,
} from "./audioAdapters.js";
import { getAudioSettings } from "./audioSettings.service.js";
import { resolveRecordingFilePath } from "../vault/vault.audio.js";
import { serializeVaultMarkdown } from "../vault/vault.markdown.js";
import { localDateKey, rawTranscriptPath } from "../vault/vault.paths.js";
import { writeRaw } from "../vault/vault.store.js";
import { rebuildVaultIndex } from "../vault/vault.index.js";

/**
 * Serverseitige Audio-Queue für Remote-Backends (`saia`, `local`).
 *
 * - Verarbeitet ausschließlich `transcription_jobs` mit `recordings.backend IN
 *   ('saia','local')`; Browser und der Parakeet-Nachtlauf beanspruchen diese
 *   Jobs nicht.
 * - Ein Worker, sequenziell, persistente Zustände in `transcription_jobs`.
 *   `attempts`, `epoch`, `claimedBy`/`leaseUntil` schützen vor Doppelverarbeitung
 *   und veralteten Ergebnissen (Backend-/Privacy-Wechsel erhöht `epoch`).
 * - Vorverarbeitung per ffmpeg (16 kHz Mono, Stille-Entfernung); Original bleibt
 *   unverändert. Segmente werden über die Trim-Intervalle auf Original-Zeit
 *   zurückgeführt.
 * - Ergebnis: unveränderliche Rohtranskript-Revision im Vault
 *   (`raw/transcripts/…`) + DB-Verweis; bearbeitbare Segmente werden nur
 *   geschrieben, wenn noch keine existieren (Edits werden nie überschrieben).
 */

export interface AudioQueueRuntime {
  preprocess: (inputPath: string) => Promise<PreprocessResult>;
  saia: (options: SaiaTranscribeOptions) => Promise<AsrResult>;
  local: (options: LocalTranscribeOptions) => Promise<AsrResult>;
  acquire: (userId: string) => Promise<void>;
  maxAttempts: number;
  pollMs: number;
}

function defaultRuntime(): AudioQueueRuntime {
  return {
    preprocess: (inputPath) => preprocessAudioFile(inputPath),
    saia: (options) => transcribeSaia(options),
    local: (options) => transcribeLocal(options),
    acquire: (userId) => acquireAiProviderRequest(userId, "gwdg"),
    maxAttempts: config.audioMaxAttempts,
    pollMs: 1500,
  };
}

let runtime: AudioQueueRuntime = defaultRuntime();
let timer: ReturnType<typeof setInterval> | null = null;
let draining = false;
const retryAfterUntil = new Map<string, number>();

export function configureAudioQueueForTests(overrides: Partial<AudioQueueRuntime>): void {
  runtime = { ...runtime, ...overrides };
}

export function resetAudioQueueForTests(): void {
  runtime = defaultRuntime();
  retryAfterUntil.clear();
}

export type AudioQueueOutcome =
  | { outcome: "idle" }
  | {
      outcome: "done" | "retry" | "failed" | "skipped";
      jobId: string;
      recordingId: string;
      error?: string;
    };

function formatTimestamp(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function toAudioFailure(error: unknown): AudioFailure {
  if (error instanceof AudioFailure) return error;
  const candidate = error as { code?: string; message?: string; retryable?: boolean; retryAfterSec?: number };
  if (candidate?.code === "AI_KEY_MISSING" || candidate?.code === "AI_KEY_UNREADABLE") {
    return new AudioFailure({
      code: "AI_KEY_MISSING",
      message: "Für SAIA Whisper ist ein eigener, lesbarer GWDG-API-Schlüssel nötig.",
      retryable: false,
    });
  }
  if (candidate?.code === "AI_DAILY_LIMIT") {
    return new AudioFailure({
      code: "AI_DAILY_LIMIT",
      message: "Das lokale Tagesbudget für GWDG ist erreicht. Bitte morgen erneut versuchen.",
      retryable: false,
    });
  }
  return new AudioFailure({
    code: "AUDIO_UNKNOWN_ERROR",
    message: "Die Transkription ist unerwartet fehlgeschlagen.",
    retryable: true,
  });
}

interface ClaimedJob {
  jobId: string;
  recordingId: string;
  userId: string;
  epoch: number;
  attempts: number;
  backend: "saia" | "local";
}

function claimNextRemoteJob(now = Date.now()): (ClaimedJob & { recording: typeof recordings.$inferSelect }) | null {
  const db = getDb();
  const candidates = db
    .select({ job: transcriptionJobs, recording: recordings })
    .from(transcriptionJobs)
    .innerJoin(recordings, eq(recordings.id, transcriptionJobs.recordingId))
    .where(
      and(
        eq(transcriptionJobs.status, "pending"),
        inArray(recordings.backend, ["saia", "local"]),
        eq(recordings.status, "ready")
      )
    )
    .orderBy(asc(transcriptionJobs.createdAt))
    .all();

  for (const candidate of candidates) {
    const blockedUntil = retryAfterUntil.get(candidate.job.id);
    if (blockedUntil && blockedUntil > now) continue;
    retryAfterUntil.delete(candidate.job.id);
    const backend = candidate.recording.backend as "saia" | "local";
    const claimedAt = new Date(now);
    const epoch = candidate.job.epoch + 1;
    const attempts = candidate.job.attempts + 1;
    db.update(transcriptionJobs)
      .set({
        status: "running",
        epoch,
        claimedBy: backend,
        leaseUntil: new Date(now + 120_000),
        attempts,
        startedAt: claimedAt,
        finishedAt: null,
        engine: "server",
        error: null,
        progressMs: 0,
        updatedAt: claimedAt,
      })
      .where(and(eq(transcriptionJobs.id, candidate.job.id), eq(transcriptionJobs.status, "pending")))
      .run();
    return {
      jobId: candidate.job.id,
      recordingId: candidate.recording.id,
      userId: candidate.recording.userId,
      epoch,
      attempts,
      backend,
      recording: candidate.recording,
    };
  }
  return null;
}

function parseLanguage(language: string | null): string | null {
  if (!language || language === "auto") return null;
  return language;
}

function buildTranscriptMarkdown(input: {
  recordingId: string;
  startedAt: Date;
  createdAt: Date;
  backend: string;
  model: string;
  providerRequestId: string | null;
  language: string | null;
  revision: number;
  trimmed: boolean;
  durationMs: number;
  segments: Array<{ startMs: number; endMs: number; text: string; speaker?: string | null }>;
}): string {
  const lines = input.segments.map((segment) => {
    const speaker = segment.speaker ? ` ${segment.speaker}:` : "";
    return `[${formatTimestamp(segment.startMs)}–${formatTimestamp(segment.endMs)}]${speaker} ${segment.text}`;
  });
  return serializeVaultMarkdown(
    {
      kind: "transcript",
      title: `Transkript ${localDateKey(input.startedAt)}`,
      source: "vault",
      source_id: input.recordingId,
      recording_id: input.recordingId,
      backend: input.backend,
      model: input.model,
      revision: input.revision,
      provider_request_id: input.providerRequestId,
      language: input.language,
      trimmed: input.trimmed,
      duration_ms: input.durationMs,
      date: localDateKey(input.startedAt),
      created_at: input.createdAt.toISOString(),
    },
    lines.join("\n")
  );
}

async function processClaimedJob(
  claimed: ClaimedJob & { recording: typeof recordings.$inferSelect }
): Promise<AudioQueueOutcome> {
  const db = getDb();
  const recording = claimed.recording;
  const backend = claimed.backend;
  let preprocessed: PreprocessResult | null = null;

  try {
    const filePath = resolveRecordingFilePath(claimed.userId, recording);
    if (!filePath) {
      throw new AudioFailure({
        code: "AUDIO_FILE_MISSING",
        message: "Die Original-Audiodatei ist im Vault nicht auffindbar.",
        retryable: false,
      });
    }
    if (recording.privacy === "local_only" && backend === "saia") {
      throw new AudioFailure({
        code: "AUDIO_LOCAL_ONLY",
        message: "„Nur lokal“-Aufnahmen dürfen nicht an SAIA gesendet werden.",
        retryable: false,
      });
    }

    const settings = getAudioSettings(claimed.userId);
    preprocessed = await runtime.preprocess(filePath);
    const language = parseLanguage(recording.language);

    let result: AsrResult;
    if (backend === "saia") {
      const apiKey = getDecryptedAiKey(claimed.userId, "gwdg");
      result = await runtime.saia({
        apiKey,
        filePath: preprocessed.asrPath,
        mimeType: preprocessed.asrMimeType,
        language,
        prompt: settings.prompt,
        diarize: settings.diarize,
        acquire: () => runtime.acquire(claimed.userId),
        timeoutMs: config.aiRequestTimeoutMs,
      });
    } else {
      if (!settings.localEndpoint) {
        throw new AudioFailure({
          code: "AUDIO_LOCAL_ENDPOINT_REQUIRED",
          message: "Für den lokalen Sidecar ist kein Endpunkt konfiguriert.",
          retryable: false,
        });
      }
      result = await runtime.local({
        endpoint: settings.localEndpoint,
        model: settings.localModel,
        filePath: preprocessed.asrPath,
        mimeType: preprocessed.asrMimeType,
        language,
        prompt: settings.prompt,
        timeoutMs: config.aiRequestTimeoutMs,
      });
    }

    // Zeitstempel der ASR-Datei auf das Original zurückführen.
    const trimIntervals = preprocessed.trimIntervals;
    const mappedSegments = result.segments.map((segment) => {
      const startMs = mapTrimmedToOriginalMs(segment.startMs, trimIntervals);
      const endMs = Math.max(startMs, mapTrimmedToOriginalMs(segment.endMs, trimIntervals));
      return { startMs, endMs, text: segment.text, speaker: segment.speaker ?? null };
    });
    const originalDurationMs = preprocessed.originalDurationMs || recording.durationMs || 0;

    // Nach den awaits prüfen, ob der Job noch aktuell ist (Backend-/Privacy-Wechsel).
    const currentJob = db.select().from(transcriptionJobs).where(eq(transcriptionJobs.id, claimed.jobId)).get();
    const currentRecording = db.select().from(recordings).where(eq(recordings.id, claimed.recordingId)).get();
    if (
      !currentJob ||
      currentJob.epoch !== claimed.epoch ||
      currentJob.status !== "running" ||
      !currentRecording ||
      currentRecording.backend !== backend ||
      currentRecording.privacy !== recording.privacy
    ) {
      return { outcome: "skipped", jobId: claimed.jobId, recordingId: claimed.recordingId };
    }

    const now = new Date();
    const existingRevisions = db
      .select({ revision: transcriptRevisions.revision })
      .from(transcriptRevisions)
      .where(eq(transcriptRevisions.recordingId, claimed.recordingId))
      .all();
    const nextRevision = existingRevisions.reduce((max, row) => Math.max(max, row.revision), 0) + 1;
    const rawPath = rawTranscriptPath(claimed.recordingId, now, nextRevision);
    const content = buildTranscriptMarkdown({
      recordingId: claimed.recordingId,
      startedAt: recording.startedAt,
      createdAt: now,
      backend,
      model: result.model,
      providerRequestId: result.providerRequestId,
      language: result.language ?? language,
      revision: nextRevision,
      trimmed: preprocessed.trimmed,
      durationMs: originalDurationMs,
      segments: mappedSegments,
    });
    const written = writeRaw(claimed.userId, {
      path: rawPath,
      content,
      kind: "transcript",
      sourceId: claimed.recordingId,
      source: "vault",
      createdAt: now.toISOString(),
    });

    db.transaction((tx) => {
      tx.insert(transcriptRevisions)
        .values({
          id: uuid(),
          recordingId: claimed.recordingId,
          revision: nextRevision,
          rawPath: written.path,
          backend,
          model: result.model,
          providerRequestId: result.providerRequestId,
          createdAt: now,
        })
        .run();

      const existingSegments = tx
        .select({ id: transcriptSegments.id })
        .from(transcriptSegments)
        .where(eq(transcriptSegments.recordingId, claimed.recordingId))
        .all();
      // Bearbeitbare Segmente nur befüllen, wenn noch keine existieren.
      // Re-Transkription überschreibt niemals vorhandene (ggf. editierte) Segmente.
      if (existingSegments.length === 0 && mappedSegments.length > 0) {
        tx.insert(transcriptSegments)
          .values(
            mappedSegments.map((segment, index) => ({
              id: uuid(),
              recordingId: claimed.recordingId,
              idx: index,
              startMs: segment.startMs,
              endMs: segment.endMs,
              text: segment.text.trim(),
            }))
          )
          .run();
      }

      tx.update(recordings)
        .set({
          transcriptRawPath: written.path,
          backendModel: result.model,
          providerRequestId: result.providerRequestId,
          durationMs: recording.durationMs || originalDurationMs,
        })
        .where(eq(recordings.id, claimed.recordingId))
        .run();

      tx.update(transcriptionJobs)
        .set({
          status: "done",
          progressMs: recording.durationMs || originalDurationMs,
          claimedBy: null,
          leaseUntil: null,
          error: null,
          finishedAt: now,
          updatedAt: now,
        })
        .where(eq(transcriptionJobs.id, claimed.jobId))
        .run();
    });

    try {
      await rebuildVaultIndex(claimed.userId);
    } catch {
      // Index bleibt beim nächsten Rebuild nachholbar.
    }

    return { outcome: "done", jobId: claimed.jobId, recordingId: claimed.recordingId };
  } catch (error) {
    const failure = toAudioFailure(error);
    const dbNow = new Date();
    const currentJob = db.select().from(transcriptionJobs).where(eq(transcriptionJobs.id, claimed.jobId)).get();
    const currentRecording = db.select().from(recordings).where(eq(recordings.id, claimed.recordingId)).get();
    if (
      !currentJob ||
      currentJob.epoch !== claimed.epoch ||
      currentJob.status !== "running" ||
      !currentRecording ||
      currentRecording.backend !== backend
    ) {
      // Ergebnis verwerfen – ein neuer Lauf/Backend hat übernommen.
      return { outcome: "skipped", jobId: claimed.jobId, recordingId: claimed.recordingId };
    }

    const retryAfterSec = failure.retryAfterSec;
    const tooLongRetry = retryAfterSec !== undefined && retryAfterSec > config.aiMaxRetryAfterSec;
    const canRetry = failure.retryable && claimed.attempts < runtime.maxAttempts && !tooLongRetry;
    if (canRetry) {
      db.update(transcriptionJobs)
        .set({
          status: "pending",
          error: failure.message.slice(0, 1000),
          claimedBy: null,
          leaseUntil: null,
          progressMs: 0,
          startedAt: null,
          finishedAt: null,
          updatedAt: dbNow,
        })
        .where(eq(transcriptionJobs.id, claimed.jobId))
        .run();
      if (retryAfterSec !== undefined && retryAfterSec > 0) {
        retryAfterUntil.set(claimed.jobId, Date.now() + retryAfterSec * 1000);
      }
      return { outcome: "retry", jobId: claimed.jobId, recordingId: claimed.recordingId, error: failure.message };
    }

    db.update(transcriptionJobs)
      .set({
        status: "failed",
        error: failure.message.slice(0, 1000),
        claimedBy: null,
        leaseUntil: null,
        progressMs: 0,
        finishedAt: dbNow,
        updatedAt: dbNow,
      })
      .where(eq(transcriptionJobs.id, claimed.jobId))
      .run();
    return { outcome: "failed", jobId: claimed.jobId, recordingId: claimed.recordingId, error: failure.message };
  } finally {
    if (preprocessed) {
      await preprocessed.cleanup();
    }
  }
}

/** Verarbeitet höchstens einen fälligen Remote-Job (deterministisch, auch für Tests). */
export async function runAudioQueueOnce(): Promise<AudioQueueOutcome> {
  const claimed = claimNextRemoteJob();
  if (!claimed) return { outcome: "idle" };
  return processClaimedJob(claimed);
}

/** Verarbeitet fällige Remote-Jobs bis die Queue leer ist (max. `limit`). */
export async function drainAudioQueue(limit = 100): Promise<AudioQueueOutcome[]> {
  const results: AudioQueueOutcome[] = [];
  for (let index = 0; index < limit; index += 1) {
    const result = await runAudioQueueOnce();
    if (result.outcome === "idle") break;
    results.push(result);
    if (result.outcome === "retry") break;
  }
  return results;
}

/** Beim Start: hängende Remote-Jobs (Prozessabbruch) wieder einreihen. */
export function recoverInterruptedAudioJobs(): number {
  const db = getDb();
  const now = new Date();
  const stale = db
    .select({ id: transcriptionJobs.id })
    .from(transcriptionJobs)
    .innerJoin(recordings, eq(recordings.id, transcriptionJobs.recordingId))
    .where(
      and(
        inArray(transcriptionJobs.status, ["claimed", "running"]),
        inArray(recordings.backend, ["saia", "local"])
      )
    )
    .all();
  for (const job of stale) {
    db.update(transcriptionJobs)
      .set({
        status: "pending",
        claimedBy: null,
        leaseUntil: null,
        startedAt: null,
        finishedAt: null,
        progressMs: 0,
        updatedAt: now,
      })
      .where(eq(transcriptionJobs.id, job.id))
      .run();
  }
  return stale.length;
}

async function drainSafely(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    await drainAudioQueue();
  } catch {
    // Fehler werden pro Job protokolliert/gespeichert; der Timer läuft weiter.
  } finally {
    draining = false;
  }
}

export function startAudioQueue(): void {
  recoverInterruptedAudioJobs();
  if (timer) return;
  timer = setInterval(() => {
    void drainSafely();
  }, runtime.pollMs);
  timer.unref?.();
  void drainSafely();
}

export function stopAudioQueue(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
