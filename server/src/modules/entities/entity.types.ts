import type { AiProvider } from "../ai/types.js";

/**
 * KI-gestützte Entitätserkennung (Phase 8, opt-in).
 *
 * Die Registry liegt als versionierte JSON-Datei im Nutzer-Vault
 * (`wiki/.entity-registry.json`), damit Entitätsdaten nicht in der Haupt-DB
 * oder in DB-Migrationsbackups landen. Raw-Quellen bleiben write-once.
 */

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

export const ENTITY_TYPE_FOLDERS: Record<EntityType, string> = {
  person: "people",
  theme: "themes",
  place: "places",
  organization: "organizations",
};

export const ENTITY_TYPE_PATTERN_PREFIX: Record<EntityType, string> = {
  person: "person",
  theme: "thema",
  place: "ort",
  organization: "organisation",
};

export function isEntityType(value: unknown): value is EntityType {
  return typeof value === "string" && (ENTITY_TYPES as readonly string[]).includes(value);
}

export type StoredAliasOrigin = "explicit" | "ai" | "manual" | "merge" | "rename";

export interface StoredAlias {
  label: string;
  origin: StoredAliasOrigin;
  createdAt: string;
}

export interface StoredMention {
  id: string;
  rawPath: string;
  surface: string;
  /**
   * Wörtlicher Beleg aus dem analysierten Quelltext rund um die Oberfläche
   * (deterministisch serverseitig geschnitten, nie vom Modell geliefert).
   * Fehlt bei Bestandsdaten; wird dann beim Lesen aus der aktuellen Quelle
   * nachgeschlagen.
   */
  quote?: string | null;
  /** 0–100, Selbsteinschätzung des Modells (nicht kalibriert). */
  confidence: number;
  provider: AiProvider;
  model: string;
  analyzedAt: string;
  sourceKind?: string | null;
}

export interface StoredEntity {
  id: string;
  type: EntityType;
  name: string;
  aliases: StoredAlias[];
  /** Explizite Marker-Labels, die zu dieser Entität gehören (auch alte/umbenannte). */
  explicitLabels: string[];
  origin: "explicit" | "manual" | "ai";
  /** Mindestens eine KI-Erwähnung vorhanden (auch bei Merge mit explizit/manuell). */
  ai: boolean;
  /** Mindestens ein manueller Eingriff (Anlegen, Merge, Umbenennen, Trennen). */
  manual: boolean;
  ignored: boolean;
  mentions: StoredMention[];
  createdAt: string;
  updatedAt: string;
}

export type QuestionKind = "merge" | "type" | "vague";

export interface QuestionOccurrence {
  rawPath: string;
  surface: string;
  /** Wörtlicher Beleg aus dem analysierten Quelltext (Bestandsdaten: fehlt). */
  quote?: string | null;
  confidence: number;
  provider: AiProvider;
  model: string;
  analyzedAt: string;
  sourceKind?: string | null;
  /** Bei Merge-Fragen: Konfidenz der Zuordnung; sonst Typkonfidenz. */
  matchConfidence?: number | null;
  typeConfidence?: number;
  typeScores?: Partial<Record<EntityType, number>>;
  explicitSurface?: boolean;
}

