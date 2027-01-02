import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { randomBytes, scrypt } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { v7 as uuid } from "uuid";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { getDb, getRawDb, initDb } from "../src/db/client.js";
import { notes, recordings, transcriptRevisions, transcriptSegments, users } from "../src/db/schema.js";
import { saveUserAiKey } from "../src/modules/ai/keyStore.js";
import { appendChunk, completeRecording, createRecording, resetJob } from "../src/modules/recordings/recordings.service.js";
import {
  AudioFailure,
  // re-export check: AudioFailure kommt aus audioFailure.ts (unten importiert)
} from "../src/modules/transcription/audioFailure.js";
import {
  SAIA_AUDIO_URL,
  transcribeLocal,
  transcribeSaia,
  type AsrResult,
} from "../src/modules/transcription/audioAdapters.js";
import {
  computeTrimIntervals,
  mapTrimmedToOriginalMs,
  parseSilenceDetect,
  preprocessAudioFile,
  type PreprocessResult,
  type TrimInterval,
} from "../src/modules/transcription/audioPreprocess.js";
import {
  configureAudioQueueForTests,
  recoverInterruptedAudioJobs,
  resetAudioQueueForTests,
  runAudioQueueOnce,
} from "../src/modules/transcription/audioQueue.js";
import { saveAudioSettings } from "../src/modules/transcription/audioSettings.service.js";
import { configureVaultRootForTests, userVaultDir } from "../src/modules/vault/vault.paths.js";
import { configureVaultMigrationForTests } from "../src/modules/vault/vault.migration.js";

let vaultRoot: string;
let workDir: string;
let userId: string;
let userWithoutKeyId: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)));
  });
}

async function seedUser(username: string): Promise<string> {
  const id = uuid();
  const salt = randomBytes(16).toString("hex");
  getDb()
    .insert(users)
    .values({
      id,
      username,
      email: `${username}@audiopipeline.test`,
      passwordHash: await hashPassword("audiopipeline123", salt),
      displayName: username,
      createdAt: new Date(),
    })
    .run();
  return id;
}

interface SeededRecording {
  recordingId: string;
  noteId: string;
  jobId: string;
  rawPath: string;
}

async function seedRecording(userIdToUse: string, bytes: Buffer, mimeType = "audio/webm;codecs=opus"): Promise<SeededRecording> {
  const db = getDb();
  const noteId = uuid();
  const now = new Date();
  db.insert(notes)
    .values({ id: noteId, userId: userIdToUse, kind: "audio", title: "Aufnahme", createdAt: now, updatedAt: now })
    .run();
  const recording = createRecording(userIdToUse, "note", noteId, { mimeType, startedAt: now });
  appendChunk(userIdToUse, recording.id, 0, bytes);
  const completed = completeRecording(userIdToUse, recording.id, 5000);
  const job = getRawDb().exec("SELECT id FROM transcription_jobs WHERE recording_id = ?", [recording.id])[0].values[0][0] as string;
  return { recordingId: recording.id, noteId, jobId: job, rawPath: completed.rawPath as string };
}

function jobRow(jobId: string) {
  return getRawDb()
    .exec("SELECT status, attempts, error, epoch, claimed_by FROM transcription_jobs WHERE id = ?", [jobId])[0]
    .values[0] as [string, number, string | null, number, string | null];
}

function recordingRow(recordingId: string) {
  return getDb().select().from(recordings).where(eq(recordings.id, recordingId)).get()!;
}

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } });
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-audio-pipeline-"));
  workDir = mkdtempSync(path.join(os.tmpdir(), "taskmaster-audio-pipeline-work-"));
  configureVaultRootForTests(vaultRoot);
});

