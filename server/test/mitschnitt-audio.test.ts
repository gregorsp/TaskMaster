import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { randomBytes, scrypt } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { v7 as uuid } from "uuid";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/sql-js/migrator";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { closeDb, getDb, getRawDb, initDb } from "../src/db/client.js";
import {
  knowledgeJobs,
  noteTranscriptVersions,
  notes,
  recordings,
  transcriptRevisions,
  transcriptSegments,
  transcriptionJobs,
  users,
} from "../src/db/schema.js";
import { saveUserAiKey } from "../src/modules/ai/keyStore.js";
import { appendChunk, completeRecording, createRecording } from "../src/modules/recordings/recordings.service.js";
import { MAX_AUDIO_BYTES, MAX_AUDIO_DURATION_MS } from "../src/modules/recordings/audio.storage.js";
import {
  mapTrimmedToOriginalMs,
  splitAudioIntoChunks,
  trimmedDurationMs,
  type PreprocessResult,
  type SplitAudioResult,
} from "../src/modules/transcription/audioPreprocess.js";
import type { AsrResult } from "../src/modules/transcription/audioAdapters.js";
import {
  configureAudioQueueForTests,
  resetAudioQueueForTests,
  runAudioQueueOnce,
} from "../src/modules/transcription/audioQueue.js";
import { saveAudioSettings } from "../src/modules/transcription/audioSettings.service.js";
import { readManifest } from "../src/modules/vault/vault.store.js";
import { configureVaultRootForTests, userVaultDir } from "../src/modules/vault/vault.paths.js";

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let ownerToken: string;

const PASSWORD = "mitschnitt123";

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
      email: `${username}@mitschnitt.test`,
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: username,
      aiProvider: "gwdg",
      createdAt: new Date(),
    })
    .run();
  return id;
}

