import { v7 as uuid } from "uuid";
import { getModelPreferencesForProvider, resolveModelForRequest } from "../ai/models.js";
import { getAiKeyFlags } from "../ai/keyStore.js";
import { AiFailure, AI_PROVIDER_LABELS, type AiProvider } from "../ai/types.js";
import { getVaultMigrationStatus } from "../vault/vault.migration.js";
import { VaultError } from "../vault/vault.types.js";
import { commitVaultChanges } from "../vault/vault.git.js";
import {
  compileVaultWiki,
  getAiEligibleSourcePaths,
  listEffectiveEntityViews,
  listEntityAnalysisSources,
  slugifyLabel,
} from "../wiki/wiki.compiler.js";
import {
  isEntityAnalysisLoopActive,
  wakeEntityAnalysis,
} from "./entity.analysis.js";
import { resolveEvidenceQuote } from "./entity.evidence.js";
import {
  entityIgnoredLabels,
  readEntityRegistry,
  withEntityRegistryLock,
  writeEntityRegistry,
} from "./entity.registry.js";
import {
  defaultEntityAiSettings,
  effectiveAnalysisProvider,
  getEntityAiSettings,
  isEntityAiEffectivelyEnabled,
  isWikiAutoMaintainEnabled,
  saveEntityAiSettings,
  type EntityAiSettings,
} from "./entity.settings.js";
import {
  ENTITY_TYPES,
  ENTITY_TYPE_LABELS,
  ENTITY_TYPE_PLURALS,
  cleanEntityLabel,
  normalizeEntityLabel,
  type EffectiveEntityMention,
  type EffectiveEntitySource,
  type EffectiveEntityView,
  type EntityAnalysisRun,
  type EntityRegistry,
  type EntityType,
  type IgnoredEntry,
  type StoredEntity,
  type StoredMention,
  type StoredQuestion,
} from "./entity.types.js";

/**
 * Service/API-Vertrag der KI-Entitätserkennung (Phase 8).
 *
 * Alle Daten sind strikt kontogebunden; die Nutzer-ID kommt ausschließlich aus
 * der Session. Schreibende Entscheidungen sind idempotent gehalten, laufen
 * unter dem Registry-Lock und kompilieren das Wiki danach automatisch.
 */

