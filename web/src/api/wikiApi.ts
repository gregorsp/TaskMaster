import client from "./client";

/* -------------------------------------------------------------------------- */
/* Wiki (Phase 6)                                                              */
/* -------------------------------------------------------------------------- */

/** Entitätstypen, für die der Wiki-Compiler Zusammenführungs-Karten meldet. */
export type WikiMergeEntity = "theme" | "person" | "place" | "organization";

export interface WikiPendingCards {
  total: number;
  conflicts: Array<{ path: string; reason: string }>;
  merges: Array<{ entity: WikiMergeEntity; slug: string; labels: string[] }>;
}

export interface WikiCounts {
  sources: number;
  themes: number;
  people: number;
  places: number;
  organizations: number;
  patterns: number;
  events: number;
  timeline: number;
  pages: number;
}

export interface WikiStatus {
  compiled: boolean;
  stale: boolean;
  sourceCount: number;
  compiledSourceCount: number;
  compiledAt: string | null;
  sourceFingerprint: string | null;
  counts: WikiCounts;
  pendingCards: WikiPendingCards;
}

export interface WikiCompileResult {
  compiledAt: string;
  changed: boolean;
  sourceCount: number;
  sourceFingerprint: string;
  counts: WikiCounts;
  pendingCards: WikiPendingCards;
  added: string[];
  updated: string[];
  removed: string[];
  pages: string[];
}

export interface WikiPageSummary {
  path: string;
  title: string;
  kind: "wiki_index" | "wiki_purpose" | "wiki_log" | "wiki_page" | "pending_cards";
  date: string | null;
  bytes: number;
}

export interface WikiPageDetail extends WikiPageSummary {
  frontmatter: Record<string, unknown>;
  body: string;
  sha256: string;
}

/** Zustand des kompilierten Wikis inklusive Quellenzähler, Seitenzahlen und Prüfkarten. */
export async function getWikiStatus(): Promise<WikiStatus> {
  const { data } = await client.get<WikiStatus>("/vault/wiki/status");
  return data;
}

/**
 * Kompiliert das Wiki synchron aus den aktuellen Vault-Quellen.
 * Kann etwa eine Sekunde dauern; unveränderte Quellen liefern `changed: false`.
 */
export async function compileWiki(): Promise<WikiCompileResult> {
  const { data } = await client.post<WikiCompileResult>("/vault/wiki/compile", {});
  return data;
}

/** Alle abgeleiteten Markdown-Seiten unter `wiki/` und `reviews/` in Server-Reihenfolge. */
export async function listWikiPages(): Promise<WikiPageSummary[]> {
  const { data } = await client.get<{ items?: WikiPageSummary[]; total?: number }>("/vault/wiki/pages");
  return Array.isArray(data?.items) ? data.items : [];
}

/** Liest eine einzelne Wiki-Seite, z. B. `wiki/index.md` oder `reviews/pending-cards.md`. */
export async function getWikiPage(path: string): Promise<WikiPageDetail> {
  const { data } = await client.get<WikiPageDetail>("/vault/wiki/page", { params: { path } });
  return data;
}

/* -------------------------------------------------------------------------- */
/* Reflexion (Phase 6)                                                         */
/* -------------------------------------------------------------------------- */

export type ReflectionProvider = "gwdg" | "gemini" | "deepseek";

/** Evidenz-Einordnung eines Gesprächsstils (nur Anzeige; wird vom Server gesetzt). */
export type ReflectionEvidence = "neutral" | "evidence" | "historical";

export type ReflectionPresetKind = "builtin" | "custom";

/** In gespeicherten Reflexionen kann ein Altbestand ohne Stil-Kennung vorliegen. */
export type ReflectionPresetKindOrLegacy = ReflectionPresetKind | "legacy";

