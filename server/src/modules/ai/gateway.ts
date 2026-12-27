import { createHash } from "node:crypto";
import { config } from "../../config.js";
import {
  buildGwdgReasoningPayload,
  GEMINI_DEFAULT_MODEL,
  DEEPSEEK_DEFAULT_MODEL,
  parseGwdgCatalog,
  type GwdgModelRow,
} from "./policy.js";
import { AiFailure, type AiChatRequest, type AiChatResult, type AiProvider, type AiToolCall, type AiUsage } from "./types.js";

export const GWDG_BASE_URL = "https://chat-ai.academiccloud.de/v1";
export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";

const CATALOG_TTL_MS = 5 * 60 * 1000;
const catalogCache = new Map<string, { rows: GwdgModelRow[]; expiresAt: number }>();
const geminiCatalogCache = new Map<string, { rows: GeminiModelRow[]; expiresAt: number }>();
const deepseekCatalogCache = new Map<string, { rows: GwdgModelRow[]; expiresAt: number }>();

export interface GeminiModelRow {
  name?: string;
  displayName?: string;
  supportedGenerationMethods?: string[];
  [key: string]: unknown;
}

export type AcquirePermit = () => Promise<void>;

export function clearGwdgCatalogCache(): void {
  catalogCache.clear();
}

export function clearModelCatalogCache(): void {
  catalogCache.clear();
  geminiCatalogCache.clear();
  deepseekCatalogCache.clear();
}

function catalogKey(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

function emptyUsage(): AiUsage {
  return { promptTokens: null, completionTokens: null, totalTokens: null, reasoningTokens: null, cost: null, currency: null };
}

function safeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeHeader(value: string | null): string | null {
  return value === null ? null : value.trim();
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Math.max(0, Number(trimmed));
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000));
  return undefined;
}

function shouldRetryHeader(value: string | null): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "false" || normalized === "0") return false;
  if (normalized === "true" || normalized === "1") return true;
  return undefined;
}

function errorText(payload: Record<string, unknown>): string | null {
  const error = payload.error;
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  if (typeof payload.detail === "string" && payload.detail.trim()) return payload.detail.trim();
  if (payload.detail && typeof payload.detail === "object") {
    const detail = payload.detail as { message?: unknown; error?: unknown };
    if (typeof detail.message === "string" && detail.message.trim()) return detail.message.trim();
    if (typeof detail.error === "string" && detail.error.trim()) return detail.error.trim();
  }
  if (typeof payload.message === "string" && payload.message.trim()) return payload.message.trim();
  return null;
}

function summarizeUpstreamMessage(message: string | null): string | null {
  if (!message) return null;
  const oneLine = message.replace(/\s+/g, " ").trim().slice(0, 240);
  return oneLine || null;
}

function providerFailure(
  provider: AiProvider,
  status: number,
  headers: Headers,
  bodyText: string
): AiFailure {
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (parsed && typeof parsed === "object") payload = parsed as Record<string, unknown>;
  } catch {
    payload = null;
  }
  const requestId =
    normalizeHeader(headers.get("x-request-id")) ??
    normalizeHeader(headers.get("request-id")) ??
    (payload && typeof payload.request_id === "string" ? payload.request_id : null);
  const scope = normalizeHeader(headers.get("x-ratelimit-scope"));
  const retryAfterSec = parseRetryAfter(headers.get("retry-after"));
  const retryHeader = shouldRetryHeader(headers.get("x-should-retry"));
  const upstreamMessage = summarizeUpstreamMessage(payload ? errorText(payload) : null);

  if (status === 429) {
    return new AiFailure({
      code: "AI_RATE_LIMITED",
      httpStatus: 429,
      retryable: retryHeader !== false,
      retryAfterSec,
      provider,
      requestId,
      scope,
      message: "Der KI-Anbieter begrenzt gerade die Anfragen. Bitte später erneut versuchen.",
    });
  }
  if (status === 401 || status === 403) {
    return new AiFailure({
      code: "AI_AUTH_FAILED",
      httpStatus: 400,
      retryable: false,
      provider,
      requestId,
      scope,
      message: "Der API-Schlüssel wurde vom KI-Anbieter abgelehnt. Bitte in den Einstellungen prüfen.",
    });
  }
  if (status === 404) {
    return new AiFailure({
      code: "AI_MODEL_UNAVAILABLE",
      httpStatus: 502,
      retryable: provider === "gwdg",
      provider,
      requestId,
      scope,
      message: "Das gewählte KI-Modell ist beim Anbieter nicht verfügbar.",
    });
  }
  if (status === 400 || status === 422) {
    return new AiFailure({
      code: "AI_BAD_REQUEST",
      httpStatus: 502,
      retryable: false,
      provider,
      requestId,
      scope,
      message: upstreamMessage
        ? `Der KI-Anbieter hat die Anfrage abgelehnt: ${upstreamMessage}`
        : "Der KI-Anbieter hat die Anfrage abgelehnt.",
    });
  }
  if (status >= 500) {
    return new AiFailure({
      code: "AI_UPSTREAM_ERROR",
      httpStatus: 502,
      retryable: true,
      provider,
      requestId,
      scope,
      message: "Der KI-Anbieter ist vorübergehend nicht erreichbar.",
    });
  }
  return new AiFailure({
    code: "AI_UPSTREAM_ERROR",
    httpStatus: 502,
    retryable: false,
    provider,
    requestId,
    scope,
    message: "Der KI-Anbieter hat unerwartet geantwortet.",
  });
}

