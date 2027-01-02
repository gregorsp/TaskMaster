import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { getDb } from "../../db/client.js";
import { userEntityAiSettings, userKnowledgeSettings } from "../../db/schema.js";
import { getDecryptedAiKey, getAiKeyFlags } from "../ai/keyStore.js";
import { resolveModelForRequest } from "../ai/models.js";
import { completeForUser } from "../ai/service.js";
import { AiFailure, AI_PROVIDER_LABELS, type AiProvider } from "../ai/types.js";
import {
  compileVaultWiki,
  listEffectiveEntityViews,
  listEntityAnalysisSources,
  slugifyLabel,
  type EntityAnalysisSource,
} from "../wiki/wiki.compiler.js";
import {
  buildExtractionMessages,
  parseExtractionResponse,
  ExtractionError,
  type ExtractionKnownEntity,
  type ExtractionMention,
  type ExtractionResult,
} from "./entity.extract.js";
import { buildEvidenceQuote } from "./entity.evidence.js";
import {
  addEntityAlias,
  entityIgnoredLabels,
  readEntityRegistry,
  withEntityRegistryLock,
  writeEntityRegistry,
} from "./entity.registry.js";
import {
  effectiveAnalysisProvider,
  getEntityAiSettings,
  isEntityAiEffectivelyEnabled,
  saveEntityAiSettings,
} from "./entity.settings.js";
import {
  ENTITY_TYPES,
  clampConfidence,
  cleanEntityLabel,
  emptyAnalysisState,
  normalizeEntityLabel,
  type EffectiveEntityView,
  type EntityAnalysisPauseReason,
  type EntityAnalysisRun,
  type EntityRegistry,
  type EntityType,
  type QuestionOccurrence,
  type StoredEntity,
  type StoredQuestion,
} from "./entity.types.js";

/**
 * Hintergrund-Worker der KI-Entitätserkennung.
 *
 * - Ein Lauf verarbeitet die Quellen sequenziell; die Registry ist die
 *   Wahrheit und überlebt Neustarts (laufende Läufe werden fortgesetzt).
 * - Interaktive KI-Aufträge haben in der Queue Vorrang; pro Quelle wird genau
 *   ein Extraktionsauftrag eingereiht.
 * - Schwellen werden erst beim Anwenden neuer Ergebnisse ausgewertet.
 * - Fehler werden unterschieden: Konfigurations-/Budgetfehler pausieren den
 *   Lauf sichtbar, Quellenfehler zählen als fehlgeschlagen und blockieren
 *   andere Quellen nicht.
 */

const SCHEDULER_INTERVAL_MS = 10_000;
const LOCK_WAIT_MS = 40;
const EXTRACTION_MAX_TOKENS = 4096;

const activeLoops = new Map<string, Promise<void>>();
let schedulerTimer: ReturnType<typeof setInterval> | null = null;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const nowIso = (date = new Date()): string => date.toISOString();

function pendingPaths(
  registry: EntityRegistry,
  sources: EntityAnalysisSource[]
): string[] {
  return sources
    .filter((source) => {
      const state = registry.sources[source.path];
      if (!state) return true;
      // Fehlgeschlagene Quellen werden nur auf ausdrücklichen Wunsch erneut
      // versucht; geänderte Inhalte gelten dagegen als neue Quelle.
      return state.status === "done" && state.sha256 !== source.sha256;
    })
    .map((source) => source.path);
}

function eligibleSourceMap(userId: string): Map<string, EntityAnalysisSource> {
  return new Map(listEntityAnalysisSources(userId).map((source) => [source.path, source]));
}

interface RunSnapshot {
  runId: string;
  path: string;
  source: EntityAnalysisSource;
  provider: AiProvider;
  model: string;
  mode: EntityAnalysisRun["mode"];
}

