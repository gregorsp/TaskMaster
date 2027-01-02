import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { scrypt, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { v7 as uuid } from "uuid";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { getDb, initDb } from "../src/db/client.js";
import {
  journalAnswers,
  journalEntries,
  journalQuestions,
  meditationComments,
  meditationSessions,
  notes,
  recordings,
  transcriptSegments,
  userKnowledgeSettings,
  users,
  vaultMigrationItems,
} from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureVaultRootForTests, userVaultDir } from "../src/modules/vault/vault.paths.js";
import { ensureVaultInitialized } from "../src/modules/vault/vault.git.js";
import { serializeVaultMarkdown, parseVaultMarkdown } from "../src/modules/vault/vault.markdown.js";
import { readDerivedFile, writeDerivedFile, writeRaw } from "../src/modules/vault/vault.store.js";
import type { VaultKind } from "../src/modules/vault/vault.types.js";
import { configureAiQueueForTests, resetAiQueueForTests } from "../src/modules/ai/queue.js";
import { clearModelCatalogCache } from "../src/modules/ai/gateway.js";
import {
  runEntityAiTick,
  waitForEntityAnalysisIdle,
  stopEntityAnalysisScheduler,
} from "../src/modules/entities/entity.analysis.js";
import { ENTITY_REGISTRY_PATH } from "../src/modules/entities/entity.registry.js";
import { getEntityAiSettings } from "../src/modules/entities/entity.settings.js";
import {
  buildEvidenceQuote,
  resolveEvidenceQuote,
} from "../src/modules/entities/entity.evidence.js";

const PASSWORD = "entityai123456";

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let ownerToken: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)));
  });
}

function headers(token = ownerToken) {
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
      email: `${username}@entityai.test`,
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: username,
      createdAt: new Date(),
    })
    .run();
  return id;
}

async function login(email: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().accessToken as string;
}

async function saveKey(provider: "gwdg" | "gemini" | "deepseek", key: string): Promise<void> {
  const res = await app.inject({
    method: "PUT",
    url: "/api/auth/me/ai-key",
    headers: headers(),
    payload: { provider, key },
  });
  expect(res.statusCode, res.body).toBe(200);
}

