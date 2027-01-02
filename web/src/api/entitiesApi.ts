import client from "./client";
import { getApiErrorMessage, parseApiError, type ApiErrorInfo } from "./apiError";
import type { AiProvider } from "./authApi";

/* -------------------------------------------------------------------------- */
/* KI-Entitätserkennung (Phase 8)                                              */
/* -------------------------------------------------------------------------- */

export const ENTITY_TYPES = ["person", "theme", "place", "organization"] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export const ENTITY_TYPE_LABELS: Record<EntityType, string> = {
  person: "Person",
  theme: "Thema",
  place: "Ort",
  organization: "Organisation",
};

export const ENTITY_TYPE_PLURALS: Record<EntityType, string> = {
  person: "Personen",
  theme: "Themen",
  place: "Orte",
  organization: "Organisationen",
};

/** Formulierung für Zusammenführungs-Fragen je Typ („dieselbe Person wie …“). */
export const ENTITY_TYPE_SAME_AS: Record<EntityType, string> = {
  person: "dieselbe Person",
  theme: "dasselbe Thema",
  place: "derselbe Ort",
  organization: "dieselbe Organisation",
};

export type EntityOrigin = "explicit" | "manual" | "ai";
export type EntityQuestionKind = "merge" | "type" | "vague";
export type EntityAnalysisState = "idle" | "running" | "paused" | "completed";
export type EntityAnalysisPauseReason =
  | "cancelled"
  | "budget"
  | "provider"
  | "model"
  | "key_missing"
  | "error";
export type EntityAnalysisMode = "backfill" | "reanalyze" | "incremental";

export interface EntityAiSettings {
  enabled: boolean;
  analysisProvider: AiProvider;
  autoThreshold: number;
  questionThreshold: number;
  externalProviders: AiProvider[];
  updatedAt: string | null;
}

export interface EntitySettingsPatch {
  enabled?: boolean;
  analysisProvider?: AiProvider;
  autoThreshold?: number;
  questionThreshold?: number;
  externalProviders?: Array<"gemini" | "deepseek">;
}

export interface EntityAnalysis {
  state: EntityAnalysisState;
  pauseReason: EntityAnalysisPauseReason | null;
  error: string | null;
  resumeAfter: string | null;
  active: boolean;
  cancelRequested: boolean;
  mode: EntityAnalysisMode | null;
  currentPath: string | null;
  queueRemaining: number;
  total: number;
  processed: number;
  failed: number;
  startedAt: string | null;
  provider: AiProvider;
  model: string | null;
  lastCompletedAt: string | null;
  lastError: string | null;
}

export interface EffectiveEntityMention {
  id: string;
  rawPath: string;
  surface: string;
  /** Wörtliches Belegzitat aus der Quelle (Bestandsdaten beim Snapshot nachgetragen). */
  quote: string | null;
  /** true, wenn sich die Quelle seit der Analyse geändert hat. */
  quoteStale: boolean;
  confidence: number;
  provider: AiProvider;
  model: string;
  analyzedAt: string;
  sourceKind?: string | null;
}

export interface EffectiveEntitySource {
  path: string;
  title: string;
  kind: string;
  date: string | null;
  explicit: boolean;
  mentions: EffectiveEntityMention[];
}

export interface EffectiveEntityView {
  id: string;
  slug: string;
  type: EntityType;
  name: string;
  aliases: string[];
  origin: EntityOrigin;
  ai: boolean;
  explicit: boolean;
  manual: boolean;
  explicitLabels: string[];
  count: number;
  explicitCount: number;
  aiCount: number;
  confidence: number | null;
  months: string[];
  firstDate: string | null;
  lastDate: string | null;
  sources: EffectiveEntitySource[];
  mentions: EffectiveEntityMention[];
  materialized: boolean;
}

export interface EntityQuestionOccurrenceDto {
  rawPath: string;
  sourceTitle: string | null;
  sourceDate: string | null;
  surface: string;
  /** Wörtliches Belegzitat aus der Quelle (Bestandsdaten beim Snapshot nachgetragen). */
  quote: string | null;
  /** true, wenn sich die Quelle seit der Analyse geändert hat. */
  quoteStale: boolean;
  confidence: number;
  provider: AiProvider;
  model: string;
  analyzedAt: string;
  sourceKind: string | null;
  matchConfidence: number | null;
  typeConfidence: number | null;
}

