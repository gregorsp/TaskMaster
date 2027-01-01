import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomBytes, scrypt } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { v7 as uuid } from "uuid";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { getDb, initDb } from "../src/db/client.js";
import { users } from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureVaultRootForTests } from "../src/modules/vault/vault.paths.js";
import { runVaultAutoMigrationTick } from "../src/modules/vault/vault.migration.js";

const PASSWORD = "meditationracepass";
const KEYLEN = 64;

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let token: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEYLEN, (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)));
  });
}

function headers(authToken: string) {
  return { authorization: `Bearer ${authToken}` };
}

async function seedUser(): Promise<string> {
  const id = uuid();
  const salt = randomBytes(16).toString("hex");
  getDb()
    .insert(users)
    .values({
      id,
      username: "meditation_owner",
      email: "meditation-race@test.local",
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: "Meditation Owner",
      createdAt: new Date(),
    })
    .run();
  return id;
}

async function login(): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email: "meditation-race@test.local", password: PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  return res.json().accessToken as string;
}

async function waitForRun(authToken: string, timeoutMs = 15_000) {
  const started = Date.now();
  for (;;) {
    const res = await app.inject({
      method: "GET",
      url: "/api/vault/migration/status",
      headers: headers(authToken),
    });
    expect(res.statusCode).toBe(200);
    const status = res.json();
    if (!status.running) return status;
    if (Date.now() - started > timeoutMs) throw new Error("Migration run timeout");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function startMeditation(): Promise<string> {
  const created = await app.inject({
    method: "POST",
    url: "/api/meditation/sessions",
    headers: headers(token),
    payload: { plannedDurationSec: 600 },
  });
  expect(created.statusCode).toBe(201);
  return created.json().id as string;
}

async function uploadRecording(sessionId: string): Promise<string> {
  const bytes = Buffer.from("LEGACY-MEDITATION-AUDIO-BYTES");
  const created = await app.inject({
    method: "POST",
    url: "/api/recordings",
    headers: headers(token),
    payload: {
      ownerType: "meditation_session",
      ownerId: sessionId,
      mimeType: "audio/webm",
      startedAt: new Date().toISOString(),
    },
  });
  expect(created.statusCode).toBe(201);
  const recordingId = created.json().id as string;

  const chunk = await app.inject({
    method: "PUT",
    url: `/api/recordings/${recordingId}/chunks?seq=0`,
    headers: { ...headers(token), "content-type": "application/octet-stream" },
    payload: bytes,
  });
  expect(chunk.statusCode).toBe(201);

  const completed = await app.inject({
    method: "POST",
    url: `/api/recordings/${recordingId}/complete`,
    headers: headers(token),
    payload: { durationMs: 3000, byteSize: bytes.byteLength },
  });
  expect(completed.statusCode).toBe(200);
  expect(completed.json().rawPath).toMatch(/^raw\/audio\//);
  return recordingId;
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-meditation-race-"));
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
  ownerId = await seedUser();
  token = await login();
});

describe("Meditation und Auto-Migration", () => {
  it("migriert eine laufende Session nicht und übernimmt die Aufnahme erst nach dem Beenden", async () => {
    const sessionId = await startMeditation();

    // Auto-Modus aktivieren und Scheduler laufen lassen, während die Session
    // noch läuft (ended_at ist null, Aufnahme wird erst beim Beenden geladen).
    const auto = await app.inject({
      method: "PUT",
      url: "/api/vault/migration/settings",
      headers: headers(token),
      payload: { mode: "auto" },
    });
    expect(auto.statusCode).toBe(200);
    expect(auto.json()).toMatchObject({ mode: "auto", started: false });
    expect(await runVaultAutoMigrationTick()).not.toContain(ownerId);

    // Die Aufnahme wird während der laufenden Session hochgeladen.
    const recordingId = await uploadRecording(sessionId);

    // Noch immer keine Migration; die Session bleibt änderbar.
    expect(await runVaultAutoMigrationTick()).not.toContain(ownerId);
    const notMigrated = await waitForRun(token);
    expect(notMigrated.totals.inVault).toBe(0);
    expect(notMigrated.recordings).toMatchObject({ total: 1, migrated: 1, remaining: 0 });

    // Beim Beenden muss das PATCH noch ankommen (früher: 404 durch Migration).
    const endedAt = new Date().toISOString();
    const patched = await app.inject({
      method: "PATCH",
      url: `/api/meditation/sessions/${sessionId}`,
      headers: headers(token),
      payload: { endedAt, actualDurationSec: 180, note: "Fertig meditiert.", concentration: 4 },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ actualDurationSec: 180, note: "Fertig meditiert." });

    // Erst jetzt darf die Auto-Migration die Session in den Vault überführen.
    expect(await runVaultAutoMigrationTick()).toContain(ownerId);
    const migrated = await waitForRun(token);
    expect(migrated.run).toMatchObject({ status: "done", migrated: 1, failed: 0 });
    expect(migrated.totals.inVault).toBe(1);

    const vaultEntry = await app.inject({
      method: "GET",
      url: `/api/vault/entries/meditation/${sessionId}`,
      headers: headers(token),
    });
    expect(vaultEntry.statusCode).toBe(200);
    expect(vaultEntry.json().frontmatter.recordings).toEqual([recordingId]);
    expect(vaultEntry.json().frontmatter.ended_at).toBe(endedAt);
    expect(vaultEntry.json().body).toContain("Fertig meditiert.");

    // Die migrierte Session bleibt in der Meditationsansicht als Archiv sichtbar.
    const list = await app.inject({ method: "GET", url: "/api/meditation/sessions", headers: headers(token) });
    expect(list.statusCode).toBe(200);
    const archived = (list.json().sessions as Array<Record<string, unknown>>).find(
      (session) => session.id === sessionId
    );
    expect(archived).toMatchObject({ archived: true, actualDurationSec: 180, concentration: 4 });
    expect(archived?.recordings).toHaveLength(1);
    expect((archived?.recordings as Array<{ id: string }>)[0].id).toBe(recordingId);
    expect(list.json().stats.totalSessions).toBe(1);
    expect(list.json().stats.totalMinutes).toBe(3);

    // Schreibschutz nach der Migration.
    const editAfterMigration = await app.inject({
      method: "PATCH",
      url: `/api/meditation/sessions/${sessionId}`,
      headers: headers(token),
      payload: { note: "Nachtrag" },
    });
    expect(editAfterMigration.statusCode).toBe(404);
  });

  it("lässt auch manuelle Migrationsläufe an einer laufenden Session vorbei", async () => {
    const sessionId = await startMeditation();

    const start = await app.inject({
      method: "POST",
      url: "/api/vault/migration/run",
      headers: headers(token),
    });
    expect(start.statusCode).toBe(202);
    expect(start.json().run.total).toBe(0);
    const done = await waitForRun(token);
    expect(done.run).toMatchObject({ status: "done", total: 0, migrated: 0 });
    expect(done.totals).toMatchObject({ total: 1, inVault: 0, remaining: 1 });

    // Die Session ist weiterhin die aktive Alt-Session und kann beendet werden.
    const list = await app.inject({ method: "GET", url: "/api/meditation/sessions", headers: headers(token) });
    expect(list.json().sessions).toHaveLength(1);
    expect(list.json().sessions[0]).toMatchObject({ id: sessionId, archived: false });

    const patched = await app.inject({
      method: "PATCH",
      url: `/api/meditation/sessions/${sessionId}`,
      headers: headers(token),
      payload: { endedAt: new Date().toISOString(), actualDurationSec: 60 },
    });
    expect(patched.statusCode).toBe(200);

    const afterEnd = await app.inject({
      method: "POST",
      url: "/api/vault/migration/run",
      headers: headers(token),
    });
    expect(afterEnd.statusCode).toBe(202);
    expect(afterEnd.json().run.total).toBe(1);
    const finished = await waitForRun(token);
    expect(finished.run).toMatchObject({ status: "done", migrated: 1, failed: 0 });
  });
});
