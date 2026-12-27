import { AiFailure, type AiPurpose, type AiReasoning } from "./types.js";

/**
 * Harte, statische Allowlist für den GWDG-Provider. Modelle außerhalb dieser
 * Liste werden nie angefragt – auch wenn sie in `/v1/models` als `ready`
 * erscheinen. Neue Modelle müssen bewusst hier aufgenommen werden.
 */
export const GWDG_ALLOWED_MODELS = new Set([
  "qwen3.8-27b",
  "qwen3.6-35b-a3b",
  "glm-5.3-flash",
  "qwen3.5-397b-a17b",
  "qwen3-omni-30b-a3b-instruct",
  "eurollm-22b-instruct-2512",
  "deepseek-v4-flash-0731",
]);

/**
 * Für die automatische Zweck-Zuordnung (solange keine Modellwahl gespeichert
 * ist) werden diese Modelle nicht für Reflexion/Synthese gewählt. Eine
 * ausdrückliche Nutzerwahl ist seit Phase 8 zulässig, die UI warnt dann.
 */
export const GWDG_REFLECTION_FORBIDDEN = new Set([
  "eurollm-22b-instruct-2512",
  "deepseek-v4-flash-0731",
]);

/** Modelle mit verifiziertem Tool-Calling (Smoke-Test 2026-12-27). */
export const GWDG_TOOL_CAPABLE = new Set(["qwen3.6-35b-a3b", "qwen3.8-27b"]);

const GWDG_PURPOSE_ORDER: Record<AiPurpose, string[]> = {
  task_ai: ["qwen3.6-35b-a3b", "qwen3.8-27b"],
  tool_calling: ["qwen3.6-35b-a3b", "qwen3.8-27b"],
  synthesis: ["glm-5.3-flash", "qwen3.5-397b-a17b"],
  reflection: ["glm-5.3-flash", "qwen3.5-397b-a17b"],
  audio_test: ["qwen3-omni-30b-a3b-instruct"],
  entity_extraction: ["qwen3.6-35b-a3b", "glm-5.3-flash", "qwen3.8-27b", "qwen3.5-397b-a17b"],
};

export const GEMINI_DEFAULT_MODEL = "gemini-2.5-flash";
export const DEEPSEEK_DEFAULT_MODEL = "deepseek-chat";
/** Empfohlenes Standardmodell für die KI-Entitätserkennung (kein Benchmark). */
export const GWDG_RECOMMENDED_MODEL = "qwen3.6-35b-a3b";
export const GWDG_RECOMMENDED_ALTERNATIVES = ["glm-5.3-flash", "qwen3.8-27b", "qwen3.5-397b-a17b"];
export const GWDG_WARN_MODELS = new Set(["eurollm-22b-instruct-2512", "deepseek-v4-flash-0731"]);

export function recommendedModelForProvider(provider: "gwdg" | "gemini" | "deepseek"): string {
  if (provider === "gwdg") return GWDG_RECOMMENDED_MODEL;
  if (provider === "gemini") return GEMINI_DEFAULT_MODEL;
  return DEEPSEEK_DEFAULT_MODEL;
}

const BLOCKED_SERVICE_IDS = new Set(["saia-fs", "saia-agent"]);

export interface GwdgModelRow {
  id: string;
  object?: string;
  owned_by?: string;
  name?: string;
  status?: string;
  input?: string[];
  output?: string[];
  external?: unknown;
  [key: string]: unknown;
}

export function defaultReasoningForPurpose(purpose: AiPurpose): AiReasoning {
  switch (purpose) {
    case "synthesis":
    case "reflection":
      return "low";
    default:
      return "off";
  }
}

/**
 * True, wenn eine Modellzeile aus `/v1/models` niemals angefragt werden darf.
 * Neben der Allowlist werden alle bekannten External-/Service-Marker geprüft;
 * `external: false` kann einen `(External)`-Namen nicht überstimmen.
 */