export interface EntityQuestionOccurrenceDto {
  rawPath: string;
  sourceTitle: string | null;
  sourceDate: string | null;
  surface: string;
  /** Wörtliches Belegzitat aus der Quelle (Bestandsdaten nachgetragen). */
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

/** Öffentliche Erwähnung inklusive Belegzitat und Veraltet-Kennzeichnung. */
export interface EntityMentionDto extends EffectiveEntityMention {
  quote: string | null;
  quoteStale: boolean;
}

export interface EntitySourceDto extends Omit<EffectiveEntitySource, "mentions"> {
  mentions: EntityMentionDto[];
}

/** Öffentliche Entitätssicht des Snapshots (angereichert um Belegzitate). */
export interface EntityViewDto extends Omit<EffectiveEntityView, "sources" | "mentions"> {
  sources: EntitySourceDto[];
  mentions: EntityMentionDto[];
}

export interface EntityQuestionDto {
  id: string;
  kind: StoredQuestion["kind"];
  surface: string;
  normalized: string;
  type: EntityType;
  typeConfidence: number;
  typeScores: Partial<Record<EntityType, number>>;
  targetEntityId: string | null;
  targetName: string | null;
  matchConfidence: number | null;
  confidence: number;
  userNote: string | null;
  userNoteUpdatedAt: string | null;
  occurrences: EntityQuestionOccurrenceDto[];
  createdAt: string;
  updatedAt: string;
}

export interface EntityAnalysisView {
  state: EntityRegistry["analysis"]["state"];
  pauseReason: EntityRegistry["analysis"]["pauseReason"];
  error: string | null;
  resumeAfter: string | null;
  active: boolean;
  cancelRequested: boolean;
  mode: EntityAnalysisRun["mode"] | null;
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

export interface EntitySnapshot {
  settings: EntityAiSettings;
  effectiveProvider: AiProvider;
  providerFallback: boolean;
  providerHasKey: boolean;
  analysisModel: string | null;
  analysisModelExplicit: boolean;
  analysis: EntityAnalysisView;
  entities: EntityViewDto[];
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

function error(statusCode: number, code: string, message: string): VaultError {
  return new VaultError(statusCode, code, message);
}

function nowIso(now = new Date()): string {
  return now.toISOString();
}

function remapEntityRefs(registry: EntityRegistry, fromId: string, toId: string): void {
  for (const question of registry.questions) {
    if (question.targetEntityId === fromId) question.targetEntityId = toId;
  }
  for (const separation of registry.separations) {
    if (separation.targetEntityId === fromId) separation.targetEntityId = toId;
  }
  for (const entry of registry.ignored) {
    if (entry.entityId === fromId) entry.entityId = toId;
  }
}

/** Materialisiert eine implizite explizite Entität (aus Markern) in der Registry. */
function materializeView(registry: EntityRegistry, view: EffectiveEntityView, now: string): StoredEntity {
  const existing = registry.entities.find((entity) => entity.id === view.id);
  if (existing) return existing;
  const entity: StoredEntity = {
    id: uuid(),
    type: view.type,
    name: view.name,
    aliases: view.aliases.map((label) => ({ label, origin: "explicit" as const, createdAt: now })),
    explicitLabels: [...view.explicitLabels],
    origin: "explicit",
    ai: false,
    manual: false,
    ignored: false,
    mentions: [],
    createdAt: now,
    updatedAt: now,
  };
  registry.entities.push(entity);
  remapEntityRefs(registry, view.id, entity.id);
  return entity;
}

function resolveEntityRecord(
  registry: EntityRegistry,
  views: EffectiveEntityView[],
  id: string,
  now: string
): StoredEntity {
  const stored = registry.entities.find((entity) => entity.id === id);
  if (stored) {
    // Explizite Marker, die diese Entität über Name/Alias bereits trägt, in
    // die Registry übernehmen – damit sie bei Umbenennen/Mergen nicht als
    // scheinbar neue explizite Entität zurückkehren.
    const view = views.find((item) => item.id === stored.id);
    if (view?.explicit) {
      for (const label of view.explicitLabels) {
        if (!stored.explicitLabels.some((existing) => normalizeEntityLabel(existing) === normalizeEntityLabel(label))) {
          stored.explicitLabels.push(label);
        }
      }
      if (stored.explicitLabels.length > 0) stored.origin = "explicit";
    }
    return stored;
  }
  const view = views.find((item) => item.id === id);
  if (view) return materializeView(registry, view, now);
  throw error(404, "ENTITY_NOT_FOUND", "Entität nicht gefunden.");
}

function entityLabels(entity: { name: string; aliases: Array<{ label: string }> | string[]; explicitLabels: string[] }): string[] {
  const aliases = entity.aliases.map((alias) => (typeof alias === "string" ? alias : alias.label));
  return [entity.name, ...aliases, ...entity.explicitLabels];
}

function findStoredByLabel(
  registry: EntityRegistry,
  type: EntityType,
  label: string
): StoredEntity | undefined {
  const normalized = normalizeEntityLabel(label);
  return registry.entities.find(
    (entity) =>
      !entity.ignored &&
      entity.type === type &&
      entityLabels(entity).some((candidate) => normalizeEntityLabel(candidate) === normalized)
  );
}

function findOrMaterializeByLabel(
  registry: EntityRegistry,
  views: EffectiveEntityView[],
  type: EntityType,
  label: string,
  now: string
): StoredEntity | undefined {
  const stored = findStoredByLabel(registry, type, label);
  if (stored) return stored;
  const normalized = normalizeEntityLabel(label);
  const view = views.find(
    (item) =>
      item.type === type &&
      entityLabels({ name: item.name, aliases: item.aliases, explicitLabels: item.explicitLabels }).some(
        (candidate) => normalizeEntityLabel(candidate) === normalized
      )
  );
  return view ? materializeView(registry, view, now) : undefined;
}

function assertLabelFree(
  registry: EntityRegistry,
  views: EffectiveEntityView[],
  type: EntityType,
  labels: string[],
  excludeIds: Set<string>,
  now: string
): void {
  // Registry-Entitäten und implizite explizite Entitäten berücksichtigen.
  const existing: Array<{ id: string; name: string; labels: string[] }> = [];
  for (const entity of registry.entities) {
    if (entity.ignored || entity.type !== type || excludeIds.has(entity.id)) continue;
    existing.push({ id: entity.id, name: entity.name, labels: entityLabels(entity) });
  }
  for (const view of views) {
    if (view.type !== type || excludeIds.has(view.id) || view.materialized) continue;
    const alreadyMaterialized = registry.entities.some(
      (entity) => entity.id === view.id || normalizeEntityLabel(entity.name) === normalizeEntityLabel(view.name)
    );
    if (alreadyMaterialized) continue;
    existing.push({ id: view.id, name: view.name, labels: entityLabels(view) });
  }
  const incoming = new Set(labels.map((label) => normalizeEntityLabel(label)));
  for (const other of existing) {
    for (const label of other.labels) {
      if (incoming.has(normalizeEntityLabel(label))) {
        throw error(
          409,
          "ENTITY_CONFLICT",
          `Die Bezeichnung „${label}“ gehört bereits zur Entität „${other.name}“. Bitte zusammenführen oder eine andere Bezeichnung wählen.`
        );
      }
    }
  }
  void now;
}

function aliasList(entity: StoredEntity): string[] {
  return [...new Set([entity.name, ...entity.aliases.map((alias) => alias.label), ...entity.explicitLabels].map((label) => normalizeEntityLabel(label)))];
}

function hasExplicitOrigin(entity: StoredEntity): boolean {
  return entity.origin === "explicit" || entity.explicitLabels.length > 0;
}

function attachOccurrencesToEntity(
  entity: StoredEntity,
  question: StoredQuestion,
  options: { explicitSurface: boolean; now: string }
): void {
  const { explicitSurface, now } = options;
  if (explicitSurface) {
    if (!entity.explicitLabels.some((label) => normalizeEntityLabel(label) === normalizeEntityLabel(question.surface))) {
      entity.explicitLabels.push(question.surface);
    }
    if (!entity.aliases.some((alias) => normalizeEntityLabel(alias.label) === normalizeEntityLabel(question.surface))) {
      entity.aliases.push({ label: question.surface, origin: "explicit", createdAt: now });
    }
    entity.origin = "explicit";
    entity.manual = true;
    entity.updatedAt = now;
    return;
  }
  for (const occurrence of question.occurrences) {
    const existing = entity.mentions.find(
      (mention) =>
        mention.rawPath === occurrence.rawPath &&
        normalizeEntityLabel(mention.surface) === normalizeEntityLabel(occurrence.surface)
    );
    if (existing) {
      existing.confidence = Math.max(existing.confidence, occurrence.confidence);
      if (!existing.quote && occurrence.quote) existing.quote = occurrence.quote;
      continue;
    }
    const mention: StoredMention = {
      id: uuid(),
      rawPath: occurrence.rawPath,
      surface: occurrence.surface,
      quote: occurrence.quote ?? null,
      confidence: occurrence.confidence,
      provider: occurrence.provider,
      model: occurrence.model,
      analyzedAt: occurrence.analyzedAt,
      sourceKind: occurrence.sourceKind ?? null,
    };
    entity.mentions.push(mention);
  }
  entity.ai = true;
  entity.updatedAt = now;
  addAlias(entity, question.surface, "ai", now);
}

function addAlias(entity: StoredEntity, label: string, origin: StoredEntity["aliases"][number]["origin"], now: string): void {
  const normalized = normalizeEntityLabel(label);
  if (!normalized) return;
  if (normalizeEntityLabel(entity.name) === normalized) return;
  if (entity.aliases.some((alias) => normalizeEntityLabel(alias.label) === normalized)) return;
  entity.aliases.push({ label, origin, createdAt: now });
}

function mergeEntityInto(
  target: StoredEntity,
  source: StoredEntity,
  now: string
): void {
  addAlias(target, source.name, "merge", now);
  for (const alias of source.aliases) addAlias(target, alias.label, alias.origin, now);
  for (const label of source.explicitLabels) {
    if (!target.explicitLabels.some((existing) => normalizeEntityLabel(existing) === normalizeEntityLabel(label))) {
      target.explicitLabels.push(label);
    }
  }
  for (const mention of source.mentions) {
    if (
      !target.mentions.some(
        (existing) =>
          existing.rawPath === mention.rawPath &&
          normalizeEntityLabel(existing.surface) === normalizeEntityLabel(mention.surface)
      )
    ) {
      // Belegzitat (und alle übrigen Felder) beim Zusammenführen mitnehmen.
      target.mentions.push({ ...mention, quote: mention.quote ?? null });
    }
  }
  target.ai = target.ai || source.ai || source.origin === "ai";
  target.manual = true;
  target.origin =
    target.explicitLabels.length > 0 || source.explicitLabels.length > 0
      ? "explicit"
      : target.origin === "manual" || source.origin === "manual"
        ? "manual"
        : "ai";
  target.updatedAt = now;
}

function closeQuestionsForLabels(registry: EntityRegistry, labels: string[], resolution: StoredQuestion["resolution"], now: string): void {
  const set = new Set(labels.map((label) => normalizeEntityLabel(label)));
  for (const question of registry.questions) {
    if (question.status === "open" && set.has(question.normalized)) {
      question.status = "obsolete";
      question.resolution = resolution;
      question.resolvedAt = now;
      question.updatedAt = now;
    }
  }
}

async function autoCompile(userId: string): Promise<void> {
  try {
    await compileVaultWiki(userId);
  } catch {
    try {
      await commitVaultChanges(userId, "Entitäts-Registry aktualisiert (Wiki-Kompilierung wird nachgeholt)");
    } catch {
      // Registry ist atomar gespeichert; der nächste Lauf holt den Rest nach.
    }
  }
}

/** Quellinformationen, die der Snapshot für Belegzitate und Veraltet-Hinweise braucht. */
interface SnapshotSourceInfo {
  title: string;
  date: string | null;
  kind: string;
  body: string;
  sha256: string;
  /** SHA-256 zum Analysezeitpunkt (aus der Registry), null wenn nie analysiert. */
  analyzedSha256: string | null;
}

/**
 * Löst das Belegzitat für eine Erwähnung/Frage auf: gespeichertes Zitat
 * bevorzugen, sonst aus dem aktuellen Quelltext nachtragen (Bestandsdaten);
 * `quoteStale` vergleicht die SHA-256 der analysierten mit der aktuellen Quelle.
 */
function evidenceFor(
  sourceInfo: Map<string, SnapshotSourceInfo>,
  rawPath: string,
  surface: string,
  storedQuote: string | null | undefined
): { quote: string | null; quoteStale: boolean } {
  const source = sourceInfo.get(rawPath);
  return resolveEvidenceQuote({
    body: source?.body ?? null,
    surface,
    storedQuote: storedQuote ?? null,
    analyzedSha256: source?.analyzedSha256 ?? null,
    currentSha256: source?.sha256 ?? null,
  });
}

function toQuestionDto(
  question: StoredQuestion,
  eligiblePaths: Set<string>,
  sourceInfo: Map<string, SnapshotSourceInfo>
): EntityQuestionDto | null {
  const occurrences = question.occurrences
    .filter((occurrence) => eligiblePaths.has(occurrence.rawPath))
    .map((occurrence) => {
      const source = sourceInfo.get(occurrence.rawPath);
      const evidence = evidenceFor(
        sourceInfo,
        occurrence.rawPath,
        occurrence.surface,
        occurrence.quote
      );
      return {
        rawPath: occurrence.rawPath,
        sourceTitle: source?.title ?? null,
        sourceDate: source?.date ?? null,
        surface: occurrence.surface,
        quote: evidence.quote,
        quoteStale: evidence.quoteStale,
        confidence: occurrence.confidence,
        provider: occurrence.provider,
        model: occurrence.model,
        analyzedAt: occurrence.analyzedAt,
        sourceKind: occurrence.sourceKind ?? source?.kind ?? null,
        matchConfidence: occurrence.matchConfidence ?? null,
        typeConfidence: occurrence.typeConfidence ?? null,
      };
    })
    .sort((a, b) => b.confidence - a.confidence || a.rawPath.localeCompare(b.rawPath));
  if (occurrences.length === 0) return null;
  return {
    id: question.id,
    kind: question.kind,
    surface: question.surface,
    normalized: question.normalized,
    type: question.type,
    typeConfidence: question.typeConfidence,
    typeScores: question.typeScores,
    targetEntityId: question.targetEntityId ?? null,
    targetName: question.targetName ?? null,
    matchConfidence: question.matchConfidence ?? null,
    confidence:
      question.kind === "merge"
        ? question.matchConfidence ?? question.typeConfidence
        : question.typeConfidence,
    userNote: typeof question.userNote === "string" && question.userNote.trim() ? question.userNote.trim() : null,
    userNoteUpdatedAt: question.userNoteUpdatedAt ?? null,
    occurrences,
    createdAt: question.createdAt,
    updatedAt: question.updatedAt,
  };
}

export async function getEntitySnapshot(userId: string): Promise<EntitySnapshot> {
  const settings = getEntityAiSettings(userId);
  const effectivelyEnabled = isEntityAiEffectivelyEnabled(userId);
  const effective = effectiveAnalysisProvider(settings);
  const provider = effective.provider;
  const model = resolveModelForRequest(userId, provider, "entity_extraction", false);
  const prefs = getModelPreferencesForProvider(userId, provider);
  const flags = getAiKeyFlags(userId);
  const registry = readEntityRegistry(userId);
  const ignoredLabels = entityIgnoredLabels(registry);
  const sources = listEntityAnalysisSources(userId);
  const eligiblePaths = new Set(sources.map((source) => source.path));
  const sourceInfo = new Map<string, SnapshotSourceInfo>(
    sources.map((source) => [
      source.path,
      {
        title: source.title,
        date: source.date,
        kind: source.kind,
        body: source.body,
        sha256: source.sha256,
        analyzedSha256: registry.sources[source.path]?.sha256 ?? null,
      },
    ])
  );
  let analyzed = 0;
  let pending = 0;
  let failed = 0;
  for (const source of sources) {
    const state = registry.sources[source.path];
    if (!state || state.sha256 !== source.sha256) pending += 1;
    else if (state.status === "failed") failed += 1;
    else analyzed += 1;
  }
  // Gespeicherte Belegzitate je Erwähnung nachschlagen: die Compiler-Sicht
  // führt sie nicht mit, Bestandsdaten werden aus dem aktuellen Text ergänzt.
  const storedMentionQuotes = new Map<string, string | null>();
  for (const stored of registry.entities) {
    for (const mention of stored.mentions) storedMentionQuotes.set(mention.id, mention.quote ?? null);
  }
  const toMentionDto = (mention: EffectiveEntityMention): EntityMentionDto => {
    const storedQuote = storedMentionQuotes.has(mention.id)
      ? storedMentionQuotes.get(mention.id) ?? null
      : mention.quote ?? null;
    const evidence = evidenceFor(sourceInfo, mention.rawPath, mention.surface, storedQuote);
    return { ...mention, quote: evidence.quote, quoteStale: evidence.quoteStale };
  };
  const entities: EntityViewDto[] = listEffectiveEntityViews(userId).map((view) => ({
    ...view,
    mentions: view.mentions.map(toMentionDto),
    sources: view.sources.map((source) => ({
      ...source,
      mentions: source.mentions.map(toMentionDto),
    })),
  }));
  const visibleIds = new Set(entities.map((entity) => entity.id));
  const questions = (effectivelyEnabled ? registry.questions : [])
    .filter(
      (question) =>
        question.status === "open" &&
        !ignoredLabels.has(question.normalized) &&
        (!question.targetEntityId || visibleIds.has(question.targetEntityId))
    )
    .map((question) => toQuestionDto(question, eligiblePaths, sourceInfo))
    .filter((question): question is EntityQuestionDto => Boolean(question))
    .sort(
      (a, b) =>
        b.confidence - a.confidence ||
        a.surface.localeCompare(b.surface, "de") ||
        a.id.localeCompare(b.id)
    );
  const run = registry.analysis.run;
  const analysis: EntityAnalysisView = {
    state: registry.analysis.state,
    pauseReason: registry.analysis.pauseReason,
    error: registry.analysis.error,
    resumeAfter: registry.analysis.resumeAfter,
    active: isEntityAnalysisLoopActive(userId),
    cancelRequested: run?.cancelRequested ?? false,
    mode: run?.mode ?? registry.analysis.lastRunMode,
    currentPath: run?.currentPath ?? null,
    queueRemaining: run?.queue.length ?? 0,
    total: run?.total ?? 0,
    processed: run?.processed ?? 0,
    failed: run?.failed ?? 0,
    startedAt: run?.startedAt ?? null,
    provider: run?.provider ?? provider,
    model: run?.model ?? model,
    lastCompletedAt: registry.analysis.lastCompletedAt,
    lastError: registry.analysis.lastError,
  };
  let pendingLegacy = 0;
  let recordingsRemaining = 0;
  try {
    const migration = await getVaultMigrationStatus(userId);
    pendingLegacy = migration.totals.remaining;
    recordingsRemaining = migration.recordings.remaining;
  } catch {
    pendingLegacy = 0;
    recordingsRemaining = 0;
  }
  const migrationPending = pendingLegacy + recordingsRemaining;
  return {
    settings,
    effectiveProvider: provider,
    providerFallback: effective.fellBack,
    providerHasKey: flags[provider],
    analysisModel: model,
    analysisModelExplicit: prefs.model !== null,
    analysis,
    entities,
    questions,
    ignored: [...registry.ignored].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    summary: {
      sourcesTotal: sources.length,
      analyzed,
      pending,
      failed,
      entities: entities.length,
      explicitEntities: entities.filter((entity) => entity.explicit).length,
      aiEntities: entities.filter((entity) => entity.ai).length,
      manualEntities: entities.filter((entity) => entity.manual).length,
      openQuestions: questions.length,
      mergeQuestions: questions.filter((question) => question.kind === "merge").length,
      typeQuestions: questions.filter((question) => question.kind === "type").length,
      vagueCandidates: questions.filter((question) => question.kind === "vague").length,
      ignored: registry.ignored.length,
    },
    migration: {
      pendingLegacy,
      recordingsRemaining,
      hint:
        migrationPending > 0
          ? `Es gibt noch ${migrationPending} nicht in den Vault übernommene Alt-Daten. Die Entitäts-KI berücksichtigt unmigrierte Datenbankquellen direkt; die Migration im Migrationszentrum archiviert sie zusätzlich als Vault-Quellen.`
          : null,
    },
  };
}

export interface EntitySettingsPatch {
  enabled?: boolean;
  analysisProvider?: AiProvider;
  autoThreshold?: number;
  questionThreshold?: number;
  externalProviders?: AiProvider[];
}

function validateExternalProviders(list: AiProvider[]): AiProvider[] {
  const result: AiProvider[] = [];
  for (const provider of list) {
    if (provider !== "gemini" && provider !== "deepseek") {
      throw error(400, "ENTITY_SETTINGS_INVALID", "Nur Gemini und DeepSeek können als externe Analyse-Anbieter freigeschaltet werden.");
    }
    if (!result.includes(provider)) result.push(provider);
  }
  return result;
}

export async function updateEntitySettings(
  userId: string,
  patch: EntitySettingsPatch
): Promise<EntitySnapshot> {
  let wake = false;
  let compile = false;
  await withEntityRegistryLock(userId, () => {
    const now = new Date();
    const nowString = nowIso(now);
    const current = getEntityAiSettings(userId);
    const enabled = patch.enabled ?? current.enabled;
    const autoMaintainWiki = isWikiAutoMaintainEnabled(userId);
    const effectiveBefore = current.enabled || autoMaintainWiki;
    const effectiveAfter = enabled || autoMaintainWiki;
    const externalProviders =
      patch.externalProviders !== undefined
        ? validateExternalProviders(patch.externalProviders)
        : current.externalProviders;
    let analysisProvider = patch.analysisProvider ?? current.analysisProvider;
    let fallback = false;
    // Wird der bisher gewählte externe Anbieter im selben Schritt gesperrt,
    // fällt die Auswahl sichtbar auf GWDG zurück (kein Fehler, kein stiller
    // Wechsel ohne Pause).
    if (
      current.analysisProvider !== "gwdg" &&
      !externalProviders.includes(current.analysisProvider) &&
      (patch.analysisProvider === undefined || patch.analysisProvider === current.analysisProvider)
    ) {
      analysisProvider = "gwdg";
      fallback = true;
    }
    if (analysisProvider !== "gwdg" && !externalProviders.includes(analysisProvider)) {
      throw error(
        400,
        "ENTITY_PROVIDER_LOCKED",
        `${AI_PROVIDER_LABELS[analysisProvider]} ist für die KI-Erkennung nicht freigeschaltet. Bitte den Anbieter zuerst ausdrücklich freischalten.`
      );
    }
    const autoThreshold = patch.autoThreshold ?? current.autoThreshold;
    const questionThreshold = patch.questionThreshold ?? current.questionThreshold;
    if (
      !Number.isInteger(autoThreshold) ||
      !Number.isInteger(questionThreshold) ||
      autoThreshold < 1 ||
      autoThreshold > 100 ||
      questionThreshold < 1 ||
      questionThreshold > 100
    ) {
      throw error(400, "ENTITY_THRESHOLD_INVALID", "Schwellen müssen ganze Prozentwerte zwischen 1 und 100 sein.");
    }
    if (autoThreshold <= questionThreshold) {
      throw error(
        400,
        "ENTITY_THRESHOLD_INVALID",
        "Die Automatik-Schwelle muss größer als die Rückfrage-Schwelle sein."
      );
    }
    const enabling = !current.enabled && enabled;
    if (enabling) {
      const flags = getAiKeyFlags(userId);
      if (!flags[analysisProvider]) {
        throw new AiFailure({
          code: "AI_KEY_MISSING",
          httpStatus: 400,
          provider: analysisProvider,
          message: `Kein API-Schlüssel für ${AI_PROVIDER_LABELS[analysisProvider]} hinterlegt. Bitte zuerst in den KI-Einstellungen hinzufügen.`,
        });
      }
    }
    const next: EntityAiSettings = {
      enabled,
      analysisProvider,
      autoThreshold,
      questionThreshold,
      externalProviders,
      updatedAt: nowString,
    };
    saveEntityAiSettings(userId, next);

    const registry = readEntityRegistry(userId);
    const analysis = registry.analysis;
    let registryChanged = false;
    if (!effectiveAfter) {
      if (analysis.run || analysis.state === "running" || analysis.state === "paused") {
        if (analysis.state !== "paused" || analysis.pauseReason !== "cancelled" || !analysis.run) {
          analysis.state = "paused";
          analysis.pauseReason = "cancelled";
          analysis.error = "KI-Entitätserkennung ausgeschaltet – Analyse angehalten.";
          analysis.resumeAfter = null;
          analysis.pauseProvider = null;
          analysis.pauseModel = null;
          analysis.lastError = analysis.error;
          if (analysis.run) analysis.run.cancelRequested = true;
          registryChanged = true;
        }
      }
    } else if (fallback && effectiveBefore && (analysis.state === "running" || analysis.state === "paused")) {
      analysis.state = "paused";
      analysis.pauseReason = "provider";
      analysis.error =
        "Der gewählte Analyse-Anbieter ist nicht mehr freigeschaltet. Die Auswahl wurde auf GWDG zurückgesetzt; die Analyse pausiert.";
      analysis.resumeAfter = null;
      analysis.pauseProvider = "gwdg";
      analysis.pauseModel = null;
      analysis.lastError = analysis.error;
      if (analysis.run) analysis.run.cancelRequested = true;
      registryChanged = true;
    } else if (enabling) {
      analysis.state = "running";
      analysis.pauseReason = null;
      analysis.error = null;
      analysis.resumeAfter = null;
      analysis.pauseProvider = null;
      analysis.pauseModel = null;
      if (analysis.run) analysis.run.cancelRequested = false;
      registryChanged = true;
    }
    if (registryChanged) writeEntityRegistry(userId, registry, now);
    wake = effectiveAfter;
    compile = true;
  });
  if (compile) await autoCompile(userId);
  if (wake) void wakeEntityAnalysis(userId);
  return getEntitySnapshot(userId);
}

export async function createManualEntity(
  userId: string,
  input: { name: string; type: EntityType; aliases?: string[] }
): Promise<EntitySnapshot> {
  const name = cleanEntityLabel(input.name);
  if (!name) throw error(400, "ENTITY_NAME_INVALID", "Der Name muss 2 bis 60 Zeichen lang sein.");
  if (!ENTITY_TYPES.includes(input.type)) throw error(400, "ENTITY_TYPE_INVALID", "Unbekannter Entitätstyp.");
  const aliases: string[] = [];
  for (const raw of input.aliases ?? []) {
    const label = cleanEntityLabel(raw);
    if (!label) throw error(400, "ENTITY_ALIAS_INVALID", "Aliase müssen 2 bis 60 Zeichen lang sein.");
    if (normalizeEntityLabel(label) === normalizeEntityLabel(name)) continue;
    if (!aliases.some((existing) => normalizeEntityLabel(existing) === normalizeEntityLabel(label))) aliases.push(label);
  }
  if (aliases.length > 30) throw error(400, "ENTITY_ALIAS_INVALID", "Höchstens 30 Aliase pro Entität.");
  await withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const views = listEffectiveEntityViews(userId);
    assertLabelFree(registry, views, input.type, [name, ...aliases], new Set(), now);
    const entity: StoredEntity = {
      id: uuid(),
      type: input.type,
      name,
      aliases: aliases.map((label) => ({ label, origin: "manual" as const, createdAt: now })),
      explicitLabels: [],
      origin: "manual",
      ai: false,
      manual: true,
      ignored: false,
      mentions: [],
      createdAt: now,
      updatedAt: now,
    };
    registry.entities.push(entity);
    writeEntityRegistry(userId, registry);
  });
  await autoCompile(userId);
  return getEntitySnapshot(userId);
}

export async function renameEntity(userId: string, id: string, rawName: string): Promise<EntitySnapshot> {
  const name = cleanEntityLabel(rawName);
  if (!name) throw error(400, "ENTITY_NAME_INVALID", "Der Name muss 2 bis 60 Zeichen lang sein.");
  await withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const views = listEffectiveEntityViews(userId);
    const entity = resolveEntityRecord(registry, views, id, now);
    const oldName = entity.name;
    if (normalizeEntityLabel(oldName) === normalizeEntityLabel(name)) return;
    const labels = [name, ...entity.aliases.map((alias) => alias.label), ...entity.explicitLabels];
    assertLabelFree(registry, views, entity.type, labels, new Set([entity.id]), now);
    entity.name = name;
    addAlias(entity, oldName, "rename", now);
    // Falls der neue Name zuvor ein Alias war, diesen Alias entfernen.
    entity.aliases = entity.aliases.filter(
      (alias) => normalizeEntityLabel(alias.label) !== normalizeEntityLabel(name)
    );
    entity.manual = true;
    entity.updatedAt = now;
    writeEntityRegistry(userId, registry);
  });
  await autoCompile(userId);
  return getEntitySnapshot(userId);
}