async function login(email: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
  expect(res.statusCode).toBe(200);
  return res.json().accessToken as string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function createNoteViaApi(token: string, payload: Record<string, unknown>) {
  return app.inject({ method: "POST", url: "/api/notes", headers: auth(token), payload });
}

function patchNoteViaApi(token: string, noteId: string, payload: Record<string, unknown>) {
  return app.inject({ method: "PATCH", url: `/api/notes/${noteId}`, headers: auth(token), payload });
}

function createRecordingViaApi(token: string, noteId: string) {
  return app.inject({
    method: "POST",
    url: `/api/notes/${noteId}/recordings`,
    headers: auth(token),
    payload: { mimeType: "audio/ogg;codecs=opus", startedAt: new Date().toISOString() },
  });
}

function uploadChunkViaApi(token: string, recordingId: string, bytes: Buffer, seq = 0) {
  return app.inject({
    method: "PUT",
    url: `/api/recordings/${recordingId}/chunks?seq=${seq}`,
    headers: { ...auth(token), "content-type": "application/octet-stream" },
    payload: bytes,
  });
}

function completeViaApi(token: string, recordingId: string, durationMs: number) {
  return app.inject({
    method: "POST",
    url: `/api/recordings/${recordingId}/complete`,
    headers: auth(token),
    payload: { durationMs },
  });
}

async function seedRecordingViaApi(token: string, noteId: string, durationMs = 5000): Promise<string> {
  const created = await createRecordingViaApi(token, noteId);
  expect(created.statusCode).toBe(201);
  const recordingId = created.json().id as string;
  const uploaded = await uploadChunkViaApi(token, recordingId, Buffer.from("OggS-fake-audio"));
  expect(uploaded.statusCode).toBe(201);
  const completed = await completeViaApi(token, recordingId, durationMs);
  expect(completed.statusCode).toBe(200);
  return recordingId;
}

function putSegmentsViaApi(
  token: string,
  recordingId: string,
  segments: Array<{ startMs: number; endMs: number; text: string; speaker?: string | null }>,
  epoch?: number
) {
  return app.inject({
    method: "PUT",
    url: `/api/recordings/${recordingId}/segments`,
    headers: auth(token),
    payload: epoch === undefined ? { segments } : { segments, epoch },
  });
}

function createAudioNoteRow(userId: string, isMitschnitt: boolean, title = "Mitschnitt"): string {
  const noteId = uuid();
  const now = new Date();
  getDb()
    .insert(notes)
    .values({
      id: noteId,
      userId,
      kind: "audio",
      title,
      isMitschnitt,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return noteId;
}

function seedRecordingDirect(
  userId: string,
  noteId: string,
  durationMs = 5000,
  bytes = "OggS-direct-audio"
): { recordingId: string; jobId: string; rawPath: string } {
  const recording = createRecording(userId, "note", noteId, {
    mimeType: "audio/ogg;codecs=opus",
    startedAt: new Date(),
  });
  appendChunk(userId, recording.id, 0, Buffer.from(bytes));
  const completed = completeRecording(userId, recording.id, durationMs);
  const jobId = getRawDb().exec("SELECT id FROM transcription_jobs WHERE recording_id = ?", [recording.id])[0]
    .values[0][0] as string;
  return { recordingId: recording.id, jobId, rawPath: completed.rawPath as string };
}

function canonicalVersions(noteId: string) {
  return getDb()
    .select()
    .from(noteTranscriptVersions)
    .where(eq(noteTranscriptVersions.noteId, noteId))
    .all()
    .sort((a, b) => a.version - b.version);
}

function knowledgeJobRows(noteId: string) {
  return getDb()
    .select()
    .from(knowledgeJobs)
    .where(eq(knowledgeJobs.targetKey, `note:${noteId}`))
    .all();
}

function enableAutoEvaluate(userId: string): void {
  getRawDb().run("DELETE FROM user_knowledge_settings WHERE user_id = ?", [userId]);
  getRawDb().run(
    "INSERT INTO user_knowledge_settings (user_id, auto_evaluate_mitschnitte, updated_at) VALUES (?, 1, ?)",
    [userId, Date.now()]
  );
}

function getJobRow(jobId: string) {
  const row = getDb().select().from(transcriptionJobs).where(eq(transcriptionJobs.id, jobId)).get();
  if (!row) throw new Error(`Job ${jobId} fehlt`);
  return row;
}

function makeShortPreprocess(cleanups: { count: number }): (input: string) => Promise<PreprocessResult> {
  return async () => ({
    asrPath: path.join(os.tmpdir(), "tm-fake-asr.flac"),
    asrMimeType: "audio/flac",
    trimIntervals: [{ originalStartMs: 1000, originalEndMs: 3000, trimmedStartMs: 0, trimmedEndMs: 2000 }],
    originalDurationMs: 4000,
    trimmed: true,
    cleanup: async () => {
      cleanups.count += 1;
    },
  });
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-mitschnitt-"));
  configureVaultRootForTests(vaultRoot);
  await initDb();
  migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
  configureVaultRootForTests(null);
  try {
    rmSync(vaultRoot, { recursive: true, force: true });
  } catch {
    // Windows kann Dateien kurz halten.
  }
});

beforeEach(async () => {
  await initDb();
  migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
  resetAudioQueueForTests();
  ownerId = await seedUser("mitschnitt_owner");
  await seedUser("mitschnitt_other");
  saveUserAiKey(ownerId, "gwdg", "gwdg-mitschnitt-test-key-123456");
  ownerToken = await login("mitschnitt_owner@mitschnitt.test");
});

afterEach(() => {
  resetAudioQueueForTests();
});

describe("Notizen: Mitschnitt-Metadaten", () => {
  it("legt Audio-Mitschnitte mit Metadaten an und validiert Felder", async () => {
    const created = await createNoteViaApi(ownerToken, {
      kind: "audio",
      title: "Teamrunde",
      isMitschnitt: true,
      occasion: "  Teamrunde Q4  ",
      participants: [" Anna ", "Ben", ""],
    });
    expect(created.statusCode).toBe(201);
    const note = created.json();
    expect(note).toMatchObject({
      kind: "audio",
      isMitschnitt: true,
      occasion: "Teamrunde Q4",
      participants: ["Anna", "Ben"],
    });
    expect(note.participantsJson).toBeUndefined();

    const textWithMitschnitt = await createNoteViaApi(ownerToken, {
      kind: "text",
      body: "Notiz",
      isMitschnitt: true,
    });
    expect(textWithMitschnitt.statusCode).toBe(400);
    const textWithOccasion = await createNoteViaApi(ownerToken, { kind: "text", body: "Notiz", occasion: "X" });
    expect(textWithOccasion.statusCode).toBe(400);
    const textWithParticipants = await createNoteViaApi(ownerToken, {
      kind: "text",
      body: "Notiz",
      participants: ["A"],
    });
    expect(textWithParticipants.statusCode).toBe(400);

    const plain = await createNoteViaApi(ownerToken, { kind: "audio", title: "Ohne" });
    expect(plain.statusCode).toBe(201);
    expect(plain.json()).toMatchObject({ isMitschnitt: false, occasion: null, participants: [] });

    const longOccasion = await createNoteViaApi(ownerToken, { kind: "audio", occasion: "x".repeat(201) });
    expect(longOccasion.statusCode).toBe(400);
    const longName = await createNoteViaApi(ownerToken, { kind: "audio", participants: ["x".repeat(121)] });
    expect(longName.statusCode).toBe(400);
    const tooMany = await createNoteViaApi(ownerToken, {
      kind: "audio",
      participants: Array.from({ length: 51 }, (_, index) => `P${index}`),
    });
    expect(tooMany.statusCode).toBe(400);
  });

  it("markiert nachträglich, filtert und schützt Textnotizen", async () => {
    const audio = (await createNoteViaApi(ownerToken, { kind: "audio", title: "Aufnahme" })).json();
    const text = (await createNoteViaApi(ownerToken, { kind: "text", body: "Textnotiz" })).json();

    const marked = await patchNoteViaApi(ownerToken, audio.id, {
      isMitschnitt: true,
      occasion: "Jour fixe",
      participants: ["Carla", "Dana"],
    });
    expect(marked.statusCode).toBe(200);
    expect(marked.json()).toMatchObject({
      isMitschnitt: true,
      occasion: "Jour fixe",
      participants: ["Carla", "Dana"],
    });

    const listTrue = await app.inject({
      method: "GET",
      url: "/api/notes?mitschnitt=true",
      headers: auth(ownerToken),
    });
    expect(listTrue.statusCode).toBe(200);
    expect(listTrue.json().items.map((item: { id: string }) => item.id)).toEqual([audio.id]);
    expect(listTrue.json().items[0]).toMatchObject({
      isMitschnitt: true,
      occasion: "Jour fixe",
      participants: ["Carla", "Dana"],
    });
    expect(listTrue.json().items[0].participantsJson).toBeUndefined();

    const listFalse = await app.inject({
      method: "GET",
      url: "/api/notes?mitschnitt=false",
      headers: auth(ownerToken),
    });
    expect(listFalse.statusCode).toBe(200);
    const falseIds = listFalse.json().items.map((item: { id: string }) => item.id);
    expect(falseIds).toContain(text.id);
    expect(falseIds).not.toContain(audio.id);

    const detail = await app.inject({
      method: "GET",
      url: `/api/notes/${audio.id}`,
      headers: auth(ownerToken),
    });
    expect(detail.json()).toMatchObject({
      isMitschnitt: true,
      occasion: "Jour fixe",
      participants: ["Carla", "Dana"],
    });
    expect(detail.json().participantsJson).toBeUndefined();

    // Textnotizen lassen sich weder markieren noch mit Mitschnitt-Metadaten versehen.
    const textMark = await patchNoteViaApi(ownerToken, text.id, { isMitschnitt: true });
    expect(textMark.statusCode).toBe(400);
    const textOccasion = await patchNoteViaApi(ownerToken, text.id, { occasion: "X" });
    expect(textOccasion.statusCode).toBe(400);
    const textParticipants = await patchNoteViaApi(ownerToken, text.id, { participants: ["A"] });
    expect(textParticipants.statusCode).toBe(400);
    const textPatch = await patchNoteViaApi(ownerToken, text.id, { title: "Neu", body: "Geändert" });
    expect(textPatch.statusCode).toBe(200);

    // Unmarkieren und Metadaten leeren.
    const unmarked = await patchNoteViaApi(ownerToken, audio.id, {
      isMitschnitt: false,
      occasion: "",
      participants: [],
    });
    expect(unmarked.statusCode).toBe(200);
    expect(unmarked.json()).toMatchObject({ isMitschnitt: false, occasion: null, participants: [] });
    const listAfter = await app.inject({
      method: "GET",
      url: "/api/notes?mitschnitt=true",
      headers: auth(ownerToken),
    });
    expect(listAfter.json().items.map((item: { id: string }) => item.id)).not.toContain(audio.id);
    const listFalseAfter = await app.inject({
      method: "GET",
      url: "/api/notes?mitschnitt=false",
      headers: auth(ownerToken),
    });
    expect(listFalseAfter.json().items.map((item: { id: string }) => item.id)).toContain(audio.id);

    const invalidFilter = await app.inject({
      method: "GET",
      url: "/api/notes?mitschnitt=vielleicht",
      headers: auth(ownerToken),
    });
    expect(invalidFilter.statusCode).toBe(400);
  });
});

describe("Segmente: Sprecher und kanonische Fassungen", () => {
  it("speichert Sprecher und legt kanonische Fassungen bei Segment-Speichern an (idempotent)", async () => {
    const note = (await createNoteViaApi(ownerToken, { kind: "audio", title: "Segmenttest" })).json();
    const recordingId = await seedRecordingViaApi(ownerToken, note.id, 5000);

    const first = await putSegmentsViaApi(ownerToken, recordingId, [
      { startMs: 0, endMs: 800, text: "Erster Satz.", speaker: "SPEAKER_00" },
      { startMs: 800, endMs: 1900, text: "Zweiter Satz." },
      { startMs: 1900, endMs: 2500, text: "Dritter Satz.", speaker: "   " },
    ]);
    expect(first.statusCode).toBe(200);
    expect(first.json().segments).toHaveLength(3);
    expect(first.json().segments.map((segment: { speaker: string | null }) => segment.speaker)).toEqual([
      "SPEAKER_00",
      null,
      null,
    ]);

    const detail = await app.inject({
      method: "GET",
      url: `/api/notes/${note.id}`,
      headers: auth(ownerToken),
    });
    expect(
      detail.json().recordings[0].segments.map((segment: { speaker: string | null }) => segment.speaker)
    ).toEqual(["SPEAKER_00", null, null]);

    let versions = canonicalVersions(note.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ version: 1, origin: "edit" });
    expect(versions[0].text).toContain("Erster Satz.");
    expect(versions[0].segmentsJson).toContain("SPEAKER_00");
    expect(versions[0].segmentsJson).toContain("Erster Satz.");

    // Identische Segmente erneut speichern → keine neue kanonische Version.
    const same = await putSegmentsViaApi(ownerToken, recordingId, [
      { startMs: 0, endMs: 800, text: "Erster Satz.", speaker: "SPEAKER_00" },
      { startMs: 800, endMs: 1900, text: "Zweiter Satz." },
      { startMs: 1900, endMs: 2500, text: "Dritter Satz." },
    ]);
    expect(same.statusCode).toBe(200);
    expect(canonicalVersions(note.id)).toHaveLength(1);

    // Bearbeitung → neue Version mit Herkunft "edit".
    const edited = await putSegmentsViaApi(ownerToken, recordingId, [
      { startMs: 0, endMs: 800, text: "Erster Satz, korrigiert.", speaker: "SPEAKER_00" },
      { startMs: 800, endMs: 1900, text: "Zweiter Satz." },
      { startMs: 1900, endMs: 2500, text: "Dritter Satz." },
    ]);
    expect(edited.statusCode).toBe(200);
    versions = canonicalVersions(note.id);
    expect(versions).toHaveLength(2);
    expect(versions[1]).toMatchObject({ version: 2, origin: "edit" });
    expect(versions[1].text).toContain("Erster Satz, korrigiert.");

    const tooLongSpeaker = await putSegmentsViaApi(ownerToken, recordingId, [
      { startMs: 0, endMs: 100, text: "X", speaker: "S".repeat(121) },
    ]);
    expect(tooLongSpeaker.statusCode).toBe(400);
  });

  it("kennzeichnet Geräte-ASR als Transkriptionsfassung", async () => {
    saveAudioSettings(ownerId, { parakeetEnabled: true });
    const note = (await createNoteViaApi(ownerToken, { kind: "audio", title: "Parakeet" })).json();
    // Direkt über den Service anlegen, um Backend/Privacy explizit auf den Geräte-Pfad zu setzen.
    const recording = createRecording(ownerId, "note", note.id, {
      mimeType: "audio/ogg;codecs=opus",
      startedAt: new Date(),
      backend: "parakeet",
      privacy: "local_only",
    });
    const recordingId = recording.id;
    await uploadChunkViaApi(ownerToken, recordingId, Buffer.from("OggS-parakeet"));
    expect((await completeViaApi(ownerToken, recordingId, 1200)).statusCode).toBe(200);

    const claim = await app.inject({
      method: "POST",
      url: "/api/transcription/jobs/claim",
      headers: auth(ownerToken),
      payload: { deviceId: "device-1" },
    });
    expect(claim.statusCode).toBe(201);
    const job = claim.json().job as { recordingId: string; epoch: number };
    expect(job.recordingId).toBe(recordingId);

    const saved = await putSegmentsViaApi(
      ownerToken,
      recordingId,
      [{ startMs: 0, endMs: 900, text: "Vom Gerät.", speaker: "SPEAKER_00" }],
      job.epoch
    );
    expect(saved.statusCode).toBe(200);
    expect(saved.json().segments[0]).toMatchObject({ text: "Vom Gerät.", speaker: "SPEAKER_00" });

    const versions = canonicalVersions(note.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ origin: "transcription", version: 1 });
    expect(versions[0].text).toContain("Vom Gerät.");
  });

  it("liefert Sprecher auch in der Tagebuch-Tagesansicht", async () => {
    const entry = await app.inject({
      method: "POST",
      url: "/api/journal/entries",
      headers: auth(ownerToken),
      payload: { date: "2026-12-01", text: "Tagebuch" },
    });
    expect(entry.statusCode).toBe(201);
    const entryId = entry.json().id as string;
    const recording = createRecording(ownerId, "journal_entry", entryId, {
      mimeType: "audio/ogg;codecs=opus",
      startedAt: new Date(),
    });
    appendChunk(ownerId, recording.id, 0, Buffer.from("OggS-journal"));
    completeRecording(ownerId, recording.id, 2000);

    const saved = await putSegmentsViaApi(ownerToken, recording.id, [
      { startMs: 0, endMs: 1000, text: "Tagebuch-Satz.", speaker: "SPEAKER_00" },
    ]);
    expect(saved.statusCode).toBe(200);

    const day = await app.inject({
      method: "GET",
      url: "/api/journal/day?date=2026-12-01",
      headers: auth(ownerToken),
    });
    expect(day.statusCode).toBe(200);
    const dayRecordings = day.json().entries[0].recordings as Array<{
      segments: Array<{ text: string; speaker: string | null }>;
    }>;
    expect(dayRecordings[0].segments[0]).toMatchObject({ text: "Tagebuch-Satz.", speaker: "SPEAKER_00" });
  });

  it("stößt die automatische Auswertung bei jeder Notiz (nicht nur Mitschnitt) und bei Segment-Speichern an", async () => {
    enableAutoEvaluate(ownerId);

    // Auch eine noch nicht markierte Notiz wird ausgewertet: die Automatik gilt
    // seit Phase 10 für alle Notizen, nicht mehr nur für Mitschnitte.
    const note = (await createNoteViaApi(ownerToken, { kind: "audio", title: "Späterer Mitschnitt" })).json();
    const recordingId = await seedRecordingViaApi(ownerToken, note.id, 4000);
    const saved = await putSegmentsViaApi(ownerToken, recordingId, [
      { startMs: 0, endMs: 900, text: "Erster Satz." },
    ]);
    expect(saved.statusCode).toBe(200);
    expect(canonicalVersions(note.id)).toHaveLength(1);
    let jobs = knowledgeJobRows(note.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "distillate", status: "pending", targetKey: `note:${note.id}` });

    // Markieren erzeugt keinen Doppel-Job (derselbe Zielschlüssel ist bereits eingereiht).
    const marked = await patchNoteViaApi(ownerToken, note.id, { isMitschnitt: true });
    expect(marked.statusCode).toBe(200);
    jobs = knowledgeJobRows(note.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "distillate", status: "pending", targetKey: `note:${note.id}` });

    // Weitere Bearbeitung erzeugt keinen Doppel-Job.
    await patchNoteViaApi(ownerToken, note.id, { occasion: "Nachtrag" });
    expect(knowledgeJobRows(note.id)).toHaveLength(1);

    // Bereits markierte Notiz: Segment-Speichern stößt die Auswertung an.
    const markedNote = (
      await createNoteViaApi(ownerToken, { kind: "audio", title: "Direkt", isMitschnitt: true })
    ).json();
    const recording2 = await seedRecordingViaApi(ownerToken, markedNote.id, 4000);
    const saved2 = await putSegmentsViaApi(ownerToken, recording2, [
      { startMs: 0, endMs: 900, text: "Direkt gespeichert." },
    ]);
    expect(saved2.statusCode).toBe(200);
    expect(canonicalVersions(markedNote.id)).toHaveLength(1);
    expect(knowledgeJobRows(markedNote.id)).toHaveLength(1);
  });
});

