import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { scrypt, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { getDb, initDb } from "../src/db/client.js";
import {
  categories,
  contexts,
  knowledgeJobs,
  notes,
  taskEvents,
  tasks,
  users,
} from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureVaultRootForTests } from "../src/modules/vault/vault.paths.js";
import { configureAiQueueForTests, resetAiQueueForTests } from "../src/modules/ai/queue.js";
import {
  getKnowledgeSourceByKey,
} from "../src/modules/knowledge/knowledge.sources.js";
import { mutateDistillates } from "../src/modules/knowledge/knowledge.store.js";
import {
  drainKnowledgeJobs,
  enqueueKnowledgeJob,
  processPendingKnowledgeJobsForTests,
  runAutoProcessSweep,
  stopKnowledgeScheduler,
} from "../src/modules/knowledge/knowledge.jobs.js";
import {
  acceptTaskSuggestion,
  computeTaskSuggestionInputSha,
  getTaskSuggestionCount,
  getTaskSuggestionSummaryForSource,
  hasCurrentTaskSuggestions,
  listTaskSuggestions,
  rejectTaskSuggestion,
  retryFailedTaskSuggestions,
  runTaskSuggestionsJob,
  sourcePathForSuggestion,
  taskSuggestionSourceEvidence,
} from "../src/modules/knowledge/knowledge.suggestions.js";
import { createTaskSchema } from "../src/modules/tasks/tasks.schema.js";
import { createTask, updateTaskSync } from "../src/modules/tasks/tasks.service.js";
import type {
  DistilledUnit,
  KnowledgeDistillate,
} from "../src/modules/knowledge/knowledge.types.js";
import { knowledgeTaskSuggestions } from "../src/db/schema.js";

const PASSWORD = "suggestions123456";

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let ownerToken: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, 64, (err, key) =>
      err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)
    )
  );
}

async function seedUser(username: string): Promise<string> {
  const id = uuid();
  const salt = randomBytes(16).toString("hex");
  getDb()
    .insert(users)
    .values({
      id,
      username,
      email: `${username}@suggestions.test`,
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
  expect(res.statusCode, res.body).toBe(200);
  return res.json().accessToken as string;
}

function headers(token = ownerToken) {
  return { authorization: `Bearer ${token}` };
}

async function api(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  payload?: unknown,
  token = ownerToken
): Promise<{ statusCode: number; body: any }> {
  const res = await app.inject({
    method,
    url,
    headers: headers(token),
    ...(payload !== undefined ? { payload } : {}),
  });
  let body: any = null;
  try {
    body = res.body ? res.json() : null;
  } catch {
    body = res.body;
  }
  return { statusCode: res.statusCode, body };
}

/* ------------------------------ AI-Fetch-Stub ------------------------------ */

const GWDG_CATALOG = [
  { id: "qwen3.6-35b-a3b", name: "Qwen 3.6 35B A3B", status: "ready", input: ["text"], output: ["text"] },
  { id: "qwen3.8-27b", name: "Qwen 3.8 27B", status: "ready", input: ["text"], output: ["text"] },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash", status: "ready", input: ["text"], output: ["text"] },
  { id: "qwen3.5-397b-a17b", name: "Qwen 3.5 397B", status: "ready", input: ["text"], output: ["text"] },
];

const net = {
  chatCalls: [] as Array<{ system: string; user: string }>,
  responder: (_system: string, _user: string): string => "OK",
  distillResponder: (_system: string, _user: string): string =>
    JSON.stringify({ summary: "", occasion: null, participants: [], topics: [], units: [] }),
};

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(content: string, model: string): Response {
  return jsonResponse({
    id: "chatcmpl-suggestions-test",
    object: "chat.completion",
    created: 1_800_000_000,
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

function installFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : String((input as { url?: string }).url ?? "");
      let body: unknown = init?.body;
      if (typeof body === "string") {
        try {
          body = JSON.parse(body);
        } catch {
          // Text
        }
      }
      if (url.includes("chat-ai.academiccloud.de/v1/models")) {
        return jsonResponse({ object: "list", data: GWDG_CATALOG });
      }
      if (url.includes("chat-ai.academiccloud.de/v1/chat/completions")) {
        const parsed = body as {
          model?: string;
          messages?: Array<{ role: string; content?: string | null }>;
        };
        const system =
          parsed.messages
            ?.filter((message) => message.role === "system")
            .map((message) => message.content ?? "")
            .join("\n") ?? "";
        const user =
          parsed.messages
            ?.filter((message) => message.role === "user")
            .map((message) => message.content ?? "")
            .join("\n") ?? "";
        net.chatCalls.push({ system, user });
        if (system.includes("Wissens-Destillations-Assistent")) {
          return textResponse(net.distillResponder(system, user), parsed.model ?? "qwen3.6-35b-a3b");
        }
        if (system.includes("Aufgaben-Abgleich-Assistent")) {
          return textResponse(net.responder(system, user), parsed.model ?? "qwen3.6-35b-a3b");
        }
        return textResponse("OK", parsed.model ?? "qwen3.6-35b-a3b");
      }
      return jsonResponse({ error: { message: `unexpected request ${url}` } }, 404);
    })
  );
}

/* --------------------------------- Fixtures -------------------------------- */

function insertTextNote(
  userId: string,
  input: { title: string; body: string; createdAt?: Date }
): string {
  const id = uuid();
  const createdAt = input.createdAt ?? new Date(2027, 0, 1, 12, 0, 0);
  getDb()
    .insert(notes)
    .values({
      id,
      userId,
      kind: "text",
      title: input.title,
      body: input.body,
      isMitschnitt: false,
      occasion: null,
      participantsJson: "[]",
      createdAt,
      updatedAt: createdAt,
    })
    .run();
  return id;
}

function actionUnit(
  id: string,
  text: string,
  quote: string,
  extra: Partial<DistilledUnit> = {}
): DistilledUnit {
  return {
    id,
    type: "action_item",
    text,
    quote,
    anchor: null,
    entities: [],
    owner: null,
    dueDate: null,
    ...extra,
  };
}

async function saveDistillate(
  userId: string,
  noteId: string,
  units: DistilledUnit[]
): Promise<{ sourceKey: string; distillate: KnowledgeDistillate }> {
  const sourceKey = `note:${noteId}`;
  const source = getKnowledgeSourceByKey(userId, sourceKey, { includeLocalOnly: true });
  if (!source) throw new Error(`Quelle ${sourceKey} fehlt`);
  const distillate: KnowledgeDistillate = {
    sourceKey,
    sourceType: "note",
    sourceTitle: source.title,
    sourceKind: source.kind,
    sourceDate: source.date,
    noteId,
    isTranscript: false,
    inputSha256: source.canonicalHash,
    transcriptVersion: null,
    provider: "gwdg",
    model: "test-model",
    generatedAt: new Date().toISOString(),
    summary: "Kurzfassung",
    participants: [],
    occasion: null,
    topics: [],
    units,
    localOnly: false,
  };
  await mutateDistillates(userId, (items) => {
    items[sourceKey] = distillate;
  });
  return { sourceKey, distillate };
}

function createFixtureTask(
  userId: string,
  input: Record<string, unknown>
): { id: string; title: string } {
  const parsed = createTaskSchema.parse({ title: "Aufgabe", ...input });
  const created = createTask(parsed, userId);
  if ("blocked" in created) throw new Error("Unerwartete Fälligkeitsblockade");
  return { id: created.id as string, title: created.title };
}

function addCategory(userId: string, name: string): string {
  const id = uuid();
  getDb()
    .insert(categories)
    .values({ id, name, color: "#112233", createdById: userId, createdAt: new Date() })
    .run();
  return id;
}

function addContext(userId: string, name: string): string {
  const id = uuid();
  getDb()
    .insert(contexts)
    .values({ id, name, color: "#334455", createdById: userId, createdAt: new Date() })
    .run();
  return id;
}

function suggestionRows(sourceKey?: string) {
  const rows = getDb()
    .select()
    .from(knowledgeTaskSuggestions)
    .where(eq(knowledgeTaskSuggestions.userId, ownerId))
    .all();
  return (sourceKey ? rows.filter((row) => row.sourceKey === sourceKey) : rows).sort(
    (a, b) => a.unitId.localeCompare(b.unitId)
  );
}

function chatCallsForSuggestions() {
  return net.chatCalls.filter((call) => call.system.includes("Aufgaben-Abgleich-Assistent"));
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-suggestions-"));
  configureVaultRootForTests(vaultRoot);
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  stopKnowledgeScheduler();
  await app.close();
  configureVaultRootForTests(null);
  try {
    rmSync(vaultRoot, { recursive: true, force: true });
  } catch {
    // Windows hält Dateien evtl. kurz.
  }
});