export async function changeEntityType(userId: string, id: string, type: EntityType): Promise<EntitySnapshot> {
  if (!ENTITY_TYPES.includes(type)) throw error(400, "ENTITY_TYPE_INVALID", "Unbekannter Entitätstyp.");
  await withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const views = listEffectiveEntityViews(userId);
    const entity = resolveEntityRecord(registry, views, id, now);
    if (entity.type === type) return;
    if (hasExplicitOrigin(entity)) {
      throw error(
        400,
        "ENTITY_TYPE_FIXED",
        "Der Typ explizit markierter Entitäten ist durch den Marker vorgegeben und kann nicht geändert werden."
      );
    }
    assertLabelFree(registry, views, type, entityLabels(entity), new Set([entity.id]), now);
    entity.type = type;
    entity.manual = true;
    entity.updatedAt = now;
    writeEntityRegistry(userId, registry);
  });
  await autoCompile(userId);
  return getEntitySnapshot(userId);
}

export async function mergeEntities(
  userId: string,
  canonicalId: string,
  sourceIds: string[],
  rawName?: string
): Promise<EntitySnapshot> {
  if (!Array.isArray(sourceIds) || sourceIds.length === 0) {
    throw error(400, "ENTITY_MERGE_INVALID", "Bitte mindestens eine Entität zum Zusammenführen angeben.");
  }
  const uniqueSourceIds = [...new Set(sourceIds)].filter((sourceId) => sourceId !== canonicalId);
  if (uniqueSourceIds.length === 0) {
    throw error(400, "ENTITY_MERGE_INVALID", "Bitte eine andere Entität zum Zusammenführen angeben.");
  }
  const requestedName = rawName === undefined ? undefined : cleanEntityLabel(rawName);
  if (rawName !== undefined && !requestedName) {
    throw error(400, "ENTITY_NAME_INVALID", "Der kanonische Name muss 2 bis 60 Zeichen lang sein.");
  }
  await withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const views = listEffectiveEntityViews(userId);
    const canonical = resolveEntityRecord(registry, views, canonicalId, now);
    const sources = uniqueSourceIds.map((sourceId) => resolveEntityRecord(registry, views, sourceId, now));
    if (sources.some((source) => source.id === canonical.id)) {
      throw error(400, "ENTITY_MERGE_INVALID", "Eine Entität kann nicht mit sich selbst zusammengeführt werden.");
    }
    if (sources.some((source) => source.type !== canonical.type)) {
      throw error(
        400,
        "ENTITY_TYPE_MISMATCH",
        "Nur Entitäten desselben Typs können zusammengeführt werden. Der Typ kann vorher geändert werden."
      );
    }
    if (sources.some((source) => source.ignored)) {
      throw error(409, "ENTITY_IGNORED", "Ignorierte Entitäten können nicht zusammengeführt werden. Bitte zuerst die Ignorierliste aufheben.");
    }
    const mergedIds = new Set([canonical.id, ...sources.map((source) => source.id)]);
    const mergedLabels = [canonical.name, ...sources.flatMap((source) => entityLabels(source))];
    if (requestedName) mergedLabels.push(requestedName);
    assertLabelFree(registry, views, canonical.type, mergedLabels, mergedIds, now);
    const previousName = canonical.name;
    for (const source of sources) {
      mergeEntityInto(canonical, source, now);
    }
    if (requestedName && normalizeEntityLabel(requestedName) !== normalizeEntityLabel(canonical.name)) {
      canonical.name = requestedName;
      addAlias(canonical, previousName, "rename", now);
      canonical.aliases = canonical.aliases.filter(
        (alias) => normalizeEntityLabel(alias.label) !== normalizeEntityLabel(requestedName)
      );
    }
    canonical.manual = true;
    canonical.updatedAt = now;
    const removedIds = new Set(sources.map((source) => source.id));
    registry.entities = registry.entities.filter((entity) => !removedIds.has(entity.id));
    for (const removedId of removedIds) remapEntityRefs(registry, removedId, canonical.id);
    const canonicalLabels = new Set(entityLabels(canonical).map((label) => normalizeEntityLabel(label)));
    for (const question of registry.questions) {
      if (question.status !== "open") continue;
      if (question.targetEntityId && mergedIds.has(question.targetEntityId)) {
        question.targetEntityId = canonical.id;
        question.targetName = canonical.name;
        question.updatedAt = now;
      }
      if (question.targetEntityId === canonical.id && canonicalLabels.has(question.normalized)) {
        question.status = "obsolete";
        question.resolution = "merged";
        question.resolvedAt = now;
        question.updatedAt = now;
      }
    }
    registry.separations = registry.separations.filter((separation) => {
      const surfaceMerged = canonicalLabels.has(separation.surfaceNormalized);
      const targetMerged =
        (separation.targetEntityId !== undefined && separation.targetEntityId !== null && mergedIds.has(separation.targetEntityId)) ||
        (separation.targetNormalized !== undefined && separation.targetNormalized !== null && canonicalLabels.has(separation.targetNormalized));
      return !(surfaceMerged && targetMerged);
    });
    writeEntityRegistry(userId, registry);
  });
  await autoCompile(userId);
  return getEntitySnapshot(userId);
}

