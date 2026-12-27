export const AI_PROVIDERS = ["gwdg", "gemini", "deepseek"] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export const AI_PURPOSES = [
  "task_ai",
  "tool_calling",
  "synthesis",
  "reflection",
  "audio_test",
  "entity_extraction",
] as const;
export type AiPurpose = (typeof AI_PURPOSES)[number];

export type AiReasoning = "off" | "low" | "medium" | "high";

export interface AiToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface AiToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export type AiToolChoice = "auto" | "none" | "required" | { type: "function"; function: { name: string } };

export interface AiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  /** Name des Tools bei `role: "tool"` (für Provider, die keinen tool_call_id kennen). */
  name?: string;
  tool_call_id?: string;
  tool_calls?: AiToolCall[];
}

export interface AiChatRequest {
  purpose: AiPurpose;
  messages: AiMessage[];
  tools?: AiToolDefinition[];
  toolChoice?: AiToolChoice;
  temperature?: number;
  maxTokens?: number;
  reasoning?: AiReasoning;
  /** Optionaler Anbieter-Override; sonst gilt der in den Einstellungen gewählte Standard. */
  provider?: AiProvider;
  /**
   * Vom Server aufgelöstes Modell (globale Modellwahl bzw. Tool-Modell).
   * Im Queue-Job gespeichert, damit ein Retry niemals still ein anderes Modell
   * verwendet. Fehlt das Feld, gelten die bisherigen Zweck-Routing-Regeln.
   */
  model?: string;
}

export interface AiUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
  cost: number | null;
  currency: string | null;
}

export interface AiChatResult {
  provider: AiProvider;
  model: string;
  content: string | null;
  toolCalls: AiToolCall[];
  finishReason: string | null;
  usage: AiUsage;
}

export interface AiFailureDetails {
  code: string;
  message: string;
  httpStatus: number;
  retryable?: boolean;
  retryAfterSec?: number;
  provider?: AiProvider;
  requestId?: string | null;
  scope?: string | null;
}

export class AiFailure extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly retryAfterSec?: number;
  readonly provider?: AiProvider;
  readonly requestId?: string | null;
  readonly scope?: string | null;

  constructor(details: AiFailureDetails) {
    super(details.message);
    this.name = "AiFailure";
    this.code = details.code;
    this.httpStatus = details.httpStatus;
    this.retryable = details.retryable ?? false;
    this.retryAfterSec = details.retryAfterSec;
    this.provider = details.provider;
    this.requestId = details.requestId;
    this.scope = details.scope;
  }

  /** Kompatibilität mit dem globalen Fastify-Fehlerhandler. */
  get statusCode(): number {
    return this.httpStatus;
  }
}

export function isAiProvider(value: unknown): value is AiProvider {
  return typeof value === "string" && (AI_PROVIDERS as readonly string[]).includes(value);
}

export function isAiPurpose(value: unknown): value is AiPurpose {
  return typeof value === "string" && (AI_PURPOSES as readonly string[]).includes(value);
}

export function isAiReasoning(value: unknown): value is AiReasoning {
  return value === "off" || value === "low" || value === "medium" || value === "high";
}

export const AI_PROVIDER_LABELS: Record<AiProvider, string> = {
  gwdg: "GWDG Academic Cloud (SAIA)",
  gemini: "Google Gemini",
  deepseek: "DeepSeek",
};
