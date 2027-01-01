import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { createHash, randomBytes, scrypt } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { v7 as uuid } from "uuid";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { getDb, getRawDb, initDb } from "../src/db/client.js";
import {
  journalAnswers,
  journalEntries,
  journalQuestions,
  meditationComments,
  meditationSessions,
  notes,
  recordings,
  users,
  vaultMigrationRuns,
  vaultMigrationSettings,
} from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureVaultRootForTests, rawNotePath, userVaultDir } from "../src/modules/vault/vault.paths.js";
import { readManifest, readRawBuffer } from "../src/modules/vault/vault.store.js";
import {
  abortVaultMigration,
  configureVaultMigrationForTests,
  recoverInterruptedVaultRuns,
  runVaultAutoMigrationTick,
} from "../src/modules/vault/vault.migration.js";
import { getVaultGitLog, listVaultGitFiles } from "../src/modules/vault/vault.git.js";

const PASSWORD = "vaultmigpass123";
const KEYLEN = 64;

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let otherId: string;
let ownerToken: string;
let otherToken: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEYLEN, (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)));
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
      email: `${username}@vaultmig.test`,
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

function countRows(table: string): number {
  return getRawDb().exec(`SELECT COUNT(*) FROM ${table}`)[0].values[0][0] as number;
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

interface LegacyFixture {
  noteTextId: string;
  noteAudioId: string;
  recordingId: string;
  questionId: string;
  entryId: string;
  answerId: string;
  sessionId: string;
  commentIds: string[];
  noteCreated: Date;
  audioCreated: Date;
  entryCreated: Date;
  answerCreated: Date;
  sessionStarted: Date;
}

const NOTE_CREATED = new Date("2026-01-15T10:00:00.000Z");
const AUDIO_CREATED = new Date("2026-01-16T11:00:00.000Z");
const ENTRY_CREATED = new Date("2026-01-20T08:00:00.000Z");
const ANSWER_CREATED = new Date("2026-01-20T09:00:00.000Z");
const SESSION_STARTED = new Date("2026-01-21T07:30:00.000Z");
const SESSION_ENDED = new Date("2026-01-21T07:39:00.000Z");

function seedLegacySet(userId: string): LegacyFixture {
  const db = getDb();
  const noteTextId = uuid();
  const noteAudioId = uuid();
  const recordingId = uuid();
  const questionId = uuid();
  const entryId = uuid();
  const answerId = uuid();
  const sessionId = uuid();
  const commentIds = [uuid(), uuid()];

  db.insert(notes)
    .values([
      {
        id: noteTextId,
        userId,
        kind: "text",
        title: "Erster Gedanke",
        body: "Heute war ein guter Tag.\nZweite Zeile mit Zitronenfalter.",
        createdAt: NOTE_CREATED,
        updatedAt: NOTE_CREATED,
      },
      {
        id: noteAudioId,
        userId,
        kind: "audio",
        title: "Sprachnotiz",
        body: null,
        createdAt: AUDIO_CREATED,
        updatedAt: AUDIO_CREATED,
      },
    ])
    .run();

  db.insert(recordings)
    .values({
      id: recordingId,
      userId,
      ownerType: "note",
      ownerId: noteAudioId,
      ordinal: 0,
      filename: `${recordingId}.webm`,
      mimeType: "audio/webm",
      byteSize: 1234,
      chunkCount: 1,
      durationMs: 4000,
      language: "de",
      status: "uploaded",
      startedAt: AUDIO_CREATED,
      createdAt: AUDIO_CREATED,
    })
    .run();

  db.insert(journalQuestions)
    .values({ id: questionId, userId, text: "Was lief gut?", position: 0, archivedAt: null, createdAt: ENTRY_CREATED })
    .run();
  db.insert(journalEntries)
    .values({
      id: entryId,
      userId,
      entryDate: "2026-01-20",
      text: "Tagebucheintrag mit Inhalt.",
      createdAt: ENTRY_CREATED,
      updatedAt: ENTRY_CREATED,
    })
    .run();
  db.insert(journalAnswers)
    .values({
      id: answerId,
      userId,
      questionId,
      answerDate: "2026-01-20",
      text: "Antwort Text.",
      createdAt: ANSWER_CREATED,
      updatedAt: ANSWER_CREATED,
    })
    .run();

  db.insert(meditationSessions)
    .values({
      id: sessionId,
      userId,
      startedAt: SESSION_STARTED,
      endedAt: SESSION_ENDED,
      plannedDurationSec: 600,
      actualDurationSec: 540,
      note: "Ruhig und konzentriert.",
      concentration: 4,
      createdAt: SESSION_STARTED,
    })
    .run();
  db.insert(meditationComments)
    .values([
      { id: commentIds[0], userId, sessionId, text: "Kommentar eins.", createdAt: new Date("2026-01-21T08:00:00.000Z") },
      { id: commentIds[1], userId, sessionId, text: "Kommentar zwei.", createdAt: new Date("2026-01-21T08:05:00.000Z") },
    ])
    .run();

  return {
    noteTextId,
    noteAudioId,
    recordingId,
    questionId,
    entryId,
    answerId,
    sessionId,
    commentIds,
    noteCreated: NOTE_CREATED,
    audioCreated: AUDIO_CREATED,
    entryCreated: ENTRY_CREATED,
    answerCreated: ANSWER_CREATED,
    sessionStarted: SESSION_STARTED,
  };
}

function seedTextNotes(userId: string, count: number, prefix = "Textnotiz"): string[] {
  const ids: string[] = [];
  const base = new Date("2026-03-01T10:00:00.000Z").getTime();
  for (let index = 0; index < count; index += 1) {
    const id = uuid();
    const created = new Date(base + index * 60_000);
    getDb()
      .insert(notes)
      .values({
        id,
        userId,
        kind: "text",
        title: `${prefix} ${index + 1}`,
        body: `${prefix} Inhalt Nummer ${index + 1}.`,
        createdAt: created,
        updatedAt: created,
      })
      .run();
    ids.push(id);
  }
  return ids;
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-vault-mig-"));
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
  ownerId = await seedUser("mig_owner");
  otherId = await seedUser("mig_other");
  ownerToken = await login("mig_owner@vaultmig.test");
  otherToken = await login("mig_other@vaultmig.test");
});