export async function splitEntity(
  userId: string,
  id: string,
  input: { label?: string; rawPath?: string }
): Promise<EntitySnapshot> {
  if (!input.label && !input.rawPath) {
    throw error(400, "ENTITY_SPLIT_INVALID", "Bitte einen Alias (label) oder eine Quelle (rawPath) zum Trennen angeben.");
  }
  await withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const views = listEffectiveEntityViews(userId);
    const canonical = resolveEntityRecord(registry, views, id, now);
    if (input.rawPath) {
      const movedMentions = canonical.mentions.filter((mention) => mention.rawPath === input.rawPath);
      if (movedMentions.length === 0) {
        throw error(404, "ENTITY_SPLIT_NOT_FOUND", "Für diese Quelle enthält die Entität keine KI-Erwähnungen.");
      }
      const surfaceCounts = new Map<string, number>();
      for (const mention of movedMentions) {
        surfaceCounts.set(mention.surface, (surfaceCounts.get(mention.surface) ?? 0) + 1);
      }
      const surfaces = [...surfaceCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "de"));
      const primary = surfaces[0][0];
      const existing = findStoredByLabel(registry, canonical.type, primary);
      if (existing && existing.id !== canonical.id) {
        throw error(409, "ENTITY_CONFLICT", `Die Bezeichnung „${primary}“ gehört bereits zu „${existing.name}“.`);
      }
      canonical.mentions = canonical.mentions.filter((mention) => mention.rawPath !== input.rawPath);
      canonical.ai = canonical.mentions.length > 0 || canonical.origin === "ai";
      canonical.updatedAt = now;
      const movingSurfaces = new Set(surfaces.map(([surface]) => normalizeEntityLabel(surface)));
      canonical.aliases = canonical.aliases.filter(
        (alias) =>
          !movingSurfaces.has(normalizeEntityLabel(alias.label)) ||
          canonical.mentions.some((mention) => normalizeEntityLabel(mention.surface) === normalizeEntityLabel(alias.label))
      );
      const newEntity: StoredEntity = {
        id: uuid(),
        type: canonical.type,
        name: primary,
        aliases: surfaces.slice(1).map(([surface]) => ({ label: surface, origin: "ai" as const, createdAt: now })),
        explicitLabels: [],
        origin: "ai",
        ai: true,
        manual: true,
        ignored: false,
        mentions: movedMentions.map((mention) => ({ ...mention })),
        createdAt: now,
        updatedAt: now,
      };
      registry.entities.push(newEntity);
      for (const surface of surfaces) {
        if (
          !registry.separations.some(
            (separation) =>
              separation.surfaceNormalized === normalizeEntityLabel(surface[0]) &&
              separation.targetEntityId === canonical.id
          )
        ) {
          registry.separations.push({
            id: uuid(),
            surfaceNormalized: normalizeEntityLabel(surface[0]),
            targetEntityId: canonical.id,
            targetNormalized: normalizeEntityLabel(canonical.name),
            createdAt: now,
          });
        }
      }
      closeQuestionsForLabels(registry, surfaces.map(([surface]) => surface), "separated", now);
      writeEntityRegistry(userId, registry);
      return;
    }

    const label = cleanEntityLabel(input.label);
    if (!label) throw error(400, "ENTITY_SPLIT_INVALID", "Der Alias muss 2 bis 60 Zeichen lang sein.");
    const normalized = normalizeEntityLabel(label);
    if (normalized === normalizeEntityLabel(canonical.name)) {
      throw error(400, "ENTITY_SPLIT_INVALID", "Der kanonische Name kann nicht abgetrennt werden; bitte zuerst umbenennen oder einen Alias wählen.");
    }
    const aliasRecord = canonical.aliases.find((alias) => normalizeEntityLabel(alias.label) === normalized);
    const explicitLabel = canonical.explicitLabels.find((candidate) => normalizeEntityLabel(candidate) === normalized);
    const movedMentions = canonical.mentions.filter((mention) => normalizeEntityLabel(mention.surface) === normalized);
    if (!aliasRecord && !explicitLabel && movedMentions.length === 0) {
      throw error(404, "ENTITY_SPLIT_NOT_FOUND", "Dieser Alias gehört nicht zur Entität.");
    }
    const existing = findStoredByLabel(registry, canonical.type, label);
    if (existing && existing.id !== canonical.id) {
      throw error(409, "ENTITY_CONFLICT", `Die Bezeichnung „${label}“ gehört bereits zu „${existing.name}“.`);
    }
    canonical.aliases = canonical.aliases.filter((alias) => normalizeEntityLabel(alias.label) !== normalized);
    canonical.explicitLabels = canonical.explicitLabels.filter(
      (candidate) => normalizeEntityLabel(candidate) !== normalized
    );
    canonical.mentions = canonical.mentions.filter(
      (mention) => normalizeEntityLabel(mention.surface) !== normalized
    );
    canonical.ai = canonical.mentions.length > 0 || canonical.origin === "ai";
    canonical.updatedAt = now;
    const isExplicit = Boolean(explicitLabel);
    const origin: StoredEntity["origin"] = isExplicit ? "explicit" : aliasRecord?.origin === "ai" || movedMentions.length > 0 ? "ai" : "manual";
    const newEntity: StoredEntity = {
      id: uuid(),
      type: canonical.type,
      name: label,
      aliases: [],
      explicitLabels: isExplicit ? [label] : [],
      origin,
      ai: movedMentions.length > 0 || origin === "ai",
      manual: true,
      ignored: false,
      mentions: movedMentions.map((mention) => ({ ...mention })),
      createdAt: now,
      updatedAt: now,
    };
    registry.entities.push(newEntity);
    if (!isExplicit) {
      const duplicate = registry.separations.some(
        (separation) =>
          separation.surfaceNormalized === normalized && separation.targetEntityId === canonical.id
      );
      if (!duplicate) {
        registry.separations.push({
          id: uuid(),
          surfaceNormalized: normalized,
          targetEntityId: canonical.id,
          targetNormalized: normalizeEntityLabel(canonical.name),
          createdAt: now,
        });
      }
    }
    for (const question of registry.questions) {
      if (question.status === "open" && question.normalized === normalized) {
        question.status = "obsolete";
        question.resolution = "separated";
        question.resolvedAt = now;
        question.updatedAt = now;
      }
    }
    writeEntityRegistry(userId, registry);
  });
  await autoCompile(userId);
  return getEntitySnapshot(userId);
}