describe("Audio-Queue: Kanonische Fassung, Sprecher und Chunking", () => {
  it("speichert Sprecher, legt die kanonische Fassung an und reiht die Auto-Auswertung ein", async () => {
    enableAutoEvaluate(ownerId);
    const note = (
      await createNoteViaApi(ownerToken, { kind: "audio", title: "Queue-Mitschnitt", isMitschnitt: true })
    ).json();
    const seeded = seedRecordingDirect(ownerId, note.id, 4000, "AUDIO-QUEUE-1");

    const cleanups = { count: 0 };
    let acquireCalls = 0;
    configureAudioQueueForTests({
      maxAttempts: 2,
      preprocess: makeShortPreprocess(cleanups),
      acquire: async () => {
        acquireCalls += 1;
      },
      saia: async (options) => {
        await options.acquire?.();
        return {
          segments: [{ startMs: 200, endMs: 1200, text: "Hallo Originalzeit", speaker: "SPEAKER_00" }],
          text: "Hallo Originalzeit",
          language: "de",
          model: "whisper-large-v3",
          providerRequestId: "req-1",
          backend: "saia",
          durationSec: 2,
        };
      },
      local: async () => {
        throw new Error("local darf nicht laufen");
      },
    });

    const outcome = await runAudioQueueOnce();
    expect(outcome.outcome).toBe("done");
    expect(cleanups.count).toBe(1);
    expect(acquireCalls).toBe(1);

    const segments = getDb()
      .select()
      .from(transcriptSegments)
      .where(eq(transcriptSegments.recordingId, seeded.recordingId))
      .all();
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({
      startMs: 1200,
      endMs: 2200,
      text: "Hallo Originalzeit",
      speaker: "SPEAKER_00",
    });

    const versions = canonicalVersions(note.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ version: 1, origin: "transcription" });
    expect(versions[0].text).toContain("Hallo Originalzeit");
    expect(versions[0].segmentsJson).toContain("SPEAKER_00");

    const jobs = knowledgeJobRows(note.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "distillate", status: "pending", targetKey: `note:${note.id}` });
  });

  it("teilt lange Aufnahmen in 20-Minuten-Blöcke, mappt Zeiten zurück und aggregiert Metadaten", async () => {
    const noteId = createAudioNoteRow(ownerId, false, "Langer Mitschnitt");
    const seeded = seedRecordingDirect(ownerId, noteId, 60 * 60_000, "AUDIO-LONG-SAIA");
    const workDir = mkdtempSync(path.join(os.tmpdir(), "tm-mitschnitt-long-"));
    const cleanups = { preprocess: 0, split: 0 };
    const preprocessInputs: string[] = [];
    const splitCalls: Array<{ durationMs: number; chunkLengthMs: number }> = [];
    const saiaCalls: Array<{ filePath: string; mimeType: string; timeoutMs?: number }> = [];
    const progressBefore: number[] = [];
    let acquireCalls = 0;
    const chunkOffsets = [0, 1_200_000, 2_400_000];
    const chunkDurations = [1_200_000, 1_200_000, 600_000];

    try {
      configureAudioQueueForTests({
        maxAttempts: 2,
        preprocess: async (inputPath) => {
          preprocessInputs.push(inputPath);
          return {
            asrPath: path.join(workDir, "asr.flac"),
            asrMimeType: "audio/flac",
            trimIntervals: [
              { originalStartMs: 0, originalEndMs: 600_000, trimmedStartMs: 0, trimmedEndMs: 600_000 },
              { originalStartMs: 1_200_000, originalEndMs: 3_600_000, trimmedStartMs: 600_000, trimmedEndMs: 3_000_000 },
            ],
            originalDurationMs: 3_600_000,
            trimmed: true,
            cleanup: async () => {
              cleanups.preprocess += 1;
            },
          };
        },
        split: async (_inputPath, options) => {
          splitCalls.push(options);
          const chunks = chunkOffsets.map((offsetMs, index) => {
            const chunkPath = path.join(workDir, `chunk_${String(index).padStart(3, "0")}.flac`);
            writeFileSync(chunkPath, Buffer.from(`FLAC-CHUNK-${index}`));
            return { index, path: chunkPath, offsetMs, durationMs: chunkDurations[index] };
          });
          return {
            chunks,
            cleanup: async () => {
              cleanups.split += 1;
              rmSync(workDir, { recursive: true, force: true });
            },
          };
        },
        acquire: async () => {
          acquireCalls += 1;
        },
        saia: async (options): Promise<AsrResult> => {
          saiaCalls.push({ filePath: options.filePath, mimeType: options.mimeType, timeoutMs: options.timeoutMs });
          await options.acquire?.();
          progressBefore.push(getJobRow(seeded.jobId).progressMs);
          const chunkIndex = Number(/chunk_(\d+)/.exec(path.basename(options.filePath))?.[1] ?? -1);
          if (chunkIndex === 0) {
            return {
              segments: [{ startMs: 0, endMs: 1000, text: "Erster Block", speaker: "SPEAKER_00" }],
              text: "Erster Block",
              language: "de",
              model: "whisper-large-v3",
              providerRequestId: "req-chunk-0",
              backend: "saia",
              durationSec: 1200,
            };
          }
          if (chunkIndex === 1) {
            return {
              segments: [],
              text: "",
              language: "de",
              model: "whisper-large-v3",
              providerRequestId: "req-chunk-1",
              backend: "saia",
              durationSec: 1200,
            };
          }
          return {
            segments: [{ startMs: 0, endMs: 1500, text: "Dritter Block", speaker: "SPEAKER_01" }],
            text: "Dritter Block",
            language: "de",
            model: "whisper-large-v3",
            providerRequestId: "req-chunk-2",
            backend: "saia",
            durationSec: 600,
          };
        },
        local: async () => {
          throw new Error("local darf nicht laufen");
        },
      });

      const outcome = await runAudioQueueOnce();
      expect(outcome.outcome).toBe("done");

      // Vorverarbeitung nur einmal auf der vollen Aufnahme, danach drei Blöcke.
      expect(preprocessInputs).toHaveLength(1);
      expect(splitCalls).toEqual([{ durationMs: 3_000_000, chunkLengthMs: 1_200_000 }]);
      expect(saiaCalls.map((call) => path.basename(call.filePath))).toEqual([
        "chunk_000.flac",
        "chunk_001.flac",
        "chunk_002.flac",
      ]);
      expect(saiaCalls.every((call) => call.mimeType === "audio/flac")).toBe(true);
      expect(acquireCalls).toBe(3);
      expect(progressBefore).toEqual([0, 1_800_000, 3_000_000]);
      expect(cleanups).toEqual({ preprocess: 1, split: 1 });
      expect(existsSync(path.join(workDir, "chunk_000.flac"))).toBe(false);

      const after = getDb().select().from(recordings).where(eq(recordings.id, seeded.recordingId)).get()!;
      expect(after.backendModel).toBe("whisper-large-v3");
      expect(after.providerRequestId).toBe("req-chunk-0");
      expect(after.durationMs).toBe(3_600_000);
      const job = getJobRow(seeded.jobId);
      expect(job.status).toBe("done");
      expect(job.progressMs).toBe(3_600_000);

      const segments = getDb()
        .select()
        .from(transcriptSegments)
        .where(eq(transcriptSegments.recordingId, seeded.recordingId))
        .all()
        .sort((a, b) => a.idx - b.idx);
      expect(
        segments.map((segment) => ({
          startMs: segment.startMs,
          endMs: segment.endMs,
          text: segment.text,
          speaker: segment.speaker,
        }))
      ).toEqual([
        { startMs: 0, endMs: 1000, text: "Erster Block", speaker: "SPEAKER_00" },
        { startMs: 3_000_000, endMs: 3_001_500, text: "Dritter Block", speaker: "SPEAKER_01" },
      ]);

      const rawFile = path.join(userVaultDir(ownerId), ...after.transcriptRawPath!.split("/"));
      const markdown = readFileSync(rawFile, "utf8");
      expect(markdown).toContain("Erster Block");
      expect(markdown).toContain("Dritter Block");
      expect(markdown).toContain("SPEAKER_01: Dritter Block");
      expect(markdown).toContain("50:00–50:01");
      expect(markdown).toContain("provider_request_id: req-chunk-0");
      expect(markdown).not.toContain("req-chunk-1");

      const versions = canonicalVersions(noteId);
      expect(versions).toHaveLength(1);
      expect(versions[0].origin).toBe("transcription");
      expect(versions[0].text).toContain("Erster Block");
      expect(versions[0].text).toContain("Dritter Block");
      expect(versions[0].segmentsJson).toContain("SPEAKER_01");
      // Nicht als Mitschnitt markiert → keine automatische Auswertung.
      expect(knowledgeJobRows(noteId)).toHaveLength(0);
    } finally {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // Windows kann Dateien kurz halten.
      }
    }
  });

  it("transkribiert auch lokale Sidecar-Aufnahmen blockweise", async () => {
    saveAudioSettings(ownerId, {
      backend: "local",
      localEndpoint: "http://127.0.0.1:9000/v1",
      localModel: "whisper-small",
    });
    const noteId = createAudioNoteRow(ownerId, false, "Lokaler langer Mitschnitt");
    const seeded = seedRecordingDirect(ownerId, noteId, 50 * 60_000, "AUDIO-LONG-LOCAL");
    const workDir = mkdtempSync(path.join(os.tmpdir(), "tm-mitschnitt-local-"));
    const localCalls: Array<{ filePath: string; mimeType: string; endpoint: string; model: string }> = [];
    let saiaCalled = false;

    try {
      configureAudioQueueForTests({
        maxAttempts: 2,
        preprocess: async () => ({
          asrPath: path.join(workDir, "asr.flac"),
          asrMimeType: "audio/flac",
          trimIntervals: [
            { originalStartMs: 0, originalEndMs: 3_000_000, trimmedStartMs: 0, trimmedEndMs: 3_000_000 },
          ],
          originalDurationMs: 3_000_000,
          trimmed: false,
          cleanup: async () => {},
        }),
        split: async () => {
          const chunks = [0, 1_200_000].map((offsetMs, index) => {
            const chunkPath = path.join(workDir, `chunk_${String(index).padStart(3, "0")}.flac`);
            writeFileSync(chunkPath, Buffer.from(`FLAC-LOCAL-${index}`));
            return { index, path: chunkPath, offsetMs, durationMs: index === 0 ? 1_200_000 : 1_800_000 };
          });
          return { chunks, cleanup: async () => {} };
        },
        saia: async () => {
          saiaCalled = true;
          throw new Error("SAIA darf bei local nicht laufen");
        },
        local: async (options): Promise<AsrResult> => {
          localCalls.push({
            filePath: options.filePath,
            mimeType: options.mimeType,
            endpoint: options.endpoint,
            model: options.model,
          });
          const index = Number(/chunk_(\d+)/.exec(path.basename(options.filePath))?.[1] ?? -1);
          return {
            segments: [
              {
                startMs: 500,
                endMs: 1000,
                text: `Lokal ${index}`,
                speaker: index === 0 ? "SPEAKER_00" : "SPEAKER_01",
              },
            ],
            text: `Lokal ${index}`,
            language: "de",
            model: "whisper-small",
            providerRequestId: null,
            backend: "local",
            durationSec: 1000,
          };
        },
      });

      const outcome = await runAudioQueueOnce();
      expect(outcome.outcome).toBe("done");
      expect(saiaCalled).toBe(false);
      expect(localCalls).toHaveLength(2);
      expect(localCalls.map((call) => path.basename(call.filePath))).toEqual(["chunk_000.flac", "chunk_001.flac"]);
      expect(
        localCalls.every(
          (call) =>
            call.mimeType === "audio/flac" &&
            call.endpoint === "http://127.0.0.1:9000/v1" &&
            call.model === "whisper-small"
        )
      ).toBe(true);

      const after = getDb().select().from(recordings).where(eq(recordings.id, seeded.recordingId)).get()!;
      expect(after.backendModel).toBe("whisper-small");
      const segments = getDb()
        .select()
        .from(transcriptSegments)
        .where(eq(transcriptSegments.recordingId, seeded.recordingId))
        .all()
        .sort((a, b) => a.idx - b.idx);
      expect(
        segments.map((segment) => ({
          startMs: segment.startMs,
          endMs: segment.endMs,
          text: segment.text,
          speaker: segment.speaker,
        }))
      ).toEqual([
        { startMs: 500, endMs: 1000, text: "Lokal 0", speaker: "SPEAKER_00" },
        { startMs: 1_200_500, endMs: 1_201_000, text: "Lokal 1", speaker: "SPEAKER_01" },
      ]);
    } finally {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // Windows kann Dateien kurz halten.
      }
    }
  });

  it("teilt eine echte ffmpeg-Audiodatei in FLAC-Blöcke und räumt sie auf", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tm-split-real-"));
    const input = path.join(dir, "input.wav");
    let ffmpegAvailable = true;
    try {
      execFileSync(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=16000:duration=5",
          "-ac",
          "1",
          "-ar",
          "16000",
          "-c:a",
          "pcm_s16le",
          input,
        ],
        { stdio: "ignore" }
      );
    } catch {
      ffmpegAvailable = false;
    }
    if (!ffmpegAvailable) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      return;
    }

    let result: SplitAudioResult | null = null;
    let chunkPaths: string[] = [];
    try {
      // Ohne durationMs: die Dauer wird per ffmpeg ermittelt.
      result = await splitAudioIntoChunks(input, { chunkLengthMs: 2000 });
      expect(
        result.chunks.map((chunk) => ({
          index: chunk.index,
          offsetMs: chunk.offsetMs,
          durationMs: chunk.durationMs,
        }))
      ).toEqual([
        { index: 0, offsetMs: 0, durationMs: 2000 },
        { index: 1, offsetMs: 2000, durationMs: 2000 },
        { index: 2, offsetMs: 4000, durationMs: 1000 },
      ]);
      chunkPaths = result.chunks.map((chunk) => chunk.path);
      for (const chunk of result.chunks) {
        expect(chunk.path.endsWith(".flac")).toBe(true);
        expect(existsSync(chunk.path)).toBe(true);
        expect(readFileSync(chunk.path).byteLength).toBeGreaterThan(0);
      }

      const intervals = [
        { originalStartMs: 1000, originalEndMs: 3000, trimmedStartMs: 0, trimmedEndMs: 2000 },
        { originalStartMs: 5000, originalEndMs: 6000, trimmedStartMs: 2000, trimmedEndMs: 3000 },
      ];
      expect(trimmedDurationMs(intervals)).toBe(3000);
      // Block 2 beginnt bei 2000 ms der gekürzten Datei; +500 ms → 5500 ms im Original.
      expect(mapTrimmedToOriginalMs(result.chunks[1].offsetMs + 500, intervals)).toBe(5500);
    } finally {
      if (result) await result.cleanup();
    }
    for (const chunkPath of chunkPaths) {
      expect(existsSync(chunkPath)).toBe(false);
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
});