export interface StoredQuestion {
  id: string;
  kind: QuestionKind;
  surface: string;
  normalized: string;
  type: EntityType;
  typeConfidence: number;
  typeScores: Partial<Record<EntityType, number>>;
  targetEntityId?: string | null;
  targetName?: string | null;
  matchConfidence?: number | null;
  /** Vom Nutzer geschriebene Erklärung „Was ist das?“ – wird der KI bei künftigen Analysen mitgegeben. */
  userNote?: string | null;
  userNoteUpdatedAt?: string | null;
  occurrences: QuestionOccurrence[];
  status: "open" | "answered" | "ignored" | "obsolete";
  resolution?: "merged" | "separated" | "created" | "typed" | "ignored" | "later" | "removed" | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string | null;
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

export interface Separation {
  id: string;
  surfaceNormalized: string;
  targetEntityId?: string | null;
  targetNormalized?: string | null;
  createdAt: string;
}

export interface EntitySourceState {
  sha256: string;
  status: "done" | "failed";
  provider: AiProvider;
  model: string;
  analyzedAt: string;
  attempts: number;
  error?: string | null;
  /** true, wenn diese Analyse im Auftrag von „Alles neu analysieren“ lief. */
  reanalysis?: boolean;
}

export type EntityAnalysisPauseReason =
  | "cancelled"
  | "budget"
  | "provider"
  | "model"
  | "key_missing"
  | "error";

export interface EntityAnalysisRun {
  id: string;
  mode: "backfill" | "reanalyze" | "incremental";
  queue: string[];
  total: number;
  processed: number;
  failed: number;
  currentPath: string | null;
  startedAt: string;
  provider: AiProvider;
  model: string | null;
  cancelRequested: boolean;
}

export interface EntityAnalysisState {
  state: "idle" | "running" | "paused" | "completed";
  pauseReason: EntityAnalysisPauseReason | null;
  error: string | null;
  /** ISO-Zeitpunkt, ab dem ein Budget-Pause automatisch weiterläuft. */
  resumeAfter: string | null;
  pauseProvider: AiProvider | null;
  pauseModel: string | null;
  run: EntityAnalysisRun | null;
  lastCompletedAt: string | null;
  lastError: string | null;
  lastRunMode: "backfill" | "reanalyze" | "incremental" | null;
}

export interface EntityRegistry {
  version: 1;
  updatedAt: string;
  analysis: EntityAnalysisState;
  sources: Record<string, EntitySourceState>;
  entities: StoredEntity[];
  questions: StoredQuestion[];
  ignored: IgnoredEntry[];
  separations: Separation[];
}

/** Öffentliche Sicht einer effektiven Entität (Registry + explizite Marker). */
export interface EffectiveEntityMention {
  id: string;
  rawPath: string;
  surface: string;
  /**
   * Belegzitat aus der Quelle. In der öffentlichen Snapshot-Sicht immer
   * gesetzt (Bestandsdaten werden beim Lesen nachgetragen); die
   * Compiler-Ansicht lässt die Felder leer.
   */
  quote?: string | null;
  /** true, wenn sich die Quelle seit der Analyse geändert hat. */
  quoteStale?: boolean;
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
  origin: "explicit" | "manual" | "ai";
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
  /** Nur bei expliziten Implicit-Entitäten: noch nicht in der Registry materialisiert. */
  materialized: boolean;
}

export function emptyAnalysisState(): EntityAnalysisState {
  return {
    state: "idle",
    pauseReason: null,
    error: null,
    resumeAfter: null,
    pauseProvider: null,
    pauseModel: null,
    run: null,
    lastCompletedAt: null,
    lastError: null,
    lastRunMode: null,
  };
}

export function emptyRegistry(now = new Date()): EntityRegistry {
  return {
    version: 1,
    updatedAt: now.toISOString(),
    analysis: emptyAnalysisState(),
    sources: {},
    entities: [],
    questions: [],
    ignored: [],
    separations: [],
  };
}

/** Normalisierung für Vergleiche/Dedupe: Unicode-NFC, Kleinbuchstaben, einfache Leerzeichen. */
export function normalizeEntityLabel(label: string): string {
  return label.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Bereinigt ein Label aus KI-Ausgabe oder Nutzereingabe; null bei ungültigem Wert. */
export function cleanEntityLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw
    .replace(/^#+/, "")
    .trim()
    .replace(/\s+/g, " ")
    .normalize("NFC");
  if (value.length < 2 || value.length > 60) return null;
  if (/[\u0000-\u001f\u007f<>]/.test(value)) return null;
  return value;
}

export function clampConfidence(value: unknown, fallback = 0): number {
  const numeric = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.max(0, Math.min(100, Math.round(numeric)));
}
