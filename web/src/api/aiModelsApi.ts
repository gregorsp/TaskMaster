import client from "./client";
import { getApiErrorMessage, parseApiError, type ApiErrorInfo } from "./apiError";
import type { AiProvider } from "./authApi";

export type { AiProvider };

/** Anbieter in der Reihenfolge der Einstellungsseite. */
export const AI_PROVIDERS: readonly AiProvider[] = ["gwdg", "gemini", "deepseek"];

export const AI_PROVIDER_LABELS: Record<AiProvider, string> = {
  gwdg: "GWDG Academic Cloud (SAIA)",
  gemini: "Google Gemini",
  deepseek: "DeepSeek",
};

export const AI_PROVIDER_SHORT_LABELS: Record<AiProvider, string> = {
  gwdg: "GWDG",
  gemini: "Gemini",
  deepseek: "DeepSeek",
};

export type ModelRecommendation = "recommended" | "alternative" | null;

export interface ModelOption {
  id: string;
  label: string;
  recommended: boolean;
  recommendation: ModelRecommendation;
  toolCapable: boolean;
  selectable: boolean;
  status: string;
  reason: string | null;
  warning: string | null;
}

export interface ProviderModelList {
  provider: AiProvider;
  label: string;
  hasKey: boolean;
  models: ModelOption[];
  recommendedModel: string | null;
  recommendedToolModel: string | null;
  toolModelRestricted: boolean;
  selected: {
    model: string | null;
    modelExplicit: boolean;
    modelAvailable: boolean;
    toolModel: string | null;
    toolModelExplicit: boolean;
    toolModelAvailable: boolean;
  };
  preferences: {
    model: string | null;
    toolModel: string | null;
  };
  fetchedAt: string;
}

export interface UpdateModelPreferencesInput {
  model?: string | null;
  toolModel?: string | null;
}

/**
 * Lädt die dynamische Modellliste eines Anbieters. Ohne hinterlegten Schlüssel
 * antwortet der Server mit `hasKey: false` und leerer Liste (kein Fehler).
 * `refresh` erzwingt eine neue Abfrage beim Anbieter statt des Kurzzeit-Caches.
 */
export async function getProviderModels(
  provider: AiProvider,
  options: { refresh?: boolean } = {}
): Promise<ProviderModelList> {
  const { data } = await client.get<ProviderModelList>("/auth/me/ai-models", {
    params: options.refresh ? { provider, refresh: "1" } : { provider },
  });
  return data;
}

/** Speichert die globale Modellwahl bzw. das Tool-Modell eines Anbieters. */
export async function updateProviderModels(
  provider: AiProvider,
  input: UpdateModelPreferencesInput
): Promise<ProviderModelList> {
  const { data } = await client.put<ProviderModelList>("/auth/me/ai-models", {
    provider,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.toolModel !== undefined ? { toolModel: input.toolModel } : {}),
  });
  return data;
}

const MODEL_ERROR_MESSAGES: Record<string, string> = {
  AI_PROVIDER_INVALID: "Unbekannter KI-Anbieter.",
  AI_MODEL_INVALID: "Die Modellwahl ist ungültig.",
  AI_MODEL_UNKNOWN:
    "Das gewählte Modell wird vom Anbieter nicht angeboten. Bitte aktualisiere die Modellliste.",
  AI_MODEL_NOT_ALLOWED: "Das gewählte Modell ist nicht wählbar.",
  AI_MODEL_UNSUPPORTED_TOOLS:
    "Das gewählte Tool-Modell unterstützt keine Werkzeugaufrufe. Bitte ein tool-fähiges Modell wählen.",
  AI_KEY_MISSING: "Für diesen Anbieter ist kein Schlüssel hinterlegt.",
};

/** Fehlermeldung der Modell-Endpunkte lesen (Servermeldung hat Vorrang). */
export function getAiModelsErrorMessage(err: unknown, fallback: string): string {
  return getApiErrorMessage(err, fallback, MODEL_ERROR_MESSAGES);
}

export function parseAiModelsError(err: unknown, fallback: string): ApiErrorInfo {
  return parseApiError(err, fallback);
}
