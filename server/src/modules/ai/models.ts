import { and, eq } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { userAiModelSettings } from "../../db/schema.js";
import {
  DEEPSEEK_DEFAULT_MODEL,
  GEMINI_DEFAULT_MODEL,
  GWDG_RECOMMENDED_ALTERNATIVES,
  GWDG_RECOMMENDED_MODEL,
  GWDG_TOOL_CAPABLE,
  GWDG_WARN_MODELS,
  gwdgRowBlockReason,
  isChatTextModelRow,
  recommendedModelForProvider,
  type GwdgModelRow,
} from "./policy.js";
import {
  fetchDeepSeekModels,
  fetchGeminiModels,
  fetchGwdgCatalog,
  type GeminiModelRow,
} from "./gateway.js";
import { getDecryptedAiKey } from "./keyStore.js";
import { acquireAiProviderRequest } from "./queue.js";
import {
  AI_PROVIDERS,
  AI_PROVIDER_LABELS,
  AiFailure,
  isAiProvider,
  type AiProvider,
  type AiPurpose,
} from "./types.js";

/**
 * Dynamische Modelllisten und globale Modellwahl (Phase 8).
 *
 * Die Liste wird mit dem hinterlegten Schlüssel direkt beim Anbieter abgefragt
 * und kurz gecacht. Es gibt keine kuratierte Ersatzliste: die frühere
 * GWDG-Allowlist ist nur noch Empfehlung. Harte Grenzen bleiben extern
 * markierte/Service-Modelle, nicht bereite Modelle und fehlende Tool-Fähigkeit.
 */

export interface ModelOption {
  id: string;
  label: string;
  recommended: boolean;
  recommendation: "recommended" | "alternative" | null;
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

export type AiModelPreferences = Record<AiProvider, { model: string | null; toolModel: string | null }>;

function emptyPreferences(): AiModelPreferences {
  return {
    gwdg: { model: null, toolModel: null },
    gemini: { model: null, toolModel: null },
    deepseek: { model: null, toolModel: null },
  };
}

export function getModelPreferences(userId: string): AiModelPreferences {
  const prefs = emptyPreferences();
  try {
    const rows = getDb().select().from(userAiModelSettings).where(eq(userAiModelSettings.userId, userId)).all();
    for (const row of rows) {
      if (!isAiProvider(row.provider)) continue;
      prefs[row.provider] = {
        model: typeof row.model === "string" && row.model.trim() ? row.model.trim() : null,
        toolModel: typeof row.toolModel === "string" && row.toolModel.trim() ? row.toolModel.trim() : null,
      };
    }
  } catch {
    // Altes Schema (Maintenance-Modus): noch keine Modellwahl verfügbar.
  }
  return prefs;
}

export function getModelPreferencesForProvider(
  userId: string,
  provider: AiProvider
): { model: string | null; toolModel: string | null } {
  return getModelPreferences(userId)[provider];
}

/**
 * Bestimmt das vom Server zu verwendende Modell. `null` bedeutet: bisherige
 * Zweck-Routing-Regeln (nur solange keine globale Modellwahl gespeichert ist).
 * Tool-Calling nutzt immer das Tool-Modell, die KI-Entitätserkennung immer das
 * globale Modell bzw. die Empfehlung – niemals einen stillen Fallback.
 */
export function resolveModelForRequest(
  userId: string,
  provider: AiProvider,
  purpose: AiPurpose,
  hasTools: boolean
): string | null {
  const prefs = getModelPreferences(userId)[provider];
  if (hasTools || purpose === "tool_calling") {
    return prefs.toolModel ?? recommendedModelForProvider(provider);
  }
  if (purpose === "entity_extraction") {
    return prefs.model ?? recommendedModelForProvider(provider);
  }
  if (purpose === "task_ai" || purpose === "synthesis" || purpose === "reflection") {
    return prefs.model;
  }
  // audio_test ist kein Textmodell und folgt weiterhin der Zweck-Zuordnung.
  return null;
}

function normalizeModelId(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new AiFailure({ code: "AI_MODEL_INVALID", httpStatus: 400, message: `${field} muss ein Text oder null sein.` });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new AiFailure({ code: "AI_MODEL_INVALID", httpStatus: 400, message: `${field} ist ungültig.` });
  }
  return trimmed;
}