function ensureRun(
  registry: EntityRegistry,
  paths: string[],
  mode: EntityAnalysisRun["mode"],
  provider: AiProvider,
  model: string,
  now: string
): EntityAnalysisRun {
  const run: EntityAnalysisRun = {
    id: uuid(),
    mode,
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
  registry.analysis.state = "running";
  registry.analysis.pauseReason = null;
  registry.analysis.error = null;
  registry.analysis.resumeAfter = null;
  registry.analysis.pauseProvider = null;
  registry.analysis.pauseModel = null;
  registry.analysis.run = run;
  registry.analysis.lastRunMode = mode;
  return run;
}

function clearPause(registry: EntityRegistry): void {
  registry.analysis.state = "running";
  registry.analysis.pauseReason = null;
  registry.analysis.error = null;
  registry.analysis.resumeAfter = null;
  registry.analysis.pauseProvider = null;
  registry.analysis.pauseModel = null;
  if (registry.analysis.run) registry.analysis.run.cancelRequested = false;
}

function failPause(
  registry: EntityRegistry,
  reason: EntityAnalysisPauseReason,
  message: string,
  provider: AiProvider | null,
  model: string | null,
  resumeAfter: string | null
): void {
  const analysis = registry.analysis;
  analysis.state = "paused";
  analysis.pauseReason = reason;
  analysis.error = message;
  analysis.resumeAfter = resumeAfter;
  analysis.pauseProvider = provider;
  analysis.pauseModel = model;
  analysis.lastError = message;
  if (analysis.run) {
    analysis.run.cancelRequested = false;
    analysis.run.currentPath = null;
  }
}

/**
 * Wählt die nächste Quelle des Laufs aus und persistiert den Zwischenstand.
 * Läuft vollständig unter dem Registry-Lock (synchron).
 */
async function prepareNextSource(userId: string): Promise<RunSnapshot | null> {
  return withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    let settings = getEntityAiSettings(userId);
    const effectivelyEnabled = isEntityAiEffectivelyEnabled(userId);
    if (!effectivelyEnabled) {
      const analysis = registry.analysis;
      if (analysis.state === "running" || analysis.run) {
        analysis.state = "paused";
        analysis.pauseReason = "cancelled";
        analysis.error = "KI-Entitätserkennung ausgeschaltet – Analyse angehalten.";
        analysis.resumeAfter = null;
        analysis.pauseProvider = null;
        analysis.pauseModel = null;
        analysis.lastError = analysis.error;
        if (analysis.run) analysis.run.cancelRequested = false;
        writeEntityRegistry(userId, registry);
      }
      return null;
    }
    let changed = false;

    // 1. Gesperrter externer Anbieter fällt sichtbar auf GWDG zurück.
    const effective = effectiveAnalysisProvider(settings);
    if (effective.fellBack) {
      const previousProvider = settings.analysisProvider;
      settings = saveEntityAiSettings(userId, { ...settings, analysisProvider: "gwdg" });
      failPause(
        registry,
        "provider",
        "Der gewählte Analyse-Anbieter ist nicht mehr freigeschaltet. Die Auswahl wurde auf GWDG zurückgesetzt; die Analyse pausiert.",
        "gwdg",
        null,
        null
      );
      void previousProvider;
      writeEntityRegistry(userId, registry);
      return null;
    }
    const provider = effective.provider;

    // 2. Schlüssel vorhanden? (Ohne Schlüssel keine stillen Fehlversuche.)
    const flags = getAiKeyFlags(userId);
    if (!flags[provider]) {
      failPause(
        registry,
        "key_missing",
        `Kein API-Schlüssel für ${AI_PROVIDER_LABELS[provider]} hinterlegt. Bitte in den Einstellungen ergänzen oder Anbieter wechseln.`,
        provider,
        null,
        null
      );
      writeEntityRegistry(userId, registry);
      return null;
    }

    // 3. Aktuelles Modell (globale Modellwahl bzw. Empfehlung; nie stiller Fallback).
    const model = resolveModelForRequest(userId, provider, "entity_extraction", false);
    if (!model) {
      failPause(
        registry,
        "model",
        "Kein Modell für die Entitätserkennung verfügbar. Bitte in den KI-Einstellungen ein Modell wählen.",
        provider,
        null,
        null
      );
      writeEntityRegistry(userId, registry);
      return null;
    }

    const analysis = registry.analysis;
    const sources = eligibleSourceMap(userId);

    // 4. Pausen prüfen / ggf. automatisch fortsetzen.
    if (analysis.state === "paused") {
      let autoResume = false;
      if (analysis.pauseReason === "budget") {
        autoResume = Boolean(analysis.resumeAfter && Date.parse(analysis.resumeAfter) <= Date.now());
      } else if (analysis.pauseReason === "model") {
        autoResume = analysis.pauseProvider !== provider || analysis.pauseModel !== model;
      } else if (analysis.pauseReason === "key_missing") {
        autoResume = flags[provider];
      } else if (analysis.pauseReason === "provider") {
        autoResume = analysis.pauseProvider !== provider;
      } else if (analysis.pauseReason === "cancelled") {
        // Ein Ausschalten der Entitäts-KI pausiert den Lauf mit „ausgeschaltet“.
        // Solange die wirksame Aktivierung besteht (z. B. über die Wiki-Automatik),
        // läuft er wieder an; ein manueller Abbruch bleibt respektiert.
        autoResume = Boolean(analysis.error?.includes("ausgeschaltet"));
      }
      if (!autoResume) return null;
      clearPause(registry);
      changed = true;
    }

    // 5. Abbruch nach der aktuellen Quelle.
    if (analysis.state === "running" && analysis.run?.cancelRequested) {
      analysis.state = "paused";
      analysis.pauseReason = "cancelled";
      analysis.error = "Analyse abgebrochen – bereits verarbeitete Quellen bleiben erhalten.";
      analysis.resumeAfter = null;
      if (analysis.run) {
        analysis.run.cancelRequested = false;
        analysis.run.currentPath = null;
      }
      writeEntityRegistry(userId, registry);
      return null;
    }

    // 6. Lauf anlegen, falls nötig.
    if (analysis.state !== "running" || !analysis.run) {
      const pending = pendingPaths(registry, [...sources.values()]);
      if (pending.length === 0) {
        if (analysis.state !== "completed") {
          analysis.state = "completed";
          analysis.pauseReason = null;
          analysis.error = null;
          analysis.resumeAfter = null;
          analysis.lastCompletedAt = now;
        }
        if (changed) writeEntityRegistry(userId, registry);
        return null;
      }
      const mode: EntityAnalysisRun["mode"] =
        !analysis.lastRunMode && Object.keys(registry.sources).length === 0 ? "backfill" : "incremental";
      ensureRun(registry, pending, mode, provider, model, now);
      changed = true;
    }

    const run = analysis.run!;
    // Gesperrte/entfernte Quellen überspringen.
    for (;;) {
      if (run.queue.length === 0) {
        // Während des Laufs neu hinzugekommene Quellen im selben Lauf nachziehen,
        // bevor der Status auf „completed“ wechselt.
        const newlyPending = pendingPaths(registry, [...sources.values()]);
        if (newlyPending.length > 0) {
          run.queue.push(...newlyPending);
          run.total += newlyPending.length;
          changed = true;
          continue;
        }
        analysis.state = "completed";
        analysis.pauseReason = null;
        analysis.error = null;
        analysis.resumeAfter = null;
        analysis.lastCompletedAt = now;
        analysis.lastRunMode = run.mode;
        analysis.run = null;
        writeEntityRegistry(userId, registry);
        return null;
      }
      const path = run.queue[0];
      const source = sources.get(path);
      if (!source) {
        run.queue.shift();
        run.processed += 1;
        changed = true;
        continue;
      }
      run.currentPath = path;
      run.provider = provider;
      run.model = model;
      run.cancelRequested = false;
      analysis.pauseProvider = null;
      analysis.pauseModel = null;
      analysis.error = null;
      analysis.lastError = null;
      writeEntityRegistry(userId, registry);
      if (changed) {
        // bereits durch writeEntityRegistry persistiert
      }
      return { runId: run.id, path, source, provider, model, mode: run.mode };
    }
  });
}