function jsonResponse(payload: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function textResponse(content: string, model: string): Response {
  return jsonResponse({
    id: "chatcmpl-entity-test",
    object: "chat.completion",
    created: 1_800_000_000,
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

const GWDG_CATALOG = [
  { id: "qwen3.6-35b-a3b", name: "Qwen 3.6 35B A3B", status: "ready", input: ["text"], output: ["text"] },
  { id: "qwen3.8-27b", name: "Qwen 3.8 27B", status: "ready", input: ["text"], output: ["text"] },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash", status: "ready", input: ["text"], output: ["text"] },
  { id: "qwen3.5-397b-a17b", name: "Qwen 3.5 397B", status: "ready", input: ["text"], output: ["text"] },
  { id: "glm-5.3", name: "GLM-5.3", status: "ready", input: ["text"], output: ["text"] },
  { id: "gemma-4-31b-it", name: "Gemma 4 31B IT", status: "ready", input: ["text"], output: ["text"] },
  { id: "eurollm-22b-instruct-2512", name: "EuroLLM 22B", status: "ready", input: ["text"], output: ["text"] },
  { id: "deepseek-v4-flash-0731", name: "DeepSeek V4 Flash", status: "ready", input: ["text"], output: ["text"] },
  { id: "qwen3-omni-30b-a3b-instruct", name: "Qwen3 Omni", status: "ready", input: ["text"], output: ["text"] },
  { id: "bridge/secret", name: "Secret (External)", status: "ready", input: ["text"], output: ["text"], external: true },
  { id: "slow-model", name: "Slow Model", status: "loading", input: ["text"], output: ["text"] },
  { id: "text-embedding-3", name: "Embedding", status: "ready", input: ["text"], output: ["embedding"] },
];

interface ChatCall {
  url: string;
  body: {
    model?: string;
    messages?: Array<{ role: string; content?: string | null }>;
  };
}

const net = {
  catalog: [...GWDG_CATALOG] as Array<Record<string, unknown>>,
  geminiModels: [
    { name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", supportedGenerationMethods: ["generateContent"] },
    { name: "models/text-embedding-004", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
    { name: "models/veo-3", displayName: "Veo", supportedGenerationMethods: ["predictLongRunning"] },
  ],
  deepseekModels: [
    { id: "deepseek-chat", object: "model" },
    { id: "deepseek-reasoner", object: "model" },
    { id: "deepseek-embedding", object: "model" },
  ],
  extractions: new Map<string, unknown>(),
  chatCalls: [] as ChatCall[],
  chatGates: new Map<string, Promise<void>>(),
  budget429: false,
};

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
        return jsonResponse({ object: "list", data: net.catalog });
      }
      if (url.includes("chat-ai.academiccloud.de/v1/chat/completions")) {
        const parsed = body as ChatCall["body"];
        net.chatCalls.push({ url, body: parsed });
        if (net.budget429) {
          return jsonResponse({ error: { message: "budget" } }, 429, { "retry-after": "3600" });
        }
        const userText =
          parsed.messages?.filter((message) => message.role === "user").map((message) => message.content ?? "").join("\n") ??
          "";
        const match = /Quelle: ([^\n]+)/.exec(userText);
        if (match) {
          const gate = net.chatGates.get(match[1]);
          if (gate) await gate;
          const extraction = net.extractions.get(match[1]) ?? { mentions: [] };
          return textResponse(JSON.stringify(extraction), parsed.model ?? "unknown");
        }
        return textResponse("Alles klar.", parsed.model ?? "unknown");
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        if (url.includes("/models?")) {
          return jsonResponse({ models: net.geminiModels });
        }
        if (url.includes(":generateContent")) {
          net.chatCalls.push({ url, body: (body ?? {}) as ChatCall["body"] });
          const serialized = JSON.stringify(body ?? {});
          const match = /Quelle: ([A-Za-z0-9_\/.:\-]+)/.exec(serialized);
          const extraction = match ? net.extractions.get(match[1]) ?? { mentions: [] } : { mentions: [] };
          return jsonResponse({
            candidates: [{ content: { parts: [{ text: JSON.stringify(extraction) }] } }],
          });
        }
      }
      if (url.includes("api.deepseek.com")) {
        if (url.endsWith("/models")) return jsonResponse({ object: "list", data: net.deepseekModels });
        if (url.endsWith("/chat/completions")) {
          const parsed = body as ChatCall["body"];
          net.chatCalls.push({ url, body: parsed });
          return textResponse("OK", parsed.model ?? "deepseek-chat");
        }
      }
      return jsonResponse({ error: { message: `unexpected request ${url}` } }, 404);
    })
  );
}

interface RawSpec {
  kind?: VaultKind;
  title: string;
  body: string;
  date?: string | null;
  recordingId?: string;
  tags?: string[];
  people?: string[];
  places?: string[];
  organizations?: string[];
}

async function writeEntry(userId: string, spec: RawSpec): Promise<{ id: string; path: string }> {
  await ensureVaultInitialized(userId);
  const id = uuid();
  const kind = spec.kind ?? "note";
  const date = spec.date === undefined ? "2026-12-01" : spec.date;
  let rawPath: string;
  if (kind === "transcript") {
    rawPath = `raw/transcripts/2026/2026-12-01_120000_${id}.md`;
  } else if (date === null) {
    rawPath = `raw/notes/ohne/notiz_${id}.md`;
  } else {
    rawPath = `raw/notes/${date.slice(0, 4)}/${date}_120000_${id}.md`;
  }
  const content = serializeVaultMarkdown(
    {
      kind,
      title: spec.title,
      source: "vault",
      source_id: id,
      date: date ?? undefined,
      created_at: date ? `${date}T12:00:00.000Z` : undefined,
      ...(spec.recordingId ? { recording_id: spec.recordingId } : {}),
      ...(spec.tags ? { tags: spec.tags } : {}),
      ...(spec.people ? { people: spec.people } : {}),
      ...(spec.places ? { places: spec.places } : {}),
      ...(spec.organizations ? { organizations: spec.organizations } : {}),
    },
    spec.body
  );
  writeRaw(userId, {
    path: rawPath,
    content,
    kind,
    sourceId: id,
    source: "vault",
    createdAt: date ? `${date}T12:00:00.000Z` : undefined,
  });
  return { id, path: rawPath };
}

function insertTextNote(userId: string, input: { title: string; body: string; createdAt?: Date }): string {
  const id = uuid();
  const createdAt = input.createdAt ?? new Date(2026, 11, 10, 12, 0, 0);
  getDb()
    .insert(notes)
    .values({
      id,
      userId,
      kind: "text",
      title: input.title,
      body: input.body,
      isMitschnitt: false,
      participantsJson: "[]",
      createdAt,
      updatedAt: createdAt,
    })
    .run();
  return id;
}

function insertAudioNote(
  userId: string,
  input: { title: string; segments: Array<{ text: string; startMs: number; endMs: number }> }
): { noteId: string; recordingId: string } {
  const noteId = uuid();
  const recordingId = uuid();
  const createdAt = new Date(2026, 11, 12, 12, 0, 0);
  getDb()
    .insert(notes)
    .values({
      id: noteId,
      userId,
      kind: "audio",
      title: input.title,
      body: null,
      isMitschnitt: false,
      participantsJson: "[]",
      createdAt,
      updatedAt: createdAt,
    })
    .run();
  getDb()
    .insert(recordings)
    .values({
      id: recordingId,
      userId,
      ownerType: "note",
      ownerId: noteId,
      filename: `${recordingId}.webm`,
      mimeType: "audio/webm",
      status: "done",
      startedAt: createdAt,
      createdAt,
    })
    .run();
  input.segments.forEach((segment, index) => {
    getDb()
      .insert(transcriptSegments)
      .values({
        id: uuid(),
        recordingId,
        idx: index,
        startMs: segment.startMs,
        endMs: segment.endMs,
        text: segment.text,
        speaker: null,
      })
      .run();
  });
  return { noteId, recordingId };
}

function insertJournalEntry(userId: string, input: { entryDate: string; text: string }): string {
  const id = uuid();
  const createdAt = new Date(2026, 11, 11, 12, 0, 0);
  getDb()
    .insert(journalEntries)
    .values({
      id,
      userId,
      entryDate: input.entryDate,
      text: input.text,
      createdAt,
      updatedAt: createdAt,
    })
    .run();
  return id;
}

function insertJournalAnswer(
  userId: string,
  input: { question: string; answerDate: string; text: string }
): string {
  const questionId = uuid();
  const answerId = uuid();
  const createdAt = new Date(2026, 11, 11, 18, 0, 0);
  getDb()
    .insert(journalQuestions)
    .values({ id: questionId, userId, text: input.question, position: 0, createdAt })
    .run();
  getDb()
    .insert(journalAnswers)
    .values({
      id: answerId,
      userId,
      questionId,
      answerDate: input.answerDate,
      text: input.text,
      createdAt,
      updatedAt: createdAt,
    })
    .run();
  return answerId;
}

function insertMeditation(
  userId: string,
  input: { startedAt: Date; note: string; comment?: string }
): string {
  const id = uuid();
  getDb()
    .insert(meditationSessions)
    .values({
      id,
      userId,
      startedAt: input.startedAt,
      endedAt: new Date(input.startedAt.getTime() + 10 * 60 * 1000),
      actualDurationSec: 600,
      note: input.note,
      createdAt: input.startedAt,
    })
    .run();
  if (input.comment) {
    getDb()
      .insert(meditationComments)
      .values({
        id: uuid(),
        userId,
        sessionId: id,
        text: input.comment,
        createdAt: new Date(input.startedAt.getTime() + 15 * 60 * 1000),
      })
      .run();
  }
  return id;
}

function typeScores(overrides: Partial<Record<"person" | "theme" | "place" | "organization", number>>): Record<string, number> {
  return { person: 0, theme: 0, place: 0, organization: 0, ...overrides };
}

function mention(
  surface: string,
  type: "person" | "theme" | "place" | "organization",
  confidence: number,
  scores?: Record<string, number>,
  match?: { entityId: string; confidence: number } | null
) {
  return {
    surface,
    type,
    typeConfidence: confidence,
    typeScores: scores ?? typeScores({ [type]: confidence }),
    match: match ?? null,
  };
}

async function request(
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  payload?: unknown
): Promise<{ statusCode: number; body: any }> {
  const res = await app.inject({ method, url, headers: headers(), ...(payload !== undefined ? { payload } : {}) });
  return { statusCode: res.statusCode, body: res.body ? res.json() : null };
}

async function snapshot() {
  const res = await request("GET", "/api/vault/entities");
  expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

async function updateSettings(patch: Record<string, unknown>, wait = true) {
  const res = await request("PUT", "/api/vault/entities/settings", patch);
  if (res.statusCode !== 200) return res;
  if (wait) await waitForEntityAnalysisIdle(ownerId, 8000);
  return res;
}

async function enableAi(): Promise<any> {
  const res = await updateSettings({ enabled: true });
  expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
  return snapshot();
}

function registryFile(userId = ownerId): any {
  const raw = readDerivedFile(userId, ENTITY_REGISTRY_PATH);
  return raw ? JSON.parse(raw) : null;
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-entities-"));
  configureVaultRootForTests(vaultRoot);
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  stopEntityAnalysisScheduler();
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
  configureAiQueueForTests({ requestsPerSecond: 1000, maxAttempts: 2, dailyLimit: 1000, maxRetryAfterSec: 60, retryBaseMs: 5 });
  net.catalog = [...GWDG_CATALOG];
  net.extractions = new Map();
  net.chatCalls = [];
  net.chatGates = new Map();
  net.budget429 = false;
  installFetch();
  ownerId = await seedUser("entity_owner");
  ownerToken = await login("entity_owner@entityai.test");
  await saveKey("gwdg", "gwdg-entity-test-key-123456");
});

afterEach(async () => {
  if (ownerId) await waitForEntityAnalysisIdle(ownerId, 5000);
  stopEntityAnalysisScheduler();
  resetAiQueueForTests();
  vi.unstubAllGlobals();
});

describe("KI-Entitätserkennung – Modelle", () => {
  it("lädt Modelllisten dynamisch: Allowlist nur Empfehlung, externe/Nicht-Chat-Modelle gesperrt", async () => {
    const gwdg = await request("GET", "/api/auth/me/ai-models?provider=gwdg");
    expect(gwdg.statusCode, JSON.stringify(gwdg.body)).toBe(200);
    expect(gwdg.body.hasKey).toBe(true);
    const ids = gwdg.body.models.map((model: any) => model.id);
    expect(ids).toEqual(expect.arrayContaining(["qwen3.6-35b-a3b", "glm-5.3", "gemma-4-31b-it", "slow-model", "bridge/secret"]));
    expect(ids).not.toContain("text-embedding-3");
    expect(gwdg.body.models.find((model: any) => model.id === "qwen3.6-35b-a3b")).toMatchObject({
      recommended: true,
      recommendation: "recommended",
      selectable: true,
      toolCapable: true,
    });
    expect(gwdg.body.models.find((model: any) => model.id === "glm-5.3")).toMatchObject({ selectable: true });
    expect(gwdg.body.models.find((model: any) => model.id === "bridge/secret")).toMatchObject({ selectable: false });
    expect(gwdg.body.models.find((model: any) => model.id === "slow-model")).toMatchObject({ selectable: false, status: "loading" });
    expect(gwdg.body.selected.model).toBe("qwen3.6-35b-a3b");
    expect(gwdg.body.selected.modelExplicit).toBe(false);

    const chooseFree = await request("PUT", "/api/auth/me/ai-models", { provider: "gwdg", model: "glm-5.3" });
    expect(chooseFree.statusCode, JSON.stringify(chooseFree.body)).toBe(200);
    expect(chooseFree.body.selected.model).toBe("glm-5.3");
    expect(chooseFree.body.preferences.model).toBe("glm-5.3");

    const badTool = await request("PUT", "/api/auth/me/ai-models", { provider: "gwdg", toolModel: "glm-5.3" });
    expect(badTool.statusCode).toBe(400);
    expect(badTool.body.error.code).toBe("AI_MODEL_UNSUPPORTED_TOOLS");
    const goodTool = await request("PUT", "/api/auth/me/ai-models", { provider: "gwdg", toolModel: "qwen3.8-27b" });
    expect(goodTool.statusCode, JSON.stringify(goodTool.body)).toBe(200);
    expect(goodTool.body.preferences.toolModel).toBe("qwen3.8-27b");

    // Ohne Schlüssel: kein Fehler, sondern Hinweis-Status.
    const geminiWithoutKey = await request("GET", "/api/auth/me/ai-models?provider=gemini");
    expect(geminiWithoutKey.statusCode).toBe(200);
    expect(geminiWithoutKey.body).toMatchObject({ hasKey: false, models: [] });

    await saveKey("gemini", "gemini-test-key-123456");
    const gemini = await request("GET", "/api/auth/me/ai-models?provider=gemini&refresh=1");
    expect(gemini.statusCode, JSON.stringify(gemini.body)).toBe(200);
    const geminiIds = gemini.body.models.map((model: any) => model.id);
    expect(geminiIds).toEqual(["gemini-2.5-flash", "gemini-2.5-pro"]);
    expect(gemini.body.models[0].recommended).toBe(true);

    await saveKey("deepseek", "deepseek-test-key-123456");
    const deepseek = await request("GET", "/api/auth/me/ai-models?provider=deepseek");
    expect(deepseek.statusCode, JSON.stringify(deepseek.body)).toBe(200);
    const deepseekIds = deepseek.body.models.map((model: any) => model.id);
    expect(deepseekIds).toEqual(["deepseek-chat", "deepseek-reasoner"]);
  });

  it("wendet globale Modellwahl auf Entitätsanalyse und Tool-Modell auf den Task-Agenten an", async () => {
    const model = await request("PUT", "/api/auth/me/ai-models", { provider: "gwdg", model: "glm-5.3", toolModel: "qwen3.8-27b" });
    expect(model.statusCode, JSON.stringify(model.body)).toBe(200);
    const note = await writeEntry(ownerId, { title: "Notiz", body: "Mira war da." });
    net.extractions.set(note.path, {
      mentions: [mention("Mira", "person", 90)],
    });
    const snap = await enableAi();
    expect(snap.summary.sourcesTotal).toBe(1);
    const analysisCall = net.chatCalls.find((call) => call.url.includes("chat-ai.academiccloud.de"));
    expect(analysisCall?.body.model).toBe("glm-5.3");
    expect(snap.entities.map((entity: any) => entity.name)).toContain("Mira");

    net.chatCalls = [];
    const agent = await request("POST", "/api/agent/chat", { message: "Hallo", timezone: "Europe/Berlin" });
    expect(agent.statusCode, JSON.stringify(agent.body)).toBe(200);
    expect(agent.body.model).toBe("qwen3.8-27b");
    expect(net.chatCalls[0]?.body.model).toBe("qwen3.8-27b");
    expect(agent.body.provider).toBe("gwdg");
  });

  it("pausiert bei nicht verfügbarem Modell sichtbar und fällt nicht still zurück", async () => {
    const model = await request("PUT", "/api/auth/me/ai-models", { provider: "gwdg", model: "glm-5.3-flash" });
    expect(model.statusCode, JSON.stringify(model.body)).toBe(200);
    net.catalog = GWDG_CATALOG.filter((row) => row.id !== "glm-5.3-flash");
    clearModelCatalogCache();
    const note = await writeEntry(ownerId, { title: "Notiz", body: "Mira war da." });
    net.extractions.set(note.path, { mentions: [mention("Mira", "person", 90)] });

    const res = await updateSettings({ enabled: true });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const snap = await snapshot();
    expect(snap.analysis.state).toBe("paused");
    expect(snap.analysis.pauseReason).toBe("model");
    expect(snap.analysis.error).toContain("nicht verfügbar");
    expect(snap.entities).toEqual([]);
    expect(net.chatCalls.filter((call) => call.url.includes("/chat/completions"))).toHaveLength(0);

    net.catalog = [...GWDG_CATALOG];
    clearModelCatalogCache();
    const cont = await request("POST", "/api/vault/entities/analysis/continue");
    expect(cont.statusCode, JSON.stringify(cont.body)).toBe(200);
    await waitForEntityAnalysisIdle(ownerId, 8000);
    const after = await snapshot();
    expect(after.analysis.state).toBe("completed");
    expect(after.entities.map((entity: any) => entity.name)).toContain("Mira");
    expect(net.chatCalls.find((call) => call.url.includes("/chat/completions"))?.body.model).toBe("glm-5.3-flash");
  });

  it("pausiert bei Budget-/Rate-Limit und läuft am nächsten Tag automatisch weiter", async () => {
    const note = await writeEntry(ownerId, { title: "Notiz", body: "Mira war da." });
    net.extractions.set(note.path, { mentions: [mention("Mira", "person", 90)] });
    net.budget429 = true;
    const res = await updateSettings({ enabled: true });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const paused = await snapshot();
    expect(paused.analysis.state).toBe("paused");
    expect(paused.analysis.pauseReason).toBe("budget");
    expect(paused.analysis.resumeAfter).toBeTruthy();
    expect(paused.summary.analyzed).toBe(0);

    // Simulierter Tageswechsel: der Scheduler setzt die Budgetpause automatisch fort.
    const registry = registryFile();
    registry.analysis.resumeAfter = new Date(Date.now() - 1000).toISOString();
    writeDerivedFile(ownerId, ENTITY_REGISTRY_PATH, `${JSON.stringify(registry, null, 2)}\n`);
    net.budget429 = false;
    await runEntityAiTick();
    await waitForEntityAnalysisIdle(ownerId, 8000);
    const done = await snapshot();
    expect(done.analysis.state).toBe("completed");
    expect(done.summary.analyzed).toBe(1);
    expect(done.entities.map((entity: any) => entity.name)).toContain("Mira");
  });

  it("zählt endgültig fehlgeschlagene Quellen und verarbeitet sie über „Fehlgeschlagene erneut versuchen“", async () => {
    const note = await writeEntry(ownerId, { title: "Kaputt", body: "Mira war da." });
    net.extractions.set(note.path, "kein-json");
    let snap = await enableAi();
    expect(snap.analysis.state).toBe("completed");
    expect(snap.summary).toMatchObject({ analyzed: 0, failed: 1, pending: 0 });
    expect(snap.entities).toEqual([]);
    const registry = registryFile();
    expect(registry.sources[note.path]).toMatchObject({ status: "failed" });
    expect(registry.sources[note.path].error).toContain("mentions");
    expect(registry.analysis.lastError).toContain("mentions");

    net.extractions.set(note.path, { mentions: [mention("Mira", "person", 86)] });
    const retry = await request("POST", "/api/vault/entities/analysis/retry-failed");
    expect(retry.statusCode, JSON.stringify(retry.body)).toBe(200);
    await waitForEntityAnalysisIdle(ownerId, 8000);
    snap = await snapshot();
    expect(snap.analysis.state).toBe("completed");
    expect(snap.summary).toMatchObject({ analyzed: 1, failed: 0, pending: 0 });
    expect(snap.entities.map((entity: any) => entity.name)).toEqual(["Mira"]);
  });

  it("bricht nach der aktuellen Quelle ab und setzt mit „Weiter“ fort", async () => {
    const entries = [];
    entries.push(await writeEntry(ownerId, { title: "Eins", body: "Person A." }));
    entries.push(await writeEntry(ownerId, { title: "Zwei", body: "Person B." }));
    entries.push(await writeEntry(ownerId, { title: "Drei", body: "Person C." }));
    const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
    const labels = ["Person A", "Person B", "Person C"];
    for (const [index, entry] of sorted.entries()) {
      net.extractions.set(entry.path, { mentions: [mention(labels[index], "person", 86)] });
    }
    let releaseGate: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    net.chatGates.set(sorted[1].path, gate);
    const started = await updateSettings({ enabled: true }, false);
    expect(started.statusCode, JSON.stringify(started.body)).toBe(200);
    let currentPath: string | null = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const snap = await snapshot();
      currentPath = snap.analysis.currentPath;
      if (currentPath === sorted[1].path) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(currentPath).toBe(sorted[1].path);
    const cancel = await request("POST", "/api/vault/entities/analysis/cancel");
    expect(cancel.statusCode, JSON.stringify(cancel.body)).toBe(200);
    expect(cancel.body.analysis.cancelRequested || cancel.body.analysis.pauseReason === "cancelled").toBe(true);
    releaseGate!();
    await waitForEntityAnalysisIdle(ownerId, 8000);
    const paused = await snapshot();
    expect(paused.analysis.state).toBe("paused");
    expect(paused.analysis.pauseReason).toBe("cancelled");
    expect(paused.analysis.queueRemaining).toBe(1);
    expect(paused.summary).toMatchObject({ analyzed: 2, pending: 1, failed: 0 });
    expect(paused.entities).toHaveLength(2);
    expect(paused.entities.map((entity: any) => entity.name)).not.toContain(labels[2]);

    const cont = await request("POST", "/api/vault/entities/analysis/continue");
    expect(cont.statusCode, JSON.stringify(cont.body)).toBe(200);
    await waitForEntityAnalysisIdle(ownerId, 8000);
    const done = await snapshot();
    expect(done.analysis.state).toBe("completed");
    expect(done.summary).toMatchObject({ analyzed: 3, pending: 0 });
    expect(done.entities.map((entity: any) => entity.name).sort()).toEqual([...labels].sort());
  });
});

describe("KI-Entitätserkennung – Erkennung & Wiki", () => {
  it("fragt bei „Conny“ vs. „Cornelia Meyer“ nach, führt nach „Ja“ zusammen und kennzeichnet KI-Quellen", async () => {
    const note = await writeEntry(ownerId, { title: "Cornelia", body: "[[Cornelia Meyer]] ist meine Nachbarin." });
    const meditation = await writeEntry(ownerId, {
      kind: "meditation",
      title: "Spaziergang",
      body: "Ich war mit Conny spazieren.",
    });
    net.extractions.set(note.path, {
      mentions: [mention("Cornelia Meyer", "person", 100, typeScores({ person: 100 }))],
    });
    net.extractions.set(meditation.path, {
      mentions: [
        mention("Conny", "person", 90, typeScores({ person: 90, theme: 5, place: 5 }), {
          entityId: "explicit:person:cornelia-meyer",
          confidence: 74,
        }),
      ],
    });
    const snap = await enableAi();
    expect(snap.questions).toHaveLength(1);
    const question = snap.questions[0];
    expect(question).toMatchObject({
      kind: "merge",
      surface: "Conny",
      targetName: "Cornelia Meyer",
      matchConfidence: 74,
      confidence: 74,
    });
    expect(question.targetEntityId).toBe("explicit:person:cornelia-meyer");
    expect(question.occurrences[0]).toMatchObject({ rawPath: meditation.path, confidence: 74 });
    expect(snap.entities.map((entity: any) => entity.name)).toEqual(["Cornelia Meyer"]);
    expect(snap.entities[0]).toMatchObject({ explicit: true, ai: false, count: 1 });
    expect(readDerivedFile(ownerId, "wiki/people/conny.md")).toBeNull();
    const beforeMergePage = parseVaultMarkdown(
      readDerivedFile(ownerId, "wiki/people/cornelia-meyer.md") as string
    );
    expect(beforeMergePage.frontmatter).toMatchObject({ origin: "explicit", source_count: 1 });
    expect(beforeMergePage.body).not.toContain("KI-erkannt");

    const answer = await request("POST", `/api/vault/entities/questions/${question.id}/answer`, { action: "merge" });
    expect(answer.statusCode, JSON.stringify(answer.body)).toBe(200);
    const merged = answer.body;
    expect(merged.questions).toHaveLength(0);
    expect(merged.entities).toHaveLength(1);
    expect(merged.entities[0]).toMatchObject({
      type: "person",
      name: "Cornelia Meyer",
      explicit: true,
      ai: true,
      count: 2,
      explicitCount: 1,
      aiCount: 1,
    });
    expect(merged.entities[0].aliases).toContain("Conny");
    expect(merged.entities[0].mentions[0]).toMatchObject({
      rawPath: meditation.path,
      surface: "Conny",
      confidence: 74,
      provider: "gwdg",
      model: "qwen3.6-35b-a3b",
    });

    const pageRaw = readDerivedFile(ownerId, "wiki/people/cornelia-meyer.md") as string;
    const page = parseVaultMarkdown(pageRaw);
    expect(page.frontmatter).toMatchObject({
      topic: "person",
      source_count: 2,
      explicit_source_count: 1,
      ai_source_count: 1,
      ai_recognized: true,
    });
    expect(page.body).toContain("KI-erkannt");
    expect(page.body).toContain("GWDG");
    expect(page.body).toContain("qwen3.6-35b-a3b");
    expect(page.body).toContain("74 %");
    expect(page.frontmatter).toMatchObject({ months: ["2026-12"] });
    expect(page.body).not.toContain("1 explizit, 1 KI");
    expect(page.body).toContain(meditation.path);
    expect(page.body).not.toContain("Keine KI");
    expect(readDerivedFile(ownerId, "wiki/people/index.md")).toContain("(1 explizit, 1 KI)");
    expect(readDerivedFile(ownerId, "wiki/people/conny.md")).toBeNull();
  });

  it("wendet Schwellen an: 62 % vager Kandidat, 86 % Auto-Anlage, 30 % verworfen", async () => {
    const note = await writeEntry(ownerId, { title: "Namen", body: "Conny, Mira und Zitronenfalter." });
    net.extractions.set(note.path, {
      mentions: [
        mention("Conny", "person", 62, typeScores({ person: 62, theme: 8, place: 5, organization: 4 })),
        mention("Mira", "person", 86),
        mention("Zitronenfalter", "person", 30),
      ],
    });
    let snap = await enableAi();
    expect(snap.entities.map((entity: any) => entity.name)).toEqual(["Mira"]);
    expect(snap.entities[0]).toMatchObject({ type: "person", origin: "ai", ai: true, explicit: false });
    expect(snap.questions).toHaveLength(1);
    expect(snap.questions[0]).toMatchObject({ kind: "vague", surface: "Conny", type: "person", confidence: 62 });
    expect(snap.questions.some((question: any) => question.surface === "Zitronenfalter")).toBe(false);
    expect(snap.summary).toMatchObject({ vagueCandidates: 1, openQuestions: 1 });
    expect(readDerivedFile(ownerId, "wiki/people/mira.md")).toContain("KI-erkannt");
    expect(readDerivedFile(ownerId, "wiki/people/conny.md")).toBeNull();

    const accepted = await request("POST", `/api/vault/entities/questions/${snap.questions[0].id}/answer`, { action: "accept" });
    expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
    snap = accepted.body;
    expect(snap.questions).toHaveLength(0);
    expect(snap.entities.map((entity: any) => entity.name).sort()).toEqual(["Conny", "Mira"]);
    expect(snap.entities.find((entity: any) => entity.name === "Conny")).toMatchObject({ type: "person", ai: true });
    expect(readDerivedFile(ownerId, "wiki/people/conny.md")).toContain("KI-erkannt");
  });

  it("stellt Typfragen mit Verteilung und legt klare Organisationen automatisch an", async () => {
    const note = await writeEntry(ownerId, { title: "Firmen", body: "Apple und SAP." });
    net.extractions.set(note.path, {
      mentions: [
        mention("Apple", "organization", 61, typeScores({ organization: 61, theme: 22, place: 5, person: 12 })),
        mention("SAP", "organization", 88, typeScores({ organization: 88, theme: 6, place: 3, person: 3 })),
      ],
    });
    let snap = await enableAi();
    expect(snap.questions).toHaveLength(1);
    expect(snap.questions[0]).toMatchObject({ kind: "type", surface: "Apple", type: "organization", confidence: 61 });
    expect(snap.questions[0].typeScores).toMatchObject({ organization: 61, theme: 22, place: 5, person: 12 });
    expect(snap.entities.map((entity: any) => entity.name)).toEqual(["SAP"]);
    expect(snap.entities[0]).toMatchObject({ type: "organization", origin: "ai" });
    expect(readDerivedFile(ownerId, "wiki/organizations/sap.md")).toContain("KI-erkannt");
    expect(readDerivedFile(ownerId, "wiki/themes/apple.md")).toBeNull();

    const answered = await request("POST", `/api/vault/entities/questions/${snap.questions[0].id}/answer`, {
      action: "type",
      type: "organization",
    });
    expect(answered.statusCode, JSON.stringify(answered.body)).toBe(200);
    snap = answered.body;
    expect(snap.questions).toHaveLength(0);
    expect(snap.entities.find((entity: any) => entity.name === "Apple")).toMatchObject({ type: "organization", origin: "ai" });
    expect(readDerivedFile(ownerId, "wiki/organizations/apple.md")).toContain("KI-erkannt");
    expect(readDerivedFile(ownerId, "wiki/organizations/index.md")).toContain("Apple");
    expect(readDerivedFile(ownerId, "wiki/index.md")).toContain("Organisationen");
  });

  it("führt zwei unterschiedliche explizite Marker niemals automatisch zusammen – nur Rückfrage, Trennung wird gemerkt", async () => {
    const note = await writeEntry(ownerId, {
      title: "Zwei Marker",
      body: "[[Conny]] und [[Cornelia]] waren da.",
    });
    net.extractions.set(note.path, {
      mentions: [
        mention("Conny", "person", 100, typeScores({ person: 100 }), {
          entityId: "explicit:person:cornelia",
          confidence: 92,
        }),
        mention("Cornelia", "person", 100, typeScores({ person: 100 })),
      ],
    });
    let snap = await enableAi();
    expect(snap.questions).toHaveLength(1);
    expect(snap.questions[0]).toMatchObject({
      kind: "merge",
      surface: "Conny",
      targetName: "Cornelia",
      confidence: 92,
    });
    expect(snap.entities.map((entity: any) => entity.name).sort()).toEqual(["Conny", "Cornelia"]);
    expect(snap.entities.every((entity: any) => entity.explicit && !entity.ai)).toBe(true);
    expect(readDerivedFile(ownerId, "wiki/people/conny.md")).not.toBeNull();
    expect(readDerivedFile(ownerId, "wiki/people/cornelia.md")).not.toBeNull();

    const separated = await request("POST", `/api/vault/entities/questions/${snap.questions[0].id}/answer`, { action: "separate" });
    expect(separated.statusCode, JSON.stringify(separated.body)).toBe(200);
    snap = separated.body;
    expect(snap.questions).toHaveLength(0);
    expect(snap.entities.map((entity: any) => entity.name).sort()).toEqual(["Conny", "Cornelia"]);
    const registry = registryFile();
    expect(registry.separations.some((entry: any) => entry.surfaceNormalized === "conny" && entry.targetNormalized === "cornelia")).toBe(true);

    // „Alles neu analysieren“ fragt nicht erneut; die Trennung bleibt wirksam.
    const reanalyze = await request("POST", "/api/vault/entities/analysis/reanalyze");
    expect(reanalyze.statusCode, JSON.stringify(reanalyze.body)).toBe(200);
    await waitForEntityAnalysisIdle(ownerId, 8000);
    const after = await snapshot();
    expect(after.questions).toHaveLength(0);
    expect(after.entities.map((entity: any) => entity.name).sort()).toEqual(["Conny", "Cornelia"]);
  });

  it("verknüpft ein freies Thema mit einem expliziten #Thema und weist die Quellenaufschlüsselung aus", async () => {
    const explicit = await writeEntry(ownerId, { title: "Marker", body: "Wir arbeiten an #Teamarbeit." });
    const free = await writeEntry(ownerId, { title: "Freitext", body: "Heute war Teamarbeit schwierig." });
    net.extractions.set(explicit.path, {
      mentions: [mention("Teamarbeit", "theme", 100, typeScores({ theme: 100 }))],
    });
    net.extractions.set(free.path, {
      mentions: [mention("Teamarbeit", "theme", 86, typeScores({ theme: 86, person: 4, organization: 5, place: 5 }))],
    });
    const snap = await enableAi();
    expect(snap.questions).toHaveLength(0);
    expect(snap.entities).toHaveLength(1);
    expect(snap.entities[0]).toMatchObject({
      type: "theme",
      name: "Teamarbeit",
      explicit: true,
      ai: true,
      count: 2,
      explicitCount: 1,
      aiCount: 1,
    });
    const page = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/themes/teamarbeit.md") as string);
    expect(page.frontmatter).toMatchObject({ source_count: 2, explicit_source_count: 1, ai_source_count: 1, ai_recognized: true });
    expect(page.body).not.toContain("1 explizit, 1 KI");
    expect(readDerivedFile(ownerId, "wiki/themes/index.md")).toContain("(1 explizit, 1 KI)");
    expect(page.body).toContain("KI-erkannt");
    expect(page.body).toContain(free.path);
    expect(page.body).toContain(explicit.path);
  });

  it("wendet geänderte Schwellen nur auf künftige Analysen an und lässt offene Karten unverändert", async () => {
    const first = await writeEntry(ownerId, { title: "Erste", body: "Conny war da." });
    net.extractions.set(first.path, {
      mentions: [mention("Conny", "person", 62, typeScores({ person: 62, theme: 8, place: 5, organization: 4 }))],
    });
    let snap = await enableAi();
    expect(snap.questions).toHaveLength(1);
    expect(snap.questions[0]).toMatchObject({ surface: "Conny", confidence: 62, kind: "vague" });

    const changed = await updateSettings({ autoThreshold: 70, questionThreshold: 50 });
    expect(changed.statusCode, JSON.stringify(changed.body)).toBe(200);
    snap = await snapshot();
    expect(snap.questions).toHaveLength(1);
    expect(snap.questions[0]).toMatchObject({ surface: "Conny", confidence: 62, kind: "vague" });

    const second = await writeEntry(ownerId, { title: "Zweite", body: "Jana und Timo." });
    net.extractions.set(second.path, {
      mentions: [
        mention("Jana", "person", 45, typeScores({ person: 45, theme: 5, place: 5, organization: 5 })),
        mention("Timo", "person", 72, typeScores({ person: 72, theme: 8, place: 5, organization: 5 })),
      ],
    });
    await runEntityAiTick();
    await waitForEntityAnalysisIdle(ownerId, 8000);
    snap = await snapshot();
    expect(snap.entities.map((entity: any) => entity.name)).toEqual(["Timo"]);
    expect(snap.questions.map((question: any) => question.surface)).toEqual(["Conny"]);
    expect(snap.questions.some((question: any) => question.surface === "Jana")).toBe(false);

    const invalid = await updateSettings({ autoThreshold: 40, questionThreshold: 40 }, false);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body.error.code).toBe("ENTITY_THRESHOLD_INVALID");
  });

  it("speichert Freitext-Hinweise an offenen Fragen, gibt sie der KI mit und prüft die betroffenen Quellen gezielt neu", async () => {
    const note = await writeEntry(ownerId, { title: "Notiz", body: "Conny war da." });
    net.extractions.set(note.path, {
      mentions: [mention("Conny", "person", 62, typeScores({ person: 62, theme: 8, place: 5, organization: 4 }))],
    });
    let snap = await enableAi();
    expect(snap.questions).toHaveLength(1);
    const question = snap.questions[0];
    expect(question).toMatchObject({ surface: "Conny", kind: "vague" });
    const callsBeforeHint = net.chatCalls.length;

    const tooLong = await request("PUT", `/api/vault/entities/questions/${question.id}/note`, {
      note: "x".repeat(1001),
    });
    expect(tooLong.statusCode).toBe(400);

    const hint = "Conny ist ein Ort in der Nähe, keine Person.";
    const saved = await request("PUT", `/api/vault/entities/questions/${question.id}/note`, { note: hint });
    expect(saved.statusCode, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.questions).toHaveLength(1);
    expect(saved.body.questions[0]).toMatchObject({ id: question.id, surface: "Conny", userNote: hint });
    await waitForEntityAnalysisIdle(ownerId, 8000);
    snap = await snapshot();
    expect(snap.questions).toHaveLength(1);
    expect(snap.questions[0].userNote).toBe(hint);
    expect(net.chatCalls.length).toBeGreaterThan(callsBeforeHint);
    const hintPrompt = JSON.stringify(net.chatCalls[net.chatCalls.length - 1].body);
    expect(hintPrompt).toContain("Conny ist ein Ort in der Nähe, keine Person.");
    expect(hintPrompt).toContain("Nutzerhinweise");

    // Die KI nutzt den Hinweis: gleiche Quelle, jetzt als Ort mit hoher Sicherheit.
    net.extractions.set(note.path, {
      mentions: [mention("Conny", "place", 92, typeScores({ place: 92, person: 4, theme: 2, organization: 2 }))],
    });
    const askedAgain = await request("PUT", `/api/vault/entities/questions/${question.id}/note`, { note: hint });
    expect(askedAgain.statusCode, JSON.stringify(askedAgain.body)).toBe(200);
    await waitForEntityAnalysisIdle(ownerId, 8000);
    const resolved = await snapshot();
    expect(resolved.questions).toHaveLength(0);
    expect(resolved.entities.find((entity: any) => entity.name === "Conny")).toMatchObject({
      type: "place",
      origin: "ai",
      ai: true,
    });
    const lastPrompt = JSON.stringify(net.chatCalls[net.chatCalls.length - 1].body);
    expect(lastPrompt).toContain("Conny ist ein Ort in der Nähe, keine Person.");
    const registry = registryFile();
    expect(registry.questions.some((entry: any) => entry.userNote === hint)).toBe(true);

    // Hinweise sind kontogebunden: fremde Nutzer sehen die Frage nicht.
    await seedUser("entity_other");
    const otherToken = await login("entity_other@entityai.test");
    const foreign = await app.inject({
      method: "PUT",
      url: `/api/vault/entities/questions/${question.id}/note`,
      headers: { authorization: `Bearer ${otherToken}` },
      payload: { note: "Fremder Hinweis" },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it("zeigt manuell angelegte Entitäten, unterstützt Merge/Umbenennen/Typ/Trennen/Ignorieren/Entfernen", async () => {
    const conny = await request("POST", "/api/vault/entities/manual", { name: "Conny", type: "person", aliases: ["Con"] });
    expect(conny.statusCode, JSON.stringify(conny.body)).toBe(201);
    const cornelia = await request("POST", "/api/vault/entities/manual", {
      name: "Cornelia",
      type: "person",
      aliases: ["Corni"],
    });
    expect(cornelia.statusCode, JSON.stringify(cornelia.body)).toBe(201);
    const connyEntity = conny.body.entities.find((entity: any) => entity.name === "Conny");
    const corneliaEntity = cornelia.body.entities.find((entity: any) => entity.name === "Cornelia");
    expect(connyEntity).toMatchObject({ origin: "manual", ai: false, explicit: false });
    const connyPage = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/people/conny.md") as string);
    expect(connyPage.frontmatter).toMatchObject({ origin: "manual", slug: "conny", source_count: 0, months: [] });
    expect(connyPage.body).toContain("## Quellen");
    expect(connyPage.body).not.toContain("KI-erkannt");

    const merged = await request("POST", `/api/vault/entities/${corneliaEntity.id}/merge`, {
      sourceIds: [connyEntity.id],
      name: "Cornelia Meyer",
    });
    expect(merged.statusCode, JSON.stringify(merged.body)).toBe(200);
    expect(merged.body.entities).toHaveLength(1);
    expect(merged.body.entities[0]).toMatchObject({ name: "Cornelia Meyer", origin: "manual" });
    expect(merged.body.entities[0].aliases).toEqual(expect.arrayContaining(["Conny", "Corni", "Cornelia"]));
    const mergedPage = parseVaultMarkdown(readDerivedFile(ownerId, "wiki/people/cornelia-meyer.md") as string);
    expect(mergedPage.frontmatter).toMatchObject({
      origin: "manual",
      slug: "cornelia-meyer",
      source_count: 0,
      months: [],
    });
    expect(mergedPage.body).toContain("## Quellen");
    expect(readDerivedFile(ownerId, "wiki/people/conny.md")).toBeNull();

    const canonicalId = merged.body.entities[0].id;
    const split = await request("POST", `/api/vault/entities/${canonicalId}/split`, { label: "Conny" });
    expect(split.statusCode, JSON.stringify(split.body)).toBe(200);
    const splitEntity = split.body.entities.find((entity: any) => entity.name === "Conny");
    expect(splitEntity).toBeTruthy();
    expect(readDerivedFile(ownerId, "wiki/people/conny.md")).not.toBeNull();

    const typeChange = await request("POST", `/api/vault/entities/${splitEntity.id}/type`, { type: "organization" });
    expect(typeChange.statusCode, JSON.stringify(typeChange.body)).toBe(200);
    expect(typeChange.body.entities.find((entity: any) => entity.name === "Conny")).toMatchObject({ type: "organization" });
    const renamed = await request("POST", `/api/vault/entities/${splitEntity.id}/rename`, { name: "Conny B." });
    expect(renamed.statusCode, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.entities.find((entity: any) => entity.name === "Conny B.")).toBeTruthy();
    expect(readDerivedFile(ownerId, "wiki/organizations/conny-b.md")).toContain("Conny");

    const ignored = await request("POST", `/api/vault/entities/${splitEntity.id}/ignore`);
    expect(ignored.statusCode, JSON.stringify(ignored.body)).toBe(200);
    expect(ignored.body.entities.some((entity: any) => entity.name === "Conny B.")).toBe(false);
    expect(ignored.body.ignored).toHaveLength(1);
    expect(readDerivedFile(ownerId, "wiki/organizations/conny-b.md")).toBeNull();
    const unignored = await request("DELETE", `/api/vault/entities/ignored/${ignored.body.ignored[0].id}`);
    expect(unignored.statusCode, JSON.stringify(unignored.body)).toBe(200);
    expect(unignored.body.entities.some((entity: any) => entity.name === "Conny B.")).toBe(true);

    const removed = await request("DELETE", `/api/vault/entities/${splitEntity.id}`);
    expect(removed.statusCode, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.entities.some((entity: any) => entity.name === "Conny B.")).toBe(false);
    expect(readDerivedFile(ownerId, "wiki/organizations/conny-b.md")).toBeNull();
  });

  it("schützt explizite Entitäten vor Entfernen/Typänderung und erlaubt Ignorieren mit Wiederherstellung", async () => {
    const note = await writeEntry(ownerId, { title: "Marker", body: "[[Anna Meyer]] ist da." });
    net.extractions.set(note.path, { mentions: [mention("Anna Meyer", "person", 100, typeScores({ person: 100 }))] });
    await enableAi();
    const snap = await snapshot();
    const anna = snap.entities.find((entity: any) => entity.name === "Anna Meyer");
    expect(anna).toBeTruthy();

    const remove = await request("DELETE", `/api/vault/entities/${anna.id}`);
    expect(remove.statusCode).toBe(409);
    expect(remove.body.error.code).toBe("ENTITY_EXPLICIT_IMMUTABLE");
    const type = await request("POST", `/api/vault/entities/${anna.id}/type`, { type: "organization" });
    expect(type.statusCode).toBe(400);
    expect(type.body.error.code).toBe("ENTITY_TYPE_FIXED");

    const ignored = await request("POST", `/api/vault/entities/${anna.id}/ignore`);
    expect(ignored.statusCode, JSON.stringify(ignored.body)).toBe(200);
    expect(ignored.body.entities).toEqual([]);
    expect(readDerivedFile(ownerId, "wiki/people/anna-meyer.md")).toBeNull();
    const unignored = await request("DELETE", `/api/vault/entities/ignored/${ignored.body.ignored[0].id}`);
    expect(unignored.statusCode, JSON.stringify(unignored.body)).toBe(200);
    expect(unignored.body.entities.map((entity: any) => entity.name)).toContain("Anna Meyer");
    expect(readDerivedFile(ownerId, "wiki/people/anna-meyer.md")).not.toBeNull();
  });
});

describe("KI-Entitätserkennung – Datenschutz, Automatik & Neu-Analyse", () => {
  it("analysiert Transkripte ehemals lokal markierter Aufnahmen ohne Opt-in und lehnt das alte includeLocalOnly-Feld ab", async () => {
    const note = await writeEntry(ownerId, { title: "Normal", body: "Mira war da." });
    const recordingId = uuid();
    getDb()
      .insert(recordings)
      .values({
        id: recordingId,
        userId: ownerId,
        ownerType: "note",
        ownerId: note.id,
        ordinal: 0,
        filename: `${recordingId}.ogg`,
        mimeType: "audio/ogg;codecs=opus",
        startedAt: new Date("2026-12-01T12:00:00.000Z"),
        createdAt: new Date("2026-12-01T12:00:00.000Z"),
      })
      .run();
    const transcript = await writeEntry(ownerId, {
      kind: "transcript",
      title: "Gespräch",
      body: "Ich habe mit Frau Geheim gesprochen.",
      recordingId,
    });
    net.extractions.set(note.path, { mentions: [mention("Mira", "person", 86)] });
    net.extractions.set(transcript.path, { mentions: [mention("Frau Geheim", "person", 88)] });

    const snap = await enableAi();
    expect(snap.summary).toMatchObject({ sourcesTotal: 2, analyzed: 2 });
    expect(snap.summary).not.toHaveProperty("localOnlyExcluded");
    expect(snap.settings).not.toHaveProperty("includeLocalOnly");
    expect(snap.entities.map((entity: any) => entity.name).sort()).toEqual(["Frau Geheim", "Mira"]);
    expect(snap.questions).toEqual([]);
    expect(net.chatCalls.some((call) => JSON.stringify(call.body).includes(transcript.path))).toBe(true);
    expect(readDerivedFile(ownerId, "wiki/people/frau-geheim.md")).toContain("KI-erkannt");

    // Externer Anbieter ist ohne ausdrückliche Freischaltung gesperrt.
    const locked = await updateSettings({ analysisProvider: "gemini" }, false);
    expect(locked.statusCode).toBe(400);
    expect(locked.body.error.code).toBe("ENTITY_PROVIDER_LOCKED");

    // Das frühere Opt-in-Feld existiert nicht mehr (strict schema).
    const legacy = await updateSettings({ includeLocalOnly: true }, false);
    expect(legacy.statusCode).toBe(400);
    expect(legacy.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("erkennt neue Quellen automatisch im Scheduler-Tick und respektiert externe Anbieter-Freigabe", async () => {
    await enableAi();
    await saveKey("gemini", "gemini-entity-test-key-123456");
    const unlock = await updateSettings(
      { externalProviders: ["gemini"], analysisProvider: "gemini" },
      false
    );
    expect(unlock.statusCode, JSON.stringify(unlock.body)).toBe(200);
    expect(unlock.body.settings).toMatchObject({ analysisProvider: "gemini", externalProviders: ["gemini"] });
    await waitForEntityAnalysisIdle(ownerId, 8000);

    // Neuer Raw-Eintrag nach Aktivierung: der Scheduler-Tick findet ihn.
    const note = await writeEntry(ownerId, { title: "Neu", body: "Mira war da." });
    net.extractions.set(note.path, { mentions: [mention("Mira", "person", 86)] });
    await runEntityAiTick();
    await waitForEntityAnalysisIdle(ownerId, 8000);
    const snap = await snapshot();
    expect(snap.analysis.state).toBe("completed");
    expect(snap.entities.map((entity: any) => entity.name)).toContain("Mira");
    expect(snap.entities[0].mentions[0]).toMatchObject({ provider: "gemini", model: "gemini-2.5-flash" });
    expect(net.chatCalls.some((call) => call.url.includes("generativelanguage.googleapis.com"))).toBe(true);

    // Wird der gewählte externe Anbieter wieder gesperrt, fällt die Auswahl
    // sichtbar auf GWDG zurück und eine laufende Analyse pausiert.
    const fallback = await updateSettings({ externalProviders: [] }, false);
    expect(fallback.statusCode, JSON.stringify(fallback.body)).toBe(200);
    expect(fallback.body.settings.analysisProvider).toBe("gwdg");
    expect(fallback.body.effectiveProvider).toBe("gwdg");
  });

  it("bewahrt bei „Alles neu analysieren“ Umbenennungen, Ignorierungen und Entitäten und nutzt das neue Modell", async () => {
    const note = await writeEntry(ownerId, { title: "Mira", body: "Mira war da." });
    net.extractions.set(note.path, { mentions: [mention("Mira", "person", 86)] });
    let snap = await enableAi();
    const mira = snap.entities.find((entity: any) => entity.name === "Mira");
    expect(mira).toBeTruthy();
    const renamed = await request("POST", `/api/vault/entities/${mira.id}/rename`, { name: "Mira S." });
    expect(renamed.statusCode, JSON.stringify(renamed.body)).toBe(200);
    snap = renamed.body;
    expect(snap.entities.map((entity: any) => entity.name)).toEqual(["Mira S."]);

    const chosen = await request("PUT", "/api/auth/me/ai-models", { provider: "gwdg", model: "glm-5.3-flash" });
    expect(chosen.statusCode, JSON.stringify(chosen.body)).toBe(200);
    const callsBeforeSwitch = net.chatCalls.length;
    await runEntityAiTick();
    await waitForEntityAnalysisIdle(ownerId, 8000);
    expect(net.chatCalls.length).toBe(callsBeforeSwitch);
    expect(registryFile().sources[note.path]).toMatchObject({ model: "qwen3.6-35b-a3b" });
    const reanalyze = await request("POST", "/api/vault/entities/analysis/reanalyze");
    expect(reanalyze.statusCode, JSON.stringify(reanalyze.body)).toBe(200);
    await waitForEntityAnalysisIdle(ownerId, 8000);
    snap = await snapshot();
    expect(snap.analysis.state).toBe("completed");
    expect(snap.entities).toHaveLength(1);
    expect(snap.entities[0]).toMatchObject({ name: "Mira S.", origin: "ai" });
    expect(snap.entities[0].aliases).toContain("Mira");
    expect(snap.entities[0].mentions[0]).toMatchObject({
      surface: "Mira",
      provider: "gwdg",
      model: "glm-5.3-flash",
      confidence: 86,
    });
    const registry = registryFile();
    expect(registry.sources[note.path]).toMatchObject({ status: "done", model: "glm-5.3-flash", reanalysis: true });
    expect(readDerivedFile(ownerId, "wiki/people/mira-s.md")).toContain("KI-erkannt");
  });

  it("wirkt über die Wiki-Automatik: Entitäts-KI analysiert DB-Quellen und zeigt KI-Entitäten/Fragen trotz ausgeschaltetem Schalter", async () => {
    const noteId = insertTextNote(ownerId, {
      title: "Notiz aus der Datenbank",
      body: "Mira spricht über #Teamarbeit und die Zukunft.",
    });
    const journalId = insertJournalEntry(ownerId, { entryDate: "2026-12-11", text: "Tagebuch über Ben." });
    const answerId = insertJournalAnswer(ownerId, {
      question: "Was war heute gut?",
      answerDate: "2026-12-11",
      text: "Dankbar für Theo.",
    });
    const meditationId = insertMeditation(ownerId, {
      startedAt: new Date(2026, 11, 12, 8, 0, 0),
      note: "Stille Meditation mit Clara.",
    });
    const audio = insertAudioNote(ownerId, {
      title: "Audio-Notiz mit Transkript",
      segments: [{ text: "Wir treffen uns mit Anna.", startMs: 0, endMs: 3000 }],
    });
    // Migrierte Alt-Notiz: die DB-Zeile ist bereits im Vault archiviert und
    // darf nicht zusätzlich als DB-Quelle analysiert werden.
    const migratedNoteId = insertTextNote(ownerId, {
      title: "Alte migrierte Notiz",
      body: "Alte Notiz über #Altbestand.",
    });
    getDb()
      .insert(vaultMigrationItems)
      .values({
        userId: ownerId,
        domain: "note",
        sourceId: migratedNoteId,
        rawPath: "raw/notes/2026/2026-12-09_120000_migriert.md",
        sha256: "0".repeat(64),
        status: "done",
        migratedAt: new Date(2026, 11, 9, 12, 0, 0),
      })
      .run();
    net.extractions.set(`note:${noteId}`, {
      mentions: [mention("Mira", "person", 86), mention("Zukunft", "theme", 55)],
    });
    net.extractions.set(`journal_entry:${journalId}`, { mentions: [mention("Ben", "person", 84)] });
    net.extractions.set(`journal_answer:${answerId}`, { mentions: [mention("Theo", "person", 85)] });
    net.extractions.set(`meditation:${meditationId}`, { mentions: [mention("Clara", "person", 85)] });
    net.extractions.set(`note:${audio.noteId}`, { mentions: [mention("Anna", "person", 87)] });
    net.extractions.set(`note:${migratedNoteId}`, { mentions: [mention("Migriert", "person", 90)] });

    // Nur die Wiki-Automatik ist aktiv; der separate Entitäts-KI-Schalter bleibt aus.
    getDb()
      .insert(userKnowledgeSettings)
      .values({ userId: ownerId, autoEvaluateMitschnitte: 0, autoMaintainWiki: 1, updatedAt: new Date() })
      .run();
    expect(getEntityAiSettings(ownerId).enabled).toBe(false);

    const started = await runEntityAiTick();
    expect(started).toContain(ownerId);
    await waitForEntityAnalysisIdle(ownerId, 8000);

    const snap = await snapshot();
    expect(snap.settings.enabled).toBe(false);
    expect(getEntityAiSettings(ownerId).enabled).toBe(false);
    expect(snap.summary).toMatchObject({
      sourcesTotal: 5,
      analyzed: 5,
      pending: 0,
      failed: 0,
    });
    expect(snap.summary).not.toHaveProperty("localOnlyExcluded");
    expect(snap.entities.map((entity: any) => entity.name).sort()).toEqual([
      "Anna",
      "Ben",
      "Clara",
      "Mira",
      "Teamarbeit",
      "Theo",
    ]);
    // 55 % liegt zwischen Rückfrage- und Automatik-Schwelle: offene Frage ist
    // trotz ausgeschaltetem separatem Schalter sichtbar.
    expect(snap.questions.map((question: any) => question.surface)).toContain("Zukunft");
    const teamarbeit = snap.entities.find((entity: any) => entity.name === "Teamarbeit");
    expect(teamarbeit).toMatchObject({ type: "theme", explicit: true });
    expect(teamarbeit.sources.map((source: any) => source.path)).toEqual([`note:${noteId}`]);

    // Deterministisches Wiki und Status berücksichtigen die DB-Quellen; KI-Entitäten bleiben sichtbar.
    expect(readDerivedFile(ownerId, "wiki/people/mira.md")).toContain("KI-erkannt");
    expect(readDerivedFile(ownerId, "wiki/themes/teamarbeit.md")).toContain(`note:${noteId}`);
    expect(readDerivedFile(ownerId, "wiki/themes/altbestand.md")).toBeNull();
    const status = await request("GET", "/api/vault/wiki/status");
    expect(status.statusCode, JSON.stringify(status.body)).toBe(200);
    expect(status.body).toMatchObject({ stale: false, sourceCount: 5, compiledSourceCount: 5 });
    expect(net.chatCalls.some((call) => JSON.stringify(call.body).includes(`note:${noteId}`))).toBe(true);
    expect(net.chatCalls.some((call) => JSON.stringify(call.body).includes(`journal_answer:${answerId}`))).toBe(true);
    expect(net.chatCalls.some((call) => JSON.stringify(call.body).includes(`note:${migratedNoteId}`))).toBe(false);

    // Ein PATCH auf den separaten Schalter überschreibt den rohen Wert nicht und
    // beendet die wirksame Aktivierung über die Wiki-Automatik nicht.
    const patched = await updateSettings({ enabled: false });
    expect(patched.statusCode, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.settings.enabled).toBe(false);
    expect(patched.body.entities.map((entity: any) => entity.name)).toEqual(
      expect.arrayContaining(["Mira", "Anna", "Teamarbeit"])
    );
    expect(patched.body.questions.map((question: any) => question.surface)).toContain("Zukunft");
    expect(readDerivedFile(ownerId, "wiki/people/mira.md")).toContain("KI-erkannt");

    // Manuelle Analyse-Endpunkte nutzen ebenfalls die wirksame Aktivierung.
    const reanalyze = await request("POST", "/api/vault/entities/analysis/reanalyze");
    expect(reanalyze.statusCode, JSON.stringify(reanalyze.body)).toBe(200);
    await waitForEntityAnalysisIdle(ownerId, 8000);

    // Ohne Wiki-Automatik und ohne separaten Schalter ist die Entitäts-KI aus:
    // KI-Entitäten/Fragen werden ausgeblendet, explizite Marker bleiben.
    getDb()
      .update(userKnowledgeSettings)
      .set({ autoMaintainWiki: 0 })
      .where(eq(userKnowledgeSettings.userId, ownerId))
      .run();
    const off = await snapshot();
    expect(off.entities.map((entity: any) => entity.name)).toContain("Teamarbeit");
    expect(off.entities.map((entity: any) => entity.name)).not.toContain("Mira");
    expect(off.questions).toEqual([]);
    const blocked = await request("POST", "/api/vault/entities/analysis/reanalyze");
    expect(blocked.statusCode).toBe(409);
    expect(blocked.body.error.code).toBe("ENTITY_AI_DISABLED");
  });

  it("analysiert DB-Audio-Notizen ohne Privacy-Freigabe und zählt keine ausgeschlossenen Quellen", async () => {
    const textNoteId = insertTextNote(ownerId, { title: "Text", body: "Mira war da." });
    const first = insertAudioNote(ownerId, {
      title: "Erster Mitschnitt",
      segments: [{ text: "Geheimes Gespräch mit Frau Geheim.", startMs: 0, endMs: 3000 }],
    });
    const second = insertAudioNote(ownerId, {
      title: "Zweiter Mitschnitt",
      segments: [{ text: "Offenes Gespräch mit Frau Offen.", startMs: 0, endMs: 3000 }],
    });
    net.extractions.set(`note:${textNoteId}`, { mentions: [mention("Mira", "person", 86)] });
    net.extractions.set(`note:${first.noteId}`, { mentions: [mention("Frau Geheim", "person", 88)] });
    net.extractions.set(`note:${second.noteId}`, { mentions: [mention("Frau Offen", "person", 87)] });
    getDb()
      .insert(userKnowledgeSettings)
      .values({ userId: ownerId, autoEvaluateMitschnitte: 0, autoMaintainWiki: 1, updatedAt: new Date() })
      .run();

    await runEntityAiTick();
    await waitForEntityAnalysisIdle(ownerId, 8000);
    const snap = await snapshot();
    expect(snap.settings.enabled).toBe(false);
    expect(snap.summary).toMatchObject({ sourcesTotal: 3, analyzed: 3, pending: 0 });
    expect(snap.summary).not.toHaveProperty("localOnlyExcluded");
    expect(snap.settings).not.toHaveProperty("includeLocalOnly");
    expect(snap.entities.map((entity: any) => entity.name).sort()).toEqual(["Frau Geheim", "Frau Offen", "Mira"]);
    expect(net.chatCalls.some((call) => JSON.stringify(call.body).includes("Frau Geheim"))).toBe(true);
    expect(readDerivedFile(ownerId, "wiki/people/frau-geheim.md")).toContain("KI-erkannt");
    expect(getEntityAiSettings(ownerId).enabled).toBe(false);
    expect(getEntityAiSettings(ownerId)).not.toHaveProperty("includeLocalOnly");
  });

  it("stoppt die Analyse beim Ausschalten des separaten Schalters nicht, solange die Wiki-Automatik aktiv ist", async () => {
    const note = await writeEntry(ownerId, { title: "Raw-Notiz", body: "Mira war da." });
    net.extractions.set(note.path, { mentions: [mention("Mira", "person", 86)] });
    getDb()
      .insert(userKnowledgeSettings)
      .values({ userId: ownerId, autoEvaluateMitschnitte: 0, autoMaintainWiki: 1, updatedAt: new Date() })
      .run();
    let snap = await enableAi();
    expect(snap.settings.enabled).toBe(true);
    expect(snap.entities.map((entity: any) => entity.name)).toContain("Mira");

    const off = await updateSettings({ enabled: false });
    expect(off.statusCode, JSON.stringify(off.body)).toBe(200);
    expect(off.body.settings.enabled).toBe(false);
    expect(off.body.analysis.error ?? "").not.toContain("ausgeschaltet");
    expect(off.body.entities.map((entity: any) => entity.name)).toContain("Mira");
    expect(readDerivedFile(ownerId, "wiki/people/mira.md")).toContain("KI-erkannt");

    // Erst wenn auch die Wiki-Automatik aus ist, ist die Entitäts-KI wirksam aus.
    getDb()
      .update(userKnowledgeSettings)
      .set({ autoMaintainWiki: 0 })
      .where(eq(userKnowledgeSettings.userId, ownerId))
      .run();
    snap = await snapshot();
    expect(snap.entities.map((entity: any) => entity.name)).not.toContain("Mira");
    const blocked = await request("POST", "/api/vault/entities/analysis/reanalyze");
    expect(blocked.statusCode).toBe(409);
    expect(blocked.body.error.code).toBe("ENTITY_AI_DISABLED");

    // Wiki-Automatik wieder an: der Scheduler nimmt den Nutzer trotz
    // ausgeschaltetem separatem Schalter wieder mit; die Entität bleibt sichtbar.
    getDb()
      .update(userKnowledgeSettings)
      .set({ autoMaintainWiki: 1 })
      .where(eq(userKnowledgeSettings.userId, ownerId))
      .run();
    const started = await runEntityAiTick();
    expect(started).toContain(ownerId);
    await waitForEntityAnalysisIdle(ownerId, 8000);
    snap = await snapshot();
    expect(snap.settings.enabled).toBe(false);
    expect(snap.entities.map((entity: any) => entity.name)).toContain("Mira");
  });
});

describe("KI-Entitätserkennung – Belegzitate & Zielwahl", () => {
  const LONG_EVIDENCE_BODY =
    "Am frühen Morgen war ich mit Conny im Park spazieren und wir haben lange über den Garten, die Nachbarn und die anstehenden Aufgaben gesprochen. Später traf ich Mira auf einen Kaffee, die von ihren Plänen für den Sommer und eine gemeinsame Reise erzählte. Am Abend schrieb ich noch eine Nachricht an Zora, weil wir uns lange nicht gesehen hatten und uns unbedingt wieder treffen wollten.";

  it("erzeugt deterministische, wörtliche Belegzitate an Satz-/Wortgrenzen", () => {
    const quote = buildEvidenceQuote(LONG_EVIDENCE_BODY, "Conny");
    expect(quote).toBeTruthy();
    expect(LONG_EVIDENCE_BODY).toContain(quote as string);
    expect(quote as string).toContain("Conny");
    expect((quote as string).length).toBeGreaterThanOrEqual(240);
    expect((quote as string).length).toBeLessThanOrEqual(320);
    expect(buildEvidenceQuote(LONG_EVIDENCE_BODY, "Conny")).toBe(quote);
    // Groß-/Kleinschreibung und Zeilenumbrüche werden toleriert; das Zitat
    // bleibt aber immer ein Originalteilstring des Textes.
    expect(buildEvidenceQuote("Kurz: CONNY war da.", "Conny")).toBe("Kurz: CONNY war da.");
    expect(buildEvidenceQuote("Kurz: Conny\nwar da.", "Conny war")).toBe("Kurz: Conny\nwar da.");
    expect(buildEvidenceQuote(LONG_EVIDENCE_BODY, "NichtVorhanden")).toBeNull();
    expect(buildEvidenceQuote("", "Conny")).toBeNull();
  });

  it("löst gespeicherte Zitate, Bestandsdaten und veraltete Quellen deterministisch auf", () => {
    expect(
      resolveEvidenceQuote({
        body: "Neu: Conny war da.",
        surface: "Conny",
        storedQuote: "Alt: Conny war da.",
        analyzedSha256: "alt",
        currentSha256: "neu",
      })
    ).toEqual({ quote: "Alt: Conny war da.", quoteStale: true });
    expect(
      resolveEvidenceQuote({
        body: "Conny war da.",
        surface: "Conny",
        storedQuote: null,
        analyzedSha256: "gleich",
        currentSha256: "gleich",
      })
    ).toEqual({ quote: "Conny war da.", quoteStale: false });
    expect(
      resolveEvidenceQuote({
        body: "Conny war da.",
        surface: "Conny",
        storedQuote: null,
        analyzedSha256: "alt",
        currentSha256: "neu",
      })
    ).toEqual({ quote: "Conny war da.", quoteStale: true });
    expect(
      resolveEvidenceQuote({
        body: "Ohne die gesuchte Person.",
        surface: "Conny",
        storedQuote: null,
        analyzedSha256: "alt",
        currentSha256: "neu",
      })
    ).toEqual({ quote: null, quoteStale: true });
    expect(
      resolveEvidenceQuote({
        body: "Conny war da.",
        surface: "Conny",
        storedQuote: null,
        analyzedSha256: null,
        currentSha256: "neu",
      }).quoteStale
    ).toBe(true);
  });

  it("speichert Belegzitate an Erwähnungen und Fragen und behält sie bei Übernahme und Merge", async () => {
    const evidenceNote = await writeEntry(ownerId, { title: "Belegnotiz", body: LONG_EVIDENCE_BODY });
    const explicitNote = await writeEntry(ownerId, {
      title: "Cornelia",
      body: "[[Cornelia Meyer]] ist meine Nachbarin.",
    });
    net.extractions.set(evidenceNote.path, {
      mentions: [
        mention("Mira", "person", 86),
        mention("Zora", "person", 62, typeScores({ person: 62, theme: 8, place: 5, organization: 4 })),
        mention(
          "Conny",
          "person",
          90,
          typeScores({ person: 90, theme: 5, place: 5 }),
          { entityId: "explicit:person:cornelia-meyer", confidence: 74 }
        ),
      ],
    });
    net.extractions.set(explicitNote.path, {
      mentions: [mention("Cornelia Meyer", "person", 100, typeScores({ person: 100 }))],
    });
    const snap = await enableAi();
    const mergeQuestion = snap.questions.find((question: any) => question.surface === "Conny");
    const vagueQuestion = snap.questions.find((question: any) => question.surface === "Zora");
    expect(mergeQuestion).toMatchObject({ kind: "merge", targetName: "Cornelia Meyer" });
    expect(vagueQuestion).toMatchObject({ kind: "vague" });

    // DTO-Felder: jede Erwähnung/Frage trägt quote (string|null) und quoteStale (boolean).
    for (const entity of snap.entities) {
      for (const source of entity.sources) {
        for (const item of source.mentions) {
          expect(item).toHaveProperty("quote");
          expect(item).toHaveProperty("quoteStale");
          expect(typeof item.quoteStale).toBe("boolean");
        }
      }
      for (const item of entity.mentions) {
        expect(item).toHaveProperty("quote");
        expect(typeof item.quoteStale).toBe("boolean");
      }
    }
    for (const question of snap.questions) {
      for (const occurrence of question.occurrences) {
        expect(occurrence).toHaveProperty("quote");
        expect(occurrence).toHaveProperty("quoteStale");
        expect(typeof occurrence.quoteStale).toBe("boolean");
      }
    }

    const connyOccurrence = mergeQuestion.occurrences.find(
      (occurrence: any) => occurrence.rawPath === evidenceNote.path
    );
    expect(connyOccurrence.quote).toContain("Conny");
    expect(LONG_EVIDENCE_BODY).toContain(connyOccurrence.quote);
    expect(connyOccurrence.quoteStale).toBe(false);
    const zoraOccurrence = vagueQuestion.occurrences.find(
      (occurrence: any) => occurrence.rawPath === evidenceNote.path
    );
    expect(zoraOccurrence.quote).toContain("Zora");
    expect(LONG_EVIDENCE_BODY).toContain(zoraOccurrence.quote);
    expect(zoraOccurrence.quoteStale).toBe(false);

    const mira = snap.entities.find((entity: any) => entity.name === "Mira");
    const miraMention = mira.sources
      .find((source: any) => source.path === evidenceNote.path)
      .mentions.find((item: any) => item.surface === "Mira");
    expect(miraMention.quote).toContain("Mira");
    expect(LONG_EVIDENCE_BODY).toContain(miraMention.quote);
    expect(miraMention.quoteStale).toBe(false);
    expect(mira.mentions.find((item: any) => item.surface === "Mira").quote).toBe(miraMention.quote);

    // Registry speichert die wörtlichen Zitate (nicht vom Modell geliefert).
    const registry = registryFile();
    const storedMira = registry.entities
      .find((entity: any) => entity.name === "Mira")
      .mentions.find((item: any) => item.rawPath === evidenceNote.path);
    expect(storedMira.quote).toBe(miraMention.quote);
    const storedConny = registry.questions
      .find((question: any) => question.surface === "Conny")
      .occurrences.find((occurrence: any) => occurrence.rawPath === evidenceNote.path);
    expect(storedConny.quote).toBe(connyOccurrence.quote);

    // Übernahme eines vagen Kandidaten: Zitat bleibt an der Erwähnung.
    const accepted = await request(
      "POST",
      `/api/vault/entities/questions/${vagueQuestion.id}/answer`,
      { action: "accept" }
    );
    expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
    const zora = accepted.body.entities.find((entity: any) => entity.name === "Zora");
    const zoraMention = zora.sources
      .find((source: any) => source.path === evidenceNote.path)
      .mentions.find((item: any) => item.surface === "Zora");
    expect(zoraMention.quote).toBe(zoraOccurrence.quote);
    expect(zoraMention.quoteStale).toBe(false);

    // Merge-Frage: Zitat bleibt an der zusammengeführten Erwähnung.
    const merged = await request(
      "POST",
      `/api/vault/entities/questions/${mergeQuestion.id}/answer`,
      { action: "merge" }
    );
    expect(merged.statusCode, JSON.stringify(merged.body)).toBe(200);
    const cornelia = merged.body.entities.find((entity: any) => entity.name === "Cornelia Meyer");
    const corneliaMention = cornelia.sources
      .find((source: any) => source.path === evidenceNote.path)
      .mentions.find((item: any) => item.surface === "Conny");
    expect(corneliaMention.quote).toBe(connyOccurrence.quote);
    expect(corneliaMention.quoteStale).toBe(false);
    const registryAfter = registryFile();
    const mergedMention = registryAfter.entities
      .find((entity: any) => entity.name === "Cornelia Meyer")
      .mentions.find(
        (item: any) => item.rawPath === evidenceNote.path && item.surface === "Conny"
      );
    expect(mergedMention.quote).toBe(connyOccurrence.quote);
  }, 45_000);

  it("trägt Zitate für Bestandsdaten nach und markiert veraltete Quellen", async () => {
    const noteId = insertTextNote(ownerId, { title: "Bestandsnotiz", body: LONG_EVIDENCE_BODY });
    const sourcePath = `note:${noteId}`;
    net.extractions.set(sourcePath, {
      mentions: [
        mention("Mira", "person", 86),
        mention("Zora", "person", 62, typeScores({ person: 62, theme: 8, place: 5, organization: 4 })),
      ],
    });
    let snap = await enableAi();
    expect(snap.entities.map((entity: any) => entity.name)).toContain("Mira");
    expect(snap.questions.map((question: any) => question.surface)).toContain("Zora");

    // Bestandsdaten simulieren: Registry ohne quote-Felder.
    const stripQuotes = () => {
      const registry = registryFile();
      for (const entity of registry.entities) {
        for (const item of entity.mentions) delete item.quote;
      }
      for (const question of registry.questions) {
        for (const occurrence of question.occurrences) delete occurrence.quote;
      }
      writeDerivedFile(ownerId, ENTITY_REGISTRY_PATH, `${JSON.stringify(registry, null, 2)}\n`);
    };
    stripQuotes();
    snap = await snapshot();
    const miraMention = snap.entities
      .find((entity: any) => entity.name === "Mira")
      .sources.find((source: any) => source.path === sourcePath).mentions[0];
    expect(miraMention.quote).toContain("Mira");
    expect(LONG_EVIDENCE_BODY).toContain(miraMention.quote);
    expect(miraMention.quoteStale).toBe(false);
    const zoraOccurrence = snap.questions.find((question: any) => question.surface === "Zora")
      .occurrences[0];
    expect(zoraOccurrence.quote).toContain("Zora");
    expect(LONG_EVIDENCE_BODY).toContain(zoraOccurrence.quote);
    expect(zoraOccurrence.quoteStale).toBe(false);

    // Analyse erneut ausführen, damit die Zitate gespeichert sind.
    const reanalyze = await request("POST", "/api/vault/entities/analysis/reanalyze");
    expect(reanalyze.statusCode, JSON.stringify(reanalyze.body)).toBe(200);
    await waitForEntityAnalysisIdle(ownerId, 8000);
    const storedRegistry = registryFile();
    const storedMiraQuote = storedRegistry.entities
      .find((entity: any) => entity.name === "Mira")
      .mentions.find((item: any) => item.rawPath === sourcePath).quote as string;
    const storedZoraQuote = storedRegistry.questions
      .find((question: any) => question.surface === "Zora")
      .occurrences.find((occurrence: any) => occurrence.rawPath === sourcePath).quote as string;
    expect(storedMiraQuote).toContain("Mira");
    expect(storedZoraQuote).toContain("Zora");

    // Quelle ändert sich nach der Analyse: gespeichertes Zitat bleibt sichtbar,
    // quoteStale weist auf die Änderung hin.
    const changedBody =
      "Ganz neuer Text: Am Nachmittag besuchte ich Mira im Garten und wir sprachen über die Ernte und das Wetter. Zora kam später dazu und brachte Kuchen mit. Conny fehlte diesmal, aber wir haben sie alle gegrüßt und an sie gedacht.";
    getDb()
      .update(notes)
      .set({ body: changedBody, updatedAt: new Date() })
      .where(eq(notes.id, noteId))
      .run();
    snap = await snapshot();
    const staleMira = snap.entities
      .find((entity: any) => entity.name === "Mira")
      .sources.find((source: any) => source.path === sourcePath).mentions[0];
    expect(staleMira.quote).toBe(storedMiraQuote);
    expect(changedBody).not.toContain(staleMira.quote);
    expect(staleMira.quoteStale).toBe(true);
    const staleZora = snap.questions.find((question: any) => question.surface === "Zora")
      .occurrences[0];
    expect(staleZora.quote).toBe(storedZoraQuote);
    expect(staleZora.quoteStale).toBe(true);

    // Bestandsdaten ohne gespeichertes Zitat: aus der aktuellen Quelle
    // nachtragen, aber als veraltet kennzeichnen.
    stripQuotes();
    snap = await snapshot();
    const derivedMira = snap.entities
      .find((entity: any) => entity.name === "Mira")
      .sources.find((source: any) => source.path === sourcePath).mentions[0];
    expect(derivedMira.quote).toContain("Mira");
    expect(changedBody).toContain(derivedMira.quote);
    expect(derivedMira.quoteStale).toBe(true);
    const derivedZora = snap.questions.find((question: any) => question.surface === "Zora")
      .occurrences[0];
    expect(derivedZora.quote).toContain("Zora");
    expect(changedBody).toContain(derivedZora.quote);
    expect(derivedZora.quoteStale).toBe(true);

    // Oberfläche nicht mehr im aktuellen Text und kein gespeichertes Zitat ⇒ null.
    const removedBody = "Ein Text ganz ohne die gesuchten Namen.";
    getDb()
      .update(notes)
      .set({ body: removedBody, updatedAt: new Date() })
      .where(eq(notes.id, noteId))
      .run();
    snap = await snapshot();
    const missingMira = snap.entities
      .find((entity: any) => entity.name === "Mira")
      ?.sources.find((source: any) => source.path === sourcePath)?.mentions[0];
    expect(missingMira?.quote ?? null).toBeNull();
    expect(missingMira?.quoteStale).toBe(true);
    const missingZora = snap.questions.find((question: any) => question.surface === "Zora")
      .occurrences[0];
    expect(missingZora.quote).toBeNull();
    expect(missingZora.quoteStale).toBe(true);
  }, 45_000);

  it("erlaubt bei Merge-Fragen eine andere bestehende Ziel-Entität desselben Typs und lehnt ungültige Ziele ab", async () => {
    const explicitNote = await writeEntry(ownerId, {
      title: "Cornelia",
      body: "[[Cornelia Meyer]] ist meine Nachbarin.",
    });
    const sourceNote = await writeEntry(ownerId, { title: "Conny", body: LONG_EVIDENCE_BODY });
    net.extractions.set(explicitNote.path, {
      mentions: [mention("Cornelia Meyer", "person", 100, typeScores({ person: 100 }))],
    });
    net.extractions.set(sourceNote.path, {
      mentions: [
        mention(
          "Conny",
          "person",
          90,
          typeScores({ person: 90, theme: 5, place: 5 }),
          { entityId: "explicit:person:cornelia-meyer", confidence: 74 }
        ),
      ],
    });
    const targetCreated = await request("POST", "/api/vault/entities/manual", {
      name: "Cornelia M.",
      type: "person",
    });
    expect(targetCreated.statusCode, JSON.stringify(targetCreated.body)).toBe(201);
    const otherTarget = targetCreated.body.entities.find(
      (entity: any) => entity.name === "Cornelia M."
    );
    const themeCreated = await request("POST", "/api/vault/entities/manual", {
      name: "Teamarbeit",
      type: "theme",
    });
    expect(themeCreated.statusCode, JSON.stringify(themeCreated.body)).toBe(201);
    const wrongTypeTarget = themeCreated.body.entities.find(
      (entity: any) => entity.name === "Teamarbeit"
    );
    const ignoredCreated = await request("POST", "/api/vault/entities/manual", {
      name: "Ignorierte Person",
      type: "person",
    });
    expect(ignoredCreated.statusCode, JSON.stringify(ignoredCreated.body)).toBe(201);
    const ignoredTarget = ignoredCreated.body.entities.find(
      (entity: any) => entity.name === "Ignorierte Person"
    );
    const ignored = await request("POST", `/api/vault/entities/${ignoredTarget.id}/ignore`);
    expect(ignored.statusCode, JSON.stringify(ignored.body)).toBe(200);

    let snap = await enableAi();
    const mergeQuestion = snap.questions.find((question: any) => question.surface === "Conny");
    expect(mergeQuestion).toMatchObject({ kind: "merge", targetName: "Cornelia Meyer" });

    const answerUrl = `/api/vault/entities/questions/${mergeQuestion.id}/answer`;
    const unknown = await request("POST", answerUrl, {
      action: "merge",
      targetEntityId: "gibt-es-nicht",
    });
    expect(unknown.statusCode).toBe(409);
    expect(unknown.body.error.code).toBe("ENTITY_TARGET_MISSING");
    const wrongType = await request("POST", answerUrl, {
      action: "merge",
      targetEntityId: wrongTypeTarget.id,
    });
    expect(wrongType.statusCode).toBe(409);
    expect(wrongType.body.error.code).toBe("ENTITY_TARGET_MISMATCH");
    const ignoredAnswer = await request("POST", answerUrl, {
      action: "merge",
      targetEntityId: ignoredTarget.id,
    });
    expect(ignoredAnswer.statusCode).toBe(409);
    expect(ignoredAnswer.body.error.code).toBe("ENTITY_TARGET_IGNORED");
    const notAllowed = await request("POST", answerUrl, {
      action: "separate",
      targetEntityId: otherTarget.id,
    });
    expect(notAllowed.statusCode).toBe(400);
    expect(notAllowed.body.error.code).toBe("VALIDATION_ERROR");
    const tooLong = await request("POST", answerUrl, {
      action: "merge",
      targetEntityId: "x".repeat(201),
    });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.body.error.code).toBe("VALIDATION_ERROR");

    // Fremde Ziel-Entität eines anderen Kontos wird wie ein unbekanntes Ziel abgelehnt.
    await seedUser("entity_foreign");
    const foreignToken = await login("entity_foreign@entityai.test");
    const foreignCreated = await app.inject({
      method: "POST",
      url: "/api/vault/entities/manual",
      headers: { authorization: `Bearer ${foreignToken}` },
      payload: { name: "Fremde Person", type: "person" },
    });
    expect(foreignCreated.statusCode, foreignCreated.body).toBe(201);
    const foreignEntity = foreignCreated
      .json()
      .entities.find((entity: any) => entity.name === "Fremde Person");
    const foreign = await request("POST", answerUrl, {
      action: "merge",
      targetEntityId: foreignEntity.id,
    });
    expect(foreign.statusCode).toBe(409);
    expect(foreign.body.error.code).toBe("ENTITY_TARGET_MISSING");

    // Fehlgeschlagene Versuche lassen die Frage offen.
    snap = await snapshot();
    expect(snap.questions.some((question: any) => question.id === mergeQuestion.id)).toBe(true);

    // Gültige Wahl einer anderen bestehenden Entität desselben Typs.
    const answer = await request("POST", answerUrl, {
      action: "merge",
      targetEntityId: otherTarget.id,
    });
    expect(answer.statusCode, JSON.stringify(answer.body)).toBe(200);
    snap = answer.body;
    expect(snap.questions.some((question: any) => question.id === mergeQuestion.id)).toBe(false);
    const mergedTarget = snap.entities.find((entity: any) => entity.id === otherTarget.id);
    expect(mergedTarget.name).toBe("Cornelia M.");
    expect(mergedTarget.aliases).toEqual(expect.arrayContaining(["Conny"]));
    const mergedMention = mergedTarget.sources
      .find((source: any) => source.path === sourceNote.path)
      .mentions.find((item: any) => item.surface === "Conny");
    expect(mergedMention.quote).toContain("Conny");
    expect(LONG_EVIDENCE_BODY).toContain(mergedMention.quote);
    expect(mergedMention.quoteStale).toBe(false);
    const suggested = snap.entities.find((entity: any) => entity.name === "Cornelia Meyer");
    expect(suggested.sources.some((source: any) => source.path === sourceNote.path)).toBe(false);
    const registry = registryFile();
    const resolved = registry.questions.find((question: any) => question.id === mergeQuestion.id);
    expect(resolved).toMatchObject({
      status: "answered",
      resolution: "merged",
      targetEntityId: otherTarget.id,
      targetName: "Cornelia M.",
    });
  }, 45_000);

  it("wendet beim alternativen Merge-Ziel die Regeln für explizite Marker an", async () => {
    const note = await writeEntry(ownerId, {
      title: "Marker",
      body: "[[Conny]] und [[Cornelia]] waren da.",
    });
    net.extractions.set(note.path, {
      mentions: [
        mention(
          "Conny",
          "person",
          100,
          typeScores({ person: 100 }),
          { entityId: "explicit:person:cornelia", confidence: 92 }
        ),
        mention("Cornelia", "person", 100, typeScores({ person: 100 })),
      ],
    });
    const manual = await request("POST", "/api/vault/entities/manual", {
      name: "Conny B.",
      type: "person",
    });
    expect(manual.statusCode, JSON.stringify(manual.body)).toBe(201);
    const target = manual.body.entities.find((entity: any) => entity.name === "Conny B.");
    const snap = await enableAi();
    const question = snap.questions.find((candidate: any) => candidate.surface === "Conny");
    expect(question).toMatchObject({ kind: "merge", targetName: "Cornelia" });
    const answered = await request(
      "POST",
      `/api/vault/entities/questions/${question.id}/answer`,
      { action: "merge", targetEntityId: target.id }
    );
    expect(answered.statusCode, JSON.stringify(answered.body)).toBe(200);
    const next = answered.body;
    expect(next.questions).toEqual([]);
    const mergedTarget = next.entities.find((entity: any) => entity.id === target.id);
    expect(mergedTarget).toMatchObject({
      name: "Conny B.",
      type: "person",
      origin: "explicit",
      explicit: true,
    });
    expect(mergedTarget.explicitLabels).toContain("Conny");
    expect(mergedTarget.aliases).toEqual(expect.arrayContaining(["Conny"]));
    const markerSource = mergedTarget.sources.find((source: any) => source.path === note.path);
    expect(markerSource).toMatchObject({ explicit: true });
    // Explizite Marker legen keine KI-Erwähnung an; der Marker wird autoritativ
    // der gewählten Ziel-Entität zugeordnet.
    expect(markerSource.mentions).toEqual([]);
    expect(next.entities.some((entity: any) => entity.name === "Conny")).toBe(false);
    // Der andere explizite Marker bleibt als eigene Entität bestehen.
    expect(next.entities.some((entity: any) => entity.name === "Cornelia" && entity.explicit)).toBe(true);
  });
});