function buildGwdgOptions(rows: GwdgModelRow[]): ModelOption[] {
  const idCounts = new Map<string, number>();
  for (const row of rows) idCounts.set(row.id, (idCounts.get(row.id) ?? 0) + 1);
  const options: ModelOption[] = [];
  for (const row of rows) {
    if (!isChatTextModelRow(row)) continue;
    const blocked = gwdgRowBlockReason(row);
    const duplicate = (idCounts.get(row.id) ?? 0) > 1;
    const selectable = blocked === null && !duplicate;
    const status = typeof row.status === "string" && row.status ? row.status : "unknown";
    let reason: string | null = null;
    if (blocked === "external") reason = "Extern markiert – gesperrt";
    else if (blocked === "not_ready") reason = `Nicht bereit (Status: ${status})`;
    else if (duplicate) reason = "Mehrdeutig im Katalog – gesperrt";
    const recommendation =
      row.id === GWDG_RECOMMENDED_MODEL
        ? "recommended"
        : GWDG_RECOMMENDED_ALTERNATIVES.includes(row.id)
          ? "alternative"
          : null;
    const warning = GWDG_WARN_MODELS.has(row.id)
      ? "Nicht empfohlen für Reflexion/Synthese – nur auf ausdrückliche Wahl."
      : null;
    options.push({
      id: row.id,
      label: typeof row.name === "string" && row.name.trim() ? row.name.trim() : row.id,
      recommended: recommendation === "recommended",
      recommendation,
      toolCapable: GWDG_TOOL_CAPABLE.has(row.id),
      selectable,
      status,
      reason,
      warning,
    });
  }
  const rank = (option: ModelOption): number =>
    option.recommendation === "recommended" ? 0 : option.recommendation === "alternative" ? 1 : 2;
  options.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label, "de") || a.id.localeCompare(b.id));
  return options;
}

const GEMINI_NON_CHAT_RE = /(embedding|embed|aqa|imagen|veo|tts|text-to-speech|audio|native-audio|live|vision|image)/i;

function buildGeminiOptions(rows: GeminiModelRow[]): ModelOption[] {
  const options: ModelOption[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const rawName = typeof row.name === "string" ? row.name : "";
    const id = rawName.replace(/^models\//, "").trim();
    if (!id || seen.has(id) || GEMINI_NON_CHAT_RE.test(id)) continue;
    const methods = Array.isArray(row.supportedGenerationMethods)
      ? row.supportedGenerationMethods.map(String)
      : [];
    if (methods.length > 0 && !methods.includes("generateContent")) continue;
    if (methods.length === 0 && !/gemini|gemma/i.test(id)) continue;
    seen.add(id);
    const recommended = id === GEMINI_DEFAULT_MODEL;
    options.push({
      id,
      label: typeof row.displayName === "string" && row.displayName.trim() ? row.displayName.trim() : id,
      recommended,
      recommendation: recommended ? "recommended" : null,
      // Tool-Fähigkeit externer Modelle ist nicht statisch bekannt; die Auswahl
      // ist erlaubt, der Anbieter entscheidet beim Aufruf (klare Fehlermeldung).
      toolCapable: true,
      selectable: true,
      status: "ready",
      reason: null,
      warning: null,
    });
  }
  options.sort((a, b) => (a.recommended ? 0 : 1) - (b.recommended ? 0 : 1) || a.id.localeCompare(b.id));
  return options;
}

const DEEPSEEK_NON_CHAT_RE = /(embedding|embed)/i;

function buildDeepSeekOptions(rows: GwdgModelRow[]): ModelOption[] {
  const options: ModelOption[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isChatTextModelRow(row) || DEEPSEEK_NON_CHAT_RE.test(row.id) || seen.has(row.id)) continue;
    seen.add(row.id);
    const recommended = row.id === DEEPSEEK_DEFAULT_MODEL;
    options.push({
      id: row.id,
      label: typeof row.name === "string" && row.name.trim() ? row.name.trim() : row.id,
      recommended,
      recommendation: recommended ? "recommended" : null,
      toolCapable: true,
      selectable: true,
      status: "ready",
      reason: null,
      warning: null,
    });
  }
  options.sort((a, b) => (a.recommended ? 0 : 1) - (b.recommended ? 0 : 1) || a.id.localeCompare(b.id));
  return options;
}