function buildKnownEntities(userId: string): {
  views: EffectiveEntityView[];
  known: ExtractionKnownEntity[];
  ignored: string[];
  userNotes: Array<{
    surface: string;
    kind: StoredQuestion["kind"];
    type: StoredQuestion["type"];
    targetName: string | null;
    note: string;
  }>;
} {
  const views = listEffectiveEntityViews(userId);
  const registry = readEntityRegistry(userId);
  const known: ExtractionKnownEntity[] = views.map((view) => ({
    id: view.id,
    type: view.type,
    name: view.name,
    aliases: view.aliases,
    explicit: view.explicit,
  }));
  const userNotes = registry.questions
    .filter(
      (question) =>
        question.status === "open" &&
        typeof question.userNote === "string" &&
        question.userNote.trim().length > 0
    )
    .sort(
      (a, b) =>
        (b.userNoteUpdatedAt ?? b.updatedAt).localeCompare(a.userNoteUpdatedAt ?? a.updatedAt)
    )
    .slice(0, 50)
    .map((question) => ({
      surface: question.surface,
      kind: question.kind,
      type: question.type,
      targetName: question.targetName ?? null,
      note: question.userNote!.trim(),
    }));
  return { views, known, ignored: registry.ignored.map((entry) => entry.label), userNotes };
}

