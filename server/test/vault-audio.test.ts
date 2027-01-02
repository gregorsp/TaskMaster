import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { createHash, randomBytes, scrypt } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { v7 as uuid } from "uuid";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { getDb, getRawDb, initDb } from "../src/db/client.js";
import {
  journalEntries,
  journalQuestions,
  meditationSessions,
  notes,
  recordings,
  transcriptSegments,
  users,
  vaultAudioBlobs,
} from "../src/db/schema.js";
import { config } from "../src/config.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { audioFilePath } from "../src/modules/recordings/audio.storage.js";
import { appendChunk, createRecording } from "../src/modules/recordings/recordings.service.js";
import { configureVaultRootForTests, userVaultDir } from "../src/modules/vault/vault.paths.js";
import { readManifest, verifyVaultIntegrity } from "../src/modules/vault/vault.store.js";
import { configureVaultMigrationForTests } from "../src/modules/vault/vault.migration.js";
import { extensionForAudioMimeType } from "../src/modules/vault/vault.audio.js";

const PASSWORD = "audiopass12345";

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let otherId: string;
let ownerToken: string;
let otherToken: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)));
  });
}

function headers(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function seedUser(username: string): Promise<string> {
  const id = uuid();
  const salt = randomBytes(16).toString("hex");
  getDb()
    .insert(users)
    .values({
      id,
      username,
      email: `${username}@vaultaudio.test`,
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: username,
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

async function waitForRun(token: string, timeoutMs = 15_000) {
  const started = Date.now();
  for (;;) {
    const res = await app.inject({ method: "GET", url: "/api/vault/migration/status", headers: headers(token) });
    const status = res.json();
    if (!status.running) return status;
    if (Date.now() - started > timeoutMs) throw new Error("Migration run timeout");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** Legt eine Alt-Aufnahme (Staging-Datei in AUDIO_DIR, Status ready, ohne Vault) an. */
function seedLegacyRecording(
  userId: string,
  ownerType: "note" | "journal_entry" | "journal_answer" | "meditation_session",
  ownerId: string,
  bytes: Buffer,
  options?: { mimeType?: string; segments?: Array<{ startMs: number; endMs: number; text: string }> }
): string {
  const recording = createRecording(userId, ownerType, ownerId, {
    mimeType: options?.mimeType ?? "audio/ogg;codecs=opus",
    startedAt: new Date("2026-04-01T09:00:00.000Z"),
  });
  appendChunk(userId, recording.id, 0, bytes);
  getDb()
    .update(recordings)
    .set({ status: "ready", durationMs: 5_000 })
    .where(eq(recordings.id, recording.id))
    .run();
  if (options?.segments?.length) {
    getDb()
      .insert(transcriptSegments)
      .values(
        options.segments.map((segment, index) => ({
          id: uuid(),
          recordingId: recording.id,
          idx: index,
          startMs: segment.startMs,
          endMs: segment.endMs,
          text: segment.text,
        }))
      )
      .run();
  }
  return recording.id;
}

/** Kompletter HTTP-Upload einer Aufnahme für eine Audio-Notiz. */
async function uploadViaHttp(token: string, bytes: Buffer, mimeType = "audio/webm;codecs=opus") {
  const noteRes = await app.inject({
    method: "POST",
    url: "/api/notes",
    headers: headers(token),
    payload: { kind: "audio", title: "Aufnahme" },
  });
  expect(noteRes.statusCode).toBe(201);
  const noteId = noteRes.json().id as string;

  const recRes = await app.inject({
    method: "POST",
    url: "/api/recordings",
    headers: headers(token),
    payload: { ownerType: "note", ownerId: noteId, mimeType, startedAt: "2026-04-02T10:00:00.000Z" },
  });
  expect(recRes.statusCode).toBe(201);
  const recordingId = recRes.json().id as string;

  const chunk = await app.inject({
    method: "PUT",
    url: `/api/recordings/${recordingId}/chunks?seq=0`,
    headers: { ...headers(token), "content-type": "application/octet-stream" },
    payload: bytes,
  });
  expect(chunk.statusCode).toBe(201);

  const complete = await app.inject({
    method: "POST",
    url: `/api/recordings/${recordingId}/complete`,
    headers: headers(token),
    payload: { durationMs: 2345 },
  });
  expect(complete.statusCode).toBe(200);
  return { noteId, recordingId, complete: complete.json() };
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-vault-audio-"));
  configureVaultRootForTests(vaultRoot);
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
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
  resetLoginThrottle();
  configureVaultMigrationForTests(null);
  ownerId = await seedUser("audio_owner");
  otherId = await seedUser("audio_other");
  ownerToken = await login("audio_owner@vaultaudio.test");
  otherToken = await login("audio_other@vaultaudio.test");
});

describe("Vault-Audioablage", () => {
  it("legt Aufnahmen beim Abschluss write-once im Vault ab, spielt sie ab und dedupliziert innerhalb des Nutzers", async () => {
    const bytes = Buffer.from("WEBM-AUDIO-PAYLOAD-0001");
    const first = await uploadViaHttp(ownerToken, bytes);
    expect(first.complete.rawPath).toMatch(/^raw\/audio\/\d{4}\/\d{4}-\d{2}-\d{2}_\d{6}_[0-9a-f-]+\.webm$/);
    expect(first.complete.deduplicated).toBe(false);
    expect(first.complete.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));

    const row = getDb().select().from(recordings).where(eq(recordings.id, first.recordingId)).get()!;
    expect(row.rawPath).toBe(first.complete.rawPath);
    expect(row.sha256).toBe(first.complete.sha256);
    expect(row.backend).toBe("parakeet");
    expect(row).not.toHaveProperty("privacy");
    expect(row.status).toBe("ready");

    const rawFile = path.join(userVaultDir(ownerId), ...first.complete.rawPath.split("/"));
    expect(existsSync(rawFile)).toBe(true);
    expect(readFileSync(rawFile)).toEqual(bytes);
    expect(existsSync(audioFilePath(row.filename))).toBe(false);

    const manifest = readManifest(ownerId);
    expect(manifest).toHaveLength(1);
    expect(manifest[0]).toMatchObject({
      path: first.complete.rawPath,
      sha256: first.complete.sha256,
      kind: "audio",
      sourceId: first.recordingId,
    });

    // Abspiel-URL liefert die Bytes aus dem Vault (signiertes Token, Range-fähig).
    const tokenRes = await app.inject({
      method: "POST",
      url: `/api/recordings/${first.recordingId}/playback-token`,
      headers: headers(ownerToken),
    });
    expect(tokenRes.statusCode).toBe(200);
    const audioRes = await app.inject({ method: "GET", url: tokenRes.json().url });
    expect(audioRes.statusCode).toBe(200);
    expect(audioRes.rawPayload).toEqual(bytes);
    expect(audioRes.headers["content-type"]).toContain("audio/webm");
    expect(audioRes.headers["cache-control"]).toBe("no-store");

    // Zweite Aufnahme mit identischem Inhalt → dieselbe Rohdatei, Refcount 2.
    const second = await uploadViaHttp(ownerToken, bytes);
    expect(second.complete.rawPath).toBe(first.complete.rawPath);
    expect(second.complete.deduplicated).toBe(true);
    expect(readManifest(ownerId)).toHaveLength(1);
    const blob = getDb()
      .select()
      .from(vaultAudioBlobs)
      .where(eq(vaultAudioBlobs.userId, ownerId))
      .get()!;
    expect(blob.refCount).toBe(2);

    // Löschen der ersten Notiz entfernt nur die Referenz.
    const del1 = await app.inject({ method: "DELETE", url: `/api/notes/${first.noteId}`, headers: headers(ownerToken) });
    expect(del1.statusCode).toBe(200);
    expect(existsSync(rawFile)).toBe(true);
    expect(
      getDb().select().from(vaultAudioBlobs).where(eq(vaultAudioBlobs.userId, ownerId)).get()?.refCount
    ).toBe(1);

    // Die verbleibende Aufnahme bleibt abspielbar.
    const token2 = await app.inject({
      method: "POST",
      url: `/api/recordings/${second.recordingId}/playback-token`,
      headers: headers(ownerToken),
    });
    const audio2 = await app.inject({ method: "GET", url: token2.json().url });
    expect(audio2.statusCode).toBe(200);
    expect(audio2.rawPayload).toEqual(bytes);

    // Letzte Referenz löschen → GC entfernt Rohdatei und Manifest-Eintrag.
    const del2 = await app.inject({ method: "DELETE", url: `/api/notes/${second.noteId}`, headers: headers(ownerToken) });
    expect(del2.statusCode).toBe(200);
    expect(existsSync(rawFile)).toBe(false);
    expect(getDb().select().from(vaultAudioBlobs).where(eq(vaultAudioBlobs.userId, ownerId)).all()).toEqual([]);
    expect(readManifest(ownerId)).toEqual([]);
    expect(verifyVaultIntegrity(ownerId).ok).toBe(true);
  });

  it("dedupliziert nur innerhalb eines Nutzers, nie über Nutzergrenzen hinweg", async () => {
    const bytes = Buffer.from("GLEICHE-BYTES-BEIDE-NUTZER");
    const a = await uploadViaHttp(ownerToken, bytes);
    const b = await uploadViaHttp(otherToken, bytes);
    expect(a.complete.rawPath).not.toBe(b.complete.rawPath);
    expect(a.complete.rawPath).toMatch(/^raw\/audio\//);
    expect(b.complete.rawPath).toMatch(/^raw\/audio\//);
    expect(existsSync(path.join(userVaultDir(ownerId), ...a.complete.rawPath.split("/")))).toBe(true);
    expect(existsSync(path.join(userVaultDir(otherId), ...b.complete.rawPath.split("/")))).toBe(true);

    // Löschen beim Eigentümer lässt die Datei des anderen Nutzers unberührt.
    await app.inject({ method: "DELETE", url: `/api/notes/${a.noteId}`, headers: headers(ownerToken) });
    const otherFile = path.join(userVaultDir(otherId), ...b.complete.rawPath.split("/"));
    expect(existsSync(otherFile)).toBe(true);
    const token = await app.inject({
      method: "POST",
      url: `/api/recordings/${b.recordingId}/playback-token`,
      headers: headers(otherToken),
    });
    expect((await app.inject({ method: "GET", url: token.json().url })).rawPayload).toEqual(bytes);
  });

  it("ordnet alle unterstützten Audio-MIME-Typen der passenden Dateiendung zu", () => {
    expect(extensionForAudioMimeType("audio/webm;codecs=opus")).toBe("webm");
    expect(extensionForAudioMimeType("audio/ogg;codecs=opus")).toBe("ogg");
    expect(extensionForAudioMimeType("audio/mp4;codecs=mp4a.40.2")).toBe("m4a");
    expect(extensionForAudioMimeType("audio/mpeg")).toBe("mp3");
    expect(extensionForAudioMimeType("audio/wav")).toBe("wav");
    expect(extensionForAudioMimeType("audio/x-flac")).toBe("flac");
    expect(() => extensionForAudioMimeType("video/x-msvideo")).toThrow(/Audioformat/);
  });
});

describe("Migration von Alt-Audio und Transkripten", () => {
  it("überführt Originale und Transkripte in den Vault, blendet Alt-Einträge aus und hält sie nach Cleanup abspielbar", async () => {
    const db = getDb();
    // Audio-Notiz mit Aufnahme + Transkript.
    const audioNoteId = uuid();
    db.insert(notes).values({
      id: audioNoteId,
      userId: ownerId,
      kind: "audio",
      title: "Alte Sprachnotiz",
      body: null,
      createdAt: new Date("2026-04-01T09:00:00.000Z"),
      updatedAt: new Date("2026-04-01T09:00:00.000Z"),
    }).run();
    const noteBytes = Buffer.from("LEGACY-NOTE-AUDIO-BYTES");
    const noteRecordingId = seedLegacyRecording(ownerId, "note", audioNoteId, noteBytes, {
      segments: [
        { startMs: 0, endMs: 1500, text: "Alte Notiz mit Zitronenfalter." },
        { startMs: 1500, endMs: 3000, text: "Zweiter Satz." },
      ],
    });

    // Tagebucheintrag mit Aufnahme + Transkript.
    const entryId = uuid();
    db.insert(journalEntries).values({
      id: entryId,
      userId: ownerId,
      entryDate: "2026-04-02",
      text: "Tagebucheintrag mit Aufnahme.",
      createdAt: new Date("2026-04-02T08:00:00.000Z"),
      updatedAt: new Date("2026-04-02T08:00:00.000Z"),
    }).run();
    const entryBytes = Buffer.from("LEGACY-JOURNAL-AUDIO-BYTES");
    const entryRecordingId = seedLegacyRecording(ownerId, "journal_entry", entryId, entryBytes, {
      segments: [{ startMs: 0, endMs: 2000, text: "Tagebuch-Transkript mit Mirabelle." }],
    });

    // Meditation mit Aufnahme + Kommentar.
    const sessionId = uuid();
    db.insert(meditationSessions).values({
      id: sessionId,
      userId: ownerId,
      startedAt: new Date("2026-04-03T07:00:00.000Z"),
      endedAt: new Date("2026-04-03T07:10:00.000Z"),
      plannedDurationSec: 600,
      actualDurationSec: 580,
      note: "Ruhige Sitzung.",
      concentration: 4,
      createdAt: new Date("2026-04-03T07:00:00.000Z"),
    }).run();
    const sessionBytes = Buffer.from("LEGACY-MEDITATION-AUDIO-BYTES");
    const sessionRecordingId = seedLegacyRecording(ownerId, "meditation_session", sessionId, sessionBytes, {
      segments: [{ startMs: 0, endMs: 1000, text: "Meditations-Transkript mit Wacholder." }],
    });

    // Reine Textnotiz.
    const textNoteId = uuid();
    db.insert(notes).values({
      id: textNoteId,
      userId: ownerId,
      kind: "text",
      title: "Nur Text",
      body: "Text ohne Aufnahme.",
      createdAt: new Date("2026-04-04T09:00:00.000Z"),
      updatedAt: new Date("2026-04-04T09:00:00.000Z"),
    }).run();

    const before = (await app.inject({ method: "GET", url: "/api/vault/migration/status", headers: headers(ownerToken) })).json();
    expect(before.recordings).toMatchObject({ total: 3, migrated: 0, remaining: 3, deferred: false });
    expect(before.totals).toMatchObject({ total: 4, inVault: 0, remaining: 4, deferred: 3 });

    const start = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(start.statusCode).toBe(202);
    const done = await waitForRun(ownerToken);
    expect(done.run.status).toBe("done");
    expect(done.run.audioMigrated).toBe(3);
    expect(done.run.audioFailed).toBe(0);
    expect(done.run).toMatchObject({ total: 4, processed: 4, migrated: 4, failed: 0 });
    expect(done.totals).toMatchObject({ total: 4, inVault: 4, remaining: 0, errors: 0, deferred: 0 });
    expect(done.recordings).toMatchObject({ total: 3, migrated: 3, remaining: 0, deferred: false });

    // Aufnahmen liegen im Vault, Altdateien sind entfernt, Rohdateien sind unverändert.
    const rows = db.select().from(recordings).where(eq(recordings.userId, ownerId)).all();
    for (const row of rows) {
      expect(row.rawPath).toMatch(/^raw\/audio\//);
      expect(row.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(existsSync(audioFilePath(row.filename))).toBe(false);
      expect(existsSync(path.join(userVaultDir(ownerId), ...row.rawPath!.split("/")))).toBe(true);
      expect(row.transcriptRawPath).toBeTruthy();
      expect(existsSync(path.join(userVaultDir(ownerId), ...row.transcriptRawPath!.split("/")))).toBe(true);
    }
    const noteRow = rows.find((row) => row.id === noteRecordingId)!;
    expect(readFileSync(path.join(userVaultDir(ownerId), ...noteRow.rawPath!.split("/")))).toEqual(noteBytes);
    const transcriptText = readFileSync(
      path.join(userVaultDir(ownerId), ...noteRow.transcriptRawPath!.split("/")),
      "utf8"
    );
    expect(transcriptText).toContain("Alte Notiz mit Zitronenfalter.");
    expect(transcriptText).toContain("Zweiter Satz.");

    // Eltern-Einträge enthalten die Aufnahme-Referenzen im Frontmatter.
    const audioNoteDetail = await app.inject({
      method: "GET",
      url: `/api/vault/entries/note/${audioNoteId}`,
      headers: headers(ownerToken),
    });
    expect(audioNoteDetail.statusCode).toBe(200);
    expect(audioNoteDetail.json().frontmatter.recordings).toEqual([noteRecordingId]);
    expect(audioNoteDetail.json().frontmatter.note_kind).toBe("audio");

    // Suchindex enthält die Rohtranskripte (FTS).
    const search = await app.inject({
      method: "GET",
      url: `/api/vault/search?q=${encodeURIComponent("Mirabelle")}`,
      headers: headers(ownerToken),
    });
    expect(search.json().results.some((result: { kind: string; path: string }) => result.kind === "transcript" && result.path.includes("raw/transcripts/"))).toBe(true);

    // Migrierte Notizen bleiben als schreibgeschütztes Vault-Archiv sichtbar;
    // die Audio-Notiz behält ihre Aufnahme, die Meditation ihre Archiv-Sitzung.
    const archivedNotes = (
      await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) })
    ).json().items as Array<Record<string, unknown>>;
    expect(archivedNotes).toHaveLength(2);
    expect(archivedNotes.find((note) => note.id === audioNoteId)).toMatchObject({
      archived: true,
      kind: "audio",
      title: "Alte Sprachnotiz",
      recordingCount: 1,
      transcriptState: "pending",
    });
    expect(archivedNotes.find((note) => note.id === textNoteId)).toMatchObject({
      archived: true,
      kind: "text",
      title: "Nur Text",
      body: "Text ohne Aufnahme.",
      recordingCount: 0,
    });
    const archivedNoteDetail = await app.inject({
      method: "GET",
      url: `/api/notes/${audioNoteId}`,
      headers: headers(ownerToken),
    });
    expect(archivedNoteDetail.statusCode).toBe(200);
    expect(archivedNoteDetail.json()).toMatchObject({ archived: true, id: audioNoteId });
    expect(
      archivedNoteDetail.json().recordings.map((recording: { id: string }) => recording.id)
    ).toEqual([noteRecordingId]);
    const day = await app.inject({ method: "GET", url: "/api/journal/day?date=2026-04-02", headers: headers(ownerToken) });
    expect(day.json().entries).toEqual([]);
    const sourcedSessions = (
      await app.inject({ method: "GET", url: "/api/meditation/sessions", headers: headers(ownerToken) })
    ).json().sessions;
    expect(sourcedSessions).toHaveLength(1);
    expect(sourcedSessions[0]).toMatchObject({
      id: sessionId,
      archived: true,
      note: "Ruhige Sitzung.",
      actualDurationSec: 580,
      concentration: 4,
    });
    expect(sourcedSessions[0].recordings.map((recording: { id: string }) => recording.id)).toEqual([sessionRecordingId]);

    // Cleanup löscht die Alt-Inhalte, aber nicht die Vault-Audio-Metadaten.
    const cleanup = await app.inject({ method: "POST", url: "/api/vault/migration/cleanup", headers: headers(ownerToken) });
    expect(cleanup.statusCode).toBe(200);
    expect(cleanup.json()).toMatchObject({
      deleted: { notes: 2, journalEntries: 1, meditationSessions: 1 },
      skippedWithRecordings: 0,
      cleaned: 4,
    });
    expect(getRawDb().exec("SELECT COUNT(*) FROM recordings WHERE user_id = ?", [ownerId])[0].values[0][0]).toBe(3);
    expect(getRawDb().exec("SELECT COUNT(*) FROM transcript_segments")[0].values[0][0]).toBe(4);
    expect(getRawDb().exec("SELECT COUNT(*) FROM notes WHERE user_id = ?", [ownerId])[0].values[0][0]).toBe(0);

    // Die Archiv-Sitzung und ihre Aufnahme bleiben nach dem Cleanup sichtbar.
    const archivedAfterCleanup = (
      await app.inject({ method: "GET", url: "/api/meditation/sessions", headers: headers(ownerToken) })
    ).json().sessions;
    expect(archivedAfterCleanup).toHaveLength(1);
    expect(archivedAfterCleanup[0]).toMatchObject({ id: sessionId, archived: true, note: "Ruhige Sitzung." });
    expect(archivedAfterCleanup[0].recordings.map((recording: { id: string }) => recording.id)).toEqual([sessionRecordingId]);
    // Auch die Notizen bleiben nach dem Cleanup aus dem Vault-Archiv lesbar.
    const archivedNotesAfterCleanup = (
      await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) })
    ).json().items as Array<Record<string, unknown>>;
    expect(archivedNotesAfterCleanup.map((note) => note.id).sort()).toEqual([audioNoteId, textNoteId].sort());
    expect(archivedNotesAfterCleanup.every((note) => note.archived === true)).toBe(true);
    expect((await app.inject({ method: "GET", url: `/api/notes/${audioNoteId}`, headers: headers(ownerToken) })).statusCode).toBe(200);

    // Nach dem Cleanup bleiben die Aufnahmen über die Vault-Dateien abspielbar.
    for (const [recordingId, bytes] of [
      [noteRecordingId, noteBytes],
      [entryRecordingId, entryBytes],
      [sessionRecordingId, sessionBytes],
    ] as const) {
      const tokenRes = await app.inject({
        method: "POST",
        url: `/api/recordings/${recordingId}/playback-token`,
        headers: headers(ownerToken),
      });
      expect(tokenRes.statusCode).toBe(200);
      const audio = await app.inject({ method: "GET", url: tokenRes.json().url });
      expect(audio.statusCode).toBe(200);
      expect(audio.rawPayload).toEqual(bytes);
    }
    // Vault-Einträge und Rohtranskripte bleiben bestehen.
    const entries = await app.inject({ method: "GET", url: "/api/vault/entries", headers: headers(ownerToken) });
    expect(entries.json().items.filter((item: { kind: string }) => item.kind === "transcript")).toHaveLength(3);
    const verify = await app.inject({ method: "POST", url: "/api/vault/verify", headers: headers(ownerToken) });
    expect(verify.json().ok).toBe(true);
    expect(verify.json().checked).toBeGreaterThanOrEqual(7);
  });

  it("meldet fehlende Alt-Audiodateien und lässt den Eintrag bis zur Behebung sichtbar", async () => {
    const noteId = uuid();
    getDb().insert(notes).values({
      id: noteId,
      userId: ownerId,
      kind: "audio",
      title: "Aufnahme ohne Datei",
      createdAt: new Date("2026-04-05T09:00:00.000Z"),
      updatedAt: new Date("2026-04-05T09:00:00.000Z"),
    }).run();
    const recordingId = seedLegacyRecording(ownerId, "note", noteId, Buffer.from("WIRD-GELÖSCHT"));
    const row = getDb().select().from(recordings).where(eq(recordings.id, recordingId)).get()!;
    unlinkSync(audioFilePath(row.filename));

    const start = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(start.statusCode).toBe(202);
    const after = await waitForRun(ownerToken);
    expect(after.run.status).toBe("done");
    expect(after.run.audioMigrated).toBe(0);
    expect(after.run.audioFailed).toBe(1);
    expect(after.run).toMatchObject({ total: 0, failed: 0 });
    expect(after.recordings).toMatchObject({ total: 1, migrated: 0, remaining: 1, deferred: false });
    expect(after.totals).toMatchObject({ total: 1, inVault: 0, remaining: 1, deferred: 1 });

    // Eintrag bleibt in der Altansicht sichtbar; Cleanup löscht ihn nicht.
    const visible = await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) });
    expect(visible.json().items.map((item: { id: string }) => item.id)).toEqual([noteId]);
    const cleanup = await app.inject({ method: "POST", url: "/api/vault/migration/cleanup", headers: headers(ownerToken) });
    expect(cleanup.json()).toMatchObject({ cleaned: 0, skippedWithRecordings: 0 });

    // Nach Wiederherstellung der Datei gelingt der nächste Lauf.
    writeFileSync(audioFilePath(row.filename), Buffer.from("WIEDERHERGESTELLT"));
    const retry = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(retry.statusCode).toBe(202);
    const recovered = await waitForRun(ownerToken);
    expect(recovered.run).toMatchObject({ audioMigrated: 1, audioFailed: 0, total: 1, migrated: 1, failed: 0 });
    expect(recovered.totals).toMatchObject({ inVault: 1, remaining: 0, deferred: 0 });
    expect(recovered.recordings).toMatchObject({ migrated: 1, remaining: 0 });
    const archivedAfterRecovery = (
      await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) })
    ).json().items as Array<{ id: string; archived: boolean }>;
    expect(archivedAfterRecovery).toHaveLength(1);
    expect(archivedAfterRecovery[0]).toMatchObject({ id: noteId, archived: true });
  });

  it("lässt Aufnahmen ohne Altdatei (direkt im Vault entstanden) bei der Migration unberührt", async () => {
    // Eine neue Aufnahme liegt bereits im Vault; ein späterer Migrationslauf darf
    // sie nicht erneut verarbeiten oder ihren Refcount verändern.
    const bytes = Buffer.from("SCHON-IM-VAULT");
    const created = await uploadViaHttp(ownerToken, bytes);
    const before = getDb().select().from(vaultAudioBlobs).where(eq(vaultAudioBlobs.userId, ownerId)).get()!;
    expect(before.refCount).toBe(1);

    const start = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(start.statusCode).toBe(202);
    await waitForRun(ownerToken);

    const after = getDb().select().from(vaultAudioBlobs).where(eq(vaultAudioBlobs.userId, ownerId)).get()!;
    expect(after.refCount).toBe(1);
    expect(after.rawPath).toBe(created.complete.rawPath);
    expect(getDb().select().from(recordings).where(eq(recordings.id, created.recordingId)).get()?.rawPath).toBe(
      created.complete.rawPath
    );
  });
});