export async function removeEntity(userId: string, id: string): Promise<EntitySnapshot> {
  await withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const views = listEffectiveEntityViews(userId);
    const entity = resolveEntityRecord(registry, views, id, now);
    if (hasExplicitOrigin(entity)) {
      throw error(
        409,
        "ENTITY_EXPLICIT_IMMUTABLE",
        "Explizit markierte Entitäten stammen aus unveränderlichen Raw-Quellen und können nicht entfernt werden. Nutze Ignorieren, um sie auszublenden."
      );
    }
    registry.entities = registry.entities.filter((candidate) => candidate.id !== entity.id);
    for (const question of registry.questions) {
      if (question.status === "open" && question.targetEntityId === entity.id) {
        question.status = "obsolete";
        question.resolution = "removed";
        question.resolvedAt = now;
        question.updatedAt = now;
      }
    }
    registry.separations = registry.separations.filter((separation) => separation.targetEntityId !== entity.id);
    registry.ignored = registry.ignored.filter((entry) => entry.entityId !== entity.id);
    writeEntityRegistry(userId, registry);
  });
  await autoCompile(userId);
  return getEntitySnapshot(userId);
}

export async function ignoreEntity(userId: string, id: string): Promise<EntitySnapshot> {
  await withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const views = listEffectiveEntityViews(userId);
    const view = views.find((candidate) => candidate.id === id);
    let stored = registry.entities.find((candidate) => candidate.id === id);
    if (!stored && !view) throw error(404, "ENTITY_NOT_FOUND", "Entität nicht gefunden.");
    if (!stored && view) stored = materializeView(registry, view, now);
    if (stored && view?.explicit) {
      for (const label of view.explicitLabels) {
        if (!stored.explicitLabels.some((existing) => normalizeEntityLabel(existing) === normalizeEntityLabel(label))) {
          stored.explicitLabels.push(label);
        }
      }
      if (stored.explicitLabels.length > 0) stored.origin = "explicit";
    }
    const name = stored!.name;
    const type = stored!.type;
    const normalized = normalizeEntityLabel(name);
    stored!.ignored = true;
    stored!.updatedAt = now;
    if (!registry.ignored.some((entry) => entry.normalized === normalized && entry.type === type)) {
      registry.ignored.push({
        id: uuid(),
        label: name,
        normalized,
        type,
        entityId: stored!.id,
        questionId: null,
        createdAt: now,
      });
    }
    writeEntityRegistry(userId, registry);
  });
  await autoCompile(userId);
  return getEntitySnapshot(userId);
}

