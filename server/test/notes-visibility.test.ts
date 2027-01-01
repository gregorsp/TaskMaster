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
import { notes, users } from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureVaultRootForTests } from "../src/modules/vault/vault.paths.js";
import {
  configureVaultMigrationForTests,
  runVaultAutoMigrationTick,
} from "../src/modules/vault/vault.migration.js";

const PASSWORD = "notesvisibility123";
const KEYLEN = 64;

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let ownerToken: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, KEYLEN, (err, key) =>
      err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)
    )
  );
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
      email: `${username}@notesvisibility.test`,
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: username,
      createdAt: new Date(),
    })
    .run();
  return id;
}

async function login(email: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password: PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  return res.json().accessToken as string;
}

async function waitForRun(token: string, timeoutMs = 15_000) {
  const started = Date.now();
  for (;;) {
    const res = await app.inject({
      method: "GET",
      url: "/api/vault/migration/status",
      headers: headers(token),
    });
    expect(res.statusCode).toBe(200);
    const status = res.json();
    if (!status.running) return status;
    if (Date.now() - started > timeoutMs) throw new Error("Migration run timeout");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function createTextNote(token: string, body: string): Promise<{ id: string; title: string }> {
  const res = await app.inject({
    method: "POST",
    url: "/api/notes",
    headers: headers(token),
    payload: { kind: "text", body },
  });
  expect(res.statusCode).toBe(201);
  return res.json();
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-notes-visibility-"));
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
  ownerId = await seedUser("notes_owner");
  ownerToken = await login("notes_owner@notesvisibility.test");
});

describe("Notizen nach der Vault-Migration", () => {
  it("zeigt den Altbestand im Auto-Modus als Archiv und lässt neue Notizen bearbeitbar", async () => {
    // Bestandsnotiz, die beim Aktivieren des Auto-Modus migriert werden darf.
    const backlog = await createTextNote(ownerToken, "Alte Notiz vom Rechner");
    const auto = await app.inject({
      method: "PUT",
      url: "/api/vault/migration/settings",
      headers: headers(ownerToken),
      payload: { mode: "auto" },
    });
    expect(auto.statusCode).toBe(200);
    expect(auto.json().started).toBe(true);
    const afterAuto = await waitForRun(ownerToken);
    expect(afterAuto.run).toMatchObject({ status: "done", migrated: 1, failed: 0 });

    // Wie auf dem Handy: eine neue Notiz entsteht, nachdem der Auto-Modus aktiv ist.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const fresh = await createTextNote(ownerToken, "Auf dem Handy notiert");

    const tick = await runVaultAutoMigrationTick();
    expect(tick).not.toContain(ownerId);

    // Auf dem Rechner: beide Notizen erscheinen, die neue bleibt bearbeitbar.
    const list = await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) });
    expect(list.statusCode).toBe(200);
    const items = list.json().items as Array<Record<string, unknown>>;
    expect(items.map((item) => item.id).sort()).toEqual([backlog.id, fresh.id].sort());
    expect(items.find((item) => item.id === backlog.id)).toMatchObject({
      archived: true,
      title: "Alte Notiz vom Rechner",
      body: "Alte Notiz vom Rechner",
    });
    expect(items.find((item) => item.id === fresh.id)).toMatchObject({
      archived: false,
      title: "Auf dem Handy notiert",
      body: "Auf dem Handy notiert",
    });

    const editFresh = await app.inject({
      method: "PATCH",
      url: `/api/notes/${fresh.id}`,
      headers: headers(ownerToken),
      payload: { body: "Auf dem Handy notiert und am Rechner ergänzt" },
    });
    expect(editFresh.statusCode).toBe(200);

    const editArchived = await app.inject({
      method: "PATCH",
      url: `/api/notes/${backlog.id}`,
      headers: headers(ownerToken),
      payload: { body: "Versuch" },
    });
    expect(editArchived.statusCode).toBe(404);
  });

  it("zeigt bereits migrierte Vault-Notizen schreibgeschützt an – auch nach dem Cleanup", async () => {
    const legacy = await createTextNote(ownerToken, "Bleibt sichtbar\nZweite Zeile");
    expect(
      getDb().select().from(notes).where((await import("drizzle-orm")).eq(notes.id, legacy.id)).get()
    ).toBeTruthy();

    const start = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(start.statusCode).toBe(202);
    const done = await waitForRun(ownerToken);
    expect(done.run).toMatchObject({ status: "done", migrated: 1, failed: 0 });

    const list = await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) });
    expect(list.statusCode).toBe(200);
    const items = list.json().items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: legacy.id,
      title: "Bleibt sichtbar",
      body: "Bleibt sichtbar\nZweite Zeile",
      archived: true,
      kind: "text",
      recordingCount: 0,
    });
    expect(typeof items[0].rawPath).toBe("string");

    const detail = await app.inject({ method: "GET", url: `/api/notes/${legacy.id}`, headers: headers(ownerToken) });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      id: legacy.id,
      archived: true,
      title: "Bleibt sichtbar",
      body: "Bleibt sichtbar\nZweite Zeile",
    });

    const patch = await app.inject({
      method: "PATCH",
      url: `/api/notes/${legacy.id}`,
      headers: headers(ownerToken),
      payload: { body: "Versuch" },
    });
    expect(patch.statusCode).toBe(404);
    const remove = await app.inject({ method: "DELETE", url: `/api/notes/${legacy.id}`, headers: headers(ownerToken) });
    expect(remove.statusCode).toBe(404);

    const cleanup = await app.inject({ method: "POST", url: "/api/vault/migration/cleanup", headers: headers(ownerToken) });
    expect(cleanup.statusCode).toBe(200);
    expect(cleanup.json().deleted.notes).toBe(1);

    // Nach dem Cleanup kommt die Notiz weiterhin aus dem Vault-Archiv.
    const afterCleanup = await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) });
    expect(afterCleanup.json().items).toHaveLength(1);
    expect(afterCleanup.json().items[0]).toMatchObject({ id: legacy.id, archived: true, title: "Bleibt sichtbar" });
    const detailAfter = await app.inject({ method: "GET", url: `/api/notes/${legacy.id}`, headers: headers(ownerToken) });
    expect(detailAfter.statusCode).toBe(200);
    expect(detailAfter.json().body).toBe("Bleibt sichtbar\nZweite Zeile");

    // Suche und Filter funktionieren auch für das Vault-Archiv.
    const searched = await app.inject({
      method: "GET",
      url: "/api/notes?q=Zweite",
      headers: headers(ownerToken),
    });
    expect(searched.json().items.map((item: { id: string }) => item.id)).toEqual([legacy.id]);
    const missed = await app.inject({
      method: "GET",
      url: "/api/notes?q=Pferd",
      headers: headers(ownerToken),
    });
    expect(missed.json().items).toEqual([]);

    // Das Archiv bleibt strikt pro Nutzer.
    await seedUser("notes_other");
    const otherToken = await login("notes_other@notesvisibility.test");
    const otherList = await app.inject({ method: "GET", url: "/api/notes", headers: headers(otherToken) });
    expect(otherList.json().items).toEqual([]);
    const otherDetail = await app.inject({
      method: "GET",
      url: `/api/notes/${legacy.id}`,
      headers: headers(otherToken),
    });
    expect(otherDetail.statusCode).toBe(404);
  });

  it("erhält die Mitschnitt-Metadaten einer Audio-Notiz im Vault-Archiv auch nach dem Cleanup", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/notes",
      headers: headers(ownerToken),
      payload: {
        kind: "audio",
        title: "Besprechung",
        isMitschnitt: true,
        occasion: "Projektplanung",
        participants: ["Anna", "Ben"],
      },
    });
    expect(created.statusCode).toBe(201);
    const noteId = created.json().id as string;

    const start = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(start.statusCode).toBe(202);
    await waitForRun(ownerToken);
    const cleanup = await app.inject({
      method: "POST",
      url: "/api/vault/migration/cleanup",
      headers: headers(ownerToken),
    });
    expect(cleanup.statusCode).toBe(200);
    expect(cleanup.json().deleted.notes).toBe(1);

    const list = await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) });
    expect(list.json().items).toHaveLength(1);
    expect(list.json().items[0]).toMatchObject({
      id: noteId,
      archived: true,
      kind: "audio",
      title: "Besprechung",
      isMitschnitt: true,
      occasion: "Projektplanung",
      participants: ["Anna", "Ben"],
      recordingCount: 0,
    });
    const detail = await app.inject({ method: "GET", url: `/api/notes/${noteId}`, headers: headers(ownerToken) });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      archived: true,
      isMitschnitt: true,
      occasion: "Projektplanung",
      participants: ["Anna", "Ben"],
    });
  });
});