export interface ReflectionPresetView {
  id: string;
  kind: ReflectionPresetKind;
  name: string;
  shortDescription: string;
  methodPrompt: string;
  exampleQuestions: string[];
  evidence: ReflectionEvidence;
  evidenceLabel: string;
  experimental: boolean;
  version: number;
  basePresetId: string | null;
  /** Persönliche Überschreibung eines mitgelieferten Stils. */
  overridden: boolean;
  isDefault: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ReflectionPresetList {
  defaultPresetId: string;
  presets: ReflectionPresetView[];
}

/** Provenienz des tatsächlich wirksamen Stils einer Analyse/Antwort. */
export interface ReflectionPresetProvenance {
  id: string;
  name: string;
  kind: ReflectionPresetKindOrLegacy;
  version: number;
  promptSha256: string;
  experimental: boolean;
}

export interface ReflectionPresetCreateInput {
  name: string;
  shortDescription: string;
  methodPrompt: string;
  exampleQuestions?: string[];
  basePresetId?: string;
}

export interface ReflectionPresetUpdateInput {
  name?: string;
  shortDescription?: string;
  methodPrompt?: string;
  exampleQuestions?: string[];
}

export interface ReflectionSource {
  /** 1-basierte Zitatnummer, passend zu `[n]` im Antworttext. */
  index: number;
  path: string;
  title: string;
  kind: string;
  date: string | null;
  excerpt: string;
  derived: boolean;
  entryId: string | null;
  cited: boolean;
}

export type ReflectionChatHistoryMessage = { role: "user" | "assistant"; content: string };

export interface ReflectionChatRequest {
  message: string;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
  /** Optionale Abweichung vom Standardanbieter des Nutzers. */
  provider?: ReflectionProvider;
  /** Sitzungskennung `[A-Za-z0-9_-]{8,64}`; der Server erzeugt sie, wenn sie fehlt. */
  sessionId?: string;
  /** Gesprächsstil; pro Gespräch fixiert. */
  presetId?: string;
  /** ID der gespeicherten Analyse, auf die sich die Chatnachricht bezieht. */
  analysisId?: string;
}

export interface ReflectionChatResponse {
  reply: string;
  provider: ReflectionProvider;
  model: string;
  sessionId: string;
  sources: ReflectionSource[];
  citedSourceIndexes: number[];
  reflection: { id: string; path: string; title: string } | null;
  saveError?: string | null;
  /** Provenienz des für diese Antwort wirksamen Gesprächsstils. */
  preset: ReflectionPresetProvenance;
}

export interface ReflectionAnalysisRequest {
  message: string;
  provider?: ReflectionProvider;
  sessionId?: string;
  presetId?: string;
}

export interface ReflectionAnalysisResponse {
  analysis: string;
  provider: ReflectionProvider;
  model: string;
  sessionId: string;
  sources: ReflectionSource[];
  citedSourceIndexes: number[];
  reflection: { id: string; path: string; title: string } | null;
  saveError?: string | null;
  preset: ReflectionPresetProvenance;
}

/**
 * Schickt eine Reflexionsnachricht. Die passenden Vault-Auszüge werden
 * serverseitig gesucht – im Request stehen nur Nachricht, Verlauf, Anbieter
 * und Sitzungskennung.
 */
export async function chatWithReflection(input: ReflectionChatRequest): Promise<ReflectionChatResponse> {
  const { data } = await client.post<ReflectionChatResponse>("/vault/reflections/chat", input);
  return data;
}

/* -------------------------------------------------------------------------- */
/* Reflexion: Gesprächsstile (Presets) und Analyse                             */
/* -------------------------------------------------------------------------- */

function normalizePresetList(data: Partial<ReflectionPresetList> | null | undefined): ReflectionPresetList {
  return {
    defaultPresetId: typeof data?.defaultPresetId === "string" ? data.defaultPresetId : "",
    presets: Array.isArray(data?.presets) ? data.presets : [],
  };
}

/** Alle Gesprächsstile (mitgelieferte + eigene) und der persönliche Standardstil. */
export async function getReflectionPresets(): Promise<ReflectionPresetList> {
  const { data } = await client.get<ReflectionPresetList>("/vault/reflections/presets");
  return normalizePresetList(data);
}

/** Setzt den persönlichen Standardstil für neue Gespräche. */
export async function setDefaultReflectionPreset(presetId: string): Promise<ReflectionPresetList> {
  const { data } = await client.put<ReflectionPresetList>("/vault/reflections/presets/default", {
    presetId,
  });
  return normalizePresetList(data);
}

/** Legt einen eigenen Gesprächsstil an (optional auf Basis eines vorhandenen Stils). */
export async function createReflectionPreset(
  input: ReflectionPresetCreateInput
): Promise<ReflectionPresetList> {
  const body: ReflectionPresetCreateInput = { ...input };
  if (!body.basePresetId) delete body.basePresetId;
  const { data } = await client.post<ReflectionPresetList>("/vault/reflections/presets", body);
  return normalizePresetList(data);
}

/**
 * Bearbeitet einen eigenen Stil oder legt bei einem mitgelieferten Stil die
 * persönliche Überschreibung an/aktualisiert sie.
 */
export async function updateReflectionPreset(
  presetId: string,
  input: ReflectionPresetUpdateInput
): Promise<ReflectionPresetList> {
  const { data } = await client.put<ReflectionPresetList>(
    `/vault/reflections/presets/${encodeURIComponent(presetId)}`,
    input
  );
  return normalizePresetList(data);
}

/** Löscht einen eigenen Gesprächsstil. */
export async function deleteReflectionPreset(presetId: string): Promise<ReflectionPresetList> {
  const { data } = await client.delete<ReflectionPresetList>(
    `/vault/reflections/presets/${encodeURIComponent(presetId)}`
  );
  return normalizePresetList(data);
}

/** Verwirft die persönliche Überschreibung eines mitgelieferten Stils. */
export async function resetReflectionPreset(presetId: string): Promise<ReflectionPresetList> {
  const { data } = await client.post<ReflectionPresetList>(
    `/vault/reflections/presets/${encodeURIComponent(presetId)}/reset`,
    {}
  );
  return normalizePresetList(data);
}

/** Wirksamer Chat-Prompt eines Stils inkl. Methoden- und Quellenblock (nur Vorschau). */
export async function getReflectionPresetPrompt(
  presetId: string
): Promise<{ prompt: string }> {
  const { data } = await client.get<{ prompt?: string }>(
    `/vault/reflections/presets/${encodeURIComponent(presetId)}/prompt`
  );
  return { prompt: typeof data?.prompt === "string" ? data.prompt : "" };
}

/** Startet die ausführliche, strukturierte Analyse zu einer Frage im gewählten Stil. */
export async function analyzeReflection(
  input: ReflectionAnalysisRequest
): Promise<ReflectionAnalysisResponse> {
  const { data } = await client.post<ReflectionAnalysisResponse>("/vault/reflections/analysis", input);
  return data;
}

export interface SavedReflectionSummary {
  id: string;
  kind: "reflection";
  title: string;
  date: string | null;
  source: string;
  sourceId: string | null;
  rawPath: string;
  sha256: string;
  bytes: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface SavedReflectionDetail extends SavedReflectionSummary {
  frontmatter: Record<string, unknown>;
  body: string;
}

/** Die zuletzt gespeicherten Reflexionen aus dem Vault (Standard: die letzten 10). */
export async function listSavedReflections(limit = 10, offset = 0): Promise<SavedReflectionSummary[]> {
  const { data } = await client.get<{ items?: SavedReflectionSummary[]; total?: number }>("/vault/entries", {
    params: { kind: "reflection", limit, offset },
  });
  return Array.isArray(data?.items) ? data.items : [];
}

/** Detail einer gespeicherten Reflexion inklusive Frontmatter und Markdown-Body. */
export async function getSavedReflection(id: string): Promise<SavedReflectionDetail> {
  const { data } = await client.get<SavedReflectionDetail>(
    `/vault/entries/reflection/${encodeURIComponent(id)}`
  );
  return data;
}

/* -------------------------------------------------------------------------- */
/* Fehler                                                                      */
/* -------------------------------------------------------------------------- */

interface ApiErrorPayload {
  code?: string;
  message?: string;
  retryAfter?: number;
  retryAfterSec?: number;
}

interface ApiErrorEnvelope {
  response?: {
    status?: number;
    data?: {
      error?: ApiErrorPayload;
      retryAfter?: number;
      retryAfterSec?: number;
    };
  };
}

/**
 * Fehlermeldung aus der einheitlichen API-Antwort `{ error: { code, message } }` lesen.
 * Die Servermeldung hat Vorrang; nur wenn keine lesbare Meldung ankommt, greifen
 * Status-/Code-Fallbacks (429 mit Retry-After, fehlende KI-Konfiguration, Netzwerk, 502).
 */
export function getVaultApiErrorMessage(err: unknown, fallback: string): string {
  const envelope = err as ApiErrorEnvelope | null | undefined;
  const response = envelope?.response;
  const apiError = response?.data?.error;
  const serverMessage = typeof apiError?.message === "string" ? apiError.message.trim() : "";
  if (serverMessage) return serverMessage;

  const rawRetryAfter =
    apiError?.retryAfterSec ??
    apiError?.retryAfter ??
    response?.data?.retryAfterSec ??
    response?.data?.retryAfter;
  const retryAfter =
    typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
      ? Math.ceil(rawRetryAfter)
      : null;
  const code = apiError?.code;

  if (response?.status === 429 || code === "AI_RATE_LIMITED") {
    return retryAfter
      ? `Zu viele Anfragen – bitte in ${retryAfter} Sekunde${retryAfter === 1 ? "" : "n"} erneut versuchen.`
      : "Zu viele Anfragen – bitte einen Moment warten und erneut versuchen.";
  }
  if (code === "AI_KEY_MISSING") {
    return "Kein KI-Schlüssel hinterlegt. Bitte KI-Anbieter und Schlüssel in den Einstellungen hinterlegen.";
  }
  if (code === "AI_PROVIDER_NOT_SET") {
    return "Es ist kein KI-Anbieter ausgewählt. Bitte KI-Anbieter und Schlüssel in den Einstellungen hinterlegen.";
  }
  if (code === "WIKI_PAGE_NOT_FOUND") {
    return "Die angeforderte Wiki-Seite wurde nicht gefunden.";
  }
  if (!response) {
    return "Netzwerkfehler – bitte Verbindung prüfen und erneut versuchen.";
  }
  if (response.status === 502 || response.status === 503 || response.status === 504) {
    return "Der KI-Anbieter ist derzeit nicht erreichbar. Bitte versuche es später erneut.";
  }
  return fallback;
}

export const getWikiApiErrorMessage = getVaultApiErrorMessage;
export const getReflectionApiErrorMessage = getVaultApiErrorMessage;