export function isGwdgRowBlocked(row: GwdgModelRow, purpose?: AiPurpose): boolean {
  const id = typeof row.id === "string" ? row.id : "";
  const name = typeof row.name === "string" ? row.name : "";
  if (!id || !GWDG_ALLOWED_MODELS.has(id)) return true;
  if (row.status !== "ready") return true;
  if (row.external === true || row.external === "true" || row.external === 1) return true;
  if (/external/i.test(id) || /external/i.test(name)) return true;
  if (id.startsWith("bridge/")) return true;
  if (BLOCKED_SERVICE_IDS.has(id)) return true;
  if ((purpose === "reflection" || purpose === "synthesis") && GWDG_REFLECTION_FORBIDDEN.has(id)) return true;
  return false;
}

/**
 * Harte Sicherheitsgrenzen für die freie Modellwahl (Phase 8): extern
 * markierte Modelle, Bridge-/Service-IDs bleiben gesperrt. Die frühere
 * Allowlist ist nur noch Empfehlung, daher wird sie hier nicht geprüft.
 */
export function gwdgRowBlockReason(row: GwdgModelRow): "external" | "not_ready" | null {
  const id = typeof row.id === "string" ? row.id : "";
  const name = typeof row.name === "string" ? row.name : "";
  if (!id) return "not_ready";
  if (row.external === true || row.external === "true" || row.external === 1) return "external";
  if (/external/i.test(id) || /external/i.test(name)) return "external";
  if (id.startsWith("bridge/")) return "external";
  if (BLOCKED_SERVICE_IDS.has(id)) return "external";
  if (row.status !== "ready") return "not_ready";
  return null;
}

/** Grobe Chat-/Text-Filterung für Modelllisten; Nicht-Chat-Modelle werden ausgeblendet. */
export function isChatTextModelRow(row: { id: string; name?: string; input?: unknown; output?: unknown }): boolean {
  const label = `${row.id} ${row.name ?? ""}`;
  if (/(embed|embedding|dall-?e|image|imagen|flux|stable-?diffusion|whisper|tts|text-to-speech|speech|transcri|audio-?only|moderation|rerank|guard)/i.test(label)) {
    return false;
  }
  const input = Array.isArray(row.input) ? row.input.map(String) : [];
  const output = Array.isArray(row.output) ? row.output.map(String) : [];
  if (output.length > 0 && !output.some((item) => /text/i.test(item))) return false;
  if (input.length > 0 && !input.some((item) => /text/i.test(item))) return false;
  return true;
}

/**
 * Löst ein ausdrücklich gewähltes GWDG-Modell auf. Kein Fallback: ist es
 * nicht vorhanden, nicht bereit, extern oder für Tools ungeeignet, gibt es
 * eine klare Fehlermeldung.
 */
export function resolveExplicitGwdgModel(
  rows: GwdgModelRow[],
  modelId: string,
  options: { purpose?: AiPurpose; hasTools?: boolean } = {}
): string {
  const matches = rows.filter((row) => row.id === modelId);
  if (matches.length === 0) {
    throw new AiFailure({
      code: "AI_MODEL_UNAVAILABLE",
      httpStatus: 409,
      retryable: false,
      provider: "gwdg",
      message: "Das gewählte GWDG-Modell ist beim Anbieter nicht verfügbar. Bitte in den Einstellungen ein anderes Modell wählen.",
    });
  }
  if (matches.length > 1) {
    throw new AiFailure({
      code: "AI_MODEL_UNAVAILABLE",
      httpStatus: 409,
      retryable: false,
      provider: "gwdg",
      message: "Das gewählte GWDG-Modell ist im Katalog nicht eindeutig. Bitte ein anderes Modell wählen.",
    });
  }
  const row = matches[0];
  const blocked = gwdgRowBlockReason(row);
  if (blocked === "external") {
    throw new AiFailure({
      code: "AI_MODEL_NOT_ALLOWED",
      httpStatus: 400,
      retryable: false,
      provider: "gwdg",
      message: "Extern markierte GWDG-Modelle sind gesperrt. Bitte ein anderes Modell wählen.",
    });
  }
  if (blocked === "not_ready") {
    throw new AiFailure({
      code: "AI_MODEL_UNAVAILABLE",
      httpStatus: 409,
      retryable: false,
      provider: "gwdg",
      message: `Das gewählte GWDG-Modell ist nicht bereit${row.status ? ` (Status: ${row.status})` : ""}. Bitte ein anderes Modell wählen.`,
    });
  }
  if (options.hasTools && !GWDG_TOOL_CAPABLE.has(modelId)) {
    throw new AiFailure({
      code: "AI_MODEL_UNSUPPORTED_TOOLS",
      httpStatus: 400,
      retryable: false,
      provider: "gwdg",
      message: "Das gewählte Tool-Modell unterstützt keine Werkzeugaufrufe. Bitte in den Einstellungen ein tool-fähiges Modell wählen.",
    });
  }
  return modelId;
}