async function loadProviderOptions(
  userId: string,
  provider: AiProvider,
  refresh: boolean
): Promise<ModelOption[]> {
  const apiKey = getDecryptedAiKey(userId, provider);
  const acquire = () => acquireAiProviderRequest(userId, provider);
  if (provider === "gwdg") {
    return buildGwdgOptions(await fetchGwdgCatalog(apiKey, acquire, { refresh }));
  }
  if (provider === "gemini") {
    return buildGeminiOptions(await fetchGeminiModels(apiKey, acquire, { refresh }));
  }
  return buildDeepSeekOptions(await fetchDeepSeekModels(apiKey, acquire, { refresh }));
}

function defaultRecommendation(provider: AiProvider): string {
  if (provider === "gwdg") return GWDG_RECOMMENDED_MODEL;
  if (provider === "gemini") return GEMINI_DEFAULT_MODEL;
  return DEEPSEEK_DEFAULT_MODEL;
}

function buildListResponse(
  provider: AiProvider,
  models: ModelOption[],
  preferences: { model: string | null; toolModel: string | null },
  hasKey: boolean
): ProviderModelList {
  const defaultId = defaultRecommendation(provider);
  const recommendedOption = models.find((option) => option.id === defaultId && option.selectable);
  const recommendedModel = recommendedOption ? defaultId : null;
  const recommendedToolCandidate =
    provider === "gwdg"
      ? models.find((option) => option.id === defaultId && option.selectable && option.toolCapable)
      : recommendedOption;
  const recommendedToolModel = recommendedToolCandidate ? defaultId : null;
  const selectedModel = preferences.model ?? recommendedModel;
  const selectedToolModel = preferences.toolModel ?? recommendedToolModel;
  const isSelectable = (id: string | null): boolean =>
    id !== null && models.some((option) => option.id === id && option.selectable);
  return {
    provider,
    label: AI_PROVIDER_LABELS[provider],
    hasKey,
    models,
    recommendedModel,
    recommendedToolModel,
    toolModelRestricted: provider === "gwdg",
    selected: {
      model: selectedModel,
      modelExplicit: preferences.model !== null,
      modelAvailable: isSelectable(selectedModel),
      toolModel: selectedToolModel,
      toolModelExplicit: preferences.toolModel !== null,
      toolModelAvailable: isSelectable(selectedToolModel),
    },
    preferences,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Liefert die Modellliste des Anbieters. Ohne Schlüssel gibt es bewusst keinen
 * Fehler, sondern `hasKey: false` mit leerer Liste – die UI zeigt dann den
 * Hinweis, zuerst einen Schlüssel zu hinterlegen.
 */
export async function listProviderModels(
  userId: string,
  provider: AiProvider,
  options: { refresh?: boolean } = {}
): Promise<ProviderModelList> {
  if (!isAiProvider(provider)) {
    throw new AiFailure({ code: "AI_PROVIDER_INVALID", httpStatus: 400, message: "Unbekannter KI-Anbieter." });
  }
  const preferences = getModelPreferences(userId)[provider];
  try {
    const models = await loadProviderOptions(userId, provider, Boolean(options.refresh));
    return buildListResponse(provider, models, preferences, true);
  } catch (error) {
    if (error instanceof AiFailure && error.code === "AI_KEY_MISSING") {
      return buildListResponse(provider, [], preferences, false);
    }
    throw error;
  }
}

export async function saveModelPreferences(
  userId: string,
  provider: AiProvider,
  input: { model?: string | null; toolModel?: string | null }
): Promise<ProviderModelList> {
  if (!isAiProvider(provider)) {
    throw new AiFailure({ code: "AI_PROVIDER_INVALID", httpStatus: 400, message: "Unbekannter KI-Anbieter." });
  }
  if (input.model === undefined && input.toolModel === undefined) {
    throw new AiFailure({
      code: "AI_MODEL_INVALID",
      httpStatus: 400,
      message: "Mindestens ein Modell (model oder toolModel) muss angegeben werden.",
    });
  }
  const model = input.model === undefined ? undefined : normalizeModelId(input.model, "Modell");
  const toolModel = input.toolModel === undefined ? undefined : normalizeModelId(input.toolModel, "Tool-Modell");
  const current = getModelPreferences(userId)[provider];

  if (model || toolModel) {
    const options = await loadProviderOptions(userId, provider, false);
    const requireSelectable = (id: string, field: string, requireTools: boolean): void => {
      const option = options.find((candidate) => candidate.id === id);
      if (!option) {
        throw new AiFailure({
          code: "AI_MODEL_UNKNOWN",
          httpStatus: 400,
          message: `Das ${field} „${id}“ wird vom Anbieter nicht angeboten. Bitte aus der Modellliste wählen.`,
          provider,
        });
      }
      if (!option.selectable) {
        throw new AiFailure({
          code: "AI_MODEL_NOT_ALLOWED",
          httpStatus: 400,
          message: `Das ${field} „${id}“ ist nicht wählbar: ${option.reason ?? "nicht verfügbar"}.`,
          provider,
        });
      }
      if (requireTools && provider === "gwdg" && !option.toolCapable) {
        throw new AiFailure({
          code: "AI_MODEL_UNSUPPORTED_TOOLS",
          httpStatus: 400,
          message: `Das Tool-Modell „${id}“ unterstützt keine Werkzeugaufrufe. Bitte ein tool-fähiges GWDG-Modell wählen.`,
          provider,
        });
      }
    };
    if (model) requireSelectable(model, "Modell", false);
    if (toolModel) requireSelectable(toolModel, "Tool-Modell", true);
  }

  const now = Date.now();
  const db = getDb();
  const existing = db
    .select()
    .from(userAiModelSettings)
    .where(and(eq(userAiModelSettings.userId, userId), eq(userAiModelSettings.provider, provider)))
    .get();
  const nextModel = model === undefined ? existing?.model ?? null : model;
  const nextToolModel = toolModel === undefined ? existing?.toolModel ?? null : toolModel;
  if (existing) {
    db.update(userAiModelSettings)
      .set({ model: nextModel, toolModel: nextToolModel, updatedAt: now })
      .where(and(eq(userAiModelSettings.userId, userId), eq(userAiModelSettings.provider, provider)))
      .run();
  } else {
    db.insert(userAiModelSettings)
      .values({ userId, provider, model: nextModel, toolModel: nextToolModel, updatedAt: now })
      .run();
  }
  return listProviderModels(userId, provider);
}

/** Alle Anbieter auf einmal – für die Einstellungsseite. Fehlende Keys sind kein Fehler. */
export async function listAllProviderModels(userId: string): Promise<ProviderModelList[]> {
  const results: ProviderModelList[] = [];
  for (const provider of AI_PROVIDERS) {
    results.push(await listProviderModels(userId, provider));
  }
  return results;
}
