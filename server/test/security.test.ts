import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { scrypt, randomBytes } from "node:crypto";
import { buildApp } from "../src/app.js";
import { initDb, getDb, getRawDb, closeDb } from "../src/db/client.js";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { users } from "../src/db/schema.js";
import { config } from "../src/config.js";
import { createPlaybackToken, parsePlaybackToken } from "../src/modules/recordings/playback.token.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { resolveUserVaultPath } from "../src/modules/vault/vault.paths.js";

const KEYLEN = 64;
const PASSWORD = "sicher123456";

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEYLEN, (err, k) => (err ? reject(err) : resolve(salt + ":" + k.toString("hex"))));
  });
}

function headers(token: string) {
  return { authorization: `Bearer ${token}` };
}

let app: FastifyInstance;
let ownerId: string;
let otherId: string;
let adminToken: string;
let ownerToken: string;
let otherToken: string;

async function seedUser(
  username: string,
  email: string,
  password: string,
  isAdmin: boolean,
): Promise<string> {
  const db = getDb();
  const id = uuid();
  const salt = randomBytes(16).toString("hex");
  db.insert(users)
    .values({
      id,
      username,
      email,
      passwordHash: await hashPassword(password, salt),
      displayName: username,
      isAdmin,
      createdAt: new Date(),
    })
    .run();
  return id;
}

async function login(email: string, password: string) {
  return app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password },
  });
}

function refreshCookieFrom(res: { headers: Record<string, string | string[] | undefined> }): string {
  const raw = res.headers["set-cookie"];
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (!header) throw new Error("No refresh cookie set");
  return header.split(";")[0];
}

beforeAll(async () => {
  await initDb();
  migrate(getDb(), { migrationsFolder: "./src/db/migrations" });

  await seedUser("sec_admin", "sec_admin@test.com", PASSWORD, true);
  ownerId = await seedUser("sec_owner", "sec_owner@test.com", PASSWORD, false);
  otherId = await seedUser("sec_other", "sec_other@test.com", PASSWORD, false);
  await seedUser("sec_limited", "sec_limited@test.com", PASSWORD, false);

  app = await buildApp();
  await app.ready();

  resetLoginThrottle();
  adminToken = (await login("sec_admin@test.com", PASSWORD)).json().accessToken as string;
  ownerToken = (await login("sec_owner@test.com", PASSWORD)).json().accessToken as string;
  otherToken = (await login("sec_other@test.com", PASSWORD)).json().accessToken as string;
});