export async function unignoreEntry(userId: string, ignoreId: string): Promise<EntitySnapshot> {
  await withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const entry = registry.ignored.find((candidate) => candidate.id === ignoreId);
    if (!entry) throw error(404, "ENTITY_IGNORE_NOT_FOUND", "Eintrag der Ignorierliste nicht gefunden.");
    registry.ignored = registry.ignored.filter((candidate) => candidate.id !== entry.id);
    if (entry.entityId) {
      const stored = registry.entities.find((entity) => entity.id === entry.entityId);
      if (stored) {
        stored.ignored = false;
        stored.updatedAt = now;
      }
    }
    if (entry.questionId) {
      const question = registry.questions.find((candidate) => candidate.id === entry.questionId);
      if (question && question.status === "ignored") {
        question.status = "open";
        question.resolution = null;
        question.resolvedAt = null;
        question.updatedAt = now;
      }
    }
    writeEntityRegistry(userId, registry);
  });
  await autoCompile(userId);
  return getEntitySnapshot(userId);
}

export type EntityQuestionAnswer =
  | { action: "merge"; targetEntityId?: string }
  | { action: "separate" | "accept" | "ignore" | "later" }
  | { action: "type"; type: EntityType };

export async function answerEntityQuestion(
  userId: string,
  questionId: string,
  answer: EntityQuestionAnswer
): Promise<EntitySnapshot> {
  if (answer.action === "type" && !ENTITY_TYPES.includes(answer.type)) {
    throw error(400, "ENTITY_TYPE_INVALID", "Unbekannter Entitätstyp.");
  }
  // `targetEntityId` ist ausschließlich bei Zusammenführungs-Fragen erlaubt.
  const rawTargetField = (answer as { targetEntityId?: unknown }).targetEntityId;
  if (answer.action !== "merge" && rawTargetField !== undefined) {
    throw error(400, "ENTITY_ANSWER_INVALID", "targetEntityId ist nur bei Zusammenführungs-Fragen erlaubt.");
  }
  const requestedTargetId =
    answer.action === "merge" && typeof answer.targetEntityId === "string" && answer.targetEntityId.trim()
      ? answer.targetEntityId.trim()
      : null;
  if (answer.action === "merge" && answer.targetEntityId !== undefined && !requestedTargetId) {
    throw error(400, "ENTITY_TARGET_INVALID", "Die gewählte Ziel-Entität ist ungültig.");
  }
  let needsCompile = false;
  await withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const question = registry.questions.find((candidate) => candidate.id === questionId);
    if (!question) throw error(404, "ENTITY_QUESTION_NOT_FOUND", "Frage nicht gefunden.");
    if (question.status !== "open") throw error(409, "ENTITY_QUESTION_RESOLVED", "Diese Frage ist bereits entschieden.");
    if (answer.action === "later") {
      question.updatedAt = now;
      return;
    }
    const views = listEffectiveEntityViews(userId);
    const explicitSurface = question.occurrences.some((occurrence) => occurrence.explicitSurface);
    const resolveTargetById = (targetId: string | null | undefined): StoredEntity | null => {
      if (!targetId) return null;
      const stored = registry.entities.find((entity) => entity.id === targetId);
      if (stored) return stored;
      const view = views.find((candidate) => candidate.id === targetId);
      return view ? materializeView(registry, view, now) : null;
    };
    const resolveTarget = (): StoredEntity | null => resolveTargetById(question.targetEntityId);

    const finish = (resolution: StoredQuestion["resolution"]): void => {
      question.status = "answered";
      question.resolution = resolution;
      question.resolvedAt = now;
      question.updatedAt = now;
    };

    if (answer.action === "merge") {
      if (question.kind !== "merge") {
        throw error(400, "ENTITY_ANSWER_INVALID", "Diese Frage ist keine Zusammenführungs-Frage.");
      }
      // Standardziel ist der Vorschlag der Frage; optional kann der Nutzer
      // eine andere bestehende Entität desselben Typs als Ziel wählen.
      const target = resolveTargetById(requestedTargetId ?? question.targetEntityId);
      if (!target) {
        throw error(
          409,
          "ENTITY_TARGET_MISSING",
          requestedTargetId
            ? "Die gewählte Ziel-Entität existiert nicht."
            : "Die Ziel-Entität existiert nicht mehr."
        );
      }
      if (target.ignored) {
        throw error(
          409,
          "ENTITY_TARGET_IGNORED",
          "Die Ziel-Entität ist ignoriert. Bitte zuerst das Ignorieren aufheben."
        );
      }
      if (target.type !== question.type) {
        throw error(
          409,
          "ENTITY_TARGET_MISMATCH",
          `Die Ziel-Entität hat einen anderen Typ (${ENTITY_TYPE_LABELS[target.type]} statt ${ENTITY_TYPE_LABELS[question.type]}). Nur Entitäten desselben Typs können zusammengeführt werden.`
        );
      }
      // Die tatsächlich verwendete Ziel-Entität an der Frage festhalten.
      question.targetEntityId = target.id;
      question.targetName = target.name;
      question.updatedAt = now;
      const surfaceNormalized = normalizeEntityLabel(question.surface);
      if (surfaceNormalized === normalizeEntityLabel(target.name)) {
        // Schon dieselbe Entität.
      } else {
        const own = findOrMaterializeByLabel(registry, views, target.type, question.surface, now);
        if (own && own.id !== target.id) {
          mergeEntityInto(target, own, now);
          registry.entities = registry.entities.filter((entity) => entity.id !== own.id);
          remapEntityRefs(registry, own.id, target.id);
        } else {
          addAlias(target, question.surface, explicitSurface ? "explicit" : "ai", now);
          if (explicitSurface) {
            if (!target.explicitLabels.some((label) => normalizeEntityLabel(label) === surfaceNormalized)) {
              target.explicitLabels.push(question.surface);
            }
            target.origin = "explicit";
          }
        }
      }
      if (explicitSurface) {
        if (!target.explicitLabels.some((label) => normalizeEntityLabel(label) === surfaceNormalized)) {
          target.explicitLabels.push(question.surface);
        }
        target.origin = "explicit";
        target.manual = true;
        target.updatedAt = now;
        // Explizite Marker werden vom Compiler extrahiert; keine KI-Erwähnung anlegen.
      } else {
        attachOccurrencesToEntity(target, question, { explicitSurface: false, now });
      }
      target.manual = true;
      target.updatedAt = now;
      registry.separations = registry.separations.filter((separation) => {
        if (separation.targetEntityId === target.id && separation.surfaceNormalized === surfaceNormalized) return false;
        return true;
      });
      for (const candidate of registry.questions) {
        if (candidate.id !== question.id && candidate.status === "open" && candidate.normalized === surfaceNormalized) {
          candidate.status = "obsolete";
          candidate.resolution = "merged";
          candidate.resolvedAt = now;
          candidate.updatedAt = now;
        }
      }
      finish("merged");
    } else if (answer.action === "separate") {
      if (question.kind !== "merge") {
        throw error(400, "ENTITY_ANSWER_INVALID", "Diese Frage ist keine Zusammenführungs-Frage.");
      }
      const target = resolveTarget();
      const surfaceNormalized = normalizeEntityLabel(question.surface);
      if (target) {
        registry.separations.push({
          id: uuid(),
          surfaceNormalized,
          targetEntityId: target.id,
          targetNormalized: normalizeEntityLabel(target.name),
          createdAt: now,
        });
      }
      let own = findStoredByLabel(registry, question.type, question.surface);
      if (own && target && own.id === target.id) own = undefined;
      if (!own) {
        own = {
          id: uuid(),
          type: question.type,
          name: question.surface,
          aliases: [],
          explicitLabels: explicitSurface ? [question.surface] : [],
          origin: explicitSurface ? "explicit" : "ai",
          ai: !explicitSurface,
          manual: true,
          ignored: false,
          mentions: [],
          createdAt: now,
          updatedAt: now,
        };
        if (!explicitSurface) attachOccurrencesToEntity(own, question, { explicitSurface: false, now });
        registry.entities.push(own);
      } else if (!explicitSurface && (!target || own.id !== target.id)) {
        attachOccurrencesToEntity(own, question, { explicitSurface: false, now });
      }
      if (explicitSurface && own) {
        own.origin = "explicit";
        if (!own.explicitLabels.some((label) => normalizeEntityLabel(label) === surfaceNormalized)) {
          own.explicitLabels.push(question.surface);
        }
      }
      if (own) {
        own.manual = true;
        own.updatedAt = now;
      }
      for (const candidate of registry.questions) {
        if (candidate.id !== question.id && candidate.status === "open" && candidate.normalized === surfaceNormalized) {
          candidate.status = "obsolete";
          candidate.resolution = "separated";
          candidate.resolvedAt = now;
          candidate.updatedAt = now;
        }
      }
      finish("separated");
    } else if (answer.action === "accept" || answer.action === "type") {
      if (question.kind === "merge") {
        throw error(400, "ENTITY_ANSWER_INVALID", "Bei einer Zusammenführungs-Frage bitte zusammenführen, getrennt lassen oder später entscheiden.");
      }
      const chosenType = answer.action === "type" ? answer.type : question.type;
      const surfaceNormalized = normalizeEntityLabel(question.surface);
      let entity = findStoredByLabel(registry, chosenType, question.surface);
      if (!entity) {
        entity = {
          id: uuid(),
          type: chosenType,
          name: question.surface,
          aliases: [],
          explicitLabels: [],
          origin: "ai",
          ai: true,
          manual: true,
          ignored: false,
          mentions: [],
          createdAt: now,
          updatedAt: now,
        };
      }
      if (question.occurrences.some((occurrence) => occurrence.explicitSurface)) {
        entity.origin = "explicit";
        if (!entity.explicitLabels.some((label) => normalizeEntityLabel(label) === surfaceNormalized)) {
          entity.explicitLabels.push(question.surface);
        }
      } else {
        attachOccurrencesToEntity(entity, question, { explicitSurface: false, now });
      }
      if (!registry.entities.some((candidate) => candidate.id === entity.id)) {
        registry.entities.push(entity);
      }
      entity.manual = true;
      entity.updatedAt = now;
      for (const candidate of registry.questions) {
        if (candidate.id !== question.id && candidate.status === "open" && candidate.normalized === surfaceNormalized) {
          candidate.status = "obsolete";
          candidate.resolution = "typed";
          candidate.resolvedAt = now;
          candidate.updatedAt = now;
        }
      }
      finish("typed");
    } else if (answer.action === "ignore") {
      const normalized = normalizeEntityLabel(question.surface);
      const matchingName = registry.entities.find(
        (entity) => !entity.ignored && normalizeEntityLabel(entity.name) === normalized
      );
      if (matchingName) {
        matchingName.ignored = true;
        matchingName.updatedAt = now;
      }
      if (!registry.ignored.some((entry) => entry.normalized === normalized)) {
        registry.ignored.push({
          id: uuid(),
          label: question.surface,
          normalized,
          type: question.type,
          entityId: matchingName?.id ?? null,
          questionId: question.id,
          createdAt: now,
        });
      }
      finish("ignored");
    } else {
      throw error(400, "ENTITY_ANSWER_INVALID", "Unbekannte Antwort.");
    }
    needsCompile = true;
    writeEntityRegistry(userId, registry);
  });
  if (needsCompile) await autoCompile(userId);
  return getEntitySnapshot(userId);
}