async function providerFetch(
  provider: AiProvider,
  url: string,
  init: RequestInit,
  acquire: AcquirePermit,
  context: { model?: string; catalog?: boolean } = {}
): Promise<unknown> {
  await acquire();
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(config.aiRequestTimeoutMs),
    });
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new AiFailure({
        code: "AI_TIMEOUT",
        httpStatus: 504,
        retryable: true,
        provider,
        message: "Der KI-Anbieter hat nicht rechtzeitig geantwortet.",
      });
    }
    throw new AiFailure({
      code: "AI_NETWORK_ERROR",
      httpStatus: 502,
      retryable: true,
      provider,
      message: "Der KI-Anbieter ist nicht erreichbar.",
    });
  }

  const text = await response.text();
  if (!response.ok) {
    if (provider === "gwdg" && response.status === 404) clearGwdgCatalogCache();
    throw providerFailure(provider, response.status, response.headers, text);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AiFailure({
      code: "AI_RESPONSE_INVALID",
      httpStatus: 502,
      retryable: true,
      provider,
      message: "Die Antwort des KI-Anbieters war nicht lesbar.",
    });
  }
}

function normalizeUsage(raw: unknown): AiUsage {
  const usage = emptyUsage();
  if (!raw || typeof raw !== "object") return usage;
  const record = raw as Record<string, unknown>;
  usage.promptTokens = safeNumber(record.prompt_tokens ?? record.promptTokenCount);
  usage.completionTokens = safeNumber(record.completion_tokens ?? record.candidatesTokenCount);
  usage.totalTokens = safeNumber(record.total_tokens ?? record.totalTokenCount);
  const details = record.completion_tokens_details as Record<string, unknown> | undefined;
  usage.reasoningTokens = safeNumber(details?.reasoning_tokens ?? record.thoughtsTokenCount);
  usage.cost = safeNumber(record.cost);
  usage.currency = typeof record.cost_currency === "string" ? record.cost_currency : null;
  return usage;
}

function normalizeToolCalls(raw: unknown): AiToolCall[] {
  if (!Array.isArray(raw)) return [];
  const result: AiToolCall[] = [];
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== "object") continue;
    const record = item as { id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } };
    const name = record.function?.name;
    if (typeof name !== "string" || !name) continue;
    let args: string;
    if (typeof record.function?.arguments === "string") {
      args = record.function.arguments;
    } else {
      try {
        args = JSON.stringify(record.function?.arguments ?? {});
      } catch {
        args = "{}";
      }
    }
    result.push({
      id: typeof record.id === "string" && record.id ? record.id : `call_${index}`,
      type: "function",
      function: { name, arguments: args },
    });
  }
  return result;
}