beforeEach(async () => {
  await initDb();
  migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
  resetLoginThrottle();
  configureAiQueueForTests({
    requestsPerSecond: 1000,
    maxAttempts: 2,
    dailyLimit: 1000,
    maxRetryAfterSec: 60,
    retryBaseMs: 5,
  });
  net.chatCalls = [];
  net.responder = () => "OK";
  net.distillResponder = () =>
    JSON.stringify({ summary: "", occasion: null, participants: [], topics: [], units: [] });
  installFetch();
  ownerId = await seedUser("suggestions_owner");
  ownerToken = await login("suggestions_owner@suggestions.test");
  const keyRes = await app.inject({
    method: "PUT",
    url: "/api/auth/me/ai-key",
    headers: headers(),
    payload: { provider: "gwdg", key: "gwdg-suggestions-test-key-123456" },
  });
  expect(keyRes.statusCode, keyRes.body).toBe(200);
});

afterEach(async () => {
  stopKnowledgeScheduler();
  resetAiQueueForTests();
  vi.unstubAllGlobals();
});

/* ---------------------------------- Tests ---------------------------------- */

describe("To-do-Vorschläge – Job, Validierung und Idempotenz", () => {
  it("validiert KI-Vorschläge, ergänzt Beleg/Quelle und ist für unveränderte Grundlagen idempotent", async () => {
    const categoryId = addCategory(ownerId, "Projekt");
    const contextId = addContext(ownerId, "Computer");
    const openTask = createFixtureTask(ownerId, {
      title: "Dokumentation aktualisieren",
      description: "Bestehende Beschreibung",
      status: "next",
    });
    const completedTask = createFixtureTask(ownerId, { title: "Steuererklärung abgeben" });
    getDb()
      .update(tasks)
      .set({
        isCompleted: true,
        completedAt: new Date(2026, 11, 20, 10, 0, 0),
        lastCompletedAt: new Date(2026, 11, 20, 10, 0, 0),
      })
      .where(eq(tasks.id, completedTask.id))
      .run();

    const noteId = insertTextNote(ownerId, {
      title: "Projektnotiz",
      body:
        "Ich schreibe den Bericht bis 15.01.2027. Bitte die Dokumentation ergänzen. " +
        "Die Steuererklärung ist abgegeben.",
    });
    const { sourceKey, distillate } = await saveDistillate(ownerId, noteId, [
      actionUnit("u1", "Bericht bis 2027-01-15 schreiben.", "Ich schreibe den Bericht bis 15.01.2027."),
      actionUnit(
        "u2",
        "Dokumentation ergänzen.",
        "Bitte die Dokumentation ergänzen.",
        { owner: "Ben", dueDate: "2027-02-01" }
      ),
      actionUnit("u3", "Steuererklärung abgeben.", "Die Steuererklärung ist abgegeben."),
      {
        id: "u4",
        type: "fact",
        text: "Das Projekt läuft.",
        quote: "Das Projekt läuft.",
        anchor: null,
        entities: [],
      },
    ]);

    net.responder = () =>
      JSON.stringify({
        suggestions: [
          {
            unitId: "u1",
            action: "create_task",
            targetTaskId: null,
            infoReason: null,
            rationale: "Neue Aufgabe nötig.",
            title: "Bericht schreiben",
            description: "Bericht verfassen und abstimmen.",
            dueDate: "2027-01-15",
            isImportant: true,
            plannedDate: "2027-01-10",
            status: "next",
            categoryIds: [categoryId, "fremde-kategorie"],
            contextIds: [contextId, "fremder-kontext"],
            pomodoros: 2,
            pomodoroMinutes: 30,
          },
          {
            unitId: "u2",
            action: "update_task",
            targetTaskId: openTask.id,
            rationale: "Ergänzt die bestehende Aufgabe.",
            descriptionAppend: "Kapitel 3 zur Dokumentation ergänzen.",
            dueDate: "2027-02-01",
          },
          {
            unitId: "u3",
            action: "no_action",
            infoReason: "already_done",
            targetTaskId: completedTask.id,
            rationale: "Bereits erledigt.",
          },
          // unbekannte Einheit → ignorieren
          { unitId: "u99", action: "create_task", title: "Unbekannt" },
          // doppelte Einheit → nur der erste gültige Vorschlag zählt
          { unitId: "u1", action: "no_action", infoReason: "no_action" },
          // doppelte Einheit mit ungültigem Ziel → wird verworfen
          { unitId: "u2", action: "update_task", targetTaskId: "gibt-es-nicht", descriptionAppend: "x" },
        ],
      });

    await runTaskSuggestionsJob(ownerId, sourceKey);

    // Prompt enthält Action-Items, Aufgaben, Kategorien/Kontexte und das Datum.
    const calls = chatCallsForSuggestions();
    expect(calls).toHaveLength(1);
    expect(calls[0].system).toContain("Aufgaben-Abgleich-Assistent");
    expect(calls[0].user).toContain("Ich schreibe den Bericht bis 15.01.2027.");
    expect(calls[0].user).toContain("Dokumentation aktualisieren");
    expect(calls[0].user).toContain("Steuererklärung abgeben");
    expect(calls[0].user).toContain("Projekt");
    expect(calls[0].user).toContain("Computer");
    expect(calls[0].user).toMatch(/Heutiges Datum: \d{4}-\d{2}-\d{2}/);

    const rows = suggestionRows(sourceKey);
    expect(rows.map((row) => row.unitId)).toEqual(["u1", "u2", "u3"]);
    const byUnit = new Map(rows.map((row) => [row.unitId, row]));
    expect(byUnit.get("u1")).toMatchObject({
      status: "pending",
      action: "create_task",
      targetTaskId: null,
    });
    expect(byUnit.get("u2")).toMatchObject({
      status: "pending",
      action: "update_task",
      targetTaskId: openTask.id,
      targetTaskTitle: openTask.title,
    });
    expect(byUnit.get("u2")?.targetTaskFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(byUnit.get("u3")).toMatchObject({
      status: "info",
      action: "no_action",
      infoReason: "already_done",
      targetTaskId: completedTask.id,
      targetTaskTitle: completedTask.title,
    });

    const list = listTaskSuggestions(ownerId);
    expect(list.pendingCount).toBe(2);
    expect(list.infoCount).toBe(1);
    expect(list.failed).toEqual([]);
    const dto1 = list.items.find((item) => item.unitId === "u1")!;
    expect(dto1.sourcePath).toBe(`/notes?note=${noteId}`);
    expect(dto1.unitQuote).toBe("Ich schreibe den Bericht bis 15.01.2027.");
    expect(dto1.payload).toMatchObject({
      title: "Bericht schreiben",
      dueDate: "2027-01-15",
      isImportant: true,
      plannedDate: "2027-01-10",
      status: "next",
      categoryIds: [categoryId],
      contextIds: [contextId],
      pomodoros: 2,
      pomodoroMinutes: 30,
    });
    const evidence = [
      "Beleg: „Ich schreibe den Bericht bis 15.01.2027.“",
      "",
      `Quelle: [Notiz „Projektnotiz“ (2027-01-01)](/notes?note=${noteId})`,
    ].join("\n");
    expect(dto1.payload.description).toBe(`Bericht verfassen und abstimmen.\n\n${evidence}`);
    const dto2 = list.items.find((item) => item.unitId === "u2")!;
    expect(dto2.payload.dueDate).toBe("2027-02-01");
    expect(dto2.payload.descriptionAppend).toContain("Kapitel 3 zur Dokumentation ergänzen.");
    expect(dto2.payload.descriptionAppend).toContain(evidence.replace("Ich schreibe den Bericht bis 15.01.2027.", "Bitte die Dokumentation ergänzen."));
    const dto3 = list.items.find((item) => item.unitId === "u3")!;
    expect(dto3.infoReason).toBe("already_done");
    expect(dto3.sourcePath).toBe(`/notes?note=${noteId}`);
    expect(dto3.payload).toEqual({});

    // Zusammenfassung, Zähler und hasCurrentTaskSuggestions
    expect(getTaskSuggestionSummaryForSource(ownerId, sourceKey)).toEqual({
      pending: 2,
      info: 1,
      byUnit: {
        u1: { action: "create_task", status: "pending" },
        u2: { action: "update_task", status: "pending" },
        u3: { action: "no_action", status: "info" },
      },
    });
    expect(getTaskSuggestionCount(ownerId)).toEqual({ pending: 2, info: 1 });
    expect(getTaskSuggestionCount(ownerId, sourceKey)).toEqual({ pending: 2, info: 1 });
    expect(getTaskSuggestionCount(ownerId, "note:andere")).toEqual({ pending: 0, info: 0 });

    expect(hasCurrentTaskSuggestions(ownerId, sourceKey, distillate)).toBe(true);
    expect(computeTaskSuggestionInputSha(distillate)).toMatch(/^[0-9a-f]{64}$/);

    // Unveränderte Grundlage: kein erneuter KI-Aufruf, keine neuen Zeilen.
    await runTaskSuggestionsJob(ownerId, sourceKey);
    expect(chatCallsForSuggestions()).toHaveLength(1);
    expect(suggestionRows(sourceKey)).toHaveLength(3);

    // Verworfen wird für denselben Inhalt nicht erneut vorgeschlagen.
    const u1 = byUnit.get("u1")!;
    const rejected = rejectTaskSuggestion(ownerId, u1.id);
    expect(rejected.suggestion.status).toBe("rejected");
    expect(rejected.suggestion.resolvedAt).toBeTruthy();
    await runTaskSuggestionsJob(ownerId, sourceKey);
    expect(chatCallsForSuggestions()).toHaveLength(1);
    expect(suggestionRows(sourceKey)).toHaveLength(3);
    expect(getTaskSuggestionSummaryForSource(ownerId, sourceKey).pending).toBe(1);
    expect(getTaskSuggestionSummaryForSource(ownerId, sourceKey).byUnit.u1.status).toBe("rejected");
  });

  it("wiederholt eine ungültige KI-Antwort einmal und wirft danach einen KnowledgeAiError", async () => {
    const noteId = insertTextNote(ownerId, {
      title: "Kaputte Antwort",
      body: "Bitte den Bericht schreiben.",
    });
    const { sourceKey } = await saveDistillate(ownerId, noteId, [
      actionUnit("u1", "Bericht schreiben.", "Bitte den Bericht schreiben."),
    ]);
    net.responder = () => "Das ist kein JSON.";
    await expect(runTaskSuggestionsJob(ownerId, sourceKey)).rejects.toMatchObject({
      name: "KnowledgeAiError",
    });
    expect(chatCallsForSuggestions()).toHaveLength(2);
    expect(suggestionRows(sourceKey)).toHaveLength(0);
  });
});

describe("To-do-Vorschläge – Übernehmen, Ablehnen und Konflikt", () => {
  it("legt an, ergänzt, kommentiert, erkennt Konflikte und liefert die API-Formen", async () => {
    const categoryId = addCategory(ownerId, "Projekt");
    const taskA = createFixtureTask(ownerId, {
      title: "Aufgabe A",
      description: "Alt A",
      status: "next",
    });
    const taskB = createFixtureTask(ownerId, { title: "Aufgabe B", description: "Alt B" });
    const taskC = createFixtureTask(ownerId, { title: "Aufgabe C" });

    const noteId = insertTextNote(ownerId, {
      title: "Sammelnotiz",
      body:
        "Neue Aufgabe anlegen. Aufgabe A ergänzen. Aufgabe C kommentieren. Aufgabe B ergänzen. " +
        "Abgelehnten Vorschlag anlegen. Aufgabe A existiert bereits.",
    });
    const { sourceKey } = await saveDistillate(ownerId, noteId, [
      actionUnit("u1", "Neue Aufgabe anlegen.", "Neue Aufgabe anlegen."),
      actionUnit("u2", "Aufgabe A ergänzen.", "Aufgabe A ergänzen."),
      actionUnit("u3", "Aufgabe C kommentieren.", "Aufgabe C kommentieren."),
      actionUnit("u4", "Aufgabe B ergänzen.", "Aufgabe B ergänzen."),
      actionUnit("u5", "Abgelehnten Vorschlag anlegen.", "Abgelehnten Vorschlag anlegen."),
      actionUnit("u6", "Aufgabe A existiert bereits.", "Aufgabe A existiert bereits."),
    ]);

    net.responder = () =>
      JSON.stringify({
        suggestions: [
          {
            unitId: "u1",
            action: "create_task",
            title: "Neue Aufgabe",
            description: "Beschreibung der neuen Aufgabe.",
            dueDate: "2027-03-01",
          },
          {
            unitId: "u2",
            action: "update_task",
            targetTaskId: taskA.id,
            descriptionAppend: "Zusatz A ergänzen.",
            dueDate: "2027-04-02",
          },
          {
            unitId: "u3",
            action: "comment_task",
            targetTaskId: taskC.id,
            comment: "Kommentar zur Aufgabe C.",
          },
          {
            unitId: "u4",
            action: "update_task",
            targetTaskId: taskB.id,
            descriptionAppend: "Zusatz B ergänzen.",
          },
          { unitId: "u5", action: "create_task", title: "Abgelehnter Vorschlag" },
          {
            unitId: "u6",
            action: "no_action",
            infoReason: "already_exists",
            targetTaskId: taskA.id,
          },
        ],
      });

    await runTaskSuggestionsJob(ownerId, sourceKey);
    const rows = suggestionRows(sourceKey);
    expect(rows).toHaveLength(6);
    const rowByUnit = new Map(rows.map((row) => [row.unitId, row]));

    // Liste über die API (inkl. sourcePath) und Zählendpunkt.
    const listRes = await api("GET", "/api/knowledge/task-suggestions");
    expect(listRes.statusCode, JSON.stringify(listRes.body)).toBe(200);
    expect(listRes.body.pendingCount).toBe(5);
    expect(listRes.body.infoCount).toBe(1);
    expect(listRes.body.items.every((item: any) => item.sourcePath === `/notes?note=${noteId}`)).toBe(true);
    const countRes = await api(
      "GET",
      `/api/knowledge/task-suggestions/count?sourceKey=${encodeURIComponent(sourceKey)}`
    );
    expect(countRes.statusCode, JSON.stringify(countRes.body)).toBe(200);
    expect(countRes.body).toEqual({ pending: 5, info: 1 });

    // Info-Vorschläge lassen sich weder übernehmen noch ablehnen.
    const infoId = rowByUnit.get("u6")!.id;
    expect((await api("POST", `/api/knowledge/task-suggestions/${infoId}/accept`, {})).statusCode).toBe(400);
    expect((await api("POST", `/api/knowledge/task-suggestions/${infoId}/reject`, {})).statusCode).toBe(400);

    // create_task: Bestätigung mit Feldern des Aufgaben-Dialogs.
    const createRes = await api(
      "POST",
      `/api/knowledge/task-suggestions/${rowByUnit.get("u1")!.id}/accept`,
      {
        fields: {
          title: "Bericht final",
          description: "Mit Beschreibung",
          dueAt: new Date(2027, 2, 1, 0, 0, 0).toISOString(),
          isImportant: true,
          status: "next",
          categoryIds: [categoryId],
        },
      }
    );
    expect(createRes.statusCode, JSON.stringify(createRes.body)).toBe(200);
    expect(createRes.body.suggestion.status).toBe("accepted");
    expect(createRes.body.task).toMatchObject({ title: "Bericht final" });
    const createdTaskId = createRes.body.task.id as string;
    const createdRow = getDb().select().from(tasks).where(eq(tasks.id, createdTaskId)).get();
    expect(createdRow).toMatchObject({ title: "Bericht final", description: "Mit Beschreibung", isImportant: true });
    const createdSuggestion = getDb()
      .select()
      .from(knowledgeTaskSuggestions)
      .where(eq(knowledgeTaskSuggestions.id, rowByUnit.get("u1")!.id))
      .get()!;
    expect(createdSuggestion.status).toBe("accepted");
    expect(JSON.parse(createdSuggestion.resultJson!)).toMatchObject({
      taskId: createdTaskId,
      title: "Bericht final",
    });

    // Ein bereits entschiedener Vorschlag liefert 409.
    expect(
      (
        await api(
          "POST",
          `/api/knowledge/task-suggestions/${rowByUnit.get("u1")!.id}/accept`,
          { fields: { title: "Nochmal" } }
        )
      ).statusCode
    ).toBe(409);
    expect(
      (await api("POST", `/api/knowledge/task-suggestions/${rowByUnit.get("u1")!.id}/reject`, {})).statusCode
    ).toBe(409);

    // update_task: Beschreibung + Frist aus dem Payload, wenn kein Input kommt.
    const updateRes = await api(
      "POST",
      `/api/knowledge/task-suggestions/${rowByUnit.get("u2")!.id}/accept`,
      {}
    );
    expect(updateRes.statusCode, JSON.stringify(updateRes.body)).toBe(200);
    expect(updateRes.body.task).toMatchObject({ id: taskA.id, title: "Aufgabe A" });
    const updatedA = getDb().select().from(tasks).where(eq(tasks.id, taskA.id)).get()!;
    expect(updatedA.description?.startsWith("Alt A\n\nZusatz A ergänzen.")).toBe(true);
    expect(updatedA.description).toContain(
      `Quelle: [Notiz „Sammelnotiz“ (2027-01-01)](/notes?note=${noteId})`
    );
    expect(updatedA.description!.length).toBeLessThanOrEqual(5000);
    expect(updatedA.dueAt?.toISOString()).toBe(new Date(2027, 3, 2, 0, 0, 0).toISOString());

    // comment_task: Kommentar mit Beleg/Quelle landet im Aufgabenverlauf.
    const commentRes = await api(
      "POST",
      `/api/knowledge/task-suggestions/${rowByUnit.get("u3")!.id}/accept`,
      {}
    );
    expect(commentRes.statusCode, JSON.stringify(commentRes.body)).toBe(200);
    const events = getDb()
      .select()
      .from(taskEvents)
      .where(and(eq(taskEvents.taskId, taskC.id), eq(taskEvents.type, "comment")))
      .all();
    expect(events).toHaveLength(1);
    expect(events[0].content).toContain("Kommentar zur Aufgabe C.");
    expect(events[0].content).toContain("Beleg: „Aufgabe C kommentieren.“");
    expect(events[0].content).toContain(
      `Quelle: [Notiz „Sammelnotiz“ (2027-01-01)](/notes?note=${noteId})`
    );

    // Konflikt: Zielaufgabe wurde zwischen Vorschlag und Übernahme geändert.
    updateTaskSync(taskB.id, { title: "Aufgabe B geändert" }, ownerId, false);
    const conflictRes = await api(
      "POST",
      `/api/knowledge/task-suggestions/${rowByUnit.get("u4")!.id}/accept`,
      {}
    );
    expect(conflictRes.statusCode, JSON.stringify(conflictRes.body)).toBe(409);
    expect(conflictRes.body.error.code).toBe("TASK_SUGGESTION_CONFLICT");
    const conflictRow = getDb()
      .select()
      .from(knowledgeTaskSuggestions)
      .where(eq(knowledgeTaskSuggestions.id, rowByUnit.get("u4")!.id))
      .get()!;
    expect(conflictRow.status).toBe("conflict");
    expect(conflictRow.error).toBeTruthy();
    expect(conflictRow.resolvedAt).toBeTruthy();
    expect(getTaskSuggestionSummaryForSource(ownerId, sourceKey).byUnit.u4).toEqual({
      action: "update_task",
      status: "conflict",
    });
    // Zweiter Versuch bleibt 409, Aufgabe B unverändert.
    expect(
      (await api("POST", `/api/knowledge/task-suggestions/${rowByUnit.get("u4")!.id}/accept`, {})).statusCode
    ).toBe(409);
    const taskBAfter = getDb().select().from(tasks).where(eq(tasks.id, taskB.id)).get()!;
    expect(taskBAfter.description).toBe("Alt B");

    // Ablehnen: pending → rejected, wiederholt idempotent; akzeptierte → 409.
    const rejectRes = await api(
      "POST",
      `/api/knowledge/task-suggestions/${rowByUnit.get("u5")!.id}/reject`,
      {}
    );
    expect(rejectRes.statusCode, JSON.stringify(rejectRes.body)).toBe(200);
    expect(rejectRes.body.suggestion.status).toBe("rejected");
    const rejectAgain = await api(
      "POST",
      `/api/knowledge/task-suggestions/${rowByUnit.get("u5")!.id}/reject`,
      {}
    );
    expect(rejectAgain.statusCode).toBe(200);
    expect(rejectAgain.body.suggestion.status).toBe("rejected");
    expect(
      (await api("POST", `/api/knowledge/task-suggestions/${rowByUnit.get("u2")!.id}/reject`, {})).statusCode
    ).toBe(409);

    // Unbekannte IDs → 404; ungültige Bodies → 400 (strict).
    expect(
      (await api("POST", "/api/knowledge/task-suggestions/gibt-es-nicht/accept", {})).statusCode
    ).toBe(404);
    expect((await api("POST", "/api/knowledge/task-suggestions/gibt-es-nicht/reject", {})).statusCode).toBe(404);
    expect(
      (await api("POST", `/api/knowledge/task-suggestions/${infoId}/accept`, { unexpected: true })).statusCode
    ).toBe(400);
    expect(
      (await api("POST", `/api/knowledge/task-suggestions/${infoId}/reject`, { unexpected: true })).statusCode
    ).toBe(400);

    // Endzustand: nur der Info-Hinweis bleibt in der Liste.
    const finalList = listTaskSuggestions(ownerId);
    expect(finalList.pendingCount).toBe(0);
    expect(finalList.infoCount).toBe(1);
    expect(finalList.items.map((item) => item.unitId)).toEqual(["u6"]);
    expect(finalList.failed).toEqual([]);

    // Ohne Felder bei create_task → 400; mit ungültigen Feldern → 400.
    const note2 = insertTextNote(ownerId, { title: "Zweite Notiz", body: "Noch etwas tun." });
    const second = await saveDistillate(ownerId, note2, [
      actionUnit("u1", "Noch etwas tun.", "Noch etwas tun."),
    ]);
    net.responder = () =>
      JSON.stringify({
        suggestions: [{ unitId: "u1", action: "create_task", title: "Etwas tun" }],
      });
    await runTaskSuggestionsJob(ownerId, second.sourceKey);
    const secondRow = suggestionRows(second.sourceKey)[0];
    const missingFields = await api(
      "POST",
      `/api/knowledge/task-suggestions/${secondRow.id}/accept`,
      {}
    );
    expect(missingFields.statusCode, JSON.stringify(missingFields.body)).toBe(400);
    expect(missingFields.body.error.code).toBe("TASK_SUGGESTION_FIELDS_REQUIRED");
    const invalidFields = await api(
      "POST",
      `/api/knowledge/task-suggestions/${secondRow.id}/accept`,
      { fields: { title: "" } }
    );
    expect(invalidFields.statusCode, JSON.stringify(invalidFields.body)).toBe(400);
    // Nach den Fehlern ist der Vorschlag weiterhin offen.
    expect(
      getDb()
        .select()
        .from(knowledgeTaskSuggestions)
        .where(eq(knowledgeTaskSuggestions.id, secondRow.id))
        .get()!.status
    ).toBe("pending");
  });
});

describe("To-do-Vorschläge – Aufräumen, Fehlerliste und Retry", () => {
  it("leert offene Vorschläge ohne Action-Items bzw. bei veralteter Quelle und wiederholt fehlgeschlagene Jobs", async () => {
    // 1) Keine Action-Items mehr → offene Vorschläge verschwinden, kein KI-Aufruf.
    const noteA = insertTextNote(ownerId, { title: "Notiz A", body: "Erst etwas tun." });
    const first = await saveDistillate(ownerId, noteA, [
      actionUnit("u1", "Erst etwas tun.", "Erst etwas tun."),
    ]);
    net.responder = () =>
      JSON.stringify({ suggestions: [{ unitId: "u1", action: "create_task", title: "Etwas tun" }] });
    await runTaskSuggestionsJob(ownerId, first.sourceKey);
    expect(suggestionRows(first.sourceKey)).toHaveLength(1);
    const callsAfterFirst = chatCallsForSuggestions().length;

    await saveDistillate(ownerId, noteA, [
      { id: "f1", type: "fact", text: "Nur ein Fakt.", quote: "Nur ein Fakt.", anchor: null, entities: [] },
    ]);
    await runTaskSuggestionsJob(ownerId, first.sourceKey);
    expect(suggestionRows(first.sourceKey)).toEqual([]);
    expect(chatCallsForSuggestions()).toHaveLength(callsAfterFirst);

    // 2) Quelle geändert (Destillat veraltet) → offene Vorschläge werden geleert, kein KI-Aufruf.
    const noteB = insertTextNote(ownerId, { title: "Notiz B", body: "Bitte Bericht schreiben." });
    const second = await saveDistillate(ownerId, noteB, [
      actionUnit("u1", "Bericht schreiben.", "Bitte Bericht schreiben."),
    ]);
    await runTaskSuggestionsJob(ownerId, second.sourceKey);
    expect(suggestionRows(second.sourceKey)).toHaveLength(1);
    const callsAfterSecond = chatCallsForSuggestions().length;
    getDb().update(notes).set({ body: "Geänderter Inhalt." }).where(eq(notes.id, noteB)).run();
    await runTaskSuggestionsJob(ownerId, second.sourceKey);
    expect(suggestionRows(second.sourceKey)).toEqual([]);
    expect(chatCallsForSuggestions()).toHaveLength(callsAfterSecond);

    // 3) Fehlgeschlagener Job: sichtbar in failed; Retry reiht neu ein und läuft durch.
    const noteC = insertTextNote(ownerId, { title: "Notiz C", body: "Bitte Protokoll schreiben." });
    const third = await saveDistillate(ownerId, noteC, [
      actionUnit("u1", "Protokoll schreiben.", "Bitte Protokoll schreiben."),
    ]);
    net.responder = () => "Kein gültiges JSON.";
    await enqueueKnowledgeJob(ownerId, "task_suggestions", third.sourceKey);
    await processPendingKnowledgeJobsForTests(ownerId);

    const failedJob = getDb()
      .select()
      .from(knowledgeJobs)
      .where(
        and(
          eq(knowledgeJobs.userId, ownerId),
          eq(knowledgeJobs.kind, "task_suggestions"),
          eq(knowledgeJobs.targetKey, third.sourceKey)
        )
      )
      .all()
      .at(-1)!;
    expect(failedJob.status).toBe("failed");
    expect(failedJob.error).toBeTruthy();
    expect(chatCallsForSuggestions().length).toBeGreaterThanOrEqual(callsAfterSecond + 2);

    const failedList = listTaskSuggestions(ownerId);
    expect(failedList.failed).toHaveLength(1);
    expect(failedList.failed[0]).toMatchObject({
      sourceKey: third.sourceKey,
      sourceTitle: "Notiz C",
      sourceDate: "2027-01-01",
    });
    expect(failedList.failed[0].error).toBeTruthy();
    expect(failedList.failed[0].failedAt).toBeTruthy();

    // Retry mit gültiger Antwort.
    net.responder = () =>
      JSON.stringify({ suggestions: [{ unitId: "u1", action: "create_task", title: "Protokoll schreiben" }] });
    const retryResult = await retryFailedTaskSuggestions(ownerId, third.sourceKey);
    expect(retryResult).toEqual({ queued: 1 });
    await processPendingKnowledgeJobsForTests(ownerId);
    expect(suggestionRows(third.sourceKey)).toHaveLength(1);
    expect(listTaskSuggestions(ownerId).failed).toEqual([]);
    expect(listTaskSuggestions(ownerId).pendingCount).toBe(1);

    // Retry für eine nicht fehlgeschlagene Quelle reiht nichts ein.
    expect(await retryFailedTaskSuggestions(ownerId, third.sourceKey)).toEqual({ queued: 0 });
    expect(await retryFailedTaskSuggestions(ownerId)).toEqual({ queued: 0 });
  });
});

describe("To-do-Vorschläge – Hilfsfunktionen", () => {
  it("baut Deep-Links und Beleg-/Quellenblöcke deterministisch", () => {
    expect(sourcePathForSuggestion("note", "note:abc-123", "2027-01-01")).toBe("/notes?note=abc-123");
    expect(sourcePathForSuggestion("meditation", "meditation:s1", "2027-01-01")).toBe(
      "/meditation?session=s1"
    );
    expect(sourcePathForSuggestion("journal_entry", "journal_entry:j1", "2027-01-02")).toBe(
      "/daily?date=2027-01-02#tagebuch"
    );
    expect(sourcePathForSuggestion("journal_answer", "journal_answer:a1", "2027-01-02")).toBe(
      "/daily?date=2027-01-02#tagebuch"
    );
    expect(sourcePathForSuggestion("journal_entry", "journal_entry:j1", null)).toBeNull();
    expect(sourcePathForSuggestion("vault", "vault:raw/notes/2027/2027-01-01_a.md", "2027-01-01")).toBe(
      `/source?key=${encodeURIComponent("vault:raw/notes/2027/2027-01-01_a.md")}`
    );
    expect(sourcePathForSuggestion("note", "ungültig", null)).toBeNull();

    expect(
      taskSuggestionSourceEvidence("note", "note:abc", "Titel", "2027-01-01", "Zitat")
    ).toBe("Beleg: „Zitat“\n\nQuelle: [Notiz „Titel“ (2027-01-01)](/notes?note=abc)");
    expect(
      taskSuggestionSourceEvidence({
        sourceType: "vault",
        sourceKey: "vault:raw/documents/x.md",
        sourceTitle: "Dokument",
        sourceDate: null,
        quote: "Zitat",
      })
    ).toBe(
      `Beleg: „Zitat“\n\nQuelle: [Vault-Dokument „Dokument“ (ohne Datum)](/source?key=${encodeURIComponent("vault:raw/documents/x.md")})`
    );
    expect(
      taskSuggestionSourceEvidence(
        {
          sourceType: "note",
          sourceKey: "note:abc",
          sourceTitle: "Titel",
          sourceDate: "2027-01-01",
          units: [],
        } as unknown as KnowledgeDistillate,
        actionUnit("u1", "Text", "Zitat")
      )
    ).toBe("Beleg: „Zitat“\n\nQuelle: [Notiz „Titel“ (2027-01-01)](/notes?note=abc)");
  });
});

describe("Automatik – Bestandsabgleich und Quellen-Hooks", () => {
  it("wertet neue Text-Notiz, Tagebuch und Meditation automatisch aus, holt frische Destillate nach und erzeugt Vorschläge", async () => {
    const body = "Bitte den Bericht bis 2027-01-15 schreiben.";
    const distillateJson = JSON.stringify({
      summary: "Bericht schreiben.",
      occasion: null,
      participants: [],
      topics: [],
      units: [
        {
          type: "action_item",
          text: "Bericht schreiben.",
          quote: body,
          entities: [],
          owner: null,
          dueDate: "2027-01-15",
        },
      ],
    });
    net.distillResponder = () => distillateJson;
    net.responder = () =>
      JSON.stringify({
        suggestions: [
          {
            unitId: "u1",
            action: "create_task",
            targetTaskId: null,
            infoReason: null,
            rationale: "Neues To-do.",
            title: "Bericht schreiben",
            description: "Den Bericht schreiben.",
            dueDate: "2027-01-15",
          },
        ],
      });

    // Altbestand: frische Destillate ohne Vorschläge werden beim Einschalten
    // nachgezogen (nur Vorschläge, keine erneute Destillation).
    const legacyNoteId = insertTextNote(ownerId, { title: "Altbestand", body });
    const legacy = await saveDistillate(ownerId, legacyNoteId, [
      actionUnit("u1", "Bericht schreiben.", body, { dueDate: "2027-01-15" }),
    ]);
    expect(suggestionRows(legacy.sourceKey)).toHaveLength(0);

    const enabled = await api("PUT", "/api/knowledge/settings", { autoEvaluateMitschnitte: true });
    expect(enabled.statusCode, JSON.stringify(enabled.body)).toBe(200);
    await runAutoProcessSweep({ userId: ownerId });
    await drainKnowledgeJobs(ownerId);
    expect(suggestionRows(legacy.sourceKey)).toHaveLength(1);

    // Neue Quellen: Hooks reihen sofort ein (Text-Notiz, Tagebuch, Meditation).
    const noteRes = await api("POST", "/api/notes", { kind: "text", body });
    expect(noteRes.statusCode, JSON.stringify(noteRes.body)).toBe(201);
    const journalRes = await api("POST", "/api/journal/entries", { date: "2027-01-02", text: body });
    expect(journalRes.statusCode, JSON.stringify(journalRes.body)).toBe(201);
    const meditationRes = await api("POST", "/api/meditation/sessions", { note: body });
    expect(meditationRes.statusCode, JSON.stringify(meditationRes.body)).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await drainKnowledgeJobs(ownerId);

    const rows = suggestionRows();
    const keys = rows.map((row) => row.sourceKey);
    expect(keys).toEqual(
      expect.arrayContaining([
        legacy.sourceKey,
        `note:${noteRes.body.id}`,
        `journal_entry:${journalRes.body.id}`,
        `meditation:${meditationRes.body.id}`,
      ])
    );
    for (const key of [
      `note:${noteRes.body.id}`,
      `journal_entry:${journalRes.body.id}`,
      `meditation:${meditationRes.body.id}`,
    ]) {
      const created = rows.filter((row) => row.sourceKey === key);
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ action: "create_task", status: "pending", unitText: "Bericht schreiben." });
      expect(created[0].payloadJson).toContain("Beleg:");
      expect(created[0].payloadJson).toContain("Quelle: [");
    }

    const listRes = await api("GET", "/api/knowledge/task-suggestions");
    expect(listRes.statusCode, JSON.stringify(listRes.body)).toBe(200);
    expect(listRes.body.pendingCount).toBeGreaterThanOrEqual(4);
    const noteItem = listRes.body.items.find(
      (item: { sourceKey: string }) => item.sourceKey === `note:${noteRes.body.id}`
    );
    expect(noteItem).toMatchObject({
      sourceType: "note",
      sourcePath: `/notes?note=${noteRes.body.id}`,
      action: "create_task",
    });
    expect(noteItem.sourceTitle).toBe(body);
    expect(noteItem.payload.description).toContain("[Notiz „");
    expect(noteItem.payload.dueDate).toBe("2027-01-15");

    const countRes = await api("GET", `/api/knowledge/task-suggestions/count?sourceKey=${encodeURIComponent(`meditation:${meditationRes.body.id}`)}`);
    expect(countRes.statusCode, JSON.stringify(countRes.body)).toBe(200);
    expect(countRes.body).toEqual({ pending: 1, info: 0 });
  });
});