/**
 * Speichert einen Freitext-Hinweis („Was ist das?“) an einer offenen Frage.
 * Der Hinweis gilt für alle offenen Fragen derselben Oberfläche, wird der KI
 * bei künftigen Analysen mitgegeben und löst – sofern die Erkennung aktiv ist –
 * eine gezielte erneute Prüfung der betroffenen Quellen aus. Ein aktiver Lauf
 * wird dafür um die Quellen ergänzt; eine Pause bleibt respektiert.
 */
export async function saveEntityQuestionNote(
  userId: string,
  questionId: string,
  rawNote: string
): Promise<EntitySnapshot> {
  const note = rawNote.trim();
  if (note.length > 1000) {
    throw error(400, "ENTITY_NOTE_TOO_LONG", "Der Hinweis darf höchstens 1000 Zeichen lang sein.");
  }
  let wake = false;
  await withEntityRegistryLock(userId, () => {
    const nowDate = new Date();
    const now = nowIso(nowDate);
    const registry = readEntityRegistry(userId);
    const question = registry.questions.find((candidate) => candidate.id === questionId);
    if (!question) throw error(404, "ENTITY_QUESTION_NOT_FOUND", "Frage nicht gefunden.");
    if (question.status !== "open") {
      throw error(409, "ENTITY_QUESTION_RESOLVED", "Diese Frage ist bereits entschieden.");
    }
    const related = registry.questions.filter(
      (candidate) => candidate.status === "open" && candidate.normalized === question.normalized
    );
    for (const entry of related) {
      entry.userNote = note || null;
      entry.userNoteUpdatedAt = note ? now : null;
      entry.updatedAt = now;
    }

    const settings = getEntityAiSettings(userId);
    if (note && isEntityAiEffectivelyEnabled(userId)) {
      const sources = listEntityAnalysisSources(userId);
      const eligiblePaths = new Set(sources.map((source) => source.path));
      const paths = [...new Set(related.flatMap((entry) => entry.occurrences.map((occurrence) => occurrence.rawPath)))]
        .filter((path) => eligiblePaths.has(path));
      if (paths.length > 0) {
        const analysis = registry.analysis;
        const appendForRun = (run: NonNullable<typeof analysis.run>): number => {
          let appended = 0;
          for (const path of paths) {
            const occurrences = run.queue.filter((queued) => queued === path).length;
            if (path === run.currentPath) {
              // Aktuelle Quelle läuft ggf. noch mit dem alten Prompt: nach dem
              // Abschluss genau einmal erneut mit dem Hinweis prüfen.
              if (occurrences <= 1) {
                run.queue.push(path);
                run.total += 1;
                appended += 1;
              }
            } else if (occurrences === 0) {
              run.queue.push(path);
              run.total += 1;
              appended += 1;
            }
          }
          return appended;
        };

        if (analysis.run) {
          appendForRun(analysis.run);
          if (analysis.state === "running") {
            wake = true;
          }
        } else {
          const effective = effectiveAnalysisProvider(settings);
          const provider = effective.provider;
          const model = resolveModelForRequest(userId, provider, "entity_extraction", false);
          analysis.run = {
            id: uuid(),
            mode: "reanalyze",
            queue: [...paths],
            total: paths.length,
            processed: 0,
            failed: 0,
            currentPath: null,
            startedAt: now,
            provider,
            model,
            cancelRequested: false,
          };
          analysis.state = "running";
          analysis.pauseReason = null;
          analysis.error = null;
          analysis.resumeAfter = null;
          analysis.pauseProvider = null;
          analysis.pauseModel = null;
          analysis.lastRunMode = "reanalyze";
          wake = true;
        }
      }
    }
    writeEntityRegistry(userId, registry, nowDate);
  });
  if (wake) void wakeEntityAnalysis(userId);
  return getEntitySnapshot(userId);
}