function parseOpenAiResponse(provider: AiProvider, payload: unknown): AiChatResult {
  if (!payload || typeof payload !== "object") {
    throw new AiFailure({
      code: "AI_RESPONSE_INVALID",
      httpStatus: 502,
      retryable: true,
      provider,
      message: "Die Antwort des KI-Anbieters war nicht lesbar.",
    });
  }
  const record = payload as { choices?: Array<Record<string, unknown>>; usage?: unknown; model?: unknown };
  const choice = record.choices?.[0];
  if (!choice) {
    throw new AiFailure({
      code: "AI_RESPONSE_INVALID",
      httpStatus: 502,
      retryable: true,
      provider,
      message: "Die Antwort des KI-Anbieters enthielt keine Antwort.",
    });
  }
  const message = (choice.message ?? {}) as { content?: unknown; tool_calls?: unknown };
  const content =
    typeof message.content === "string"
      ? message.content
      : Array.isArray(message.content)
        ? message.content
            .map((part) => (part && typeof part === "object" ? String((part as { text?: unknown }).text ?? "") : ""))
            .join("")
        : null;
  const toolCalls = normalizeToolCalls(message.tool_calls);
  const finishReason = typeof choice.finish_reason === "string" ? choice.finish_reason : null;
  return {
    provider,
    model: typeof record.model === "string" ? record.model : "",
    content,
    toolCalls,
    finishReason,
    usage: normalizeUsage(record.usage),
  };
}

/**
 * Ruft die GWDG-Modellliste ab. Der Katalog wird pro Schlüssel (gehasht) kurz
 * gecacht; die Allowlist-Prüfung passiert unabhängig davon bei der Auswahl.
 */
