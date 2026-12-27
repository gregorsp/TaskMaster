import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomBytes, scrypt } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { v7 as uuid } from "uuid";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { getDb, getRawDb, initDb } from "../src/db/client.js";
import {
  agentProposalActions,
  agentProposals,
  categories,
  contexts,
  journalAnswers,
  journalEntries,
  journalQuestions,
  meditationComments,
  meditationSessions,
  mindmapBoards,
  notes,
  recordings,
  taskAssignees,
  taskCategories,
  taskContexts,
  taskEvents,
  taskLinks,
  taskOccurrences,
  tasks,
  transcriptRevisions,
  transcriptSegments,
  transcriptionJobs,
  userAiKeys,
  userAiModelSettings,
  userAudioSettings,
  userEntityAiSettings,
  users,
} from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureVaultRootForTests, userVaultDir } from "../src/modules/vault/vault.paths.js";
import { audioFilePath } from "../src/modules/recordings/audio.storage.js";
import { appendChunk, createRecording } from "../src/modules/recordings/recordings.service.js";

const PASSWORD = "accountdel12345";

let app: FastifyInstance;
let vaultRoot: string;
let adminId: string;
let adminToken: string;
let doomedId: string;
let doomedToken: string;
let otherId: string;
let otherToken: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)));
  });
}