describe("Audio-Limits", () => {
  it("erlaubt Aufnahmen bis 4 Stunden und 512 MiB und weist längere ab", async () => {
    expect(MAX_AUDIO_BYTES).toBe(512 * 1024 * 1024);
    expect(MAX_AUDIO_DURATION_MS).toBe(4 * 60 * 60 * 1000);

    const note = (await createNoteViaApi(ownerToken, { kind: "audio", title: "Grenze" })).json();
    const first = (await createRecordingViaApi(ownerToken, note.id)).json();
    await uploadChunkViaApi(ownerToken, first.id, Buffer.from("chunk-a"));
    const atLimit = await completeViaApi(ownerToken, first.id, MAX_AUDIO_DURATION_MS);
    expect(atLimit.statusCode).toBe(200);

    const second = (await createRecordingViaApi(ownerToken, note.id)).json();
    await uploadChunkViaApi(ownerToken, second.id, Buffer.from("chunk-b"));
    const tooLong = await completeViaApi(ownerToken, second.id, MAX_AUDIO_DURATION_MS + 1);
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json().error.code).toBe("VALIDATION_ERROR");

    // Auch der Service selbst setzt das 4-Stunden-Limit durch.
    expect(() => completeRecording(ownerId, second.id, MAX_AUDIO_DURATION_MS + 1)).toThrow(/4 Stunden/);
  });
});

