import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { scrypt, randomBytes } from "node:crypto";
import { v7 as uuid } from "uuid";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { closeDb, getDb, getRawDb, initDb } from "../src/db/client.js";
import { users } from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureAiQueueForTests, resetAiQueueForTests } from "../src/modules/ai/queue.js";
import type { GwdgModelRow } from "../src/modules/ai/policy.js";

const KEYLEN = 64;
const PASSWORD = "kipass12345";

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEYLEN, (err, k) => (err ? reject(err) : resolve(salt + ":" + k.toString("hex"))));
  });
}

function headers(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function seedUser(username: string, email: string, isAdmin = false): Promise<string> {
  const id = uuid();
  const salt = randomBytes(16).toString("hex");
  getDb()
    .insert(users)
    .values({
      id,
      username,
      email,
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: username,
      isAdmin,
      createdAt: new Date(),
    })
    .run();
  return id;
}

async function login(email: string) {
  const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
  expect(res.statusCode).toBe(200);
  return res.json().accessToken as string;
}

function jsonResponse(payload: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function installFetch(handler: (req: CapturedRequest, index: number) => Response | Promise<Response>) {
  const calls: CapturedRequest[] = [];
  const fn = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : String((input as { url?: string }).url ?? "");
    const initHeaders = new Headers(init?.headers);
    let body: unknown = init?.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        /* Textkörper */
      }
    }
    const captured: CapturedRequest = {
      url,
      method: init?.method ?? "GET",
      headers: Object.fromEntries(initHeaders.entries()),
      body,
    };
    calls.push(captured);
    return handler(captured, calls.length - 1);
  });
  vi.stubGlobal("fetch", fn);
  return { calls, fn };
}

function modelRow(id: string, overrides: Partial<GwdgModelRow> = {}): GwdgModelRow {
  return {
    id,
    object: "model",
    owned_by: "chat-ai",
    name: id,
    status: "ready",
    input: ["text"],
    output: ["text"],
    ...overrides,
  };
}

const DEFAULT_CATALOG: GwdgModelRow[] = [
  modelRow("qwen3.6-35b-a3b", { name: "Qwen 3.6 35B A3B" }),
  modelRow("qwen3.8-27b", { name: "Qwen 3.8 27B", output: ["text", "thought"] }),
  modelRow("glm-5.3-flash", { name: "GLM 5.3 Flash", input: ["text", "image", "video"], output: ["text", "thought"] }),
  modelRow("qwen3.5-397b-a17b", { name: "Qwen 3.5 397B A17B", input: ["text", "image"], output: ["text", "thought"] }),
  modelRow("some-new-model", { name: "Not Approved" }),
];

function catalogResponse(rows: GwdgModelRow[] = DEFAULT_CATALOG): Response {
  return jsonResponse({ object: "list", data: rows });
}

const GTD_JSON =
  '{"description":"Kurze Beschreibung\\n- Schritt eins","context":"Computer","duration":"15_min","energy":"low","status":"next"}';