export interface EntityQuestionDto {
  id: string;
  kind: EntityQuestionKind;
  surface: string;
  normalized: string;
  type: EntityType;
  typeConfidence: number;
  typeScores: Partial<Record<EntityType, number>>;
  targetEntityId: string | null;
  targetName: string | null;
  matchConfidence: number | null;
  /** Bei Merge-Fragen die Zuordnungskonfidenz, sonst die Typkonfidenz (0–100). */
  confidence: number;
  /** Vom Nutzer geschriebene Erklärung „Was ist das?“ (für die KI). */
  userNote: string | null;
  userNoteUpdatedAt: string | null;
  occurrences: EntityQuestionOccurrenceDto[];
  createdAt: string;
  updatedAt: string;
}

export interface IgnoredEntry {
  id: string;
  label: string;
  normalized: string;
  type?: EntityType | null;
  entityId?: string | null;
  questionId?: string | null;
  createdAt: string;
}

export interface EntitySnapshot {
  settings: EntityAiSettings;
  effectiveProvider: AiProvider;
  providerFallback: boolean;
  providerHasKey: boolean;
  analysisModel: string | null;
  analysisModelExplicit: boolean;
  analysis: EntityAnalysis;
  entities: EffectiveEntityView[];
  questions: EntityQuestionDto[];
  ignored: IgnoredEntry[];
  summary: {
    sourcesTotal: number;
    analyzed: number;
    pending: number;
    failed: number;
    entities: number;
    explicitEntities: number;
    aiEntities: number;
    manualEntities: number;
    openQuestions: number;
    mergeQuestions: number;
    typeQuestions: number;
    vagueCandidates: number;
    ignored: number;
  };
  migration: {
    pendingLegacy: number;
    recordingsRemaining: number;
    hint: string | null;
  };
}

export type EntityQuestionAnswer =
  | { action: "merge"; targetEntityId?: string }
  | { action: "separate" | "accept" | "ignore" | "later" }
  | { action: "type"; type: EntityType };

export interface ManualEntityInput {
  name: string;
  type: EntityType;
  aliases?: string[];
}

export interface MergeEntityInput {
  sourceIds: string[];
  name?: string;
}

export interface SplitEntityInput {
  label?: string;
  rawPath?: string;
}

const ENTITY_BASE = "/vault/entities";

/** Vollständiger Zustand der Entitätserkennung inklusive Einstellungen, Entitäten und Fragen. */
export async function getEntitySnapshot(): Promise<EntitySnapshot> {
  const { data } = await client.get<EntitySnapshot>(ENTITY_BASE);
  return data;
}

export async function updateEntitySettings(patch: EntitySettingsPatch): Promise<EntitySnapshot> {
  const { data } = await client.put<EntitySnapshot>(`${ENTITY_BASE}/settings`, patch);
  return data;
}

export async function continueEntityAnalysis(): Promise<EntitySnapshot> {
  const { data } = await client.post<EntitySnapshot>(`${ENTITY_BASE}/analysis/continue`, {});
  return data;
}

export async function cancelEntityAnalysis(): Promise<EntitySnapshot> {
  const { data } = await client.post<EntitySnapshot>(`${ENTITY_BASE}/analysis/cancel`, {});
  return data;
}

export async function retryFailedEntitySources(): Promise<EntitySnapshot> {
  const { data } = await client.post<EntitySnapshot>(`${ENTITY_BASE}/analysis/retry-failed`, {});
  return data;
}

export async function reanalyzeAllEntities(): Promise<EntitySnapshot> {
  const { data } = await client.post<EntitySnapshot>(`${ENTITY_BASE}/analysis/reanalyze`, {});
  return data;
}

export async function createManualEntity(input: ManualEntityInput): Promise<EntitySnapshot> {
  const { data } = await client.post<EntitySnapshot>(`${ENTITY_BASE}/manual`, input);
  return data;
}

export async function answerEntityQuestion(
  questionId: string,
  answer: EntityQuestionAnswer
): Promise<EntitySnapshot> {
  const { data } = await client.post<EntitySnapshot>(
    `${ENTITY_BASE}/questions/${encodeURIComponent(questionId)}/answer`,
    answer
  );
  return data;
}