export async function fetchGwdgCatalog(
  apiKey: string,
  acquire: AcquirePermit,
  options: { refresh?: boolean } = {}
): Promise<GwdgModelRow[]> {
  const cacheKey = catalogKey(apiKey);
  const cached = catalogCache.get(cacheKey);
  if (!options.refresh && cached && cached.expiresAt > Date.now()) return cached.rows;

  const payload = await providerFetch(
    "gwdg",
    `${GWDG_BASE_URL}/models`,
    { method: "GET", headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" } },
    acquire,
    { catalog: true }
  );
  const rows = parseGwdgCatalog(payload);
  catalogCache.set(cacheKey, { rows, expiresAt: Date.now() + CATALOG_TTL_MS });
  return rows;
}

/**
 * Ruft die native Gemini-Modellliste ab (`GET /v1beta/models`). Es werden
 * Seiten bis `nextPageToken` gefolgt (höchstens 5), damit alle angebotenen
 * Modelle zur Auswahl stehen.
 */
export async function fetchGeminiModels(
  apiKey: string,
  acquire: AcquirePermit,
  options: { refresh?: boolean } = {}
): Promise<GeminiModelRow[]> {
  const cacheKey = catalogKey(apiKey);
  const cached = geminiCatalogCache.get(cacheKey);
  if (!options.refresh && cached && cached.expiresAt > Date.now()) return cached.rows;

  const rows: GeminiModelRow[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 5; page += 1) {
    const query = new URLSearchParams({ pageSize: "1000" });
    if (pageToken) query.set("pageToken", pageToken);
    const payload = await providerFetch(
      "gemini",
      `${GEMINI_BASE_URL}/models?${query.toString()}`,
      { method: "GET", headers: { "x-goog-api-key": apiKey, Accept: "application/json" } },
      acquire,
      { catalog: true }
    );
    if (!payload || typeof payload !== "object") {
      throw new AiFailure({
        code: "AI_CATALOG_INVALID",
        httpStatus: 502,
        retryable: true,
        provider: "gemini",
        message: "Die Gemini-Modellliste hat ein unerwartetes Format.",
      });
    }
    const record = payload as { models?: unknown; nextPageToken?: unknown };
    if (!Array.isArray(record.models)) {
      throw new AiFailure({
        code: "AI_CATALOG_INVALID",
        httpStatus: 502,
        retryable: true,
        provider: "gemini",
        message: "Die Gemini-Modellliste hat ein unerwartetes Format.",
      });
    }
    for (const item of record.models) {
      if (item && typeof item === "object") rows.push(item as GeminiModelRow);
    }
    pageToken = typeof record.nextPageToken === "string" && record.nextPageToken ? record.nextPageToken : undefined;
    if (!pageToken) break;
  }
  geminiCatalogCache.set(cacheKey, { rows, expiresAt: Date.now() + CATALOG_TTL_MS });
  return rows;
}

/** Ruft die OpenAI-kompatible DeepSeek-Modellliste ab (`GET /models`). */
export async function fetchDeepSeekModels(
  apiKey: string,
  acquire: AcquirePermit,
  options: { refresh?: boolean } = {}
): Promise<GwdgModelRow[]> {
  const cacheKey = catalogKey(apiKey);
  const cached = deepseekCatalogCache.get(cacheKey);
  if (!options.refresh && cached && cached.expiresAt > Date.now()) return cached.rows;

  const payload = await providerFetch(
    "deepseek",
    `${DEEPSEEK_BASE_URL}/models`,
    { method: "GET", headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" } },
    acquire,
    { catalog: true }
  );
  if (!payload || typeof payload !== "object") {
    throw new AiFailure({
      code: "AI_CATALOG_INVALID",
      httpStatus: 502,
      retryable: true,
      provider: "deepseek",
      message: "Die DeepSeek-Modellliste hat ein unerwartetes Format.",
    });
  }
  const record = payload as { data?: unknown };
  if (!Array.isArray(record.data)) {
    throw new AiFailure({
      code: "AI_CATALOG_INVALID",
      httpStatus: 502,
      retryable: true,
      provider: "deepseek",
      message: "Die DeepSeek-Modellliste hat ein unerwartetes Format.",
    });
  }
  const rows = record.data.filter(
    (row): row is GwdgModelRow => Boolean(row) && typeof (row as GwdgModelRow).id === "string"
  );
  deepseekCatalogCache.set(cacheKey, { rows, expiresAt: Date.now() + CATALOG_TTL_MS });
  return rows;
}

export interface ChatCallOptions {
  apiKey: string;
  model: string;
  request: AiChatRequest;
  acquire: AcquirePermit;
}

export async function callGwdgChat(options: ChatCallOptions): Promise<AiChatResult> {
  const { apiKey, model, request, acquire } = options;
  const body: Record<string, unknown> = {
    model,
    messages: request.messages,
    stream: false,
    max_tokens: request.maxTokens ?? 1024,
    temperature: request.temperature ?? 0.3,
  };
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools;
    if (request.toolChoice !== undefined) body.tool_choice = request.toolChoice;
  }
  const reasoning = buildGwdgReasoningPayload(model, request.reasoning, request.purpose);
  if (reasoning) body.chat_template_kwargs = reasoning;

  const payload = await providerFetch(
    "gwdg",
    `${GWDG_BASE_URL}/chat/completions`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    },
    acquire,
    { model }
  );
  const result = parseOpenAiResponse("gwdg", payload);
  return { ...result, model: result.model || model };
}

export async function callDeepSeekChat(options: ChatCallOptions): Promise<AiChatResult> {
  const { apiKey, model, request, acquire } = options;
  const body: Record<string, unknown> = {
    model: model || DEEPSEEK_DEFAULT_MODEL,
    messages: request.messages,
    stream: false,
    max_tokens: request.maxTokens ?? 1024,
    temperature: request.temperature ?? 0.3,
  };
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools;
    if (request.toolChoice !== undefined) body.tool_choice = request.toolChoice;
  }

  const payload = await providerFetch(
    "deepseek",
    `${DEEPSEEK_BASE_URL}/chat/completions`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    },
    acquire,
    { model }
  );
  const result = parseOpenAiResponse("deepseek", payload);
  return { ...result, model: result.model || model || DEEPSEEK_DEFAULT_MODEL };
}

function parseJsonObject(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { content: text };
  }
}