async function extractWithAi(
  userId: string,
  snapshot: RunSnapshot
): Promise<{ result: ExtractionResult; model: string }> {
  const { known, ignored, userNotes } = buildKnownEntities(userId);
  const messages = buildExtractionMessages({
    source: {
      path: snapshot.source.path,
      kind: snapshot.source.kind,
      title: snapshot.source.title,
      date: snapshot.source.date,
      body: snapshot.source.body,
      explicitLabels: snapshot.source.explicitLabels,
    },
    knownEntities: known,
    ignoredLabels: ignored,
    userNotes,
  });
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await completeForUser(userId, {
      purpose: "entity_extraction",
      provider: snapshot.provider,
      messages,
      temperature: 0.1,
      maxTokens: EXTRACTION_MAX_TOKENS,
      reasoning: "off",
    });
    const model = response.model || snapshot.model;
    try {
      return { result: parseExtractionResponse(response.content), model };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new ExtractionError("Die KI-Antwort war unbrauchbar.");
}

function makeOccurrence(
  snapshot: RunSnapshot,
  mention: ExtractionMention,
  actualModel: string,
  now: string,
  extra: Partial<QuestionOccurrence>
): QuestionOccurrence {
  return {
    rawPath: snapshot.path,
    surface: mention.surface,
    // Beleg deterministisch aus dem analysierten Quelltext schneiden – nie
    // aus der Modellantwort übernehmen.
    quote: buildEvidenceQuote(snapshot.source.body, mention.surface),
    confidence: mention.typeConfidence,
    provider: snapshot.provider,
    model: actualModel,
    analyzedAt: now,
    sourceKind: snapshot.source.kind,
    typeConfidence: mention.typeConfidence,
    typeScores: mention.typeScores,
    explicitSurface: false,
    ...extra,
  };
}

/**
 * Wendet ein Extraktionsergebnis an: entfernt alte KI-Erwähnungen dieser
 * Quelle (nur nach erfolgreicher neuer Analyse), verarbeitet Schwellen,
 * legt Entitäten/Fragen an und aktualisiert den Quellenstatus.
 */
async function applySourceResult(
  userId: string,
  snapshot: RunSnapshot,
  extraction: ExtractionResult,
  actualModel: string
): Promise<{ applied: boolean; changed: boolean }> {
  return withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const run = registry.analysis.run;
    if (!run || run.id !== snapshot.runId) return { applied: false, changed: false };
    const settings = getEntityAiSettings(userId);
    const autoThreshold = settings.autoThreshold;
    const questionThreshold = settings.questionThreshold;
    const views = listEffectiveEntityViews(userId);
    const viewsById = new Map<string, EffectiveEntityView>(views.map((view) => [view.id, view]));
    const idMap = new Map<string, string>();
    const viewsList = [...views];
    let changed = false;

    // Alte KI-Erwähnungen dieser Quelle entfernen (Entitäten bleiben erhalten).
    for (const entity of registry.entities) {
      const before = entity.mentions.length;
      if (before > 0) {
        entity.mentions = entity.mentions.filter((mention) => mention.rawPath !== snapshot.path);
        if (entity.mentions.length !== before) {
          entity.ai = entity.mentions.length > 0 || entity.origin === "ai";
          entity.updatedAt = now;
          changed = true;
        }
      }
    }

    const ignoredNormals = entityIgnoredLabels(registry);
    const materialize = (view: EffectiveEntityView): StoredEntity => {
      const existing = registry.entities.find((entity) => entity.id === view.id);
      if (existing) return existing;
      const mappedId = idMap.get(view.id);
      if (mappedId) {
        const mapped = registry.entities.find((entity) => entity.id === mappedId);
        if (mapped) return mapped;
      }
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
      idMap.set(view.id, entity.id);
      for (const question of registry.questions) {
        if (question.targetEntityId === view.id) question.targetEntityId = entity.id;
      }
      for (const separation of registry.separations) {
        if (separation.targetEntityId === view.id) separation.targetEntityId = entity.id;
      }
      for (const entry of registry.ignored) {
        if (entry.entityId === view.id) entry.entityId = entity.id;
      }
      const synthetic: EffectiveEntityView = { ...view, id: entity.id, materialized: true };
      viewsList.push(synthetic);
      viewsById.set(entity.id, synthetic);
      return entity;
    };

    const findView = (id: string): EffectiveEntityView | undefined => {
      const currentId = idMap.get(id) ?? id;
      return viewsById.get(currentId) ?? viewsList.find((view) => view.id === currentId);
    };

    const findViewByLabel = (surfaceNorm: string, type: EntityType): EffectiveEntityView | undefined => {
      const candidates = viewsList.filter((view) => view.type === type);
      return (
        candidates.find(
          (view) =>
            normalizeEntityLabel(view.name) === surfaceNorm ||
            view.explicitLabels.some((label) => normalizeEntityLabel(label) === surfaceNorm)
        ) ??
        candidates.find((view) => view.aliases.some((alias) => normalizeEntityLabel(alias) === surfaceNorm))
      );
    };

    const findExplicitOwnView = (surfaceNorm: string, type: EntityType): EffectiveEntityView | undefined => {
      return viewsList.find(
        (view) =>
          view.type === type &&
          (normalizeEntityLabel(view.name) === surfaceNorm ||
            view.explicitLabels.some((label) => normalizeEntityLabel(label) === surfaceNorm))
      );
    };

    const isSeparated = (surfaceNorm: string, target: EffectiveEntityView | StoredEntity): boolean => {
      const targetName = normalizeEntityLabel(target.name);
      return registry.separations.some(
        (separation) =>
          separation.surfaceNormalized === surfaceNorm &&
          (separation.targetEntityId === target.id ||
            (separation.targetNormalized !== undefined &&
              separation.targetNormalized !== null &&
              separation.targetNormalized === targetName))
      );
    };

    const closeOpenQuestionsForSurface = (
      surfaceNorm: string,
      resolution: StoredQuestion["resolution"],
      includeMerge: boolean
    ): void => {
      for (const question of registry.questions) {
        if (
          question.status === "open" &&
          question.normalized === surfaceNorm &&
          (includeMerge || question.kind !== "merge")
        ) {
          question.status = "obsolete";
          question.resolution = resolution;
          question.resolvedAt = now;
          question.updatedAt = now;
        }
      }
    };

    const upsertQuestion = (input: {
      kind: StoredQuestion["kind"];
      surface: string;
      normalized: string;
      type: EntityType;
      typeConfidence: number;
      typeScores: Partial<Record<EntityType, number>>;
      target?: EffectiveEntityView | null;
      matchConfidence?: number | null;
      occurrence: QuestionOccurrence;
    }): void => {
      const targetId = input.target ? input.target.id : null;
      const existing = registry.questions.find((question) => {
        if (question.status !== "open" || question.normalized !== input.normalized) return false;
        if (input.kind === "merge" || question.kind === "merge") {
          return question.kind === "merge" && input.kind === "merge" && question.targetEntityId === targetId;
        }
        return question.kind === input.kind;
      });
      if (existing) {
        const previousOccurrence = existing.occurrences.find(
          (occurrence) => occurrence.rawPath === input.occurrence.rawPath
        );
        if (previousOccurrence) {
          previousOccurrence.surface = input.occurrence.surface;
          previousOccurrence.quote = input.occurrence.quote ?? null;
          previousOccurrence.confidence = Math.max(previousOccurrence.confidence, input.occurrence.confidence);
          previousOccurrence.typeConfidence = Math.max(
            previousOccurrence.typeConfidence ?? 0,
            input.occurrence.typeConfidence ?? 0
          );
          previousOccurrence.matchConfidence = Math.max(
            previousOccurrence.matchConfidence ?? 0,
            input.occurrence.matchConfidence ?? 0
          );
          previousOccurrence.typeScores = input.typeScores;
          previousOccurrence.provider = input.occurrence.provider;
          previousOccurrence.model = input.occurrence.model;
          previousOccurrence.analyzedAt = input.occurrence.analyzedAt;
        } else if (existing.occurrences.length < 200) {
          existing.occurrences.push(input.occurrence);
        }
        if (input.typeConfidence > existing.typeConfidence) {
          existing.type = input.type;
          existing.typeConfidence = input.typeConfidence;
          existing.typeScores = input.typeScores;
        }
        if (input.matchConfidence !== undefined && input.matchConfidence !== null) {
          existing.matchConfidence = Math.max(existing.matchConfidence ?? 0, input.matchConfidence);
        }
        existing.updatedAt = now;
      } else {
        const noteSource = registry.questions.find(
          (question) =>
            question.normalized === input.normalized &&
            typeof question.userNote === "string" &&
            question.userNote.trim().length > 0
        );
        registry.questions.push({
          id: uuid(),
          kind: input.kind,
          surface: input.surface,
          normalized: input.normalized,
          type: input.type,
          typeConfidence: input.typeConfidence,
          typeScores: input.typeScores,
          targetEntityId: targetId,
          targetName: input.target?.name ?? null,
          matchConfidence: input.matchConfidence ?? null,
          userNote: noteSource?.userNote?.trim() ?? null,
          userNoteUpdatedAt: noteSource?.userNoteUpdatedAt ?? noteSource?.updatedAt ?? null,
          occurrences: [input.occurrence],
          status: "open",
          resolution: null,
          createdAt: now,
          updatedAt: now,
          resolvedAt: null,
        });
      }
      changed = true;
    };

    const attachMention = (
      entity: StoredEntity,
      surface: string,
      confidence: number,
      aliasOrigin: "ai" | "explicit"
    ): void => {
      const mention = {
        id: uuid(),
        rawPath: snapshot.path,
        surface,
        quote: buildEvidenceQuote(snapshot.source.body, surface),
        confidence,
        provider: snapshot.provider,
        model: actualModel,
        analyzedAt: now,
        sourceKind: snapshot.source.kind,
      };
      entity.mentions.push(mention);
      entity.ai = true;
      entity.updatedAt = now;
      addEntityAlias(entity, surface, aliasOrigin, now);
      // Neue Entitäten sofort für weitere Erwähnungen derselben Quelle sichtbar machen.
      if (!viewsById.has(entity.id)) {
        viewsById.set(entity.id, {
          id: entity.id,
          slug: slugifyLabel(entity.name),
          type: entity.type,
          name: entity.name,
          aliases: entity.aliases.map((alias) => alias.label),
          origin: entity.origin,
          ai: entity.ai,
          explicit: entity.explicitLabels.length > 0,
          manual: entity.manual,
          explicitLabels: [...entity.explicitLabels],
          count: 0,
          explicitCount: 0,
          aiCount: 0,
          confidence,
          months: [],
          firstDate: null,
          lastDate: null,
          sources: [],
          mentions: [],
          materialized: true,
        });
      }
      changed = true;
    };

    const createAiEntity = (mention: ExtractionMention, type: EntityType): StoredEntity => {
      const entity: StoredEntity = {
        id: uuid(),
        type,
        name: mention.surface,
        aliases: [],
        explicitLabels: [],
        origin: "ai",
        ai: true,
        manual: false,
        ignored: false,
        mentions: [],
        createdAt: now,
        updatedAt: now,
      };
      registry.entities.push(entity);
      viewsById.set(entity.id, {
        id: entity.id,
        slug: slugifyLabel(entity.name),
        type,
        name: entity.name,
        aliases: [],
        origin: "ai",
        ai: true,
        explicit: false,
        manual: false,
        explicitLabels: [],
        count: 0,
        explicitCount: 0,
        aiCount: 0,
        confidence: mention.typeConfidence,
        months: [],
        firstDate: null,
        lastDate: null,
        sources: [],
        mentions: [],
        materialized: true,
      });
      changed = true;
      return entity;
    };

    for (const rawMention of extraction.mentions) {
      const surface = cleanEntityLabel(rawMention.surface);
      if (!surface) continue;
      const normalized = normalizeEntityLabel(surface);
      if (ignoredNormals.has(normalized)) continue;

      // Explizite Marker: Typ ist durch den Marker vorgegeben; niemals
      // automatische Fusion, nur Rückfrage bei Zuordnungsvorschlag.
      const explicitType = ENTITY_TYPES.find((type) =>
        (snapshot.source.explicitLabels[type] ?? []).some((label) => normalizeEntityLabel(label) === normalized)
      );
      if (explicitType) {
        if (!rawMention.match) continue;
        const targetView = findView(rawMention.match.entityId);
        if (!targetView || targetView.type !== explicitType) continue;
        const ownView = findExplicitOwnView(normalized, explicitType);
        if (ownView && ownView.id === targetView.id) continue;
        if (isSeparated(normalized, targetView)) continue;
        if (rawMention.match.confidence < questionThreshold) continue;
        upsertQuestion({
          kind: "merge",
          surface,
          normalized,
          type: explicitType,
          typeConfidence: 100,
          typeScores: { [explicitType]: 100 },
          target: targetView,
          matchConfidence: rawMention.match.confidence,
          occurrence: makeOccurrence(snapshot, rawMention, actualModel, now, {
            confidence: rawMention.match.confidence,
            matchConfidence: rawMention.match.confidence,
            typeConfidence: 100,
            explicitSurface: true,
          }),
        });
        continue;
      }

      let type = rawMention.type;
      const typeConfidence = rawMention.typeConfidence;
      if (rawMention.match) {
        const targetView = findView(rawMention.match.entityId);
        if (targetView && targetView.type === type && !isSeparated(normalized, targetView)) {
          const matchConfidence = rawMention.match.confidence;
          if (matchConfidence < questionThreshold) continue;
          if (matchConfidence >= autoThreshold) {
            const targetEntity = materialize(targetView);
            attachMention(targetEntity, surface, matchConfidence, "ai");
            closeOpenQuestionsForSurface(normalized, "merged", false);
            continue;
          }
          upsertQuestion({
            kind: "merge",
            surface,
            normalized,
            type,
            typeConfidence,
            typeScores: rawMention.typeScores,
            target: targetView,
            matchConfidence,
            occurrence: makeOccurrence(snapshot, rawMention, actualModel, now, {
              confidence: matchConfidence,
              matchConfidence,
            }),
          });
          continue;
        }
        // Zuordnung zu anderem Typ/entfernt/separiert ist kein gültiger
        // Treffer; der Kandidat wird anhand seiner Typkonfidenz normal
        // weiterverarbeitet (bzw. bei < Rückfrage-Schwelle verworfen).
      }

      if (typeConfidence < questionThreshold) continue;

      // Exakter Name/Alias einer bestehenden Entität desselben Typs: sichere
      // deterministische Verknüpfung (z. B. „Teamarbeit“ zu #Teamarbeit).
      const exactView = findViewByLabel(normalized, type);
      if (exactView) {
        const targetEntity = materialize(exactView);
        attachMention(targetEntity, surface, typeConfidence, "ai");
        closeOpenQuestionsForSurface(normalized, "merged", false);
        continue;
      }

      if (typeConfidence >= autoThreshold) {
        // Gleicher Slug, aber andere Schreibweise: nicht still verschmelzen.
        const slug = slugifyLabel(surface);
        const slugCollision = viewsList.find(
          (view) =>
            view.type === type &&
            view.slug === slug &&
            normalizeEntityLabel(view.name) !== normalized &&
            !isSeparated(normalized, view)
        );
        if (slugCollision) {
          upsertQuestion({
            kind: "merge",
            surface,
            normalized,
            type,
            typeConfidence,
            typeScores: rawMention.typeScores,
            target: slugCollision,
            matchConfidence: typeConfidence,
            occurrence: makeOccurrence(snapshot, rawMention, actualModel, now, {
              confidence: typeConfidence,
              matchConfidence: typeConfidence,
            }),
          });
          continue;
        }
        const entity = createAiEntity(rawMention, type);
        attachMention(entity, surface, typeConfidence, "ai");
        closeOpenQuestionsForSurface(normalized, "created", true);
        continue;
      }

      // 40–<80: Typ- oder vager Kandidat. Zwei konkurrierende Typen mit
      // substanzieller Sicherheit ergeben eine Typ-Frage mit Verteilung.
      const sortedScores = ENTITY_TYPES.map((candidate) => ({
        type: candidate,
        score: clampConfidence(rawMention.typeScores[candidate]),
      })).sort((a, b) => b.score - a.score);
      const second = sortedScores[1]?.score ?? 0;
      const kind: StoredQuestion["kind"] = second >= 15 && typeConfidence - second < 50 ? "type" : "vague";
      upsertQuestion({
        kind,
        surface,
        normalized,
        type,
        typeConfidence,
        typeScores: rawMention.typeScores,
        occurrence: makeOccurrence(snapshot, rawMention, actualModel, now, {
          confidence: typeConfidence,
        }),
      });
    }

    // Quellenstatus aktualisieren und Warteschlange fortschreiben.
    const previousState = registry.sources[snapshot.path];
    registry.sources[snapshot.path] = {
      sha256: snapshot.source.sha256,
      status: "done",
      provider: snapshot.provider,
      model: actualModel,
      analyzedAt: now,
      attempts: (previousState?.attempts ?? 0) + 1,
      error: null,
      reanalysis: snapshot.mode === "reanalyze",
    };
    const queueIndex = run.queue.indexOf(snapshot.path);
    if (queueIndex >= 0) run.queue.splice(queueIndex, 1);
    run.processed += 1;
    run.currentPath = null;
    run.model = actualModel;
    registry.analysis.lastError = null;
    registry.analysis.error = null;
    writeEntityRegistry(userId, registry, new Date(now));
    return { applied: true, changed: true };
  });
}