function openAiChatResponse(content: string, model = "test-model", extra: Record<string, unknown> = {}): Response {
  return jsonResponse({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 1_800_000_000,
    model,
    choices: [{ index: 0, message: { role: "assistant", content, ...extra }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0, cost_currency: "EUR" },
  });
}

function geminiTextResponse(content: string): Response {
  return jsonResponse({
    candidates: [{ content: { parts: [{ text: content }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    modelVersion: "gemini-2.5-flash",
  });
}

async function saveKey(token: string, provider: "gwdg" | "gemini" | "deepseek", key: string) {
  const res = await app.inject({
    method: "PUT",
    url: "/api/auth/me/ai-key",
    headers: headers(token),
    payload: { provider, key },
  });
  expect(res.statusCode).toBe(200);
  return res.json().user;
}

let app: FastifyInstance;
let ownerToken: string;
let otherToken: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await initDb();
  migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
  resetLoginThrottle();
  resetAiQueueForTests();
  configureAiQueueForTests({
    requestsPerSecond: 1000,
    maxAttempts: 3,
    dailyLimit: 1000,
    maxRetryAfterSec: 60,
    retryBaseMs: 5,
  });
  await seedUser("ai_owner", "ai_owner@test.com");
  await seedUser("ai_other", "ai_other@test.com");
  ownerToken = await login("ai_owner@test.com");
  otherToken = await login("ai_other@test.com");
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetAiQueueForTests();
});

describe("KI-Keys und Anbieterwahl", () => {
  it("speichert eigene Keys pro Anbieter, wechselt den Standard und gibt keine Schlüssel zurück", async () => {
    const initial = await app.inject({ method: "GET", url: "/api/auth/me", headers: headers(ownerToken) });
    expect(initial.json().user.aiProvider).toBeNull();
    expect(initial.json().user.aiKeys).toEqual({ gwdg: false, gemini: false, deepseek: false });
    expect(initial.json().user.hasAiKey).toBe(false);

    const gwdgKey = "gwdg-secret-key-1234567890";
    const afterGwdg = await saveKey(ownerToken, "gwdg", gwdgKey);
    expect(afterGwdg.aiProvider).toBe("gwdg");
    expect(afterGwdg.aiKeys).toEqual({ gwdg: true, gemini: false, deepseek: false });
    expect(afterGwdg.hasAiKey).toBe(true);
    expect(JSON.stringify(afterGwdg)).not.toContain(gwdgKey);

    const afterGemini = await saveKey(ownerToken, "gemini", "gemini-secret-key-1234567890");
    expect(afterGemini.aiProvider).toBe("gemini");
    expect(afterGemini.aiKeys).toEqual({ gwdg: true, gemini: true, deepseek: false });
    expect(JSON.stringify(afterGemini)).not.toContain("gemini-secret-key");

    const switchBack = await app.inject({
      method: "PUT",
      url: "/api/auth/me/ai-provider",
      headers: headers(ownerToken),
      payload: { provider: "gwdg" },
    });
    expect(switchBack.statusCode).toBe(200);
    expect(switchBack.json().user.aiProvider).toBe("gwdg");

    const missing = await app.inject({
      method: "PUT",
      url: "/api/auth/me/ai-provider",
      headers: headers(ownerToken),
      payload: { provider: "deepseek" },
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe("AI_KEY_MISSING");

    const clearNonActive = await app.inject({
      method: "DELETE",
      url: "/api/auth/me/ai-key?provider=gemini",
      headers: headers(ownerToken),
    });
    expect(clearNonActive.json().user.aiProvider).toBe("gwdg");
    expect(clearNonActive.json().user.aiKeys).toEqual({ gwdg: true, gemini: false, deepseek: false });

    const clearActive = await app.inject({
      method: "DELETE",
      url: "/api/auth/me/ai-key",
      headers: headers(ownerToken),
    });
    expect(clearActive.json().user.aiProvider).toBeNull();
    expect(clearActive.json().user.hasAiKey).toBe(false);

    const other = await app.inject({ method: "GET", url: "/api/auth/me", headers: headers(otherToken) });
    expect(other.json().user.aiKeys).toEqual({ gwdg: false, gemini: false, deepseek: false });
    expect(other.json().user.aiProvider).toBeNull();
  });

  it("verweigert KI-Aufrufe ohne hinterlegten Provider/Key, ohne fremde Keys zu verwenden", async () => {
    await saveKey(ownerToken, "gwdg", "owner-key-1234567890");
    const { calls } = installFetch((req) => {
      if (req.url.endsWith("/models")) return catalogResponse();
      return openAiChatResponse(GTD_JSON);
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/tasks/ai-describe",
      headers: headers(otherToken),
      payload: { title: "Aufgabe" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("AI_PROVIDER_NOT_SET");
    expect(calls).toHaveLength(0);
  });

  it("nutzt pro Nutzer ausschließlich den eigenen API-Schlüssel", async () => {
    await saveKey(ownerToken, "gwdg", "owner-gwdg-key-1234567890");
    await saveKey(otherToken, "gwdg", "other-gwdg-key-1234567890");
    const { calls } = installFetch((req) => {
      if (req.url.endsWith("/models")) return catalogResponse();
      return openAiChatResponse(GTD_JSON, "qwen3.6-35b-a3b");
    });

    for (const token of [ownerToken, otherToken]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/tasks/ai-describe",
        headers: headers(token),
        payload: { title: "Eigener Key" },
      });
      expect(res.statusCode).toBe(200);
    }
    const chatCalls = calls.filter((call) => call.url.endsWith("/chat/completions"));
    expect(chatCalls.map((call) => call.headers.authorization)).toEqual([
      "Bearer owner-gwdg-key-1234567890",
      "Bearer other-gwdg-key-1234567890",
    ]);
    const modelCalls = calls.filter((call) => call.url.endsWith("/models"));
    expect(modelCalls.map((call) => call.headers.authorization)).toEqual([
      "Bearer owner-gwdg-key-1234567890",
      "Bearer other-gwdg-key-1234567890",
    ]);
  });
});

describe("KI-Provider über die bestehenden Aufgaben-Endpunkte", () => {
  it("nutzt für GWDG den Nutzer-Key, Allowlist-Modell und deaktiviertes Reasoning", async () => {
    const key = "gwdg-owner-secret-1234567890";
    await saveKey(ownerToken, "gwdg", key);
    const { calls } = installFetch((req) => {
      if (req.url === "https://chat-ai.academiccloud.de/v1/models") return catalogResponse();
      if (req.url === "https://chat-ai.academiccloud.de/v1/chat/completions") {
        return openAiChatResponse(GTD_JSON, "qwen3.6-35b-a3b");
      }
      throw new Error(`Unerwartete URL: ${req.url}`);
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/tasks/ai-describe",
      headers: headers(ownerToken),
      payload: { title: "Steuer erklären", description: "Unterlagen sammeln" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      description: "Kurze Beschreibung\n- Schritt eins",
      context: "Computer",
      duration: "15_min",
      energy: "low",
      status: "next",
    });
    expect(JSON.stringify(res.json())).not.toContain(key);
    expect(calls).toHaveLength(2);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].headers.authorization).toBe(`Bearer ${key}`);
    const chat = calls[1];
    expect(chat.headers.authorization).toBe(`Bearer ${key}`);
    const body = chat.body as {
      model: string;
      messages: Array<{ content: string }>;
      chat_template_kwargs: Record<string, unknown>;
      max_tokens: number;
      temperature: number;
    };
    expect(body.model).toBe("qwen3.6-35b-a3b");
    expect(body.messages[0].content).toContain("Steuer erklären");
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(body.max_tokens).toBe(700);
    expect(body.temperature).toBe(0.3);
  });

  it("fällt nur innerhalb der Allowlist auf ein verfügbares Modell zurück", async () => {
    await saveKey(ownerToken, "gwdg", "gwdg-key-fallback-1234567890");
    const { calls } = installFetch((req) => {
      if (req.url.endsWith("/models")) {
        return catalogResponse([
          modelRow("qwen3.6-35b-a3b", { status: "unavailable" }),
          modelRow("qwen3.8-27b", { output: ["text", "thought"] }),
          modelRow("some-new-model"),
        ]);
      }
      return openAiChatResponse(GTD_JSON, "qwen3.8-27b");
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/tasks/ai-mindmap",
      headers: headers(ownerToken),
      payload: { topic: "Umzug" },
    });
    expect(res.statusCode).toBe(200);
    const chat = calls.find((call) => call.url.endsWith("/chat/completions"));
    expect((chat?.body as { model: string }).model).toBe("qwen3.8-27b");
  });

  it("fragt bei blockierten/ungeeigneten Modellen niemals den Chat-Endpunkt an", async () => {
    await saveKey(ownerToken, "gwdg", "gwdg-key-blocked-1234567890");
    const { calls } = installFetch((req) => {
      if (req.url.endsWith("/models")) {
        return catalogResponse([
          modelRow("qwen3.6-35b-a3b", { status: "unavailable" }),
          modelRow("qwen3.8-27b", { name: "Qwen 3.8 (External)" }),
          modelRow("some-new-model"),
          modelRow("bridge/qwen3.6-35b-a3b"),
        ]);
      }
      throw new Error("Chat darf nicht aufgerufen werden");
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/tasks/ai-describe",
      headers: headers(ownerToken),
      payload: { title: "Blockiert" },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe("AI_NO_ALLOWED_MODEL");
    expect(calls.filter((call) => call.url.endsWith("/chat/completions"))).toHaveLength(0);
    expect(calls.filter((call) => call.url.endsWith("/models")).length).toBeLessThanOrEqual(1);
  });

  it("nutzt Gemini und DeepSeek mit dem jeweils eigenen Key und passendem Request-Format", async () => {
    await saveKey(ownerToken, "gemini", "gemini-key-owner-1234567890");
    const gemini = installFetch((req) => {
      if (req.url.includes("/models/gemini-2.5-flash:generateContent")) return geminiTextResponse(GTD_JSON);
      throw new Error(`Unerwartete URL: ${req.url}`);
    });
    const gtd = await app.inject({
      method: "POST",
      url: "/api/tasks/ai-describe",
      headers: headers(ownerToken),
      payload: { title: "Gemini-Aufgabe" },
    });
    expect(gtd.statusCode).toBe(200);
    expect(gemini.calls).toHaveLength(1);
    expect(gemini.calls[0].headers["x-goog-api-key"]).toBe("gemini-key-owner-1234567890");
    const geminiBody = gemini.calls[0].body as { contents: Array<{ role: string; parts: Array<{ text: string }> }> };
    expect(geminiBody.contents[0].role).toBe("user");
    expect(geminiBody.contents[0].parts[0].text).toContain("Gemini-Aufgabe");

    await saveKey(ownerToken, "deepseek", "deepseek-key-owner-1234567890");
    const deepseek = installFetch((req) => {
      if (req.url === "https://api.deepseek.com/chat/completions") {
        return openAiChatResponse("Erster Schritt\n- Zweiter Schritt\nDritter Schritt", "deepseek-chat");
      }
      throw new Error(`Unerwartete URL: ${req.url}`);
    });
    const ideas = await app.inject({
      method: "POST",
      url: "/api/tasks/ai-mindmap",
      headers: headers(ownerToken),
      payload: { topic: "DeepSeek-Thema" },
    });
    expect(ideas.statusCode).toBe(200);
    expect(ideas.json().ideas).toEqual(["Erster Schritt", "Zweiter Schritt", "Dritter Schritt"]);
    expect(deepseek.calls).toHaveLength(1);
    expect(deepseek.calls[0].headers.authorization).toBe("Bearer deepseek-key-owner-1234567890");
    expect((deepseek.calls[0].body as { model: string }).model).toBe("deepseek-chat");
  });
});

describe("KI-Fehler, Retries und Warteschlange", () => {
  function installGwdgChat(chatHandler: (attempt: number) => Response) {
    let chatAttempts = 0;
    return installFetch((req) => {
      if (req.url.endsWith("/models")) return catalogResponse();
      if (req.url.endsWith("/chat/completions")) {
        chatAttempts += 1;
        return chatHandler(chatAttempts);
      }
      throw new Error(`Unerwartete URL: ${req.url}`);
    });
  }

  async function describe(token = ownerToken) {
    return app.inject({
      method: "POST",
      url: "/api/tasks/ai-describe",
      headers: headers(token),
      payload: { title: "Retry-Aufgabe" },
    });
  }

  function lastJob() {
    return getRawDb().exec(
      "SELECT status, attempts, request_encrypted, error_code FROM ai_jobs ORDER BY created_at DESC, rowid DESC LIMIT 1"
    )[0].values[0] as [string, number, string | null, string | null];
  }

  it("wartet bei 429 den Retry-After ab und wiederholt den Job erfolgreich", async () => {
    await saveKey(ownerToken, "gwdg", "gwdg-retry-key-1234567890");
    const { calls } = installGwdgChat((attempt) => {
      if (attempt === 1) {
        return jsonResponse(
          { error: { message: "Rate limit", type: "rate_limit_error" } },
          429,
          { "retry-after": "1", "x-should-retry": "true", "x-ratelimit-scope": "user" }
        );
      }
      return openAiChatResponse(GTD_JSON, "qwen3.6-35b-a3b");
    });

    const res = await describe();
    expect(res.statusCode).toBe(200);
    expect(calls.filter((call) => call.url.endsWith("/chat/completions"))).toHaveLength(2);
    expect(lastJob()).toEqual(["done", 2, null, null]);
  });

  it("respektiert x-should-retry:false ohne weitere Versuche", async () => {
    await saveKey(ownerToken, "gwdg", "gwdg-no-retry-key-1234567890");
    const { calls } = installGwdgChat(() =>
      jsonResponse({ error: { message: "Budget alle" } }, 429, {
        "retry-after": "0",
        "x-should-retry": "false",
        "x-ratelimit-scope": "organisation",
      })
    );

    const res = await describe();
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe("AI_RATE_LIMITED");
    expect(calls.filter((call) => call.url.endsWith("/chat/completions"))).toHaveLength(1);
    expect(lastJob()).toEqual(["failed", 1, null, "AI_RATE_LIMITED"]);
  });

  it("wiederholt 5xx bis maxAttempts und liefert danach einen sicheren 502", async () => {
    await saveKey(ownerToken, "gwdg", "gwdg-5xx-key-1234567890");
    configureAiQueueForTests({ requestsPerSecond: 1000, maxAttempts: 2, dailyLimit: 1000, maxRetryAfterSec: 60, retryBaseMs: 5 });
    const { calls } = installGwdgChat(() =>
      jsonResponse({ error: { message: "interner upstream stacktrace" } }, 500)
    );

    const res = await describe();
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe("AI_UPSTREAM_ERROR");
    expect(JSON.stringify(res.json())).not.toContain("stacktrace");
    expect(calls.filter((call) => call.url.endsWith("/chat/completions"))).toHaveLength(2);
    expect(lastJob()).toEqual(["failed", 2, null, "AI_UPSTREAM_ERROR"]);
  });

  it("behandelt abgelehnte API-Keys als nicht wiederholbaren Konfigurationsfehler", async () => {
    await saveKey(ownerToken, "gwdg", "gwdg-bad-key-1234567890");
    const { calls } = installGwdgChat(() =>
      jsonResponse({ error: { message: "Invalid API key" } }, 401)
    );

    const res = await describe();
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("AI_AUTH_FAILED");
    expect(calls.filter((call) => call.url.endsWith("/chat/completions"))).toHaveLength(1);
    expect(lastJob()).toEqual(["failed", 1, null, "AI_AUTH_FAILED"]);
  });

  it("setzt das lokale Tagesbudget pro Nutzer und Anbieter durch", async () => {
    await saveKey(ownerToken, "gwdg", "gwdg-budget-key-1234567890");
    configureAiQueueForTests({ requestsPerSecond: 1000, maxAttempts: 3, dailyLimit: 2, maxRetryAfterSec: 60, retryBaseMs: 5 });
    const { calls } = installGwdgChat(() => openAiChatResponse(GTD_JSON, "qwen3.6-35b-a3b"));

    const first = await describe();
    expect(first.statusCode).toBe(200);
    const second = await describe();
    expect(second.statusCode).toBe(429);
    expect(second.json().error.code).toBe("AI_DAILY_LIMIT");
    expect(Number(second.headers["retry-after"])).toBeGreaterThan(0);
    expect(calls.filter((call) => call.url.endsWith("/chat/completions"))).toHaveLength(1);
    const usage = getRawDb().exec("SELECT requests FROM ai_daily_usage WHERE provider = 'gwdg'")[0].values[0][0];
    expect(usage).toBe(2);
    expect(lastJob()).toEqual(["failed", 1, null, "AI_DAILY_LIMIT"]);
  });
});
