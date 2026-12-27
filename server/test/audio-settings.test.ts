import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomBytes, scrypt } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { v7 as uuid } from "uuid";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { getDb, getRawDb, initDb } from "../src/db/client.js";
import { users } from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureVaultRootForTests } from "../src/modules/vault/vault.paths.js";
import { configureVaultMigrationForTests } from "../src/modules/vault/vault.migration.js";
import {
  appendChunk,
  completeRecording,
  createRecording as createRecordingRow,
} from "../src/modules/recordings/recordings.service.js";
import { rawTranscriptPath } from "../src/modules/vault/vault.paths.js";
import { serializeVaultMarkdown } from "../src/modules/vault/vault.markdown.js";
import { writeRaw } from "../src/modules/vault/vault.store.js";
import { recordings } from "../src/db/schema.js";
import { eq } from "drizzle-orm";

const PASSWORD = "audiosettings123";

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
      email: `${username}@audiosettings.test`,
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

async function saveGwdgKey(token: string, key = "gwdg-audio-test-key-123456") {
  const res = await app.inject({
    method: "PUT",
    url: "/api/auth/me/ai-key",
    headers: headers(token),
    payload: { provider: "gwdg", key },
  });
  expect(res.statusCode).toBe(200);
}

async function createAudioNote(token: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/notes",
    headers: headers(token),
    payload: { kind: "audio", title: "Aufnahme" },
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function createRecording(token: string, noteId: string, payload: Record<string, unknown> = {}) {
  return app.inject({
    method: "POST",
    url: "/api/recordings",
    headers: headers(token),
    payload: {
      ownerType: "note",
      ownerId: noteId,
      mimeType: "audio/webm;codecs=opus",
      startedAt: "2026-05-01T10:00:00.000Z",
      ...payload,
    },
  });
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-audio-settings-"));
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
  ownerId = await seedUser("audio_settings_owner");
  otherId = await seedUser("audio_settings_other");
  ownerToken = await login("audio_settings_owner@audiosettings.test");
  otherToken = await login("audio_settings_other@audiosettings.test");
});