async function markSourceFailed(
  userId: string,
  snapshot: RunSnapshot,
  message: string
): Promise<void> {
  await withEntityRegistryLock(userId, () => {
    const now = nowIso();
    const registry = readEntityRegistry(userId);
    const run = registry.analysis.run;
    if (!run || run.id !== snapshot.runId) return;
    const previousState = registry.sources[snapshot.path];
    const safeMessage = message.replace(/\s+/g, " ").trim().slice(0, 400) || "Unbekannter Fehler bei der Analyse.";
    registry.sources[snapshot.path] = {
      sha256: snapshot.source.sha256,
      status: "failed",
      provider: snapshot.provider,
      model: snapshot.model,
      analyzedAt: now,
      attempts: (previousState?.attempts ?? 0) + 1,
      error: safeMessage,
      reanalysis: snapshot.mode === "reanalyze",
    };
    const queueIndex = run.queue.indexOf(snapshot.path);
    if (queueIndex >= 0) run.queue.splice(queueIndex, 1);
    run.processed += 1;
    run.failed += 1;
    run.currentPath = null;
    registry.analysis.lastError = safeMessage;
    writeEntityRegistry(userId, registry, new Date(now));
  });
}

interface RunFailureAction {
  reason: EntityAnalysisPauseReason;
  message: string;
  resumeAfter: string | null;
}