afterAll(() => {
  configureVaultRootForTests(null);
  try {
    rmSync(vaultRoot, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Windows kann Dateien kurz halten.
  }
});

beforeEach(async () => {
  await initDb();
  migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
  configureVaultMigrationForTests(null);
  resetAudioQueueForTests();
  userId = await seedUser("pipeline_owner");
  userWithoutKeyId = await seedUser("pipeline_parakeet");
  await saveUserAiKey(userId, "gwdg", "gwdg-pipeline-test-key-123456");
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetAudioQueueForTests();
});

describe("Audio-Adapter", () => {
  it("sendet SAIA-Whisper korrekt (verbose_json, diarize, prompt, Sprache) und mappt Speaker-Segmente", async () => {
    const input = path.join(workDir, "asr.flac");
    writeFileSync(input, Buffer.from("FLAC-TEST"));
    let capturedForm: FormData | null = null;
    let capturedHeaders: Record<string, string> = {};
    let acquireCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        expect(url).toBe(SAIA_AUDIO_URL);
        capturedHeaders = init?.headers as Record<string, string>;
        capturedForm = init?.body as FormData;
        return jsonResponse(
          {
            task: "transcribe",
            language: "de",
            duration: 3.2,
            text: "Hallo Welt",
            segments: [
              { start: 0.5, end: 1.5, text: "SPEAKER_01: Hallo", speaker: "SPEAKER_01", avg_logprob: -0.2 },
              { start: 1.5, end: 2.4, text: "Welt", speaker: "SPEAKER_00" },
            ],
          },
          200,
          { "x-request-id": "req-123" }
        );
      })
    );

    const result = await transcribeSaia({
      apiKey: "gwdg-pipeline-test-key-123456",
      filePath: input,
      mimeType: "audio/flac",
      language: "de",
      prompt: "TaskMaster, Notizbuch",
      diarize: true,
      acquire: async () => {
        acquireCalls += 1;
      },
    });

    expect(acquireCalls).toBe(1);
    expect(capturedHeaders.authorization).toBe("Bearer gwdg-pipeline-test-key-123456");
    expect(capturedForm?.get("model")).toBe("whisper-large-v3");
    expect(capturedForm?.get("response_format")).toBe("verbose_json");
    expect(capturedForm?.get("diarize")).toBe("true");
    expect(capturedForm?.get("language")).toBe("de");
    expect(capturedForm?.get("prompt")).toBe("TaskMaster, Notizbuch");
    const file = capturedForm?.get("file") as File;
    expect(file.name).toBe("asr.flac");

    expect(result).toMatchObject({
      text: "Hallo Welt",
      language: "de",
      model: "whisper-large-v3",
      providerRequestId: "req-123",
      backend: "saia",
    });
    expect(result.segments).toEqual([
      { startMs: 500, endMs: 1500, text: "Hallo", speaker: "SPEAKER_01" },
      { startMs: 1500, endMs: 2400, text: "Welt", speaker: "SPEAKER_00" },
    ]);
  });

  it("fällt nur bei nachweislich fehlendem Modell auf whisper-large-v2 zurück", async () => {
    const input = path.join(workDir, "asr2.flac");
    writeFileSync(input, Buffer.from("FLAC-TEST-2"));
    const models: string[] = [];
    let acquireCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const model = String((init?.body as FormData).get("model"));
        models.push(model);
        if (model === "whisper-large-v3") {
          return jsonResponse({ error: { message: "The model whisper-large-v3 was not found" } }, 404);
        }
        return jsonResponse({ text: "Fallback OK", language: "de", segments: [{ start: 0, end: 1, text: "Fallback OK" }] });
      })
    );
    const result = await transcribeSaia({
      apiKey: "gwdg-pipeline-test-key-123456",
      filePath: input,
      mimeType: "audio/flac",
      language: "de",
      prompt: null,
      diarize: false,
      acquire: async () => {
        acquireCalls += 1;
      },
    });
    expect(models).toEqual(["whisper-large-v3", "whisper-large-v2"]);
    expect(result.model).toBe("whisper-large-v2");
    expect(result.text).toBe("Fallback OK");
    // Jeder HTTP-Aufruf zählt gegen Token-Bucket/Tagesbudget.
    expect(acquireCalls).toBe(2);
  });

  it("behandelt 401 ohne Key-Leak und 429 mit Retry-After korrekt", async () => {
    const input = path.join(workDir, "asr3.flac");
    writeFileSync(input, Buffer.from("FLAC-TEST-3"));
    const key = "gwdg-super-secret-key-987654321";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ error: { message: `Invalid API key provided: ${key}` } }, 401)
      )
    );
    let authFailure: AudioFailure | null = null;
    try {
      await transcribeSaia({
        apiKey: key,
        filePath: input,
        mimeType: "audio/flac",
        language: "de",
        prompt: null,
        diarize: true,
      });
    } catch (error) {
      authFailure = error as AudioFailure;
    }
    expect(authFailure?.code).toBe("AUDIO_AUTH_FAILED");
    expect(authFailure?.retryable).toBe(false);
    expect(authFailure?.message).not.toContain(key);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ error: { message: "Rate limit exceeded" } }, 429, {
          "retry-after": "7",
          "x-should-retry": "true",
          "x-ratelimit-scope": "user",
        })
      )
    );
    let rateFailure: AudioFailure | null = null;
    try {
      await transcribeSaia({
        apiKey: key,
        filePath: input,
        mimeType: "audio/flac",
        language: "de",
        prompt: null,
        diarize: true,
      });
    } catch (error) {
      rateFailure = error as AudioFailure;
    }
    expect(rateFailure?.code).toBe("AUDIO_RATE_LIMITED");
    expect(rateFailure?.retryable).toBe(true);
    expect(rateFailure?.retryAfterSec).toBe(7);
  });

  it("ruft den lokalen Sidecar ohne Authorization auf und akzeptiert reine Textantworten", async () => {
    const input = path.join(workDir, "asr4.flac");
    writeFileSync(input, Buffer.from("FLAC-TEST-4"));
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedForm: FormData | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        capturedUrl = url;
        capturedHeaders = init?.headers as Record<string, string>;
        capturedForm = init?.body as FormData;
        return jsonResponse({ text: "Nur Text", duration: 2.5 });
      })
    );
    const result = await transcribeLocal({
      endpoint: "http://127.0.0.1:9000/v1/",
      model: "whisper-small",
      filePath: input,
      mimeType: "audio/flac",
      language: "de",
      prompt: null,
    });
    expect(capturedUrl).toBe("http://127.0.0.1:9000/v1/audio/transcriptions");
    expect(capturedHeaders.authorization).toBeUndefined();
    expect(capturedForm?.get("model")).toBe("whisper-small");
    expect(result.backend).toBe("local");
    expect(result.segments).toEqual([{ startMs: 0, endMs: 2500, text: "Nur Text", speaker: null }]);
  });
});