beforeEach(() => {
  resetLoginThrottle();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe("Phase 1 – Admin-Übernahme und Rollen", () => {
  it("verweigert Admin-Passwortreset für fremde Konten und lässt das alte Passwort gültig", async () => {
    const reset = await app.inject({
      method: "PUT",
      url: `/api/users/${ownerId}`,
      headers: headers(adminToken),
      payload: { password: "Übernommen12345" },
    });
    expect(reset.statusCode).toBe(400);
    expect(reset.json().error.code).toBe("VALIDATION_ERROR");

    const oldPassword = await login("sec_owner@test.com", PASSWORD);
    expect(oldPassword.statusCode).toBe(200);

    const attackerPassword = await login("sec_owner@test.com", "Übernommen12345");
    expect(attackerPassword.statusCode).toBe(401);
  });

  it("erlaubt Admins weiterhin harmlose Profiländerungen", async () => {
    const res = await app.inject({
      method: "PUT",
      url: `/api/users/${ownerId}`,
      headers: headers(adminToken),
      payload: { displayName: "Owner Neu" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().displayName).toBe("Owner Neu");
  });

  it("achtet Rollen und Existenz zur Laufzeit statt nur auf JWT-Claims", async () => {
    const refreshAsAccess = app.jwt.sign({ id: ownerId, type: "refresh" }, { expiresIn: "5m" });
    const rejected = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: headers(refreshAsAccess),
    });
    expect(rejected.statusCode).toBe(401);

    const promote = await app.inject({
      method: "PUT",
      url: `/api/users/${otherId}`,
      headers: headers(adminToken),
      payload: { isAdmin: true },
    });
    expect(promote.statusCode).toBe(200);

    // Der alte Token hatte noch isAdmin:false – die DB-Prüfung macht ihn sofort zum Admin.
    const asAdmin = await app.inject({
      method: "GET",
      url: "/api/users",
      headers: headers(otherToken),
    });
    expect(asAdmin.statusCode).toBe(200);

    const demote = await app.inject({
      method: "PUT",
      url: `/api/users/${otherId}`,
      headers: headers(adminToken),
      payload: { isAdmin: false },
    });
    expect(demote.statusCode).toBe(200);

    // Nach der Demotion verliert derselbe Token sofort die Admin-Rechte.
    const afterDemotion = await app.inject({
      method: "GET",
      url: "/api/users",
      headers: headers(otherToken),
    });
    expect(afterDemotion.statusCode).toBe(403);
  });

  it("lässt gelöschte Nutzer nicht mit einem alten Token weiterarbeiten", async () => {
    const id = await seedUser("sec_temp", "sec_temp@test.com", PASSWORD, false);
    resetLoginThrottle();
    const token = (await login("sec_temp@test.com", PASSWORD)).json().accessToken as string;
    expect((await app.inject({ method: "GET", url: "/api/auth/me", headers: headers(token) })).statusCode).toBe(200);

    getDb().delete(users).where(eq(users.id, id)).run();

    const res = await app.inject({ method: "GET", url: "/api/auth/me", headers: headers(token) });
    expect(res.statusCode).toBe(401);
  });
});

describe("Phase 1 – Inhalts- und Metadaten-Isolation", () => {
  it("zeigt Admins keine fremden Notizen, Tagebucheinträge oder Meditationssitzungen", async () => {
    const noteRes = await app.inject({
      method: "POST",
      url: "/api/notes",
      headers: headers(ownerToken),
      payload: { kind: "text", body: "Owner-Geheimnis" },
    });
    expect(noteRes.statusCode).toBe(201);
    const noteId = noteRes.json().id as string;

    const date = "2026-02-03";
    const entryRes = await app.inject({
      method: "POST",
      url: "/api/journal/entries",
      headers: headers(ownerToken),
      payload: { date, text: "Owner-Tagebuch" },
    });
    expect(entryRes.statusCode).toBe(201);
    const entryId = entryRes.json().id as string;

    const sessionRes = await app.inject({
      method: "POST",
      url: "/api/meditation/sessions",
      headers: headers(ownerToken),
      payload: { actualDurationSec: 60, note: "Owner-Meditation" },
    });
    expect(sessionRes.statusCode).toBe(201);
    const sessionId = sessionRes.json().id as string;

    const notes = await app.inject({ method: "GET", url: "/api/notes", headers: headers(adminToken) });
    expect(notes.statusCode).toBe(200);
    expect((notes.json().items as Array<{ id: string }>).map((item) => item.id)).not.toContain(noteId);

    const noteDetail = await app.inject({
      method: "GET",
      url: `/api/notes/${noteId}`,
      headers: headers(adminToken),
    });
    expect(noteDetail.statusCode).toBe(404);

    const day = await app.inject({
      method: "GET",
      url: `/api/journal/day?date=${date}`,
      headers: headers(adminToken),
    });
    expect(day.statusCode).toBe(200);
    expect((day.json().entries as Array<{ id: string }>).map((item) => item.id)).not.toContain(entryId);

    const entryPatch = await app.inject({
      method: "PATCH",
      url: `/api/journal/entries/${entryId}`,
      headers: headers(adminToken),
      payload: { text: "Admin darf nicht ändern" },
    });
    expect(entryPatch.statusCode).toBe(404);

    const sessions = await app.inject({
      method: "GET",
      url: "/api/meditation/sessions",
      headers: headers(adminToken),
    });
    expect(sessions.statusCode).toBe(200);
    expect((sessions.json().sessions as Array<{ id: string }>).map((item) => item.id)).not.toContain(sessionId);

    const sessionPatch = await app.inject({
      method: "PATCH",
      url: `/api/meditation/sessions/${sessionId}`,
      headers: headers(adminToken),
      payload: { note: "Admin darf nicht ändern" },
    });
    expect(sessionPatch.statusCode).toBe(404);
  });

  it("setzt Cache-Control: no-store auf sensiblen API-Antworten", async () => {
    const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: headers(ownerToken) });
    expect(me.statusCode).toBe(200);
    expect(me.headers["cache-control"]).toBe("no-store");

    const notes = await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) });
    expect(notes.statusCode).toBe(200);
    expect(notes.headers["cache-control"]).toBe("no-store");

    const loginRes = await login("sec_owner@test.com", PASSWORD);
    expect(loginRes.statusCode).toBe(200);
    expect(loginRes.headers["cache-control"]).toBe("no-store");
  });
});

describe("Phase 1 – Login-Rate-Limit", () => {
  it("sperrt eine E-Mail nach fünf Fehlversuchen und liefert Retry-After", async () => {
    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await login("sec_limited@test.com", "falsches-passwort");
      expect(res.statusCode).toBe(401);
    }

    const blocked = await login("sec_limited@test.com", PASSWORD);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe("RATE_LIMITED");
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);

    // Andere E-Mail-Adressen bleiben von der E-Mail-Sperre unberührt.
    const other = await login("sec_owner@test.com", PASSWORD);
    expect(other.statusCode).toBe(200);
  });
});