function classifyRunFailure(error: unknown, snapshot: RunSnapshot): RunFailureAction | null {
  const failure = error instanceof AiFailure ? error : null;
  if (!failure) return null;
  const retryAfterSec = failure.retryAfterSec;
  if (failure.code === "AI_DAILY_LIMIT" || failure.code === "AI_RATE_LIMITED") {
    const seconds = retryAfterSec ?? (failure.code === "AI_DAILY_LIMIT" ? 3600 : 900);
    return {
      reason: "budget",
      message:
        failure.code === "AI_DAILY_LIMIT"
          ? "Tagesbudget erreicht – die Analyse pausiert und läuft automatisch weiter, sobald das Budget wieder verfügbar ist."
          : "Der Anbieter begrenzt gerade die Anfragen – die Analyse pausiert und läuft automatisch wieder an.",
      resumeAfter: new Date(Date.now() + Math.max(30, seconds) * 1000).toISOString(),
    };
  }
  if (
    failure.code === "AI_KEY_MISSING" ||
    failure.code === "AI_KEY_UNREADABLE" ||
    failure.code === "AI_AUTH_FAILED"
  ) {
    return {
      reason: "key_missing",
      message: failure.message || "Der API-Schlüssel fehlt oder wurde abgelehnt. Bitte in den Einstellungen prüfen.",
      resumeAfter: null,
    };
  }
  if (
    failure.code === "AI_MODEL_UNAVAILABLE" ||
    failure.code === "AI_MODEL_NOT_ALLOWED" ||
    failure.code === "AI_MODEL_UNSUPPORTED_TOOLS" ||
    failure.code === "AI_MODEL_UNKNOWN" ||
    failure.code === "AI_NO_ALLOWED_MODEL"
  ) {
    return {
      reason: "model",
      message: `${failure.message} Die Analyse pausiert, bis ein anderes Modell gewählt ist.`,
      resumeAfter: null,
    };
  }
  if (failure.code === "AI_PROVIDER_NOT_SET" || failure.code === "AI_PROVIDER_INVALID") {
    return {
      reason: "provider",
      message: `${failure.message} Die Analyse pausiert, bis ein Anbieter gewählt ist.`,
      resumeAfter: null,
    };
  }
  if (failure.code === "AI_INVALID_REQUEST" || failure.code === "AI_CATALOG_INVALID") {
    return {
      reason: "error",
      message: `Die KI-Anfrage konnte nicht ausgeführt werden: ${failure.message}`,
      resumeAfter: null,
    };
  }
  if (failure.code === "AI_QUEUE_TIMEOUT") {
    return {
      reason: "error",
      message: "Die KI-Anfrage hat zu lange gedauert. Die Analyse pausiert; bereits Verarbeitetes bleibt erhalten.",
      resumeAfter: null,
    };
  }
  void snapshot;
  return null;
}