describe("ffmpeg-Vorverarbeitung", () => {
  it("parst silencedetect, berechnet Trim-Intervalle und bildet Zeitstempel zurück", () => {
    const parsed = parseSilenceDetect(
      "Duration: 00:00:10.00, start: 0.000000\n[silencedetect @ 0x1] silence_start: 2\n[silencedetect @ 0x1] silence_end: 4 | silence_duration: 2\n[silencedetect @ 0x1] silence_start: 7\n[silencedetect @ 0x1] silence_end: 8 | silence_duration: 1\n"
    );
    expect(parsed.durationSec).toBe(10);
    expect(parsed.silences).toEqual([
      { start: 2, end: 4 },
      { start: 7, end: 8 },
    ]);
    const intervals = computeTrimIntervals(parsed.durationSec, parsed.silences);
    expect(intervals).toEqual([
      { originalStartMs: 0, originalEndMs: 2000, trimmedStartMs: 0, trimmedEndMs: 2000 },
      { originalStartMs: 4000, originalEndMs: 7000, trimmedStartMs: 2000, trimmedEndMs: 5000 },
      { originalStartMs: 8000, originalEndMs: 10000, trimmedStartMs: 5000, trimmedEndMs: 7000 },
    ]);
    expect(mapTrimmedToOriginalMs(0, intervals)).toBe(0);
    expect(mapTrimmedToOriginalMs(500, intervals)).toBe(500);
    expect(mapTrimmedToOriginalMs(2500, intervals)).toBe(4500);
    expect(mapTrimmedToOriginalMs(6000, intervals)).toBe(9000);
    expect(mapTrimmedToOriginalMs(99999, intervals)).toBe(10000);

    // Keine Stille oder zu wenig verwertbares Material → vollständiges Audio.
    expect(computeTrimIntervals(10, [])).toEqual([
      { originalStartMs: 0, originalEndMs: 10000, trimmedStartMs: 0, trimmedEndMs: 10000 },
    ]);
    expect(computeTrimIntervals(null, [])).toEqual([]);
    const almostSilent = computeTrimIntervals(10, [{ start: 0.1, end: 9.95 }]);
    expect(almostSilent).toEqual([{ originalStartMs: 0, originalEndMs: 10000, trimmedStartMs: 0, trimmedEndMs: 10000 }]);
  });

  it("entfernt Stille mit echtem ffmpeg und liefert eine abgeleitete FLAC-Datei", async () => {
    const input = path.join(workDir, "synthetic.wav");
    const generated = (() => {
      try {
        execFileSync(
          "ffmpeg",
          [
            "-hide_banner",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=16000:cl=mono:d=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=16000:duration=1",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=16000:cl=mono:d=1",
            "-filter_complex",
            "[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]",
            "-map",
            "[out]",
            "-c:a",
            "pcm_s16le",
            input,
          ],
          { stdio: "ignore" }
        );
        return true;
      } catch {
        return false;
      }
    })();
    if (!generated) return; // ffmpeg nicht installiert → Unit-Tests oben decken die Logik ab.

    let result: PreprocessResult | null = null;
    try {
      result = await preprocessAudioFile(input);
    } catch (error) {
      if (error instanceof AudioFailure && error.code === "AUDIO_FFMPEG_MISSING") return;
      throw error;
    }
    try {
      expect(result).not.toBeNull();
      expect(result!.trimmed).toBe(true);
      expect(result!.asrMimeType).toBe("audio/flac");
      expect(result!.asrPath).toMatch(/\.flac$/);
      expect(existsSync(result!.asrPath)).toBe(true);
      expect(result!.originalDurationMs).toBeGreaterThanOrEqual(2900);
      expect(result!.originalDurationMs).toBeLessThanOrEqual(3200);
      const kept = result!.trimIntervals.reduce((sum, interval) => sum + (interval.trimmedEndMs - interval.trimmedStartMs), 0);
      expect(kept).toBeGreaterThanOrEqual(800);
      expect(kept).toBeLessThanOrEqual(1500);
      expect(result!.trimIntervals[0].originalStartMs).toBeGreaterThanOrEqual(700);
      expect(result!.trimIntervals[0].originalEndMs).toBeLessThanOrEqual(2300);
      // Die zurückgemappten Zeiten liegen im Original (nicht im gekürzten Audio).
      expect(mapTrimmedToOriginalMs(100, result!.trimIntervals)).toBeGreaterThanOrEqual(
        result!.trimIntervals[0].originalStartMs
      );
    } finally {
      await result!.cleanup();
    }
    expect(existsSync(result!.asrPath)).toBe(false);
  });
});