function toGeminiRequest(request: AiChatRequest): Record<string, unknown> {
  const systemText = request.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content ?? "")
    .filter(Boolean)
    .join("\n\n");

  const contents: Array<{ role: string; parts: Record<string, unknown>[] }> = [];
  const toolNamesById = new Map<string, string>();

  for (const message of request.messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      contents.push({ role: "user", parts: [{ text: message.content ?? "" }] });
      continue;
    }
    if (message.role === "assistant") {
      const parts: Record<string, unknown>[] = [];
      if (message.content) parts.push({ text: message.content });
      for (const call of message.tool_calls ?? []) {
        if (call.id) toolNamesById.set(call.id, call.function.name);
        let args: unknown = {};
        try {
          args = JSON.parse(call.function.arguments || "{}");
        } catch {
          args = {};
        }
        parts.push({ functionCall: { name: call.function.name, args } });
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
      continue;
    }
    if (message.role === "tool") {
      let name = message.name;
      if (!name && message.tool_call_id) name = toolNamesById.get(message.tool_call_id);
      contents.push({
        role: "user",
        parts: [{ functionResponse: { name: name ?? "tool", response: parseJsonObject(message.content ?? "") } }],
      });
    }
  }

  const body: Record<string, unknown> = {
    contents,
    generationConfig: {
      temperature: request.temperature ?? 0.3,
      maxOutputTokens: request.maxTokens ?? 1024,
    },
  };
  if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };
  if (request.tools && request.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.function.name,
          description: tool.function.description,
          parameters: tool.function.parameters,
        })),
      },
    ];
    if (request.toolChoice !== undefined) {
      if (typeof request.toolChoice === "object") {
        body.toolConfig = {
          functionCallingConfig: {
            mode: "ANY",
            allowedFunctionNames: [request.toolChoice.function.name],
          },
        };
      } else {
        body.toolConfig = {
          functionCallingConfig: {
            mode: request.toolChoice === "none" ? "NONE" : request.toolChoice === "required" ? "ANY" : "AUTO",
          },
        };
      }
    }
  }
  return body;
}

export async function callGeminiChat(options: ChatCallOptions): Promise<AiChatResult> {
  const { apiKey, model, request, acquire } = options;
  const resolvedModel = model || GEMINI_DEFAULT_MODEL;
  const payload = await providerFetch(
    "gemini",
    `${GEMINI_BASE_URL}/models/${encodeURIComponent(resolvedModel)}:generateContent`,
    {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(toGeminiRequest(request)),
    },
    acquire,
    { model: resolvedModel }
  );

  if (!payload || typeof payload !== "object") {
    throw new AiFailure({
      code: "AI_RESPONSE_INVALID",
      httpStatus: 502,
      retryable: true,
      provider: "gemini",
      message: "Die Antwort des KI-Anbieters war nicht lesbar.",
    });
  }
  const record = payload as {
    candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> }; finishReason?: unknown }>;
    usageMetadata?: unknown;
    modelVersion?: unknown;
  };
  const candidate = record.candidates?.[0];
  if (!candidate) {
    throw new AiFailure({
      code: "AI_RESPONSE_INVALID",
      httpStatus: 502,
      retryable: true,
      provider: "gemini",
      message: "Die Antwort des KI-Anbieters enthielt keine Antwort.",
    });
  }

  const texts: string[] = [];
  const toolCalls: AiToolCall[] = [];
  for (const part of candidate.content?.parts ?? []) {
    if (typeof part.text === "string" && part.thought !== true) texts.push(part.text);
    const functionCall = part.functionCall as { name?: unknown; args?: unknown } | undefined;
    if (functionCall && typeof functionCall.name === "string") {
      toolCalls.push({
        id: `gemini_${toolCalls.length}`,
        type: "function",
        function: {
          name: functionCall.name,
          arguments: JSON.stringify(functionCall.args ?? {}),
        },
      });
    }
  }

  return {
    provider: "gemini",
    model: typeof record.modelVersion === "string" ? record.modelVersion : resolvedModel,
    content: texts.length > 0 ? texts.join("") : null,
    toolCalls,
    finishReason: typeof candidate.finishReason === "string" ? candidate.finishReason : null,
    usage: normalizeUsage(record.usageMetadata),
  };
}

export async function callProviderChat(options: ChatCallOptions & { provider: AiProvider }): Promise<AiChatResult> {
  switch (options.provider) {
    case "gwdg":
      return callGwdgChat(options);
    case "gemini":
      return callGeminiChat(options);
    case "deepseek":
      return callDeepSeekChat(options);
  }
}