describe("Phase 1 – Playback-Token und Löschung", () => {
  it("signiert Abspiel-Tokens mit einem eigenen Schlüssel", () => {
    const token = createPlaybackToken("recording-1", ownerId);
    expect(parsePlaybackToken(token)).not.toBeNull();

    const [recordingId, userId, expiresAt] = token.split(".");
    const payload = `${recordingId}.${userId}.${expiresAt}`;
    const forgedWithJwtSecret = `${payload}.${createHmac("sha256", config.jwtSecret).update(payload).digest("hex")}`;
    expect(parsePlaybackToken(forgedWithJwtSecret)).toBeNull();
  });

  it("entfernt beim Löschen eines Tagebucheintrags Aufnahme, Job, Segmente und Audiodatei", async () => {
    const entryRes = await app.inject({
      method: "POST",
      url: "/api/journal/entries",
      headers: headers(ownerToken),
      payload: { date: "2026-02-04", text: "Eintrag mit Aufnahme" },
    });
    expect(entryRes.statusCode).toBe(201);
    const entryId = entryRes.json().id as string;

    const recordingRes = await app.inject({
      method: "POST",
      url: "/api/recordings",
      headers: headers(ownerToken),
      payload: {
        ownerType: "journal_entry",
        ownerId: entryId,
        mimeType: "audio/webm;codecs=opus",
        startedAt: new Date().toISOString(),
      },
    });
    expect(recordingRes.statusCode).toBe(201);
    const recordingId = recordingRes.json().id as string;

    const chunk = await app.inject({
      method: "PUT",
      url: `/api/recordings/${recordingId}/chunks?seq=0`,
      headers: { ...headers(ownerToken), "content-type": "application/octet-stream" },
      payload: Buffer.from("0123456789"),
    });
    expect(chunk.statusCode).toBe(201);

    const completed = await app.inject({
      method: "POST",
      url: `/api/recordings/${recordingId}/complete`,
      headers: headers(ownerToken),
      payload: { durationMs: 1000 },
    });
    expect(completed.statusCode).toBe(200);

    const segments = await app.inject({
      method: "PUT",
      url: `/api/recordings/${recordingId}/segments`,
      headers: headers(ownerToken),
      payload: { segments: [{ startMs: 0, endMs: 1000, text: "Synthetischer Test" }] },
    });
    expect(segments.statusCode).toBe(200);

    const rawPath = getRawDb().exec(`SELECT raw_path FROM recordings WHERE id = '${recordingId}'`)[0]
      .values[0][0] as string | null;
    expect(rawPath).toMatch(/^raw\/audio\//);
    const filePath = resolveUserVaultPath(ownerId, rawPath as string);
    expect(existsSync(filePath)).toBe(true);
    // Die Staging-Datei im alten AUDIO_DIR wurde nach dem Vault-Umzug entfernt.
    const filename = getRawDb().exec(`SELECT filename FROM recordings WHERE id = '${recordingId}'`)[0]
      .values[0][0] as string;
    expect(existsSync(path.join(config.audioDir, filename))).toBe(false);

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/journal/entries/${entryId}`,
      headers: headers(ownerToken),
    });
    expect(deleted.statusCode).toBe(200);

    const count = (table: string, column: string) =>
      getRawDb().exec(`SELECT COUNT(*) FROM ${table} WHERE ${column} = '${recordingId}'`)[0].values[0][0] as number;
    expect(count("recordings", "id")).toBe(0);
    expect(count("transcription_jobs", "recording_id")).toBe(0);
    expect(count("transcript_segments", "recording_id")).toBe(0);
    expect(existsSync(filePath)).toBe(false);
  });
});

describe("Phase 1 – Sitzungswiderruf", () => {
  it("invalidiert alte Access- und Refresh-Tokens bei Passwortwechsel und Logout", async () => {
    resetLoginThrottle();
    await seedUser("sec_session", "sec_session@test.com", PASSWORD, false);

    const firstLogin = await login("sec_session@test.com", PASSWORD);
    expect(firstLogin.statusCode).toBe(200);
    const oldAccess = firstLogin.json().accessToken as string;
    const oldCookie = refreshCookieFrom(firstLogin);

    const changed = await app.inject({
      method: "PUT",
      url: "/api/auth/me/password",
      headers: headers(oldAccess),
      payload: { currentPassword: PASSWORD, newPassword: "neuesPasswort12345" },
    });
    expect(changed.statusCode).toBe(200);

    const oldAccessAfterChange = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: headers(oldAccess),
    });
    expect(oldAccessAfterChange.statusCode).toBe(401);

    const oldRefreshAfterChange = await app.inject({
      method: "POST",
      url: "/api/auth/refresh",
      headers: { cookie: oldCookie },
    });
    expect(oldRefreshAfterChange.statusCode).toBe(401);

    const secondLogin = await login("sec_session@test.com", "neuesPasswort12345");
    expect(secondLogin.statusCode).toBe(200);
    const currentAccess = secondLogin.json().accessToken as string;
    const currentCookie = refreshCookieFrom(secondLogin);
    expect(
      (await app.inject({ method: "GET", url: "/api/auth/me", headers: headers(currentAccess) })).statusCode,
    ).toBe(200);

    const logout = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: headers(currentAccess),
    });
    expect(logout.statusCode).toBe(200);

    expect(
      (await app.inject({ method: "GET", url: "/api/auth/me", headers: headers(currentAccess) })).statusCode,
    ).toBe(401);
    const refreshAfterLogout = await app.inject({
      method: "POST",
      url: "/api/auth/refresh",
      headers: { cookie: currentCookie },
    });
    expect(refreshAfterLogout.statusCode).toBe(401);
  });
});