async function pauseRunForFailure(
  userId: string,
  snapshot: RunSnapshot,
  action: RunFailureAction
): Promise<void> {
  await withEntityRegistryLock(userId, () => {
    const registry = readEntityRegistry(userId);
    const run = registry.analysis.run;
    if (!run || run.id !== snapshot.runId) return;
    const effectivelyEnabled = isEntityAiEffectivelyEnabled(userId);
    if (run.cancelRequested || !effectivelyEnabled) {
      failPause(
        registry,
        "cancelled",
        effectivelyEnabled
          ? "Analyse abgebrochen – bereits verarbeitete Quellen bleiben erhalten."
          : "KI-Entitätserkennung ausgeschaltet – Analyse angehalten.",
        snapshot.provider,
        snapshot.model,
        null
      );
      writeEntityRegistry(userId, registry);
      return;
    }
    failPause(
      registry,
      action.reason,
      action.message,
      snapshot.provider,
      snapshot.model,
      action.resumeAfter
    );
    writeEntityRegistry(userId, registry);
  });
}

function failureMessageForSource(error: unknown): string {
  if (error instanceof AiFailure) return error.message;
  if (error instanceof ExtractionError) return error.message;
  return "Die Quelle konnte nicht analysiert werden.";
}

async function runUserLoop(userId: string): Promise<void> {
  let wikiTouched = false;
  try {
    for (;;) {
      const snapshot = await prepareNextSource(userId);
      if (!snapshot) break;
      try {
        const extracted = await extractWithAi(userId, snapshot);
        const outcome = await applySourceResult(userId, snapshot, extracted.result, extracted.model);
        if (outcome.changed) wikiTouched = true;
      } catch (error) {
        if (error instanceof ExtractionError) {
          await markSourceFailed(userId, snapshot, error.message);
          continue;
        }
        const action = classifyRunFailure(error, snapshot);
        if (action) {
          await pauseRunForFailure(userId, snapshot, action);
          break;
        }
        await markSourceFailed(userId, snapshot, failureMessageForSource(error));
      }
    }
  } finally {
    if (wikiTouched) {
      try {
        await compileVaultWiki(userId);
      } catch {
        // Registry ist gespeichert; ein späterer Lauf/Status zeigt den veralteten Stand.
      }
    }
  }
}