describe("Serverseitige Audio-Queue", () => {
  const trimmedPreprocess = (cleanups: { count: number }) => async (_input: string): Promise<PreprocessResult> => {
    void _input;
    return {
      asrPath: path.join(workDir, "fake-asr.flac"),
      asrMimeType: "audio/flac",
      trimIntervals: [{ originalStartMs: 1000, originalEndMs: 3000, trimmedStartMs: 0, trimmedEndMs: 2000 }],
      originalDurationMs: 4000,
      trimmed: true,
      cleanup: async () => {
        cleanups.count += 1;
      },
    };
  };

  it("verarbeitet SAIA-Jobs, schreibt Rohtranskript-Revisionen und überschreibt keine Edits", async () => {
    const seeded = await seedRecording(userId, Buffer.from("AUDIO-DATA-SAIA-1"));
    const before = recordingRow(seeded.recordingId);
    expect(before.backend).toBe("saia");
    expect(before).not.toHaveProperty("privacy");

    const cleanups = { count: 0 };
    const saiaCalls: Array<Record<string, unknown>> = [];
    let acquireCalls = 0;
    let saiaResult: AsrResult = {
      segments: [{ startMs: 200, endMs: 1200, text: "Hallo Originalzeit", speaker: "SPEAKER_00" }],
      text: "Hallo Originalzeit",
      language: "de",
      model: "whisper-large-v3",
      providerRequestId: "req-1",
      backend: "saia",
      durationSec: 2,
    };
    configureAudioQueueForTests({
      maxAttempts: 2,
      preprocess: trimmedPreprocess(cleanups),
      acquire: async () => {
        acquireCalls += 1;
      },
      saia: async (options) => {
        saiaCalls.push({ ...options });
        await options.acquire?.();
        return saiaResult;
      },
      local: async () => {
        throw new Error("local darf nicht aufgerufen werden");
      },
    });

    const first = await runAudioQueueOnce();
    expect(first.outcome).toBe("done");
    expect(cleanups.count).toBe(1);
    expect(acquireCalls).toBe(1);
    expect(saiaCalls).toHaveLength(1);
    expect(saiaCalls[0]).toMatchObject({
      apiKey: "gwdg-pipeline-test-key-123456",
      mimeType: "audio/flac",
      language: "de",
      diarize: true,
      prompt: null,
    });

    const job = jobRow(seeded.jobId);
    expect(job[0]).toBe("done");
    expect(job[1]).toBe(1);
    expect(job[2]).toBeNull();

    const after = recordingRow(seeded.recordingId);
    expect(after.transcriptRawPath).toBeTruthy();
    expect(after.backendModel).toBe("whisper-large-v3");
    expect(after.providerRequestId).toBe("req-1");
    const transcriptFile = path.join(userVaultDir(userId), ...after.transcriptRawPath!.split("/"));
    expect(existsSync(transcriptFile)).toBe(true);
    const transcriptText = readFileSync(transcriptFile, "utf8");
    // Trim-Zeit 0,2–1,2 s + Original-Offset 1,0 s → 1,2–2,2 s im Original.
    expect(transcriptText).toContain("00:01–00:02");
    expect(transcriptText).toContain("SPEAKER_00: Hallo Originalzeit");
    expect(transcriptText).toContain("kind: transcript");
    expect(transcriptText).toContain("revision: 1");

    const segments = getDb()
      .select()
      .from(transcriptSegments)
      .where(eq(transcriptSegments.recordingId, seeded.recordingId))
      .all();
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ startMs: 1200, endMs: 2200, text: "Hallo Originalzeit" });

    const revisions = getDb()
      .select()
      .from(transcriptRevisions)
      .where(eq(transcriptRevisions.recordingId, seeded.recordingId))
      .all();
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({ revision: 1, backend: "saia", model: "whisper-large-v3" });
    const firstRevisionPath = revisions[0].rawPath;

    // Nutzer editiert das Transkript; danach Re-Transkription anstoßen.
    getDb()
      .update(transcriptSegments)
      .set({ text: "Manuell editiert" })
      .where(eq(transcriptSegments.recordingId, seeded.recordingId))
      .run();
    const reset = resetJob(userId, seeded.jobId);
    expect(reset?.status).toBe("pending");
    saiaResult = {
      ...saiaResult,
      segments: [{ startMs: 0, endMs: 800, text: "Neu transkribiert", speaker: null }],
      text: "Neu transkribiert",
      providerRequestId: "req-2",
    };
    const second = await runAudioQueueOnce();
    expect(second.outcome).toBe("done");

    const afterSecond = recordingRow(seeded.recordingId);
    expect(afterSecond.transcriptRawPath).not.toBe(after.transcriptRawPath);
    expect(existsSync(transcriptFile)).toBe(true); // alte Revision bleibt unveränderlich
    const secondFile = path.join(userVaultDir(userId), ...afterSecond.transcriptRawPath!.split("/"));
    expect(readFileSync(secondFile, "utf8")).toContain("Neu transkribiert");
    expect(readFileSync(secondFile, "utf8")).toContain("revision: 2");
    // Edit bleibt erhalten – Re-Transkription überschreibt keine bearbeitbaren Segmente.
    const segmentsAfter = getDb()
      .select()
      .from(transcriptSegments)
      .where(eq(transcriptSegments.recordingId, seeded.recordingId))
      .all();
    expect(segmentsAfter).toHaveLength(1);
    expect(segmentsAfter[0].text).toBe("Manuell editiert");
    const revisionsAfter = getDb()
      .select()
      .from(transcriptRevisions)
      .where(eq(transcriptRevisions.recordingId, seeded.recordingId))
      .all();
    expect(revisionsAfter.map((row) => row.revision).sort()).toEqual([1, 2]);
    expect(revisionsAfter.some((row) => row.rawPath === firstRevisionPath)).toBe(true);
  });

  it("verarbeitet lokale Sidecar-Jobs und isoliert Parakeet-Jobs", async () => {
    await saveAudioSettings(userId, {
      backend: "local",
      localEndpoint: "http://127.0.0.1:9000/v1",
      localModel: "whisper-small",
    });
    const localRecording = await seedRecording(userId, Buffer.from("AUDIO-DATA-LOCAL-1"));
    expect(recordingRow(localRecording.recordingId)).toMatchObject({ backend: "local" });

    const cleanups = { count: 0 };
    const localCalls: Array<Record<string, unknown>> = [];
    let saiaCalled = false;
    configureAudioQueueForTests({
      maxAttempts: 2,
      preprocess: trimmedPreprocess(cleanups),
      saia: async () => {
        saiaCalled = true;
        throw new Error("SAIA darf beim lokalen Sidecar nicht aufgerufen werden");
      },
      local: async (options) => {
        localCalls.push({ ...options });
        return {
          segments: [{ startMs: 0, endMs: 500, text: "Lokaler Text", speaker: null }],
          text: "Lokaler Text",
          language: "de",
          model: "whisper-small",
          providerRequestId: null,
          backend: "local",
          durationSec: 0.5,
        };
      },
    });

    const result = await runAudioQueueOnce();
    expect(result.outcome).toBe("done");
    expect(saiaCalled).toBe(false);
    expect(localCalls).toHaveLength(1);
    expect(localCalls[0]).toMatchObject({ endpoint: "http://127.0.0.1:9000/v1", model: "whisper-small" });
    const localAfter = recordingRow(localRecording.recordingId);
    expect(localAfter.backendModel).toBe("whisper-small");
    expect(localAfter.transcriptRawPath).toBeTruthy();
    const transcript = readFileSync(
      path.join(userVaultDir(userId), ...localAfter.transcriptRawPath!.split("/")),
      "utf8"
    );
    expect(transcript).toContain("backend: local");
    expect(transcript).toContain("Lokaler Text");

    // Parakeet-Aufnahme (Nutzer ohne GWDG-Key) wird von der Remote-Queue nicht angefasst.
    const parakeetRecording = await seedRecording(userWithoutKeyId, Buffer.from("AUDIO-DATA-PARAKEET-1"), "audio/ogg;codecs=opus");
    expect(recordingRow(parakeetRecording.recordingId)).toMatchObject({ backend: "parakeet" });
    const idle = await runAudioQueueOnce();
    expect(idle.outcome).toBe("idle");
    expect(jobRow(parakeetRecording.jobId)[0]).toBe("pending");

    // Eine zuvor lokal verarbeitete Aufnahme darf auf SAIA umgestellt und in der
    // Cloud transkribiert werden (kein Privacy-Deckel mehr).
    getDb().update(recordings).set({ backend: "saia" }).where(eq(recordings.id, localRecording.recordingId)).run();
    resetJob(userId, localRecording.jobId);
    let saiaSwitchCalls = 0;
    configureAudioQueueForTests({
      maxAttempts: 2,
      preprocess: trimmedPreprocess(cleanups),
      acquire: async () => {},
      saia: async () => {
        saiaSwitchCalls += 1;
        return {
          segments: [{ startMs: 0, endMs: 400, text: "Cloud-Text", speaker: null }],
          text: "Cloud-Text",
          language: "de",
          model: "whisper-large-v3",
          providerRequestId: "req-switch",
          backend: "saia",
          durationSec: 0.4,
        };
      },
    });
    const cloud = await runAudioQueueOnce();
    expect(cloud.outcome).toBe("done");
    expect(saiaSwitchCalls).toBe(1);
    expect(recordingRow(localRecording.recordingId)).toMatchObject({ backend: "saia", backendModel: "whisper-large-v3" });
  });

  it("wiederholt nur retryable Fehler bis maxAttempts und reiht unterbrochene Jobs beim Start wieder ein", async () => {
    const seeded = await seedRecording(userId, Buffer.from("AUDIO-DATA-RETRY-1"));
    const cleanups = { count: 0 };
    let attempt = 0;
    configureAudioQueueForTests({
      maxAttempts: 2,
      preprocess: trimmedPreprocess(cleanups),
      acquire: async () => {},
      saia: async () => {
        attempt += 1;
        throw new AudioFailure({
          code: "AUDIO_UPSTREAM_ERROR",
          message: "Dienst vorübergehend nicht erreichbar",
          retryable: true,
        });
      },
      local: async () => {
        throw new Error("unexpected");
      },
    });

    const first = await runAudioQueueOnce();
    expect(first.outcome).toBe("retry");
    expect(jobRow(seeded.jobId).slice(0, 2)).toEqual(["pending", 1]);
    expect(jobRow(seeded.jobId)[2]).toContain("vorübergehend");

    const second = await runAudioQueueOnce();
    expect(second.outcome).toBe("failed");
    expect(jobRow(seeded.jobId).slice(0, 2)).toEqual(["failed", 2]);
    expect(attempt).toBe(2);

    // Nicht-retryable Fehler (z. B. 401) beendet sofort.
    const seeded2 = await seedRecording(userId, Buffer.from("AUDIO-DATA-RETRY-2"));
    configureAudioQueueForTests({
      maxAttempts: 3,
      preprocess: trimmedPreprocess(cleanups),
      acquire: async () => {},
      saia: async () => {
        throw new AudioFailure({ code: "AUDIO_AUTH_FAILED", message: "Schlüssel abgelehnt", retryable: false });
      },
      local: async () => {
        throw new Error("unexpected");
      },
    });
    const auth = await runAudioQueueOnce();
    expect(auth.outcome).toBe("failed");
    expect(jobRow(seeded2.jobId)[0]).toBe("failed");
    expect(jobRow(seeded2.jobId)[1]).toBe(1);

    // Hängender Remote-Job (Prozessabbruch) wird beim Start wieder eingereiht.
    const seeded3 = await seedRecording(userId, Buffer.from("AUDIO-DATA-RECOVER-1"));
    getRawDb().run(
      "UPDATE transcription_jobs SET status = 'running', claimed_by = 'saia', epoch = epoch + 1 WHERE id = ?",
      [seeded3.jobId]
    );
    expect(recoverInterruptedAudioJobs()).toBe(1);
    expect(jobRow(seeded3.jobId).slice(0, 3)).toEqual(["pending", 0, null]);
    expect(jobRow(seeded3.jobId)[4]).toBeNull();
  });
});
