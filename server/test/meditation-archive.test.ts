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
import { meditationComments, meditationSessions, users } from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureVaultRootForTests } from "../src/modules/vault/vault.paths.js";
import {
  configureVaultMigrationForTests,
  runVaultAutoMigrationTick,
} from "../src/modules/vault/vault.migration.js";
import { parseArchivedMeditationBody } from "../src/modules/meditation/meditation.archive.js";

const PASSWORD = "meditationarchive123";
const KEYLEN = 64;

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let otherId: string;
let ownerToken: string;
let otherToken: string;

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
      email: `${username}@medarchive.test`,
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
    expect(res.statusCode).toBe(200);
    const status = res.json();
    if (!status.running) return status;
    if (Date.now() - started > timeoutMs) throw new Error("Migration run timeout");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function seedSession(input: {
  userId: string;
  startedAt: Date;
  endedAt?: Date | null;
  plannedDurationSec?: number | null;
  actualDurationSec?: number;
  note?: string | null;
  concentration?: number | null;
}): string {
  const id = uuid();
  getDb()
    .insert(meditationSessions)
    .values({
      id,
      userId: input.userId,
      startedAt: input.startedAt,
      endedAt: input.endedAt ?? null,
      plannedDurationSec: input.plannedDurationSec ?? null,
      actualDurationSec: input.actualDurationSec ?? 0,
      note: input.note ?? null,
      concentration: input.concentration ?? null,
      createdAt: input.startedAt,
    })
    .run();
  return id;
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-med-archive-"));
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
  ownerId = await seedUser("med_owner");
  otherId = await seedUser("med_other");
  ownerToken = await login("med_owner@medarchive.test");
  otherToken = await login("med_other@medarchive.test");
});

describe("Meditations-Archiv aus dem Vault", () => {
  it("mischt migrierte Vault-Sitzungen schreibgeschützt mit Legacy-Sitzungen und zählt sie in den Statistiken", async () => {
    const now = new Date();
    const utcDay = (offsetDays: number) =>
      new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offsetDays, 7, 0, 0)
      );
    const rangeDay = (offsetDays: number) => utcDay(offsetDays).toISOString().slice(0, 10);
    const archivedStart = utcDay(3);
    const archivedId = seedSession({
      userId: ownerId,
      startedAt: archivedStart,
      endedAt: new Date(archivedStart.getTime() + 10 * 60_000),
      plannedDurationSec: 600,
      actualDurationSec: 600,
      note: "Archivierte Sitzung.",
      concentration: 4,
    });
    getDb()
      .insert(meditationComments)
      .values([
        { id: uuid(), userId: ownerId, sessionId: archivedId, text: "Archiv-Kommentar eins.", createdAt: new Date(archivedStart.getTime() + 11 * 60_000) },
        { id: uuid(), userId: ownerId, sessionId: archivedId, text: "Archiv-Kommentar zwei.", createdAt: new Date(archivedStart.getTime() + 12 * 60_000) },
      ])
      .run();

    const start = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(start.statusCode).toBe(202);
    const done = await waitForRun(ownerToken);
    expect(done.run).toMatchObject({ status: "done", migrated: 1, failed: 0 });

    // Neue Legacy-Sitzung nach der Migration: bleibt normal bearbeitbar.
    const liveId = seedSession({
      userId: ownerId,
      startedAt: utcDay(1),
      endedAt: new Date(utcDay(1).getTime() + 5 * 60_000),
      plannedDurationSec: 300,
      actualDurationSec: 300,
      note: "Aktuelle Sitzung.",
      concentration: 2,
    });
    // Noch eine Legacy-Sitzung für Limit/Reihenfolge.
    seedSession({
      userId: ownerId,
      startedAt: utcDay(20),
      actualDurationSec: 120,
    });

    const list = await app.inject({ method: "GET", url: "/api/meditation/sessions", headers: headers(ownerToken) });
    expect(list.statusCode).toBe(200);
    const sessions = list.json().sessions as Array<Record<string, unknown>>;
    expect(sessions).toHaveLength(3);
    expect(sessions.map((session) => session.id)).toEqual([liveId, archivedId, expect.any(String)]);
    expect(sessions[0]).toMatchObject({ archived: false, note: "Aktuelle Sitzung." });
    expect(sessions[1]).toMatchObject({
      id: archivedId,
      archived: true,
      note: "Archivierte Sitzung.",
      plannedDurationSec: 600,
      actualDurationSec: 600,
      concentration: 4,
    });
    expect((sessions[1].comments as Array<{ text: string }>).map((comment) => comment.text)).toEqual([
      "Archiv-Kommentar eins.",
      "Archiv-Kommentar zwei.",
    ]);
    // Limit gilt für die gemischte Liste (neueste zuerst).
    const limited = await app.inject({ method: "GET", url: "/api/meditation/sessions?limit=2", headers: headers(ownerToken) });
    expect((limited.json().sessions as Array<{ id: string }>).map((session) => session.id)).toEqual([liveId, archivedId]);

    // Chips auf der Meditationsseite zählen Archiv + Legacy.
    expect(list.json().stats.totalSessions).toBe(3);
    expect(list.json().stats.totalMinutes).toBe(17); // 5 + 10 + 2
    expect(list.json().stats.weekMinutes).toBe(15); // 5 + 10
    expect(list.json().stats.avgConcentration).toBe(3); // (2 + 4) / 2

    // StatsPage-Zeitraum zählt die archivierte Sitzung samt Kommentaren.
    const rangeStats = await app.inject({
      method: "GET",
      url: `/api/stats/meditation?range=custom&from=${rangeDay(25)}&to=${rangeDay(0)}&tz=UTC`,
      headers: headers(ownerToken),
    });
    expect(rangeStats.statusCode).toBe(200);
    expect(rangeStats.json().totals).toMatchObject({
      sessions: 3,
      minutes: 17,
      comments: 2,
      avgConcentration: 3,
    });

    // Archiv-Sitzungen bleiben unveränderlich: Schreibversuche liefern 404.
    const patchArchived = await app.inject({
      method: "PATCH",
      url: `/api/meditation/sessions/${archivedId}`,
      headers: headers(ownerToken),
      payload: { note: "Versuch" },
    });
    expect(patchArchived.statusCode).toBe(404);
    const deleteArchived = await app.inject({
      method: "DELETE",
      url: `/api/meditation/sessions/${archivedId}`,
      headers: headers(ownerToken),
    });
    expect(deleteArchived.statusCode).toBe(404);
    const commentArchived = await app.inject({
      method: "POST",
      url: `/api/meditation/sessions/${archivedId}/comments`,
      headers: headers(ownerToken),
      payload: { text: "Versuch" },
    });
    expect(commentArchived.statusCode).toBe(404);

    // Legacy-Sitzung bleibt bearbeitbar.
    const patchLive = await app.inject({
      method: "PATCH",
      url: `/api/meditation/sessions/${liveId}`,
      headers: headers(ownerToken),
      payload: { concentration: 5 },
    });
    expect(patchLive.statusCode).toBe(200);
    expect(patchLive.json().concentration).toBe(5);

    // Owner-Isolation: fremde Nutzer sehen weder Archiv noch Legacy.
    const otherList = await app.inject({ method: "GET", url: "/api/meditation/sessions", headers: headers(otherToken) });
    expect(otherList.json().sessions).toEqual([]);
    expect(otherList.json().stats.totalSessions).toBe(0);
  });

  it("zeigt direkt im Vault angelegte Meditationen als Archiv und auto-migrierte Sitzungen genau einmal", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/vault/entries",
      headers: headers(ownerToken),
      payload: {
        kind: "meditation",
        startedAt: "2026-06-01T06:30:00.000Z",
        durationSec: 240,
        note: "Direkt im Vault notiert.",
        concentration: 3,
      },
    });
    expect(created.statusCode).toBe(201);
    const vaultId = created.json().id as string;

    const autoId = seedSession({
      userId: ownerId,
      startedAt: new Date("2026-06-02T06:30:00.000Z"),
      endedAt: new Date("2026-06-02T06:40:00.000Z"),
      plannedDurationSec: 600,
      actualDurationSec: 600,
      note: "Automatisch migriert.",
    });
    const auto = await app.inject({
      method: "PUT",
      url: "/api/vault/migration/settings",
      headers: headers(ownerToken),
      payload: { mode: "auto" },
    });
    expect(auto.statusCode).toBe(200);
    const done = await waitForRun(ownerToken);
    expect(done.run).toMatchObject({ status: "done", migrated: 1 });
    // Scheduler-Tick darf die bereits migrierte Sitzung nicht erneut anlegen.
    await runVaultAutoMigrationTick();
    await waitForRun(ownerToken);

    const list = await app.inject({ method: "GET", url: "/api/meditation/sessions", headers: headers(ownerToken) });
    const sessions = list.json().sessions as Array<{ id: string; archived: boolean; note: string | null; actualDurationSec: number }>;
    expect(sessions).toHaveLength(2);
    expect(sessions.map((session) => session.id)).toEqual([autoId, vaultId]);
    expect(sessions.every((session) => session.archived === true)).toBe(true);
    expect(sessions[0]).toMatchObject({ note: "Automatisch migriert.", actualDurationSec: 600 });
    expect(sessions[1]).toMatchObject({ note: "Direkt im Vault notiert.", actualDurationSec: 240 });
  });
});