function headers(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function seedUser(username: string, isAdmin = false): Promise<string> {
  const id = uuid();
  const salt = randomBytes(16).toString("hex");
  getDb()
    .insert(users)
    .values({
      id,
      username,
      email: `${username}@accountdel.test`,
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: username,
      isAdmin,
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

function count(table: string, where: string): number {
  return getRawDb().exec(`SELECT COUNT(*) FROM ${table} WHERE ${where}`)[0].values[0][0] as number;
}

function ids(table: string): string[] {
  return (getRawDb().exec(`SELECT id FROM ${table}`)[0]?.values ?? []).map((row) => String(row[0]));
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-account-deletion-"));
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
  adminId = await seedUser("del_admin", true);
  doomedId = await seedUser("del_doomed");
  otherId = await seedUser("del_other");
  adminToken = await login("del_admin@accountdel.test");
  doomedToken = await login("del_doomed@accountdel.test");
  otherToken = await login("del_other@accountdel.test");
});

describe("Kontolöschung und Datenbereinigung", () => {
  it("löscht alle Daten des Kontos transaktional, erhält fremde Daten und entfernt Dateien", async () => {
    const db = getDb();
    const now = new Date("2026-12-01T10:00:00.000Z");

    // --- Aufgaben: eigenes Projekt, fremde Unteraufgabe darunter, fremde Aufgabe mit Konto-Bezügen ---
    const taskDoomed = uuid();
    const taskDoomedSubByOther = uuid();
    const taskOther = uuid();
    const taskOtherSubByDoomed = uuid();
    const taskOtherSubByOther = uuid();
    const taskUnrelated = uuid();
    db.insert(tasks)
      .values([
        { id: taskDoomed, title: "Doomed-Projekt", createdById: doomedId, completedById: doomedId, createdAt: now },
        { id: taskDoomedSubByOther, title: "Fremde Unteraufgabe", createdById: otherId, parentId: taskDoomed, createdAt: now },
        { id: taskOther, title: "Andere Aufgabe", createdById: otherId, completedById: doomedId, createdAt: now },
        { id: taskOtherSubByDoomed, title: "Konto-Unteraufgabe", createdById: doomedId, parentId: taskOther, createdAt: now },
        { id: taskOtherSubByOther, title: "Eigene Unteraufgabe", createdById: otherId, parentId: taskOther, createdAt: now },
        { id: taskUnrelated, title: "Unbeteiligte Aufgabe", createdById: otherId, createdAt: now },
      ])
      .run();
    db.insert(taskAssignees)
      .values([
        { taskId: taskDoomed, userId: doomedId },
        { taskId: taskDoomed, userId: otherId },
        { taskId: taskOther, userId: otherId },
        { taskId: taskOther, userId: doomedId },
        { taskId: taskUnrelated, userId: otherId },
      ])
      .run();
    const catDoomed = uuid();
    const catOther = uuid();
    db.insert(categories)
      .values([
        { id: catDoomed, name: "Konto-Kategorie", color: "#112233", createdById: doomedId, createdAt: now },
        { id: catOther, name: "Fremde Kategorie", color: "#445566", createdById: otherId, createdAt: now },
      ])
      .run();
    const ctxDoomed = uuid();
    const ctxOther = uuid();
    db.insert(contexts)
      .values([
        { id: ctxDoomed, name: "Konto-Kontext", color: "#112233", createdById: doomedId, createdAt: now },
        { id: ctxOther, name: "Fremder Kontext", color: "#445566", createdById: otherId, createdAt: now },
      ])
      .run();
    db.insert(taskCategories)
      .values([
        { taskId: taskDoomed, categoryId: catDoomed },
        { taskId: taskDoomed, categoryId: catOther },
        { taskId: taskOther, categoryId: catDoomed },
        { taskId: taskOther, categoryId: catOther },
      ])
      .run();
    db.insert(taskContexts)
      .values([
        { taskId: taskDoomed, contextId: ctxDoomed },
        { taskId: taskOther, contextId: ctxDoomed },
        { taskId: taskOther, contextId: ctxOther },
      ])
      .run();
    const evDoomedOnOwn = uuid();
    const evOtherOnDoomed = uuid();
    const evDoomedOnOther = uuid();
    const evOtherOnOther = uuid();
    db.insert(taskEvents)
      .values([
        { id: evDoomedOnOwn, taskId: taskDoomed, userId: doomedId, type: "comment", content: "Konto-Kommentar", createdAt: now },
        { id: evOtherOnDoomed, taskId: taskDoomed, userId: otherId, type: "comment", content: "Fremder Kommentar", createdAt: now },
        { id: evDoomedOnOther, taskId: taskOther, userId: doomedId, type: "comment", content: "Kommentar auf fremder Aufgabe", createdAt: now },
        { id: evOtherOnOther, taskId: taskOther, userId: otherId, type: "comment", content: "Bleibt", createdAt: now },
      ])
      .run();
    db.insert(taskLinks).values([{ taskIdA: taskDoomed, taskIdB: taskOther, createdAt: now }]).run();
    const occDoomedTask = uuid();
    const occOtherDoneByDoomed = uuid();
    const occOtherDoneByOther = uuid();
    db.insert(taskOccurrences)
      .values([
        { id: occDoomedTask, taskId: taskDoomed, occurrenceDate: now, completedById: otherId, createdAt: now },
        { id: occOtherDoneByDoomed, taskId: taskOther, occurrenceDate: now, isCompleted: true, completedById: doomedId, createdAt: now },
        {
          id: occOtherDoneByOther,
          taskId: taskOther,
          occurrenceDate: new Date(now.getTime() + 86_400_000),
          isCompleted: true,
          completedById: otherId,
          createdAt: now,
        },
      ])
      .run();

    // --- Altdaten: Notizen, Tagebuch, Meditation, Mindmaps ---
    const noteDoomed = uuid();
    const noteOther = uuid();
    db.insert(notes)
      .values([
        { id: noteDoomed, userId: doomedId, kind: "audio", title: "Konto-Notiz", body: "Klartext des Kontos", createdAt: now, updatedAt: now },
        { id: noteOther, userId: otherId, kind: "audio", title: "Fremde Notiz", body: "Bleibt", createdAt: now, updatedAt: now },
      ])
      .run();
    const questionDoomed = uuid();
    const questionOther = uuid();
    db.insert(journalQuestions)
      .values([
        { id: questionDoomed, userId: doomedId, text: "Konto-Frage", position: 0, createdAt: now },
        { id: questionOther, userId: otherId, text: "Fremde Frage", position: 0, createdAt: now },
      ])
      .run();
    const entryDoomed = uuid();
    const entryOther = uuid();
    db.insert(journalEntries)
      .values([
        { id: entryDoomed, userId: doomedId, entryDate: "2026-12-01", text: "Konto-Tagebuch", createdAt: now, updatedAt: now },
        { id: entryOther, userId: otherId, entryDate: "2026-12-01", text: "Fremdes Tagebuch", createdAt: now, updatedAt: now },
      ])
      .run();
    const answerDoomed = uuid();
    const answerOther = uuid();
    db.insert(journalAnswers)
      .values([
        { id: answerDoomed, userId: doomedId, questionId: questionDoomed, answerDate: "2026-12-01", text: "Konto-Antwort", createdAt: now, updatedAt: now },
        { id: answerOther, userId: otherId, questionId: questionOther, answerDate: "2026-12-01", text: "Fremde Antwort", createdAt: now, updatedAt: now },
      ])
      .run();
    const sessionDoomed = uuid();
    const sessionOther = uuid();
    db.insert(meditationSessions)
      .values([
        { id: sessionDoomed, userId: doomedId, startedAt: now, actualDurationSec: 600, createdAt: now },
        { id: sessionOther, userId: otherId, startedAt: now, actualDurationSec: 600, createdAt: now },
      ])
      .run();
    const commentByDoomedOnOwn = uuid();
    const commentByOtherOnDoomed = uuid();
    const commentByDoomedOnOther = uuid();
    const commentByOtherOnOwn = uuid();
    db.insert(meditationComments)
      .values([
        { id: commentByDoomedOnOwn, userId: doomedId, sessionId: sessionDoomed, text: "Konto-Kommentar", createdAt: now },
        { id: commentByOtherOnDoomed, userId: otherId, sessionId: sessionDoomed, text: "Fremder Kommentar auf Konto-Session", createdAt: now },
        { id: commentByDoomedOnOther, userId: doomedId, sessionId: sessionOther, text: "Konto-Kommentar auf fremder Session", createdAt: now },
        { id: commentByOtherOnOwn, userId: otherId, sessionId: sessionOther, text: "Bleibt", createdAt: now },
      ])
      .run();
    const boardDoomed = uuid();
    const boardOther = uuid();
    db.insert(mindmapBoards)
      .values([
        { id: boardDoomed, userId: doomedId, title: "Konto-Board", nodes: "{}", createdAt: now, updatedAt: now },
        { id: boardOther, userId: otherId, title: "Fremdes Board", nodes: "{}", createdAt: now, updatedAt: now },
      ])
      .run();

    // --- Aufnahmen mit Staging-Datei, Job, Segmenten und Rohtranskript-Revision ---
    const doomedRecording = createRecording(doomedId, "note", noteDoomed, {
      mimeType: "audio/ogg;codecs=opus",
      startedAt: now,
    });
    appendChunk(doomedId, doomedRecording.id, 0, Buffer.from("doomed-audio"));
    const otherRecording = createRecording(otherId, "note", noteOther, {
      mimeType: "audio/ogg;codecs=opus",
      startedAt: now,
    });
    appendChunk(otherId, otherRecording.id, 0, Buffer.from("other-audio"));
    const doomedRecRow = db.select().from(recordings).where(eq(recordings.id, doomedRecording.id)).get()!;
    const otherRecRow = db.select().from(recordings).where(eq(recordings.id, otherRecording.id)).get()!;
    const doomedAudioFile = audioFilePath(doomedRecRow.filename);
    const otherAudioFile = audioFilePath(otherRecRow.filename);
    expect(existsSync(doomedAudioFile)).toBe(true);
    expect(existsSync(otherAudioFile)).toBe(true);
    const revisionDoomed = uuid();
    const revisionOther = uuid();
    db.insert(transcriptRevisions)
      .values([
        { id: revisionDoomed, recordingId: doomedRecording.id, revision: 1, rawPath: "raw/transcripts/2026/a.md", backend: "parakeet", createdAt: now },
        { id: revisionOther, recordingId: otherRecording.id, revision: 1, rawPath: "raw/transcripts/2026/b.md", backend: "parakeet", createdAt: now },
      ])
      .run();
    db.insert(transcriptSegments)
      .values([
        { id: uuid(), recordingId: doomedRecording.id, idx: 0, startMs: 0, endMs: 1000, text: "Konto-Transkript" },
        { id: uuid(), recordingId: otherRecording.id, idx: 0, startMs: 0, endMs: 1000, text: "Fremdes Transkript" },
      ])
      .run();

    // --- KI-/Einstellungs-/Vorschlagsdaten ---
    const proposalDoomed = uuid();
    const proposalActionDoomed = uuid();
    db.insert(agentProposals)
      .values({
        id: proposalDoomed,
        userId: doomedId,
        title: "Konto-Vorschlag",
        baseFingerprint: "fp",
        digest: "digest",
        actionCount: 1,
        expiresAt: new Date(now.getTime() + 3_600_000),
        createdAt: now,
      })
      .run();
    db.insert(agentProposalActions)
      .values({
        id: proposalActionDoomed,
        proposalId: proposalDoomed,
        position: 0,
        type: "update_task",
        inputJson: "{}",
        summary: "Test",
        effectsJson: "[]",
      })
      .run();
    db.insert(userAudioSettings).values({ userId: doomedId, updatedAt: now }).run();
    db.insert(userAiModelSettings)
      .values({ userId: doomedId, provider: "gwdg", model: "glm-5.3", toolModel: "qwen3.6-35b-a3b", updatedAt: now.getTime() })
      .run();
    db.insert(userEntityAiSettings)
      .values({ userId: doomedId, enabled: 1, analysisProvider: "gwdg", updatedAt: now.getTime() })
      .run();
    const keyRes = await app.inject({
      method: "PUT",
      url: "/api/auth/me/ai-key",
      headers: headers(doomedToken),
      payload: { provider: "gwdg", key: "gwdg-account-delete-test-key-123456" },
    });
    expect(keyRes.statusCode).toBe(200);

    // --- Eigener Vault (Notiz + kompiliertes Wiki) und fremder Vault ---
    const vaultDoomed = await app.inject({
      method: "POST",
      url: "/api/vault/entries",
      headers: headers(doomedToken),
      payload: { kind: "note", title: "Vault-Notiz", body: "Vault-Inhalt des Kontos. #Teamarbeit" },
    });
    expect(vaultDoomed.statusCode).toBe(201);
    const compileDoomed = await app.inject({
      method: "POST",
      url: "/api/vault/wiki/compile",
      headers: headers(doomedToken),
      payload: {},
    });
    expect(compileDoomed.statusCode).toBe(200);
    const vaultOther = await app.inject({
      method: "POST",
      url: "/api/vault/entries",
      headers: headers(otherToken),
      payload: { kind: "note", title: "Fremde Vault-Notiz", body: "Bleibt im fremden Vault." },
    });
    expect(vaultOther.statusCode).toBe(201);
    expect(existsSync(userVaultDir(doomedId))).toBe(true);
    expect(existsSync(userVaultDir(otherId))).toBe(true);

    // --- Löschen durch Admin ---
    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/users/${doomedId}`,
      headers: headers(adminToken),
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.json()).toEqual({ ok: true });

    // Konto und direkte Nutzerdaten sind weg.
    expect(count("users", `id = '${doomedId}'`)).toBe(0);
    expect(count("notes", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("user_ai_keys", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("user_ai_model_settings", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("user_entity_ai_settings", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("user_audio_settings", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("agent_proposals", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("agent_proposal_actions", `proposal_id = '${proposalDoomed}'`)).toBe(0);
    expect(count("journal_questions", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("journal_entries", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("journal_answers", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("meditation_sessions", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("meditation_comments", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("mindmap_boards", `user_id = '${doomedId}'`)).toBe(0);

    // Eigene Aufgaben samt Abhängigkeiten sind weg.
    const remainingTaskIds = ids("tasks");
    expect(remainingTaskIds).not.toContain(taskDoomed);
    expect(remainingTaskIds).not.toContain(taskOtherSubByDoomed);
    expect(remainingTaskIds).toEqual(expect.arrayContaining([taskOther, taskDoomedSubByOther, taskOtherSubByOther, taskUnrelated]));
    expect(count("task_events", `task_id = '${taskDoomed}'`)).toBe(0);
    expect(count("task_occurrences", `task_id = '${taskDoomed}'`)).toBe(0);
    expect(count("task_links", `task_id_a = '${taskDoomed}' OR task_id_b = '${taskDoomed}'`)).toBe(0);

    // Fremde Aufgaben bleiben; Bezüge zum gelöschten Konto werden bereinigt.
    expect(ids("categories")).toEqual([catOther]);
    expect(ids("contexts")).toEqual([ctxOther]);
    expect(count("task_assignees", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("task_assignees", `task_id = '${taskOther}' AND user_id = '${otherId}'`)).toBe(1);
    expect(count("task_categories", `task_id = '${taskOther}' AND category_id = '${catDoomed}'`)).toBe(0);
    expect(count("task_categories", `task_id = '${taskOther}' AND category_id = '${catOther}'`)).toBe(1);
    expect(count("task_contexts", `task_id = '${taskOther}' AND context_id = '${ctxDoomed}'`)).toBe(0);
    expect(count("task_contexts", `task_id = '${taskOther}' AND context_id = '${ctxOther}'`)).toBe(1);
    expect(ids("task_events")).toEqual([evOtherOnOther]);
    expect(count("task_occurrences", `id = '${occDoomedTask}'`)).toBe(0);
    expect(count("task_occurrences", `id = '${occOtherDoneByDoomed}' AND completed_by_id IS NULL`)).toBe(1);
    expect(count("task_occurrences", `id = '${occOtherDoneByOther}' AND completed_by_id = '${otherId}'`)).toBe(1);
    expect(count("tasks", `id = '${taskOther}' AND completed_by_id IS NULL`)).toBe(1);
    expect(count("tasks", `id = '${taskDoomedSubByOther}' AND parent_id IS NULL`)).toBe(1);
    expect(count("tasks", `id = '${taskOtherSubByOther}' AND parent_id = '${taskOther}'`)).toBe(1);

    // Fremde Altdaten bleiben unverändert.
    expect(ids("notes")).toEqual([noteOther]);
    expect(ids("journal_questions")).toEqual([questionOther]);
    expect(ids("journal_entries")).toEqual([entryOther]);
    expect(ids("journal_answers")).toEqual([answerOther]);
    expect(ids("meditation_sessions")).toEqual([sessionOther]);
    expect(ids("meditation_comments")).toEqual([commentByOtherOnOwn]);
    expect(ids("mindmap_boards")).toEqual([boardOther]);
    expect(count("task_categories", `task_id = '${taskUnrelated}'`)).toBe(0);

    // Aufnahmen: Konto-Aufnahme inkl. Job/Segment/Revision und Staging-Datei weg.
    expect(ids("recordings")).toEqual([otherRecording.id]);
    expect(ids("transcription_jobs")).toEqual([expect.any(String)]);
    expect(count("transcription_jobs", `recording_id = '${doomedRecording.id}'`)).toBe(0);
    expect(count("transcription_jobs", `recording_id = '${otherRecording.id}'`)).toBe(1);
    expect(ids("transcript_revisions")).toEqual([revisionOther]);
    expect(count("transcript_segments", `recording_id = '${doomedRecording.id}'`)).toBe(0);
    expect(count("transcript_segments", `recording_id = '${otherRecording.id}'`)).toBe(1);
    expect(count("recordings", `id = '${otherRecording.id}'`)).toBe(1);
    expect(existsSync(doomedAudioFile)).toBe(false);
    expect(existsSync(otherAudioFile)).toBe(true);

    // Vault des Kontos entfernt; fremder Vault unberührt.
    expect(existsSync(userVaultDir(doomedId))).toBe(false);
    expect(existsSync(userVaultDir(otherId))).toBe(true);
    expect(count("vault_audio_blobs", `user_id = '${doomedId}'`)).toBe(0);
    expect(count("vault_migration_settings", `user_id = '${doomedId}'`)).toBe(0);

    // Fremdes Konto bleibt voll funktionsfähig; Konto-Login schlägt fehl.
    const stillThere = await app.inject({
      method: "GET",
      url: `/api/vault/entries?kind=note&limit=10&offset=0`,
      headers: headers(otherToken),
    });
    expect(stillThere.statusCode).toBe(200);
    expect(stillThere.json().total).toBe(1);
    const loginAgain = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "del_doomed@accountdel.test", password: PASSWORD },
    });
    expect(loginAgain.statusCode).toBe(401);
    const adminStill = await app.inject({ method: "GET", url: "/api/auth/me", headers: headers(adminToken) });
    expect(adminStill.statusCode).toBe(200);
  });

  it("schützt Admins/Nicht-Admins, meldet unbekannte Konten und löscht auch reine Altdatenkonten", async () => {
    // Nicht-Admin darf nicht löschen.
    const forbidden = await app.inject({
      method: "DELETE",
      url: `/api/users/${otherId}`,
      headers: headers(doomedToken),
    });
    expect(forbidden.statusCode).toBe(403);
    expect(count("users", `id = '${otherId}'`)).toBe(1);

    // Unbekannte ID → 404.
    const missing = await app.inject({
      method: "DELETE",
      url: `/api/users/${uuid()}`,
      headers: headers(adminToken),
    });
    expect(missing.statusCode).toBe(404);

    // Letzter Admin kann nicht gelöscht werden; Daten bleiben.
    const lastAdmin = await app.inject({
      method: "DELETE",
      url: `/api/users/${adminId}`,
      headers: headers(adminToken),
    });
    expect(lastAdmin.statusCode).toBe(403);
    expect(lastAdmin.json().error.code).toBe("LAST_ADMIN");
    expect(count("users", `id = '${adminId}'`)).toBe(1);

    // Konto nur mit Altdaten (kein Vault, keine Aufnahme) – Löschung klappt.
    const legacyOnlyId = await seedUser("del_legacy_only");
    const legacyToken = await login("del_legacy_only@accountdel.test");
    const noteRes = await app.inject({
      method: "POST",
      url: "/api/notes",
      headers: headers(legacyToken),
      payload: { title: "Nur Altbestand", body: "Wird mit dem Konto gelöscht.", kind: "text" },
    });
    expect(noteRes.statusCode, noteRes.body).toBe(201);
    expect(count("notes", `user_id = '${legacyOnlyId}'`)).toBe(1);
    expect(existsSync(userVaultDir(legacyOnlyId))).toBe(false);

    const deletedLegacy = await app.inject({
      method: "DELETE",
      url: `/api/users/${legacyOnlyId}`,
      headers: headers(adminToken),
    });
    expect(deletedLegacy.statusCode, deletedLegacy.body).toBe(200);
    expect(count("users", `id = '${legacyOnlyId}'`)).toBe(0);
    expect(count("notes", `user_id = '${legacyOnlyId}'`)).toBe(0);
    // Die anderen Konten bleiben bestehen.
    expect(count("users", `id = '${doomedId}'`)).toBe(1);
    expect(count("users", `id = '${otherId}'`)).toBe(1);
  });
});
