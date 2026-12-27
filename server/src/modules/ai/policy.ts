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

/** Für Reflexion/Mentoring ausdrücklich gesperrt (Projektentscheidung). */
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
};

export const GEMINI_DEFAULT_MODEL = "gemini-2.5-flash";
export const DEEPSEEK_DEFAULT_MODEL = "deepseek-chat";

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