describe("Audio-Einstellungen pro Nutzer", () => {
  it("liefert Defaults, validiert den Sidecar-Endpunkt und speichert Backend/Prompt", async () => {
    const initial = await app.inject({ method: "GET", url: "/api/transcription/audio-settings", headers: headers(ownerToken) });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().hasGwdgKey).toBe(false);
    expect(initial.json().settings.backend).toBe("parakeet");
    expect(initial.json().availableBackends).toEqual([]);

    const saiaWithoutKey = await app.inject({
      method: "PUT",
      url: "/api/transcription/audio-settings",
      headers: headers(ownerToken),
      payload: { backend: "saia" },
    });
    expect(saiaWithoutKey.statusCode).toBe(400);
    expect(saiaWithoutKey.json().error.code).toBe("AI_KEY_MISSING");

    await saveGwdgKey(ownerToken);
    const afterKey = await app.inject({ method: "GET", url: "/api/transcription/audio-settings", headers: headers(ownerToken) });
    expect(afterKey.json().hasGwdgKey).toBe(true);
    expect(afterKey.json().settings.backend).toBe("saia");
    expect(afterKey.json().availableBackends).toEqual(["saia"]);

    const localWithoutEndpoint = await app.inject({
      method: "PUT",
      url: "/api/transcription/audio-settings",
      headers: headers(ownerToken),
      payload: { backend: "local" },
    });
    expect(localWithoutEndpoint.statusCode).toBe(400);
    expect(localWithoutEndpoint.json().error.code).toBe("AUDIO_LOCAL_ENDPOINT_REQUIRED");

    for (const badEndpoint of [
      "http://example.com/v1",
      "http://169.254.169.254/latest/meta-data",
      "ftp://127.0.0.1/v1",
      "http://user:pass@127.0.0.1:8000/v1",
      "http://127.0.0.1:8000/v1?x=1",
    ]) {
      const bad = await app.inject({
        method: "PUT",
        url: "/api/transcription/audio-settings",
        headers: headers(ownerToken),
        payload: { localEndpoint: badEndpoint },
      });
      expect(bad.statusCode, badEndpoint).toBe(400);
      expect(bad.json().error.code).toBe("AUDIO_LOCAL_ENDPOINT_INVALID");
    }

    const saved = await app.inject({
      method: "PUT",
      url: "/api/transcription/audio-settings",
      headers: headers(ownerToken),
      payload: {
        backend: "local",
        localEndpoint: "http://127.0.0.1:9000/v1/",
        localModel: "whisper-large-v3",
        prompt: "  TaskMaster, Academic Cloud, Notizbuch  ",
        diarize: false,
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().settings).toMatchObject({
      backend: "local",
      localEndpoint: "http://127.0.0.1:9000/v1",
      localModel: "whisper-large-v3",
      prompt: "TaskMaster, Academic Cloud, Notizbuch",
      diarize: false,
    });
    expect(saved.json().availableBackends).toEqual(["saia", "local"]);

    const parakeetDisabled = await app.inject({
      method: "PUT",
      url: "/api/transcription/audio-settings",
      headers: headers(ownerToken),
      payload: { backend: "parakeet" },
    });
    expect(parakeetDisabled.statusCode).toBe(400);
    expect(parakeetDisabled.json().error.code).toBe("AUDIO_PARAKEET_DISABLED");

    const enabled = await app.inject({
      method: "PUT",
      url: "/api/transcription/audio-settings",
      headers: headers(ownerToken),
      payload: { backend: "parakeet", parakeetEnabled: true },
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().settings.backend).toBe("parakeet");
    expect(enabled.json().availableBackends).toContain("parakeet");

    const resetBackend = await app.inject({
      method: "PUT",
      url: "/api/transcription/audio-settings",
      headers: headers(ownerToken),
      payload: { backend: "local", parakeetEnabled: false },
    });
    expect(resetBackend.statusCode).toBe(200);
    expect(resetBackend.json().settings.backend).toBe("local");

    const promptTooLong = await app.inject({
      method: "PUT",
      url: "/api/transcription/audio-settings",
      headers: headers(ownerToken),
      payload: { prompt: "x".repeat(501) },
    });
    expect(promptTooLong.statusCode).toBe(400);
  });

  it("leitet Backend/Privacy neuer Aufnahmen ab und setzt pro Aufnahme den Local-only-Deckel durch", async () => {
    // Ohne GWDG-Key: bestehender lokaler Parakeet-Weg.
    const noteNoKey = await createAudioNote(ownerToken);
    const noKey = await createRecording(ownerToken, noteNoKey);
    expect(noKey.statusCode).toBe(201);
    expect(noKey.json()).toMatchObject({ backend: "parakeet", privacy: "local_only" });

    // Mit GWDG-Key: SAIA als Default (Cloud).
    await saveGwdgKey(ownerToken);
    const noteSaia = await createAudioNote(ownerToken);
    const saia = await createRecording(ownerToken, noteSaia);
    expect(saia.statusCode).toBe(201);
    expect(saia.json()).toMatchObject({ backend: "saia", privacy: "cloud" });
    const saiaRecordingId = saia.json().id as string;

    const jobBefore = getRawDb().exec(
      "SELECT id, epoch, status FROM transcription_jobs WHERE recording_id = ?",
      [saiaRecordingId]
    )[0].values[0] as [string, number, string];
    expect(jobBefore[2]).toBe("pending");

    // „Nur lokal“ + SAIA wird abgelehnt.
    const localOnlySaia = await createRecording(ownerToken, noteSaia, { privacy: "local_only" });
    expect(localOnlySaia.statusCode).toBe(400);
    expect(localOnlySaia.json().error.code).toBe("AUDIO_LOCAL_ONLY");

    // Expliziter Parakeet-Wunsch ohne Aktivierung abgelehnt.
    const parakeetNotEnabled = await createRecording(ownerToken, noteSaia, { backend: "parakeet" });
    expect(parakeetNotEnabled.statusCode).toBe(400);
    expect(parakeetNotEnabled.json().error.code).toBe("AUDIO_PARAKEET_DISABLED");

    // Lokaler Sidecar + M4A (Parakeet inkompatibel) → local_only.
    await app.inject({
      method: "PUT",
      url: "/api/transcription/audio-settings",
      headers: headers(ownerToken),
      payload: { backend: "local", localEndpoint: "http://127.0.0.1:9000/v1" },
    });
    const noteLocal = await createAudioNote(ownerToken);
    const local = await createRecording(ownerToken, noteLocal, { mimeType: "audio/mp4;codecs=mp4a.40.2" });
    expect(local.statusCode).toBe(201);
    expect(local.json()).toMatchObject({ backend: "local", privacy: "local_only" });
    const localRecordingId = local.json().id as string;

    // Auf einer local_only-Aufnahme ist SAIA verboten; Cloud öffnen ist gesperrt.
    const upgrade = await app.inject({
      method: "PUT",
      url: `/api/recordings/${localRecordingId}/transcription-settings`,
      headers: headers(ownerToken),
      payload: { backend: "saia" },
    });
    expect(upgrade.statusCode).toBe(400);
    expect(upgrade.json().error.code).toBe("AUDIO_LOCAL_ONLY");
    const unlock = await app.inject({
      method: "PUT",
      url: `/api/recordings/${localRecordingId}/transcription-settings`,
      headers: headers(ownerToken),
      payload: { privacy: "cloud" },
    });
    expect(unlock.statusCode).toBe(409);
    expect(unlock.json().error.code).toBe("AUDIO_PRIVACY_LOCKED");

    // Cloud-Aufnahme auf lokalen Sidecar umstellen → Job wird zurückgesetzt, Revision erhöht.
    const switchBackend = await app.inject({
      method: "PUT",
      url: `/api/recordings/${saiaRecordingId}/transcription-settings`,
      headers: headers(ownerToken),
      payload: { backend: "local" },
    });
    expect(switchBackend.statusCode).toBe(200);
    expect(switchBackend.json()).toMatchObject({ id: saiaRecordingId, backend: "local", privacy: "cloud", jobReset: true });
    const jobAfter = getRawDb().exec(
      "SELECT status, epoch, attempts FROM transcription_jobs WHERE recording_id = ?",
      [saiaRecordingId]
    )[0].values[0] as [string, number, number];
    expect(jobAfter[0]).toBe("pending");
    expect(jobAfter[1]).toBe(jobBefore[1] + 1);
    expect(jobAfter[2]).toBe(0);

    // Cloud → local_only ist erlaubt, danach nicht mehr zurück.
    const lock = await app.inject({
      method: "PUT",
      url: `/api/recordings/${saiaRecordingId}/transcription-settings`,
      headers: headers(ownerToken),
      payload: { privacy: "local_only" },
    });
    expect(lock.statusCode).toBe(200);
    expect(lock.json().privacy).toBe("local_only");
    const unlockAfterLock = await app.inject({
      method: "PUT",
      url: `/api/recordings/${saiaRecordingId}/transcription-settings`,
      headers: headers(ownerToken),
      payload: { privacy: "cloud" },
    });
    expect(unlockAfterLock.statusCode).toBe(409);

    // Fremde Nutzer können die Aufnahme nicht umstellen.
    const foreign = await app.inject({
      method: "PUT",
      url: `/api/recordings/${saiaRecordingId}/transcription-settings`,
      headers: headers(otherToken),
      payload: { backend: "local" },
    });
    expect(foreign.statusCode).toBe(404);

    // Parakeet nur für Ogg/WebM und nur aktiviert.
    await app.inject({
      method: "PUT",
      url: "/api/transcription/audio-settings",
      headers: headers(ownerToken),
      payload: { parakeetEnabled: true },
    });
    const parakeetM4a = await createRecording(ownerToken, noteSaia, {
      backend: "parakeet",
      mimeType: "audio/mp4",
    });
    expect(parakeetM4a.statusCode).toBe(400);
    expect(parakeetM4a.json().error.code).toBe("AUDIO_BACKEND_INCOMPATIBLE");
    const parakeetWebm = await createRecording(ownerToken, noteSaia, { backend: "parakeet" });
    expect(parakeetWebm.statusCode).toBe(201);
    expect(parakeetWebm.json()).toMatchObject({ backend: "parakeet", privacy: "local_only" });
  });

  it("liefert Aufnahme-Backend/Privacy mit und gibt das Rohtranskript nur für den Eigentümer heraus", async () => {
    await saveGwdgKey(ownerToken);
    const noteId = await createAudioNote(ownerToken);
    const created = await createRecording(ownerToken, noteId);
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ backend: "saia", privacy: "cloud" });
    const recordingId = created.json().id as string;

    // Direkt einen Upload abschließen (ohne Queue) und ein Rohtranskript anlegen.
    const direct = createRecordingRow(ownerId, "note", noteId, {
      mimeType: "audio/webm;codecs=opus",
      startedAt: new Date("2026-05-02T10:00:00.000Z"),
    });
    appendChunk(ownerId, direct.id, 0, Buffer.from("WEBM-RAW-TRANSCRIPT-TEST"));
    completeRecording(ownerId, direct.id, 1500);
    const rawPath = rawTranscriptPath(direct.id, new Date("2026-05-02T10:00:00.000Z"), 1);
    const content = serializeVaultMarkdown(
      { kind: "transcript", recording_id: direct.id, backend: "saia", model: "whisper-large-v3", revision: 1 },
      "[00:00–00:01] Rohes Transkript mit Zitrone."
    );
    writeRaw(ownerId, { path: rawPath, content, kind: "transcript", sourceId: direct.id, source: "vault" });
    getDb().update(recordings).set({ transcriptRawPath: rawPath }).where(eq(recordings.id, direct.id)).run();

    // Aufnahme-Daten enthalten Backend/Privacy/Rohtranskript-Pfad.
    const noteDetail = await app.inject({ method: "GET", url: `/api/notes/${noteId}`, headers: headers(ownerToken) });
    expect(noteDetail.statusCode).toBe(200);
    const listed = noteDetail.json().recordings.find((entry: { id: string }) => entry.id === direct.id);
    expect(listed).toMatchObject({
      backend: "saia",
      privacy: "cloud",
      transcriptRawPath: rawPath,
    });

    const raw = await app.inject({
      method: "GET",
      url: `/api/recordings/${direct.id}/raw-transcript`,
      headers: headers(ownerToken),
    });
    expect(raw.statusCode).toBe(200);
    expect(raw.json()).toMatchObject({ rawPath, backend: "saia", model: "whisper-large-v3" });
    expect(raw.json().text).toContain("Rohes Transkript mit Zitrone.");
    expect(raw.json().frontmatter.kind).toBe("transcript");

    // Fremde Nutzer und nicht vorhandene Rohtranskripte → 404.
    const foreign = await app.inject({
      method: "GET",
      url: `/api/recordings/${direct.id}/raw-transcript`,
      headers: headers(otherToken),
    });
    expect(foreign.statusCode).toBe(404);
    const noRaw = await app.inject({
      method: "GET",
      url: `/api/recordings/${recordingId}/raw-transcript`,
      headers: headers(ownerToken),
    });
    expect(noRaw.statusCode).toBe(404);
    expect(noRaw.json().error.code).toBe("RAW_TRANSCRIPT_NOT_FOUND");
  });
});