describe("Migrationszentrum", () => {
  it("migriert Texte write-once, blendet Alt-Ansichten aus und löscht erst im zweiten Schritt", async () => {
    const fx = seedLegacySet(ownerId);

    const initial = await app.inject({ method: "GET", url: "/api/vault/migration/status", headers: headers(ownerToken) });
    expect(initial.statusCode).toBe(200);
    const before = initial.json();
    expect(before.mode).toBe("manual");
    expect(before.running).toBe(false);
    expect(before.totals).toMatchObject({ total: 5, inVault: 0, remaining: 5, errors: 0, cleaned: 0, deferred: 1 });
    expect(before.recordings).toMatchObject({ total: 1, migrated: 0, remaining: 1, deferred: false });
    const noteStats = before.domains.find((entry: { domain: string }) => entry.domain === "note");
    expect(noteStats).toMatchObject({ total: 2, inVault: 0, remaining: 2, errors: 0, deferred: 1 });
    expect(before.vault.entries).toBe(0);

    const start = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(start.statusCode).toBe(202);
    expect(start.json().run).toMatchObject({ status: "running", total: 4, processed: 0 });
    const afterRun = await waitForRun(ownerToken);
    expect(afterRun.run).toMatchObject({ status: "done", total: 4, processed: 4, migrated: 4, skipped: 0, failed: 0 });
    expect(afterRun.totals).toMatchObject({ total: 5, inVault: 4, remaining: 1, errors: 0, cleaned: 0, deferred: 1 });
    expect(afterRun.vault.entries).toBe(4);
    expect(afterRun.index.exists).toBe(true);

    // Inhalte der Rohdateien inklusive Frontmatter/Body/Kommentare.
    const noteDetail = await app.inject({
      method: "GET",
      url: `/api/vault/entries/note/${fx.noteTextId}`,
      headers: headers(ownerToken),
    });
    expect(noteDetail.statusCode).toBe(200);
    expect(noteDetail.json().body).toBe("Heute war ein guter Tag.\nZweite Zeile mit Zitronenfalter.");
    expect(noteDetail.json().frontmatter).toMatchObject({
      kind: "note",
      title: "Erster Gedanke",
      source: "legacy",
      source_id: fx.noteTextId,
      note_kind: "text",
    });
    expect(noteDetail.json().rawPath).toBe(rawNotePath(fx.noteTextId, fx.noteCreated));

    const entryDetail = await app.inject({
      method: "GET",
      url: `/api/vault/entries/journal_entry/${fx.entryId}`,
      headers: headers(ownerToken),
    });
    expect(entryDetail.json().body).toBe("Tagebucheintrag mit Inhalt.");
    expect(entryDetail.json().frontmatter).toMatchObject({ date: "2026-01-20", title: "Tagebuch 2026-01-20" });

    const answerDetail = await app.inject({
      method: "GET",
      url: `/api/vault/entries/journal_answer/${fx.answerId}`,
      headers: headers(ownerToken),
    });
    expect(answerDetail.json().body).toBe("Antwort Text.");
    expect(answerDetail.json().frontmatter).toMatchObject({
      date: "2026-01-20",
      question_id: fx.questionId,
      question: "Was lief gut?",
    });

    const meditationDetail = await app.inject({
      method: "GET",
      url: `/api/vault/entries/meditation/${fx.sessionId}`,
      headers: headers(ownerToken),
    });
    expect(meditationDetail.json().body).toContain("Ruhig und konzentriert.");
    expect(meditationDetail.json().body).toContain("## Kommentare");
    expect(meditationDetail.json().body).toContain("Kommentar eins.");
    expect(meditationDetail.json().body).toContain("Kommentar zwei.");
    expect(meditationDetail.json().frontmatter).toMatchObject({
      actual_duration_sec: 540,
      planned_duration_sec: 600,
      concentration: 4,
    });

    // Manifest + Verifikation.
    const manifest = readManifest(ownerId);
    expect(manifest).toHaveLength(4);
    for (const item of manifest) {
      const file = path.join(userVaultDir(ownerId), ...item.path.split("/"));
      expect(existsSync(file)).toBe(true);
      expect(createHash("sha256").update(readFileSync(file)).digest("hex")).toBe(item.sha256);
    }
    const verify = await app.inject({ method: "POST", url: "/api/vault/verify", headers: headers(ownerToken) });
    expect(verify.json()).toMatchObject({ checked: 4, ok: true, mismatches: [], missing: [] });

    // Notizen bleiben sichtbar: Die migrierte Textnotiz kommt schreibgeschützt
    // aus dem Vault-Archiv, die noch nicht migrierte Audio-Notiz aus der Alt-Tabelle.
    const notesList = await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) });
    expect(notesList.json().items.map((item: { id: string }) => item.id)).toEqual([
      fx.noteAudioId,
      fx.noteTextId,
    ]);
    expect(notesList.json().items[1]).toMatchObject({ id: fx.noteTextId, archived: true });
    const archivedNote = await app.inject({ method: "GET", url: `/api/notes/${fx.noteTextId}`, headers: headers(ownerToken) });
    expect(archivedNote.statusCode).toBe(200);
    expect(archivedNote.json()).toMatchObject({ id: fx.noteTextId, archived: true, title: "Erster Gedanke" });
    const patchArchived = await app.inject({
      method: "PATCH",
      url: `/api/notes/${fx.noteTextId}`,
      headers: headers(ownerToken),
      payload: { body: "Versuch" },
    });
    expect(patchArchived.statusCode).toBe(404);
    const audioNote = await app.inject({ method: "GET", url: `/api/notes/${fx.noteAudioId}`, headers: headers(ownerToken) });
    expect(audioNote.statusCode).toBe(200);

    const day = await app.inject({ method: "GET", url: "/api/journal/day?date=2026-01-20", headers: headers(ownerToken) });
    expect(day.statusCode).toBe(200);
    expect(day.json().entries).toEqual([]);
    expect(day.json().questions[0].answer).toBeNull();
    const answerWrite = await app.inject({
      method: "PUT",
      url: "/api/journal/answers",
      headers: headers(ownerToken),
      payload: { questionId: fx.questionId, date: "2026-01-20", text: "Neuer Versuch" },
    });
    expect(answerWrite.statusCode).toBe(409);
    expect(answerWrite.json().error.code).toBe("VAULT_MIGRATED");
    const patchEntry = await app.inject({
      method: "PATCH",
      url: `/api/journal/entries/${fx.entryId}`,
      headers: headers(ownerToken),
      payload: { text: "Versuch" },
    });
    expect(patchEntry.statusCode).toBe(404);

    const sessions = await app.inject({ method: "GET", url: "/api/meditation/sessions", headers: headers(ownerToken) });
    expect(sessions.statusCode).toBe(200);
    // Migrierte Meditationen sind nicht mehr unsichtbar: Sie kommen
    // schreibgeschützt aus dem Vault und erscheinen genau einmal.
    expect(sessions.json().sessions).toHaveLength(1);
    expect(sessions.json().sessions[0]).toMatchObject({
      id: fx.sessionId,
      archived: true,
      actualDurationSec: 540,
      plannedDurationSec: 600,
      concentration: 4,
      note: "Ruhig und konzentriert.",
      recordings: [],
      rawPath: meditationDetail.json().rawPath,
    });
    expect(sessions.json().sessions[0].comments.map((comment: { text: string }) => comment.text)).toEqual([
      "Kommentar eins.",
      "Kommentar zwei.",
    ]);
    expect(sessions.json().stats.totalSessions).toBe(1);
    expect(sessions.json().stats.totalMinutes).toBe(9);
    const medStats = await app.inject({ method: "GET", url: "/api/meditation/stats", headers: headers(ownerToken) });
    expect(medStats.json().totalSessions).toBe(1);
    const rangeStats = await app.inject({
      method: "GET",
      url: "/api/stats/meditation?range=custom&from=2026-01-01&to=2026-01-31",
      headers: headers(ownerToken),
    });
    expect(rangeStats.statusCode).toBe(200);
    expect(rangeStats.json().totals.sessions).toBe(1);
    expect(rangeStats.json().totals.minutes).toBe(9);
    expect(rangeStats.json().totals.comments).toBe(2);
    const patchSession = await app.inject({
      method: "PATCH",
      url: `/api/meditation/sessions/${fx.sessionId}`,
      headers: headers(ownerToken),
      payload: { note: "Versuch" },
    });
    expect(patchSession.statusCode).toBe(404);

    // Suchindex findet die migrierten Inhalte, aber keine Alt-Duplikate.
    const search = await app.inject({
      method: "GET",
      url: "/api/vault/search?q=Zitronenfalter",
      headers: headers(ownerToken),
    });
    expect(search.json().results[0].path).toBe(noteDetail.json().rawPath);

    // Zweiter Lauf ist idempotent: nichts zu tun, Dateien unverändert.
    const hashesBefore = manifest.map((item) => `${item.path}:${item.sha256}`);
    const rerun = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(rerun.statusCode).toBe(202);
    expect(rerun.json().run.total).toBe(0);
    const afterRerun = await waitForRun(ownerToken);
    expect(afterRerun.run).toMatchObject({ status: "done", total: 0, processed: 0, migrated: 0, skipped: 0 });
    expect(afterRerun.vault.entries).toBe(4);
    expect(readManifest(ownerId).map((item) => `${item.path}:${item.sha256}`)).toEqual(hashesBefore);

    // Cleanup: zweiter, bewusster Schritt – löscht nur die verifizierten Alt-Kopien.
    const cleanup = await app.inject({ method: "POST", url: "/api/vault/migration/cleanup", headers: headers(ownerToken) });
    expect(cleanup.statusCode).toBe(200);
    expect(cleanup.json()).toMatchObject({
      deleted: { notes: 1, journalEntries: 1, journalAnswers: 1, meditationSessions: 1, meditationComments: 2 },
      skippedWithRecordings: 0,
      skippedUnverified: 0,
      cleaned: 4,
    });
    expect(countRows("notes")).toBe(1); // Audio-Notiz bleibt bis Phase 4
    expect(countRows("journal_entries")).toBe(0);
    expect(countRows("journal_answers")).toBe(0);
    expect(countRows("meditation_sessions")).toBe(0);
    expect(countRows("meditation_comments")).toBe(0);

    // Auch nach dem Cleanup bleibt die archivierte Sitzung aus dem Vault sichtbar.
    const sessionsAfterCleanup = await app.inject({
      method: "GET",
      url: "/api/meditation/sessions",
      headers: headers(ownerToken),
    });
    expect(sessionsAfterCleanup.json().sessions).toHaveLength(1);
    expect(sessionsAfterCleanup.json().sessions[0]).toMatchObject({
      id: fx.sessionId,
      archived: true,
      note: "Ruhig und konzentriert.",
    });
    expect(sessionsAfterCleanup.json().sessions[0].comments.map((comment: { text: string }) => comment.text)).toEqual([
      "Kommentar eins.",
      "Kommentar zwei.",
    ]);
    expect(sessionsAfterCleanup.json().stats.totalSessions).toBe(1);

    // Vault-Dateien und Manifest bleiben nach dem Cleanup unangetastet.
    for (const item of manifest) {
      const file = path.join(userVaultDir(ownerId), ...item.path.split("/"));
      expect(existsSync(file)).toBe(true);
      expect(createHash("sha256").update(readFileSync(file)).digest("hex")).toBe(item.sha256);
    }
    const verifyAfter = await app.inject({ method: "POST", url: "/api/vault/verify", headers: headers(ownerToken) });
    expect(verifyAfter.json()).toMatchObject({ checked: 4, ok: true });

    const finalStatus = (await app.inject({
      method: "GET",
      url: "/api/vault/migration/status",
      headers: headers(ownerToken),
    })).json();
    expect(finalStatus.totals).toMatchObject({ total: 5, inVault: 4, remaining: 1, errors: 0, cleaned: 4, deferred: 1 });
    expect(finalStatus.vault.entries).toBe(4);

    const cleanupAgain = await app.inject({ method: "POST", url: "/api/vault/migration/cleanup", headers: headers(ownerToken) });
    expect(cleanupAgain.json()).toMatchObject({ cleaned: 0, skippedUnverified: 0, skippedWithRecordings: 0 });

    // Git: versioniert Wiki/Reviews, nie Raw.
    await waitForRun(ownerToken);
    const tracked = await listVaultGitFiles(ownerId);
    expect(tracked).toContain("wiki/index.md");
    expect(tracked.some((file) => file.startsWith("raw/"))).toBe(false);
    expect((await getVaultGitLog(ownerId)).length).toBeGreaterThanOrEqual(1);
  });

  it("bricht deterministisch ab und setzt die Migration beim nächsten Lauf fort", async () => {
    const ids = seedTextNotes(ownerId, 4);
    let calls = 0;
    configureVaultMigrationForTests({
      beforeItem: () => {
        calls += 1;
        if (calls === 2) abortVaultMigration(ownerId);
      },
    });

    const start = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(start.statusCode).toBe(202);
    expect(start.json().run.total).toBe(4);
    const aborted = await waitForRun(ownerToken);
    expect(aborted.run).toMatchObject({ status: "aborted", processed: 1, migrated: 1, failed: 0 });
    expect(aborted.totals).toMatchObject({ total: 4, inVault: 1, remaining: 3, errors: 0 });
    expect(aborted.vault.entries).toBe(1);

    // Der migrierte Eintrag bleibt als Archiv sichtbar; drei sind noch normal bearbeitbar.
    const legacy = await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) });
    const legacyItems = legacy.json().items as Array<{ id: string; archived: boolean }>;
    expect(legacyItems).toHaveLength(4);
    expect(legacyItems.filter((item) => item.archived)).toHaveLength(1);
    expect(legacyItems.filter((item) => !item.archived).map((item) => item.id).sort()).toEqual(
      ids.slice(1).sort()
    );

    configureVaultMigrationForTests(null);
    const resume = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(resume.statusCode).toBe(202);
    expect(resume.json().run.total).toBe(3);
    const done = await waitForRun(ownerToken);
    expect(done.run).toMatchObject({ status: "done", total: 3, processed: 3, migrated: 3, skipped: 0, failed: 0 });
    expect(done.totals).toMatchObject({ total: 4, inVault: 4, remaining: 0, errors: 0 });

    const entries = await app.inject({ method: "GET", url: "/api/vault/entries", headers: headers(ownerToken) });
    expect(entries.json().total).toBe(4);
    expect(entries.json().items.map((item: { id: string }) => item.id).sort()).toEqual([...ids].sort());
    const verify = await app.inject({ method: "POST", url: "/api/vault/verify", headers: headers(ownerToken) });
    expect(verify.json()).toMatchObject({ checked: 4, ok: true });
  });

  it("verweigert parallele Läufe und Cleanup während der Migration, Abort funktioniert", async () => {
    seedTextNotes(ownerId, 1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    configureVaultMigrationForTests({ beforeItem: async () => { await gate; } });

    const first = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(first.statusCode).toBe(202);
    const second = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe("VAULT_MIGRATION_RUNNING");
    const cleanupBlocked = await app.inject({ method: "POST", url: "/api/vault/migration/cleanup", headers: headers(ownerToken) });
    expect(cleanupBlocked.statusCode).toBe(409);
    expect(cleanupBlocked.json().error.code).toBe("VAULT_MIGRATION_RUNNING");

    const abort = await app.inject({ method: "POST", url: "/api/vault/migration/abort", headers: headers(ownerToken) });
    expect(abort.json()).toEqual({ aborted: true });
    release();
    const stopped = await waitForRun(ownerToken);
    expect(stopped.run.status).toBe("aborted");
    expect(stopped.run.processed).toBe(0);
    expect(stopped.vault.entries).toBe(0);

    const abortIdle = await app.inject({ method: "POST", url: "/api/vault/migration/abort", headers: headers(ownerToken) });
    expect(abortIdle.json()).toEqual({ aborted: false });

    // Nach dem Abbruch ist ein neuer Lauf sofort möglich.
    configureVaultMigrationForTests(null);
    const restart = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(restart.statusCode).toBe(202);
    const done = await waitForRun(ownerToken);
    expect(done.run).toMatchObject({ status: "done", total: 1, migrated: 1, failed: 0 });
  });

  it("unterstützt den Auto-Modus inklusive Hintergrund-Scheduler und manuellen Modus", async () => {
    seedTextNotes(ownerId, 1, "Auto");
    const auto = await app.inject({
      method: "PUT",
      url: "/api/vault/migration/settings",
      headers: headers(ownerToken),
      payload: { mode: "auto" },
    });
    expect(auto.statusCode).toBe(200);
    expect(auto.json().mode).toBe("auto");
    expect(auto.json().started).toBe(true);
    const afterAuto = await waitForRun(ownerToken);
    expect(afterAuto.mode).toBe("auto");
    expect(afterAuto.run).toMatchObject({ status: "done", migrated: 1 });
    expect(afterAuto.totals.inVault).toBe(1);

    // Scheduler-Durchlauf: Nutzer mit Modus auto und offenen Alt-Daten wird gestartet.
    seedTextNotes(otherId, 1, "Scheduler");
    getDb()
      .insert(vaultMigrationSettings)
      .values({ userId: otherId, mode: "auto", updatedAt: new Date() })
      .run();
    const started = await runVaultAutoMigrationTick();
    expect(started).toContain(otherId);
    const otherStatus = await waitForRun(otherToken);
    expect(otherStatus.run).toMatchObject({ status: "done", migrated: 1 });
    expect(otherStatus.totals.inVault).toBe(1);

    // Manueller Modus: neue Alt-Daten werden nicht automatisch migriert.
    const manual = await app.inject({
      method: "PUT",
      url: "/api/vault/migration/settings",
      headers: headers(ownerToken),
      payload: { mode: "manual" },
    });
    expect(manual.json().mode).toBe("manual");
    seedTextNotes(ownerId, 1, "Manuell");
    const tick = await runVaultAutoMigrationTick();
    expect(tick).not.toContain(ownerId);
    const manualStatus = (await app.inject({
      method: "GET",
      url: "/api/vault/migration/status",
      headers: headers(ownerToken),
    })).json();
    expect(manualStatus.running).toBe(false);
    expect(manualStatus.totals.remaining).toBe(1);
    expect(manualStatus.totals.inVault).toBe(1);
  });

  it("markiert beim Neustart unterbrochene Läufe als fehlgeschlagen", async () => {
    seedTextNotes(ownerId, 1);
    getDb()
      .insert(vaultMigrationRuns)
      .values({
        id: uuid(),
        userId: ownerId,
        status: "running",
        total: 1,
        processed: 0,
        migrated: 0,
        skipped: 0,
        failed: 0,
        error: null,
        startedAt: new Date(),
        finishedAt: null,
      })
      .run();
    const statusBefore = (await app.inject({
      method: "GET",
      url: "/api/vault/migration/status",
      headers: headers(ownerToken),
    })).json();
    expect(statusBefore.running).toBe(false);
    expect(statusBefore.run.status).toBe("failed");
    expect(statusBefore.run.error).toContain("unterbrochen");

    const recovered = recoverInterruptedVaultRuns();
    expect(recovered).toBeGreaterThanOrEqual(1);
    const row = getDb()
      .select()
      .from(vaultMigrationRuns)
      .where((await import("drizzle-orm")).eq(vaultMigrationRuns.id, statusBefore.run.id))
      .get();
    expect(row?.status).toBe("failed");
  });

  it("protokolliert Rohkonflikte pro Eintrag und ermöglicht nach Behebung die Fortsetzung", async () => {
    const ids = seedTextNotes(ownerId, 2, "Konflikt");
    const first = getDb().select().from(notes).where((await import("drizzle-orm")).eq(notes.id, ids[0])).get()!;
    const conflictingPath = rawNotePath(ids[0], first.createdAt);
    const conflictFile = path.join(userVaultDir(ownerId), ...conflictingPath.split("/"));
    const fs = await import("node:fs");
    fs.mkdirSync(path.dirname(conflictFile), { recursive: true });
    writeFileSync(conflictFile, "Fremder, bereits vorhandener Inhalt\n", "utf8");

    const start = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(start.statusCode).toBe(202);
    const after = await waitForRun(ownerToken);
    expect(after.run).toMatchObject({ status: "done", total: 2, processed: 2, migrated: 1, failed: 1 });
    expect(after.totals).toMatchObject({ total: 2, inVault: 1, remaining: 1, errors: 1 });

    // Fehlerhafte Alt-Notiz bleibt bearbeitbar; die erfolgreiche ist als Archiv sichtbar.
    const legacy = await app.inject({ method: "GET", url: "/api/notes", headers: headers(ownerToken) });
    const conflictItems = legacy.json().items as Array<{ id: string; archived: boolean }>;
    expect(conflictItems.map((item) => item.id).sort()).toEqual([...ids].sort());
    expect(conflictItems.find((item) => item.id === ids[0])?.archived).toBe(false);
    expect(conflictItems.find((item) => item.id === ids[1])?.archived).toBe(true);

    // Unveränderte Konfliktdatei bleibt erhalten (write-once).
    expect(readFileSync(conflictFile, "utf8")).toBe("Fremder, bereits vorhandener Inhalt\n");

    // Cleanup löscht nur den verifizierten Eintrag.
    const cleanup = await app.inject({ method: "POST", url: "/api/vault/migration/cleanup", headers: headers(ownerToken) });
    expect(cleanup.json()).toMatchObject({ cleaned: 1, skippedUnverified: 0 });
    expect(cleanup.json().deleted.notes).toBe(1);
    expect(countRows("notes")).toBe(1);

    // Konflikt beheben (Datei entfernen), dann setzt der nächste Lauf den Eintrag fort.
    rmSync(conflictFile, { force: true });
    const rerun = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(rerun.json().run.total).toBe(1);
    const recovered = await waitForRun(ownerToken);
    expect(recovered.run).toMatchObject({ status: "done", total: 1, processed: 1, migrated: 1, failed: 0 });
    expect(recovered.totals).toMatchObject({ total: 2, inVault: 2, remaining: 0, errors: 0 });
    const entries = await app.inject({ method: "GET", url: "/api/vault/entries", headers: headers(ownerToken) });
    expect(entries.json().total).toBe(2);
    const verify = await app.inject({ method: "POST", url: "/api/vault/verify", headers: headers(ownerToken) });
    expect(verify.json()).toMatchObject({ checked: 2, ok: true });
  });

  it("löscht keine Alt-Kopie, wenn die Rohdatei nach der Migration manipuliert wurde", async () => {
    seedTextNotes(ownerId, 2, "Manipuliert");
    const start = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(ownerToken) });
    expect(start.statusCode).toBe(202);
    const done = await waitForRun(ownerToken);
    expect(done.run).toMatchObject({ status: "done", migrated: 2, failed: 0 });

    const manifest = readManifest(ownerId);
    expect(manifest).toHaveLength(2);
    const tampered = manifest[0];
    const tamperedFile = path.join(userVaultDir(ownerId), ...tampered.path.split("/"));
    const original = readFileSync(tamperedFile);
    writeFileSync(tamperedFile, Buffer.concat([original, Buffer.from("\nManipuliert\n", "utf8")]));

    const verify = await app.inject({ method: "POST", url: "/api/vault/verify", headers: headers(ownerToken) });
    expect(verify.json().ok).toBe(false);
    expect(verify.json().mismatches.some((item: { path: string }) => item.path === tampered.path)).toBe(true);

    const cleanup = await app.inject({ method: "POST", url: "/api/vault/migration/cleanup", headers: headers(ownerToken) });
    expect(cleanup.json()).toMatchObject({ skippedUnverified: 1, cleaned: 1 });
    expect(cleanup.json().deleted.notes).toBe(1);
    // Beide Alt-Notizen existieren noch: eine unverifizierte, eine bereits bereinigt.
    expect(countRows("notes")).toBe(1);
    const entries = await app.inject({ method: "GET", url: "/api/vault/entries", headers: headers(ownerToken) });
    expect(entries.json().total).toBe(2);
    expect(readRawBuffer(ownerId, tampered.path)).not.toBeNull();

    // Nach Wiederherstellung der Originaldatei ist die Verifikation wieder grün
    // und der zweite Cleanup löscht die letzte Alt-Kopie.
    writeFileSync(tamperedFile, original);
    const recovered = await app.inject({ method: "POST", url: "/api/vault/verify", headers: headers(ownerToken) });
    expect(recovered.json()).toMatchObject({ ok: true, checked: 2 });
    const again = await app.inject({ method: "POST", url: "/api/vault/migration/cleanup", headers: headers(ownerToken) });
    expect(again.json()).toMatchObject({ cleaned: 1, skippedUnverified: 0 });
    expect(again.json().deleted.notes).toBe(1);
    expect(countRows("notes")).toBe(0);
    const third = await app.inject({ method: "POST", url: "/api/vault/migration/cleanup", headers: headers(ownerToken) });
    expect(third.json()).toMatchObject({ cleaned: 0, skippedUnverified: 0 });
  });

  it("isoliert Migration, Statistik und Cleanup strikt pro Nutzer", async () => {
    seedLegacySet(ownerId);
    // Andere Nutzer haben keine Alt-Daten und sehen nichts von der Migration des Eigentümers.
    const status = (await app.inject({
      method: "GET",
      url: "/api/vault/migration/status",
      headers: headers(otherToken),
    })).json();
    expect(status.totals).toMatchObject({ total: 0, inVault: 0, remaining: 0, errors: 0, cleaned: 0, deferred: 0 });
    expect(status.recordings.total).toBe(0);

    const cleanup = await app.inject({ method: "POST", url: "/api/vault/migration/cleanup", headers: headers(ownerToken) });
    expect(cleanup.statusCode).toBe(200); // noch nichts migriert → nichts zu löschen
    expect(cleanup.json().cleaned).toBe(0);
    expect(countRows("notes")).toBe(2);

    // Auch ein Admin (hier: anderer Nutzer) kann die Migration des Eigentümers nicht starten/abbrechen.
    const otherStart = await app.inject({ method: "POST", url: "/api/vault/migration/run", headers: headers(otherToken) });
    expect(otherStart.statusCode).toBe(202);
    expect(otherStart.json().run.total).toBe(0);
    await waitForRun(otherToken);
    expect(readManifest(ownerId)).toHaveLength(0);
    expect(countRows("notes")).toBe(2);
  });
});