describe("Archiv-Body-Parser", () => {
  it("trennt Notiz und Kommentare, verträgt fehlende Notiz und mehrzeilige Kommentare", () => {
    const withNote = parseArchivedMeditationBody(
      "Ruhig atmen.\n\n## Kommentare\n\n### 2026-05-01T07:11:00.000Z\n\nErster Gedanke.\n\n### 2026-05-01T07:12:00.000Z\n\nZweiter Gedanke.\n### Unterpunkt\nFortsetzung.",
      "user-1",
      "session-1"
    );
    expect(withNote.note).toBe("Ruhig atmen.");
    expect(withNote.comments.map((comment) => comment.text)).toEqual([
      "Erster Gedanke.",
      "Zweiter Gedanke.\n### Unterpunkt\nFortsetzung.",
    ]);
    expect(withNote.comments[0]).toMatchObject({
      id: "vault-session-1-comment-0",
      userId: "user-1",
      sessionId: "session-1",
      createdAt: new Date("2026-05-01T07:11:00.000Z"),
    });

    const withoutNote = parseArchivedMeditationBody(
      "## Kommentare\n\n### 2026-05-01T07:11:00.000Z\n\nNur ein Kommentar.",
      "user-1",
      "session-2"
    );
    expect(withoutNote.note).toBeNull();
    expect(withoutNote.comments).toHaveLength(1);
    expect(withoutNote.comments[0].text).toBe("Nur ein Kommentar.");

    // Normale Überschrift in der Notiz ist kein Kommentar-Abschnitt.
    const noteOnly = parseArchivedMeditationBody(
      "Meine Notiz.\n\n## Kommentare\n\nDas war nur Text.",
      "user-1",
      "session-3"
    );
    expect(noteOnly.note).toBe("Meine Notiz.\n\n## Kommentare\n\nDas war nur Text.");
    expect(noteOnly.comments).toEqual([]);
  });
});