describe("Löschen von Notizen", () => {
  it("löscht Notiz, Rohtranskript, Revisionen, kanonische Fassung und Wissensjobs", async () => {
    const note = (
      await createNoteViaApi(ownerToken, { kind: "audio", title: "Zu löschen", isMitschnitt: true })
    ).json();
    const seeded = seedRecordingDirect(ownerId, note.id, 4000, "AUDIO-DELETE-ME");
    const cleanups = { count: 0 };
    configureAudioQueueForTests({
      maxAttempts: 2,
      preprocess: makeShortPreprocess(cleanups),
      acquire: async () => {},
      saia: async () => ({
        segments: [{ startMs: 0, endMs: 900, text: "Bleibt nicht.", speaker: "SPEAKER_00" }],
        text: "Bleibt nicht.",
        language: "de",
        model: "whisper-large-v3",
        providerRequestId: "req-del",
        backend: "saia",
        durationSec: 1,
      }),
      local: async () => {
        throw new Error("unexpected");
      },
    });
    expect((await runAudioQueueOnce()).outcome).toBe("done");

    // Wissensjob manuell anlegen (Auto-Auswertung ist aus).
    getDb()
      .insert(knowledgeJobs)
      .values({
        id: uuid(),
        userId: ownerId,
        kind: "distillate",
        targetKey: `note:${note.id}`,
        status: "pending",
        attempts: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .run();

    const recordingBefore = getDb().select().from(recordings).where(eq(recordings.id, seeded.recordingId)).get()!;
    const transcriptRawPath = recordingBefore.transcriptRawPath!;
    const revisionRows = getDb()
      .select()
      .from(transcriptRevisions)
      .where(eq(transcriptRevisions.recordingId, seeded.recordingId))
      .all();
    expect(revisionRows).toHaveLength(1);
    const rawPaths = new Set([transcriptRawPath, ...revisionRows.map((revision) => revision.rawPath)]);
    for (const rawPath of rawPaths) {
      expect(existsSync(path.join(userVaultDir(ownerId), ...rawPath.split("/")))).toBe(true);
    }
    expect(readManifest(ownerId).some((entry) => rawPaths.has(entry.path))).toBe(true);
    expect(canonicalVersions(note.id)).toHaveLength(1);
    expect(knowledgeJobRows(note.id)).toHaveLength(1);

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/notes/${note.id}`,
      headers: auth(ownerToken),
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ ok: true });

    expect(getDb().select().from(notes).where(eq(notes.id, note.id)).get()).toBeUndefined();
    expect(getDb().select().from(recordings).where(eq(recordings.id, seeded.recordingId)).get()).toBeUndefined();
    expect(
      getDb()
        .select()
        .from(transcriptSegments)
        .where(eq(transcriptSegments.recordingId, seeded.recordingId))
        .all()
    ).toEqual([]);
    expect(getDb().select().from(transcriptionJobs).where(eq(transcriptionJobs.id, seeded.jobId)).get()).toBeUndefined();
    expect(
      getDb()
        .select()
        .from(transcriptRevisions)
        .where(eq(transcriptRevisions.recordingId, seeded.recordingId))
        .all()
    ).toEqual([]);
    expect(canonicalVersions(note.id)).toEqual([]);
    expect(knowledgeJobRows(note.id)).toEqual([]);

    for (const rawPath of rawPaths) {
      expect(existsSync(path.join(userVaultDir(ownerId), ...rawPath.split("/")))).toBe(false);
    }
    const manifestPaths = readManifest(ownerId).map((entry) => entry.path);
    for (const rawPath of rawPaths) {
      expect(manifestPaths).not.toContain(rawPath);
    }
    // Der Audio-Blob wurde ebenfalls freigegeben.
    expect(manifestPaths).not.toContain(seeded.rawPath);
  });

  it("löscht Textnotizen inklusive Wissensartefakten mit leerer Pfadliste", async () => {
    const note = (await createNoteViaApi(ownerToken, { kind: "text", body: "Normale Notiz" })).json();
    getDb()
      .insert(knowledgeJobs)
      .values({
        id: uuid(),
        userId: ownerId,
        kind: "distillate",
        targetKey: `note:${note.id}`,
        status: "pending",
        attempts: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .run();
    expect(knowledgeJobRows(note.id)).toHaveLength(1);

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/notes/${note.id}`,
      headers: auth(ownerToken),
    });
    expect(deleted.statusCode).toBe(200);
    expect(getDb().select().from(notes).where(eq(notes.id, note.id)).get()).toBeUndefined();
    expect(knowledgeJobRows(note.id)).toEqual([]);
  });
});