/** Manuelle Fortsetzung (auch nach Abbruch, Modell-/Anbieterwechsel oder Budgetpause). */
export async function continueEntityAnalysis(userId: string): Promise<EntitySnapshot> {
  await withEntityRegistryLock(userId, () => {
    if (!isEntityAiEffectivelyEnabled(userId)) {
      throw error(409, "ENTITY_AI_DISABLED", "Die KI-Entitätserkennung ist ausgeschaltet.");
    }
    const registry = readEntityRegistry(userId);
    const analysis = registry.analysis;
    analysis.state = "running";
    analysis.pauseReason = null;
    analysis.error = null;
    analysis.resumeAfter = null;
    analysis.pauseProvider = null;
    analysis.pauseModel = null;
    if (analysis.run) {
      analysis.run.cancelRequested = false;
      analysis.run.currentPath = null;
    }
    writeEntityRegistry(userId, registry);
  });
  void wakeEntityAnalysis(userId);
  return getEntitySnapshot(userId);
}

export async function cancelEntityAnalysis(userId: string): Promise<EntitySnapshot> {
  await withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const analysis = registry.analysis;
    if (analysis.run) {
      if (isEntityAnalysisLoopActive(userId) && analysis.state === "running") {
        analysis.run.cancelRequested = true;
        analysis.error = "Abbruch angefordert – die aktuelle Quelle wird noch abgeschlossen.";
        analysis.lastError = analysis.error;
      } else {
        analysis.state = "paused";
        analysis.pauseReason = "cancelled";
        analysis.error = "Analyse abgebrochen – bereits verarbeitete Quellen bleiben erhalten.";
        analysis.resumeAfter = null;
        analysis.lastError = analysis.error;
        analysis.run.cancelRequested = false;
        analysis.run.currentPath = null;
      }
      writeEntityRegistry(userId, registry);
    } else if (analysis.state === "running") {
      analysis.state = "paused";
      analysis.pauseReason = "cancelled";
      analysis.error = "Analyse abgebrochen.";
      analysis.lastError = analysis.error;
      writeEntityRegistry(userId, registry);
    }
    void now;
    void commitVaultChanges;
  });
  return getEntitySnapshot(userId);
}

export async function retryFailedEntitySources(userId: string): Promise<EntitySnapshot> {
  let wake = false;
  await withEntityRegistryLock(userId, () => {
    if (!isEntityAiEffectivelyEnabled(userId)) {
      throw error(409, "ENTITY_AI_DISABLED", "Die KI-Entitätserkennung ist ausgeschaltet.");
    }
    const registry = readEntityRegistry(userId);
    const sources = listEntityAnalysisSources(userId);
    const sourceMap = new Map(sources.map((source) => [source.path, source]));
    const failedPaths = Object.entries(registry.sources)
      .filter(([path, state]) => state.status === "failed" && sourceMap.has(path))
      .map(([path]) => path);
    if (failedPaths.length === 0) return;
    for (const path of failedPaths) delete registry.sources[path];
    const analysis = registry.analysis;
    if (analysis.run) {
      for (const path of failedPaths) {
        if (!analysis.run.queue.includes(path)) {
          analysis.run.queue.push(path);
          analysis.run.total += 1;
        }
      }
      analysis.run.cancelRequested = false;
    }
    analysis.state = "running";
    analysis.pauseReason = null;
    analysis.error = null;
    analysis.resumeAfter = null;
    analysis.pauseProvider = null;
    analysis.pauseModel = null;
    writeEntityRegistry(userId, registry);
    wake = true;
  });
  if (wake) void wakeEntityAnalysis(userId);
  return getEntitySnapshot(userId);
}

export async function reanalyzeAllEntities(userId: string): Promise<EntitySnapshot> {
  let wake = false;
  await withEntityRegistryLock(userId, () => {
    const settings = getEntityAiSettings(userId);
    if (!isEntityAiEffectivelyEnabled(userId)) {
      throw error(409, "ENTITY_AI_DISABLED", "Die KI-Entitätserkennung ist ausgeschaltet.");
    }
    if (isEntityAnalysisLoopActive(userId) && readEntityRegistry(userId).analysis.state === "running") {
      throw error(409, "ENTITY_ANALYSIS_RUNNING", "Die Analyse läuft gerade. Bitte zuerst abbrechen oder abschließen lassen.");
    }
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const sources = listEntityAnalysisSources(userId);
    const queue = sources.map((source) => source.path);
    const analysis = registry.analysis;
    if (queue.length === 0) {
      analysis.state = "completed";
      analysis.pauseReason = null;
      analysis.error = null;
      analysis.resumeAfter = null;
      analysis.run = null;
      analysis.lastCompletedAt = now;
      analysis.lastRunMode = "reanalyze";
      writeEntityRegistry(userId, registry);
      return;
    }
    const effective = effectiveAnalysisProvider(settings);
    const provider = effective.provider;
    const model = resolveModelForRequest(userId, provider, "entity_extraction", false);
    if (!model) {
      throw error(409, "ENTITY_MODEL_MISSING", "Kein Modell für die Entitätserkennung verfügbar.");
    }
    analysis.run = {
      id: uuid(),
      mode: "reanalyze",
      queue,
      total: queue.length,
      processed: 0,
      failed: 0,
      currentPath: null,
      startedAt: now,
      provider,
      model,
      cancelRequested: false,
    };
    analysis.state = "running";
    analysis.pauseReason = null;
    analysis.error = null;
    analysis.resumeAfter = null;
    analysis.pauseProvider = null;
    analysis.pauseModel = null;
    analysis.lastRunMode = "reanalyze";
    writeEntityRegistry(userId, registry);
    wake = true;
  });
  if (wake) void wakeEntityAnalysis(userId);
  return getEntitySnapshot(userId);
}

/** Nur für Tests/Doku: lesbare Standardwerte. */
export function entitySettingsDefaults(): EntityAiSettings {
  return defaultEntityAiSettings();
}