export function parseGwdgCatalog(payload: unknown): GwdgModelRow[] {
  if (!payload || typeof payload !== "object") {
    throw new AiFailure({
      code: "AI_CATALOG_INVALID",
      httpStatus: 502,
      retryable: true,
      provider: "gwdg",
      message: "Der GWDG-Modellkatalog hat ein unerwartetes Format.",
    });
  }
  const record = payload as { object?: unknown; data?: unknown };
  if (record.object !== "list" || !Array.isArray(record.data)) {
    throw new AiFailure({
      code: "AI_CATALOG_INVALID",
      httpStatus: 502,
      retryable: true,
      provider: "gwdg",
      message: "Der GWDG-Modellkatalog hat ein unerwartetes Format.",
    });
  }
  return record.data.filter((row): row is GwdgModelRow => Boolean(row) && typeof (row as GwdgModelRow).id === "string");
}

/**
 * Wählt das erste freigegebene, verfügbare Modell für den Zweck. Bei
 * Duplikaten, unklarem Status oder blockierten Zeilen wird das Modell
 * übersprungen; niemals gibt es einen Fallback außerhalb der Allowlist.
 */
export function selectGwdgModel(rows: GwdgModelRow[], purpose: AiPurpose, hasTools: boolean): string {
  const candidates = GWDG_PURPOSE_ORDER[purpose] ?? [];
  for (const modelId of candidates) {
    if (!GWDG_ALLOWED_MODELS.has(modelId)) continue;
    if (GWDG_REFLECTION_FORBIDDEN.has(modelId) && (purpose === "reflection" || purpose === "synthesis")) continue;
    if (hasTools && !GWDG_TOOL_CAPABLE.has(modelId)) continue;
    const matches = rows.filter((row) => row.id === modelId);
    if (matches.length !== 1) continue;
    if (isGwdgRowBlocked(matches[0], purpose)) continue;
    return modelId;
  }
  throw new AiFailure({
    code: "AI_NO_ALLOWED_MODEL",
    httpStatus: 502,
    retryable: true,
    provider: "gwdg",
    message: "Kein freigegebenes GWDG-Modell ist für diese Aufgabe verfügbar.",
  });
}

/**
 * Reasoning-Steuerung für GWDG-Modelle. Der Chat-AI-Quellcode der GWDG nutzt
 * `chat_template_kwargs`; die genauen Modelloptionen wurden im Smoke-Test
 * teilweise bestätigt. Für Modelle ohne dokumentierte Optionen wird nichts
 * gesendet.
 */
export function buildGwdgReasoningPayload(
  model: string,
  reasoning: AiReasoning | undefined,
  purpose: AiPurpose
): Record<string, unknown> | undefined {
  const level = reasoning ?? defaultReasoningForPurpose(purpose);

  if (model.startsWith("glm-5.3")) {
    const effort = level === "low" || level === "off" ? "low" : level === "medium" ? "high" : "high";
    return { enable_thinking: true, reasoning_effort: effort };
  }
  if (model === "qwen3.8-27b") {
    if (level === "off") return { enable_thinking: false };
    return {
      enable_thinking: true,
      reasoning_effort: level === "high" ? "xhigh" : level,
    };
  }
  if (model === "qwen3.6-35b-a3b" || model === "qwen3.5-397b-a17b") {
    return { enable_thinking: level !== "off" };
  }
  if (model === "deepseek-v4-flash-0731") {
    if (level === "off") return { enable_thinking: false };
    return { enable_thinking: true, reasoning_effort: level };
  }
  return undefined;
}