/** Startet (falls nicht schon aktiv) die Hintergrundverarbeitung eines Nutzers. */
export function wakeEntityAnalysis(userId: string): Promise<void> {
  const existing = activeLoops.get(userId);
  if (existing) return existing;
  const promise = runUserLoop(userId)
    .catch(() => {})
    .finally(() => {
      if (activeLoops.get(userId) === promise) activeLoops.delete(userId);
    });
  activeLoops.set(userId, promise);
  return promise;
}

export function isEntityAnalysisLoopActive(userId: string): boolean {
  return activeLoops.has(userId);
}

/** Wartet (für Tests/Shutdown), bis kein Hintergrundlauf eines Nutzers mehr aktiv ist. */
export async function waitForEntityAnalysisIdle(
  userId: string,
  timeoutMs = 5000
): Promise<boolean> {
  const started = Date.now();
  while (activeLoops.has(userId)) {
    if (Date.now() - started > timeoutMs) return false;
    await sleep(LOCK_WAIT_MS);
  }
  return true;
}

/** Ein Durchlauf des Schedulers: startet fällige Analysen aller aktivierten Nutzer. */
export async function runEntityAiTick(): Promise<string[]> {
  let entityRows: Array<{ userId: string }> = [];
  let wikiRows: Array<{ userId: string }> = [];
  try {
    entityRows = getDb()
      .select({ userId: userEntityAiSettings.userId })
      .from(userEntityAiSettings)
      .where(eq(userEntityAiSettings.enabled, 1))
      .all();
  } catch {
    entityRows = [];
  }
  try {
    // Wiki-Automatik wirkt wie eine Aktivierung der Entitäts-KI – auch ohne
    // eigene Einstellungszeile und bei ausgeschaltetem separatem Schalter.
    wikiRows = getDb()
      .select({ userId: userKnowledgeSettings.userId })
      .from(userKnowledgeSettings)
      .where(eq(userKnowledgeSettings.autoMaintainWiki, 1))
      .all();
  } catch {
    wikiRows = [];
  }
  const userIds = [...new Set([...entityRows, ...wikiRows].map((row) => row.userId))];
  const started: string[] = [];
  for (const userId of userIds) {
    if (activeLoops.has(userId)) continue;
    void wakeEntityAnalysis(userId);
    started.push(userId);
  }
  return started;
}

export function startEntityAnalysisScheduler(options?: { intervalMs?: number }): void {
  const interval = options?.intervalMs ?? SCHEDULER_INTERVAL_MS;
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = setInterval(() => {
    void runEntityAiTick().catch(() => {});
  }, interval);
  schedulerTimer.unref?.();
  void runEntityAiTick().catch(() => {});
}

export function stopEntityAnalysisScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

/** Schreibgeschützte Sicht für Status/Diagnose (Tests). */
export function readEntityAnalysisStatus(userId: string): EntityRegistry["analysis"] {
  const registry = readEntityRegistry(userId);
  return registry.analysis ?? emptyAnalysisState();
}