export async function saveEntityQuestionNote(
  questionId: string,
  note: string
): Promise<EntitySnapshot> {
  const { data } = await client.put<EntitySnapshot>(
    `${ENTITY_BASE}/questions/${encodeURIComponent(questionId)}/note`,
    { note }
  );
  return data;
}

export async function renameEntity(id: string, name: string): Promise<EntitySnapshot> {
  const { data } = await client.post<EntitySnapshot>(
    `${ENTITY_BASE}/${encodeURIComponent(id)}/rename`,
    { name }
  );
  return data;
}

export async function changeEntityType(id: string, type: EntityType): Promise<EntitySnapshot> {
  const { data } = await client.post<EntitySnapshot>(
    `${ENTITY_BASE}/${encodeURIComponent(id)}/type`,
    { type }
  );
  return data;
}

export async function mergeEntities(
  canonicalId: string,
  input: MergeEntityInput
): Promise<EntitySnapshot> {
  const { data } = await client.post<EntitySnapshot>(
    `${ENTITY_BASE}/${encodeURIComponent(canonicalId)}/merge`,
    input
  );
  return data;
}

export async function splitEntity(id: string, input: SplitEntityInput): Promise<EntitySnapshot> {
  const { data } = await client.post<EntitySnapshot>(
    `${ENTITY_BASE}/${encodeURIComponent(id)}/split`,
    input
  );
  return data;
}

export async function ignoreEntity(id: string): Promise<EntitySnapshot> {
  const { data } = await client.post<EntitySnapshot>(
    `${ENTITY_BASE}/${encodeURIComponent(id)}/ignore`,
    {}
  );
  return data;
}

export async function removeEntity(id: string): Promise<EntitySnapshot> {
  const { data } = await client.delete<EntitySnapshot>(`${ENTITY_BASE}/${encodeURIComponent(id)}`);
  return data;
}

export async function unignoreEntry(ignoreId: string): Promise<EntitySnapshot> {
  const { data } = await client.delete<EntitySnapshot>(
    `${ENTITY_BASE}/ignored/${encodeURIComponent(ignoreId)}`
  );
  return data;
}

const ENTITY_ERROR_MESSAGES: Record<string, string> = {
  ENTITY_AI_DISABLED:
    "Die KI-Entitätserkennung ist ausgeschaltet. Aktiviere sie zuerst in den Einstellungen.",
  ENTITY_ANALYSIS_RUNNING:
    "Die Analyse läuft gerade. Bitte warte oder brich sie zuerst ab.",
  ENTITY_EXPLICIT_IMMUTABLE:
    "Explizit markierte Entitäten können nicht entfernt werden. Nutze Ignorieren, um sie auszublenden.",
  ENTITY_PROVIDER_LOCKED:
    "Dieser Anbieter ist für die Entitätserkennung nicht freigeschaltet.",
  ENTITY_TYPE_FIXED: "Der Typ explizit markierter Entitäten ist fest.",
  ENTITY_MODEL_MISSING:
    "Kein Modell für die Entitätserkennung verfügbar. Bitte oben unter KI ein globales Modell wählen.",
  ENTITY_NOTE_TOO_LONG: "Der Hinweis darf höchstens 1000 Zeichen lang sein.",
  ENTITY_QUESTION_RESOLVED: "Diese Frage ist bereits entschieden.",
  ENTITY_TARGET_MISSING: "Die Ziel-Entität existiert nicht mehr.",
  ENTITY_TARGET_MISMATCH:
    "Die Ziel-Entität hat einen anderen Typ. Nur Entitäten desselben Typs können zusammengeführt werden.",
  ENTITY_TARGET_IGNORED:
    "Die Ziel-Entität ist ignoriert. Bitte zuerst das Ignorieren aufheben.",
  ENTITY_ANSWER_INVALID: "Diese Antwort ist für die Frage nicht gültig.",
};

/** Fehlermeldung der Entitäts-API lesen (Servermeldung hat Vorrang). */
export function getEntityApiErrorMessage(err: unknown, fallback: string): string {
  return getApiErrorMessage(err, fallback, ENTITY_ERROR_MESSAGES);
}

export function parseEntityApiError(err: unknown, fallback: string): ApiErrorInfo {
  return parseApiError(err, fallback);
}
