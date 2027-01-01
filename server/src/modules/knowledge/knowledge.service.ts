import { and, asc, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { getDb } from "../../db/client.js";
import { knowledgeJobs, notes } from "../../db/schema.js";
import { getEntityAiSettings } from "../entities/entity.settings.js";
import {
  isEntityType,
  normalizeEntityLabel,
  type EffectiveEntityView,
  type EntityType,
} from "../entities/entity.types.js";
import { resolveModelForRequest } from "../ai/models.js";
import { completeForUser } from "../ai/service.js";
import { AiFailure, AI_PROVIDER_LABELS, type AiProvider } from "../ai/types.js";
import { isLegacyMigrated } from "../vault/vault.legacy.js";
import { assertDerivedPath, isValidIsoDate, localDateKey } from "../vault/vault.paths.js";
import { VaultError } from "../vault/vault.types.js";
import { listEffectiveEntityViews } from "../wiki/wiki.compiler.js";
import {
  allWikiBlocks,
  applyAcceptedCorrections,
  blockContainsSelection,
  buildCorrectionMessages,
  collectRelevantWikiUnits,
  computeWikiInputFingerprint,
  entityWikiPath,
  listEntityPageTargets,
  parseCorrectionResponse,
  parseEntityWikiPath,
} from "./knowledge.ai.js";
import {
  enqueueDistillate,
  enqueueWikiPage,
  getLatestKnowledgeJob,
  type KnowledgeJobRow,
} from "./knowledge.jobs.js";
import { getTaskSuggestionSummaryForSource } from "./knowledge.suggestions.js";
import {
  buildKnowledgeSourceView,
  collectKnowledgeSources,
  computeSourceHash,
  getKnowledgeSourceByKey,
  isKnowledgeSourceKey,
  type KnowledgeSourceCollection,
} from "./knowledge.sources.js";
import {
  commitKnowledgeVault,
  getKnowledgeSettings,
  mutateCorrections,
  mutateDistillates,
  readCorrections,
  readDistillates,
  readWikiPages,
  updateKnowledgeSettings,
} from "./knowledge.store.js";
import {
  getCanonicalTranscriptForNote,
  getNotePrivacy,
  type CanonicalTranscript,
} from "./knowledge.transcripts.js";
import {
  DISTILLED_UNIT_TYPES,
  type AiWikiPageView,
  type CorrectionAudit,
  type DistilledUnit,
  type DistilledUnitType,
  type KnowledgeCorrectionMode,
  type KnowledgeDistillate,
  type KnowledgeEvaluationStatus,
  type KnowledgeGraphEdge,
  type KnowledgeGraphEvidence,
  type KnowledgeGraphNode,
  type KnowledgeGraphView,
  type KnowledgeMitschnittEvaluation,
  type KnowledgeMitschnittView,
  type KnowledgeSourceView,
  type KnowledgeStatusView,
  type KnowledgeSyncResult,
  type KnowledgeWikiPageResponse,
  type StoredKnowledgeCorrection,
  type StoredKnowledgeWikiPage,
} from "./knowledge.types.js";

export { getKnowledgeSettings, updateKnowledgeSettings };
export { createCanonicalTranscriptVersion } from "./knowledge.transcripts.js";

/**
 * Service/API-Vertrag der Wissens-KI.
 *
 * Alle Daten sind strikt kontogebunden (Nutzer-ID nur aus der Session).
 * Destillate/KI-Wiki/Korrekturen liegen im Vault-JSON; Rechteprüfungen,
 * Statusermittlung, Staleness-Berechnung, Korrektur-Overlay und Graph-Aufbau
 * passieren hier. KI-Aufrufe laufen über den Scheduler (Jobs) bzw. für
 * Korrekturvorschläge synchron über `completeForUser` (`purpose: synthesis`).
 */

function error(statusCode: number, code: string, message: string): VaultError {
  return new VaultError(statusCode, code, message);
}

function getOwnedNote(userId: string, noteId: string) {
  if (typeof noteId !== "string" || !noteId || noteId.length > 200) return undefined;
  const note = getDb()
    .select()
    .from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.userId, userId)))
    .get();
  if (!note) return undefined;
  // Migrierte Alt-Notizen sind in der Alt-Ansicht ausgeblendet und nicht Teil
  // der Wissensquellen; sie werden auch hier als nicht vorhanden behandelt.
  if (isLegacyMigrated(userId, "note", note.id)) return undefined;
  return note;
}

function parseParticipantsJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const value = item.trim();
      if (value && !out.includes(value)) out.push(value);
    }
    return out;
  } catch {
    return [];
  }
}

function emptyCanonical(): CanonicalTranscript {
  return {
    version: null,
    text: null,
    createdAt: null,
    hasTranscript: false,
    segments: [],
    speakerLabels: [],
    sha256: null,
    origin: null,
  };
}

function emptyTranscriptView(): KnowledgeMitschnittView["transcript"] {
  return {
    version: null,
    text: null,
    createdAt: null,
    hasTranscript: false,
    speakerLabels: [],
    privacy: null,
    localOnly: false,
  };
}

function resolveSynthesisModel(userId: string, provider: AiProvider | null): string | null {
  if (!provider) return null;
  try {
    return resolveModelForRequest(userId, provider, "synthesis", false);
  } catch {
    return null;
  }
}

function loadKnowledgeJobs(userId: string): KnowledgeJobRow[] {
  try {
    return getDb()
      .select()
      .from(knowledgeJobs)
      .where(eq(knowledgeJobs.userId, userId))
      .orderBy(asc(knowledgeJobs.createdAt), asc(knowledgeJobs.id))
      .all();
  } catch {
    return [];
  }
}

/* --------------------------------- Status ---------------------------------- */

interface WikiContext {
  includeLocalOnly: boolean;
  collection: KnowledgeSourceCollection;
  eligibleDistillates: KnowledgeDistillate[];
  currentSourceHashes: Map<string, string>;
  entities: EffectiveEntityView[];
}

function buildWikiContext(
  userId: string,
  includeLocalOnly: boolean,
  collection?: KnowledgeSourceCollection,
  distillates?: Record<string, KnowledgeDistillate>
): WikiContext {
  const resolvedCollection = collection ?? collectKnowledgeSources(userId, includeLocalOnly);
  const resolvedDistillates = distillates ?? readDistillates(userId);
  const eligibleKeys = new Set(resolvedCollection.sources.map((source) => source.key));
  const eligibleDistillates = Object.values(resolvedDistillates).filter((distillate) =>
    eligibleKeys.has(distillate.sourceKey)
  );
  return {
    includeLocalOnly,
    collection: resolvedCollection,
    eligibleDistillates,
    currentSourceHashes: new Map(resolvedCollection.sources.map((source) => [source.key, source.canonicalHash])),
    entities: listEffectiveEntityViews(userId),
  };
}

function findLiveEntityForPage(page: StoredKnowledgeWikiPage, context: WikiContext): EffectiveEntityView | null {
  return context.entities.find((entity) => entityWikiPath(entity) === page.pagePath) ?? null;
}

function isStoredWikiPageStale(page: StoredKnowledgeWikiPage, context: WikiContext): boolean {
  const entity = findLiveEntityForPage(page, context);
  if (!entity || entity.id !== page.entity.id) return true;
  const relevant = collectRelevantWikiUnits(entity, context.eligibleDistillates);
  const fingerprint = computeWikiInputFingerprint(entity, relevant, context.currentSourceHashes);
  if (fingerprint !== page.inputFingerprint) return true;
  // Solange ein relevanter Baustein aus einem veralteten Destillat stammt
  // (Quelle hat sich seit der Destillation geändert), bleibt die Seite stale –
  // auch wenn sie gerade erst aus dem alten Destillat neu gebaut wurde.
  return relevant.some(
    (ref) => (context.currentSourceHashes.get(ref.sourceKey) ?? null) !== ref.distillateInputSha256
  );
}

export function getKnowledgeStatus(userId: string): KnowledgeStatusView {
  const settings = getKnowledgeSettings(userId);
  const collection = collectKnowledgeSources(userId, settings.includeLocalOnly);
  const distillates = readDistillates(userId);
  const wikiPages = readWikiPages(userId);
  const jobs = loadKnowledgeJobs(userId);

  const latestDistillateJobs = new Map<string, KnowledgeJobRow>();
  for (const job of jobs) {
    if (job.kind === "distillate") latestDistillateJobs.set(job.targetKey, job);
  }

  let distilled = 0;
  let pending = 0;
  let running = 0;
  let failed = 0;
  let stale = 0;
  for (const source of collection.sources) {
    const distillate = distillates[source.key];
    const fresh = Boolean(distillate && distillate.inputSha256 === source.canonicalHash);
    const job = latestDistillateJobs.get(source.key);
    if (job?.status === "running") running += 1;
    else if (fresh) distilled += 1;
    else if (job?.status === "pending") pending += 1;
    else if (job?.status === "failed") failed += 1;
    else if (distillate) stale += 1;
    else pending += 1;
  }

  const context = buildWikiContext(userId, settings.includeLocalOnly, collection, distillates);
  const currentWikiPaths = new Set(context.entities.map((entity) => entityWikiPath(entity)));
  let wikiGenerated = 0;
  let wikiStale = 0;
  for (const [pagePath, page] of Object.entries(wikiPages)) {
    // Nur Seiten, die zu einer aktuell existierenden Entitätsseite gehören,
    // zählen gegen `entityPages`; verwaiste Seiten (Entität umbenannt/entfernt)
    // bleiben lesbar, verfälschen aber die Abdeckung nicht.
    if (!currentWikiPaths.has(pagePath)) continue;
    wikiGenerated += 1;
    if (isStoredWikiPageStale(page, context)) wikiStale += 1;
  }

  return {
    sourcesTotal: collection.all.length,
    sourcesEligible: collection.sources.length,
    localOnlyExcluded: collection.excludedLocalOnly,
    distilled,
    pending,
    running,
    failed,
    stale,
    entityPages: context.entities.length,
    wikiGenerated,
    wikiStale,
    jobs: {
      pending: jobs.filter((job) => job.status === "pending").length,
      running: jobs.filter((job) => job.status === "running").length,
    },
  };
}

export async function syncKnowledge(userId: string): Promise<KnowledgeSyncResult> {
  const settings = getKnowledgeSettings(userId);
  const collection = collectKnowledgeSources(userId, settings.includeLocalOnly);
  const distillates = readDistillates(userId);
  let queued = 0;
  let alreadyDone = 0;
  for (const source of collection.sources) {
    const distillate = distillates[source.key];
    if (distillate && distillate.inputSha256 === source.canonicalHash) {
      alreadyDone += 1;
      continue;
    }
    await enqueueDistillate(userId, source.key);
    queued += 1;
  }
  return { queued, alreadyDone, skippedLocalOnly: collection.excludedLocalOnly };
}

/* --------------------------- Mitschnitt / Destillat ------------------------ */

export function getMitschnittNoteView(userId: string, noteId: string): KnowledgeMitschnittView {
  const note = getOwnedNote(userId, noteId);
  if (!note) throw error(404, "NOTE_NOT_FOUND", "Notiz nicht gefunden.");
  const isAudio = note.kind === "audio";
  const isMitschnitt = isAudio && Boolean(note.isMitschnitt);
  const settings = getKnowledgeSettings(userId);
  const includeLocalOnly = settings.includeLocalOnly;

  const canonical = isAudio ? getCanonicalTranscriptForNote(userId, noteId) : emptyCanonical();
  const privacy = isAudio ? getNotePrivacy(userId, noteId) : { privacy: null as null, localOnly: false };
  const transcriptView: KnowledgeMitschnittView["transcript"] = isAudio
    ? {
        version: canonical.version,
        text: canonical.hasTranscript ? canonical.text : null,
        createdAt: canonical.createdAt,
        hasTranscript: canonical.hasTranscript,
        speakerLabels: canonical.speakerLabels,
        privacy: privacy.privacy,
        localOnly: privacy.localOnly,
      }
    : emptyTranscriptView();

  const key = `note:${noteId}`;
  const distillate = readDistillates(userId)[key] ?? null;
  const latestJob = getLatestKnowledgeJob(userId, "distillate", key);

  // Aktueller Quell-Hash für die Staleness-Bestimmung (auch wenn die Quelle
  // lokal-only ist und damit gerade nicht freigegeben wäre). Direkt aus dem
  // kanonischen Transkript berechnet – ohne vollständige Quellen-Enumeration.
  let sourceHash: string | null = null;
  if (isAudio && canonical.hasTranscript && canonical.text) {
    sourceHash = computeSourceHash({
      title: note.title,
      date: localDateKey(note.createdAt),
      kind: "audio",
      text: canonical.text,
      segments: canonical.segments,
    });
  }
  const sourceLocalOnly = privacy.localOnly;
  const fresh = Boolean(distillate && sourceHash && distillate.inputSha256 === sourceHash);

  let blockReason: string | null = null;
  if (!isMitschnitt) blockReason = "NOT_A_MITSCHNITT";
  else if (!canonical.hasTranscript || !canonical.text) blockReason = "TRANSCRIPT_NOT_READY";
  else if (sourceLocalOnly && !includeLocalOnly) blockReason = "LOCAL_ONLY_EXCLUDED";
  else if (!settings.aiProvider) blockReason = "AI_PROVIDER_NOT_SET";
  else if (!settings.hasAiKey) blockReason = "AI_KEY_MISSING";

  let evaluationStatus: KnowledgeEvaluationStatus;
  if (latestJob?.status === "running") evaluationStatus = "running";
  else if (latestJob?.status === "pending") evaluationStatus = "queued";
  else if (latestJob?.status === "failed") evaluationStatus = "failed";
  else if (distillate) evaluationStatus = fresh ? "done" : "stale";
  else evaluationStatus = "idle";

  const units: DistilledUnit[] = distillate ? distillate.units : [];
  const evaluation: KnowledgeMitschnittEvaluation = {
    status: evaluationStatus,
    error:
      evaluationStatus === "failed"
        ? latestJob?.error || "Die Auswertung ist fehlgeschlagen."
        : null,
    canEvaluate: blockReason === null,
    blockReason,
    autoEvaluate: settings.autoEvaluateMitschnitte,
    provider: distillate?.provider ?? settings.aiProvider,
    model: distillate?.model ?? resolveSynthesisModel(userId, settings.aiProvider),
    generatedAt: distillate?.generatedAt ?? null,
    summary: distillate?.summary ?? null,
    participants: distillate?.participants ?? [],
    occasion: distillate?.occasion ?? null,
    units,
    dossier: {
      facts: units.filter((unit) => unit.type === "fact"),
      decisions: units.filter((unit) => unit.type === "decision"),
      openQuestions: units.filter((unit) => unit.type === "open_question"),
      actionItems: units.filter((unit) => unit.type === "action_item"),
    },
    taskSuggestions: getTaskSuggestionSummaryForSource(userId, key),
  };

  return {
    noteId: note.id,
    isMitschnitt,
    occasion: note.occasion ?? null,
    participants: parseParticipantsJson(note.participantsJson),
    transcript: transcriptView,
    evaluation,
  };
}

export async function evaluateNote(
  userId: string,
  noteId: string
): Promise<{ queued: true; alreadyQueued: boolean }> {
  const note = getOwnedNote(userId, noteId);
  if (!note) throw error(404, "NOTE_NOT_FOUND", "Notiz nicht gefunden.");
  if (note.kind !== "audio" || !note.isMitschnitt) {
    throw error(409, "NOT_A_MITSCHNITT", "Nur als Mitschnitt markierte Audio-Notizen können ausgewertet werden.");
  }
  const canonical = getCanonicalTranscriptForNote(userId, noteId);
  if (!canonical.hasTranscript || !canonical.text) {
    throw error(409, "TRANSCRIPT_NOT_READY", "Für diese Notiz liegt noch kein Transkript vor.");
  }
  const settings = getKnowledgeSettings(userId);
  const privacy = getNotePrivacy(userId, noteId);
  if (privacy.localOnly && !settings.includeLocalOnly) {
    throw error(
      409,
      "LOCAL_ONLY_EXCLUDED",
      "Diese Aufnahme ist lokal-only. Bitte zuerst „Lokal-only Quellen einbeziehen“ in den Wissens-Einstellungen aktivieren."
    );
  }
  if (!settings.aiProvider) {
    throw new AiFailure({
      code: "AI_PROVIDER_NOT_SET",
      httpStatus: 400,
      message: "Bitte in den Einstellungen einen KI-Anbieter auswählen und einen API-Schlüssel hinterlegen.",
    });
  }
  if (!settings.hasAiKey) {
    throw new AiFailure({
      code: "AI_KEY_MISSING",
      httpStatus: 400,
      provider: settings.aiProvider,
      message: `Kein API-Schlüssel für ${AI_PROVIDER_LABELS[settings.aiProvider]} hinterlegt. Bitte zuerst in den KI-Einstellungen hinzufügen.`,
    });
  }
  const result = await enqueueDistillate(userId, `note:${noteId}`);
  return { queued: true, alreadyQueued: result.alreadyQueued };
}

export interface DistillateUnitPatch {
  text?: string;
  type?: DistilledUnitType;
  owner?: string | null;
  dueDate?: string | null;
}

export async function updateDistillateUnit(
  userId: string,
  noteId: string,
  unitId: string,
  patch: DistillateUnitPatch
): Promise<KnowledgeMitschnittView> {
  const note = getOwnedNote(userId, noteId);
  if (!note) throw error(404, "NOTE_NOT_FOUND", "Notiz nicht gefunden.");
  const key = `note:${noteId}`;
  if (typeof unitId !== "string" || !unitId || unitId.length > 100) {
    throw error(404, "UNIT_NOT_FOUND", "Aussage nicht gefunden.");
  }
  const update: Partial<DistilledUnit> = {};
  if (patch.text !== undefined) {
    const text = typeof patch.text === "string" ? patch.text.trim() : "";
    if (!text || text.length > 4000) {
      throw error(400, "KNOWLEDGE_UNIT_INVALID", "Der Text muss 1 bis 4000 Zeichen lang sein.");
    }
    update.text = text;
  }
  if (patch.type !== undefined) {
    if (!(DISTILLED_UNIT_TYPES as readonly string[]).includes(patch.type)) {
      throw error(400, "KNOWLEDGE_UNIT_INVALID", "Unbekannter Aussagentyp.");
    }
    update.type = patch.type;
  }
  if (patch.owner !== undefined) {
    if (patch.owner === null) update.owner = null;
    else {
      const owner = typeof patch.owner === "string" ? patch.owner.trim() : "";
      if (owner.length > 120) throw error(400, "KNOWLEDGE_UNIT_INVALID", "Der Verantwortliche ist zu lang.");
      update.owner = owner ? owner : null;
    }
  }
  if (patch.dueDate !== undefined) {
    if (patch.dueDate === null) update.dueDate = null;
    else {
      const dueDate = typeof patch.dueDate === "string" ? patch.dueDate.trim() : "";
      if (!isValidIsoDate(dueDate)) {
        throw error(400, "KNOWLEDGE_UNIT_INVALID", "Das Fälligkeitsdatum muss dem Format YYYY-MM-DD entsprechen.");
      }
      update.dueDate = dueDate;
    }
  }
  const hasChanges = Object.keys(update).length > 0;
  await mutateDistillates(userId, (items) => {
    const distillate = items[key];
    if (!distillate) throw error(404, "DISTILLATE_NOT_FOUND", "Für diese Notiz liegt noch kein Destillat vor.");
    const unit = distillate.units.find((candidate) => candidate.id === unitId);
    if (!unit) throw error(404, "UNIT_NOT_FOUND", "Aussage nicht gefunden.");
    if (hasChanges) {
      Object.assign(unit, update);
      unit.userEdited = true;
    }
  });
  if (hasChanges) {
    await commitKnowledgeVault(userId, "Wissens-Destillat manuell bearbeitet");
  }
  return getMitschnittNoteView(userId, noteId);
}

export function getKnowledgeSourceView(userId: string, sourceKey: string): KnowledgeSourceView {
  if (!isKnowledgeSourceKey(sourceKey)) {
    throw error(400, "KNOWLEDGE_SOURCE_KEY_INVALID", "Ungültiger Quellenschlüssel.");
  }
  const source = getKnowledgeSourceByKey(userId, sourceKey, { includeLocalOnly: true });
  if (!source) throw error(404, "KNOWLEDGE_SOURCE_NOT_FOUND", "Quelle nicht gefunden.");
  return buildKnowledgeSourceView(source);
}

/* --------------------------------- KI-Wiki --------------------------------- */

function toCorrectionAudit(correction: StoredKnowledgeCorrection): CorrectionAudit {
  return {
    id: correction.id,
    pagePath: correction.pagePath,
    mode: correction.mode,
    blockId: correction.blockId ?? null,
    selectedText: correction.selectedText ?? null,
    feedback: correction.feedback,
    originalText: correction.originalText,
    proposedText: correction.proposedText,
    explanation: correction.explanation,
    userEvidence: correction.userEvidence ?? null,
    status: correction.status,
    createdAt: correction.createdAt,
    resolvedAt: correction.resolvedAt ?? null,
    sourceGeneratedAt: correction.sourceGeneratedAt ?? null,
  };
}

function sortedCorrections(corrections: StoredKnowledgeCorrection[]): CorrectionAudit[] {
  return [...corrections]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    .map(toCorrectionAudit);
}

function normalizeWikiPath(rawPath: string, code = "VAULT_PATH_INVALID"): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw error(400, code, "Ungültiger Wiki-Pfad.");
  }
  try {
    return assertDerivedPath(rawPath.trim());
  } catch {
    throw error(400, code, "Ungültiger Wiki-Pfad.");
  }
}

export function getAiWikiPageView(userId: string, rawPagePath: string): KnowledgeWikiPageResponse {
  const safe = normalizeWikiPath(rawPagePath);
  const parsedPath = parseEntityWikiPath(safe);
  const emptyGeneration: KnowledgeWikiPageResponse["generation"] = {
    status: "none",
    error: null,
    provider: null,
    model: null,
    generatedAt: null,
  };
  if (!parsedPath) {
    return {
      supported: false,
      entity: null,
      page: null,
      generation: emptyGeneration,
      corrections: [],
    };
  }

  const settings = getKnowledgeSettings(userId);
  const storedPage = readWikiPages(userId)[safe] ?? null;
  const pageCorrections = readCorrections(userId).filter((correction) => correction.pagePath === safe);
  const context = buildWikiContext(userId, settings.includeLocalOnly);
  const liveEntity = context.entities.find((entity) => entityWikiPath(entity) === safe) ?? null;
  const latestJob = getLatestKnowledgeJob(userId, "wiki", safe);
  const auditCorrections = sortedCorrections(pageCorrections);
  const acceptedCorrections = pageCorrections.filter((correction) => correction.status === "accepted");

  const entityDto = liveEntity
    ? {
        id: liveEntity.id,
        name: liveEntity.name,
        type: liveEntity.type,
        slug: liveEntity.slug,
        pagePath: safe,
      }
    : storedPage
      ? { ...storedPage.entity, pagePath: safe }
      : null;

  const generationFromJob = (
    base: { provider: string | null; model: string | null; generatedAt: string | null },
    stale: boolean
  ): KnowledgeWikiPageResponse["generation"] => {
    if (latestJob?.status === "running") {
      return { status: "running", error: null, ...base };
    }
    if (latestJob?.status === "pending") {
      return { status: "queued", error: null, ...base };
    }
    if (latestJob?.status === "failed") {
      return {
        status: "failed",
        error: latestJob.error || "Die KI-Wiki-Generierung ist fehlgeschlagen.",
        ...base,
      };
    }
    if (storedPage) {
      return { status: stale ? "stale" : "ready", error: null, ...base };
    }
    return { status: "none", error: null, provider: null, model: null, generatedAt: null };
  };

  if (!storedPage) {
    return {
      supported: true,
      entity: entityDto,
      page: null,
      generation: generationFromJob({ provider: null, model: null, generatedAt: null }, false),
      corrections: auditCorrections,
    };
  }

  const entityForView = liveEntity ?? storedPage.entity;
  const stale = isStoredWikiPageStale(storedPage, context);
  const overlay = applyAcceptedCorrections(
    {
      summary: storedPage.summary,
      prose: storedPage.prose,
      steckbrief: storedPage.steckbrief,
      conflicts: storedPage.conflicts,
    },
    acceptedCorrections
  );
  const page: AiWikiPageView = {
    pagePath: safe,
    entity: {
      id: entityForView.id,
      name: entityForView.name,
      type: entityForView.type,
      slug: entityForView.slug,
    },
    generatedAt: storedPage.generatedAt,
    provider: storedPage.provider,
    model: storedPage.model,
    stale,
    coverage: storedPage.coverage,
    summary: overlay.summary,
    prose: overlay.prose,
    steckbrief: overlay.steckbrief,
    conflicts: overlay.conflicts,
    corrections: { accepted: acceptedCorrections.length },
  };
  return {
    supported: true,
    entity: entityDto,
    page,
    generation: generationFromJob(
      { provider: storedPage.provider, model: storedPage.model, generatedAt: storedPage.generatedAt },
      stale
    ),
    corrections: auditCorrections,
  };
}

export async function buildAiWiki(
  userId: string,
  input: { pagePath?: string; all?: boolean }
): Promise<{ queued: number; pagePaths: string[] }> {
  if (input.all === true) {
    const targets = listEntityPageTargets(userId);
    const pagePaths: string[] = [];
    for (const target of targets) {
      await enqueueWikiPage(userId, target.pagePath);
      pagePaths.push(target.pagePath);
    }
    return { queued: pagePaths.length, pagePaths };
  }
  const rawPath = typeof input.pagePath === "string" ? input.pagePath.trim() : "";
  if (!rawPath) {
    throw error(400, "KNOWLEDGE_WIKI_PATH_INVALID", "Bitte pagePath angeben oder all=true setzen.");
  }
  const safe = normalizeWikiPath(rawPath, "KNOWLEDGE_WIKI_PATH_INVALID");
  if (!parseEntityWikiPath(safe)) {
    throw error(400, "KNOWLEDGE_WIKI_PATH_INVALID", "Nur Entitätsseiten können KI-generiert werden.");
  }
  const target = listEntityPageTargets(userId).find((candidate) => candidate.pagePath === safe);
  if (!target) throw error(404, "ENTITY_NOT_FOUND", "Entität nicht gefunden.");
  await enqueueWikiPage(userId, safe);
  return { queued: 1, pagePaths: [safe] };
}

/* ------------------------------- Korrekturen -------------------------------- */

export interface ProposeCorrectionInput {
  pagePath: string;
  mode: KnowledgeCorrectionMode;
  blockId?: string;
  selectedText?: string;
  feedback: string;
  userEvidence?: string;
}

interface CorrectionPromptBlock {
  id: string;
  label: string | null;
  text: string;
}

export async function proposeKnowledgeCorrection(
  userId: string,
  input: ProposeCorrectionInput
): Promise<{ correction: CorrectionAudit }> {
  if (input.mode !== "replace" && input.mode !== "add") {
    throw error(400, "KNOWLEDGE_CORRECTION_INVALID", "Unbekannter Korrektur-Modus.");
  }
  const safe = normalizeWikiPath(input.pagePath, "KNOWLEDGE_WIKI_PATH_INVALID");
  if (!parseEntityWikiPath(safe)) {
    throw error(400, "KNOWLEDGE_WIKI_PATH_INVALID", "Korrekturen sind nur für Entitätsseiten möglich.");
  }
  const feedback = typeof input.feedback === "string" ? input.feedback.trim() : "";
  if (!feedback || feedback.length > 2000) {
    throw error(400, "KNOWLEDGE_CORRECTION_INVALID", "Feedback muss 1 bis 2000 Zeichen lang sein.");
  }
  const userEvidence =
    typeof input.userEvidence === "string" && input.userEvidence.trim()
      ? input.userEvidence.trim().slice(0, 2000)
      : null;

  const storedPage = readWikiPages(userId)[safe];
  if (!storedPage) {
    throw error(
      409,
      "KNOWLEDGE_WIKI_PAGE_MISSING",
      "Für diese Seite liegt noch keine KI-Wiki-Seite vor. Bitte zuerst die Seite generieren."
    );
  }
  // Lokal-only-Schutz gilt auch für den Korrektur-Aufruf: Belege und
  // Blockinhalte aus nicht freigegebenen Quellen dürfen nicht an die Cloud-KI
  // gehen. `add` sendet keinen Blocktext; `replace` braucht den Block und wird
  // daher blockiert, wenn er eine nicht freigegebene Quelle belegt.
  const settings = getKnowledgeSettings(userId);
  const eligibleSourceKeys = new Set(
    collectKnowledgeSources(userId, settings.includeLocalOnly).sources.map((source) => source.key)
  );
  const existingCorrections = readCorrections(userId).filter((correction) => correction.pagePath === safe);
  const accepted = existingCorrections.filter((correction) => correction.status === "accepted");
  const rendered = applyAcceptedCorrections(
    {
      summary: storedPage.summary,
      prose: storedPage.prose,
      steckbrief: storedPage.steckbrief,
      conflicts: storedPage.conflicts,
    },
    accepted
  );
  const renderedBlocks = allWikiBlocks(rendered);

  let block: CorrectionPromptBlock | null = null;
  let selectedText: string | null = null;
  let originalText = "";
  let storedBlockId: string | null = null;

  if (input.mode === "replace") {
    const blockId = typeof input.blockId === "string" ? input.blockId.trim() : "";
    if (!blockId) {
      throw error(400, "KNOWLEDGE_CORRECTION_INVALID", "Für eine Ersetzung muss blockId angegeben werden.");
    }
    const selected = typeof input.selectedText === "string" ? input.selectedText : "";
    if (!selected.trim()) {
      throw error(400, "KNOWLEDGE_CORRECTION_INVALID", "Für eine Ersetzung muss selectedText angegeben werden.");
    }
    const found = renderedBlocks.find((candidate) => candidate.id === blockId);
    if (!found) {
      throw error(404, "KNOWLEDGE_BLOCK_NOT_FOUND", "Der Block existiert auf der aktuellen Seite nicht.");
    }
    if (!blockContainsSelection(found.text, selected)) {
      throw error(
        400,
        "KNOWLEDGE_SELECTION_INVALID",
        "Die Auswahl kommt im aktuellen Block nicht vor. Bitte Text innerhalb des Blocks markieren."
      );
    }
    if (found.citations.some((citation) => !eligibleSourceKeys.has(citation.sourceKey))) {
      throw error(
        409,
        "LOCAL_ONLY_EXCLUDED",
        "Dieser Block belegt eine lokal-only Quelle. Bitte zuerst „Lokal-only Quellen einbeziehen“ aktivieren."
      );
    }
    block = { id: found.id, label: found.label ?? null, text: found.text };
    selectedText = selected;
    originalText = found.text;
    storedBlockId = found.id;
  } else {
    const blockId = typeof input.blockId === "string" ? input.blockId.trim() : "";
    const candidate = blockId ? renderedBlocks.find((entry) => entry.id === blockId) : undefined;
    // Als Kontext nur Blöcke senden, deren Belege aktuell freigegeben sind.
    const found =
      candidate && candidate.citations.every((citation) => eligibleSourceKeys.has(citation.sourceKey))
        ? candidate
        : undefined;
    if (found) {
      block = { id: found.id, label: found.label ?? null, text: found.text };
      originalText = found.text;
      storedBlockId = found.id;
    } else {
      originalText = "";
      storedBlockId = null;
    }
  }

  const eligibleCitations = renderedBlocks
    .flatMap((candidate) => candidate.citations)
    .filter((citation) => eligibleSourceKeys.has(citation.sourceKey));
  const blockCitations = block ? renderedBlocks.find((candidate) => candidate.id === block?.id)?.citations ?? [] : [];
  const evidenceSource = blockCitations.length > 0 ? blockCitations : eligibleCitations.slice(0, 12);
  const evidence = evidenceSource.map((citation) => ({
    sourceTitle: citation.sourceTitle,
    sourceDate: citation.sourceDate,
    quote: citation.quote,
  }));

  const aiResult = await completeForUser(userId, {
    purpose: "synthesis",
    messages: buildCorrectionMessages({
      entity: {
        name: storedPage.entity.name,
        type: storedPage.entity.type,
        slug: storedPage.entity.slug,
      },
      pagePath: safe,
      mode: input.mode,
      block,
      selectedText,
      feedback,
      userEvidence,
      evidence,
    }),
    temperature: 0.2,
    maxTokens: 2048,
  });

  let parsed: { correctedText: string; explanation: string };
  try {
    parsed = parseCorrectionResponse(aiResult.content);
  } catch (parseError) {
    throw error(
      502,
      "KNOWLEDGE_AI_INVALID",
      parseError instanceof Error ? parseError.message : "Die KI-Antwort war ungültig."
    );
  }

  const now = new Date().toISOString();
  const correction: StoredKnowledgeCorrection = {
    id: uuid(),
    pagePath: safe,
    mode: input.mode,
    blockId: storedBlockId,
    selectedText,
    feedback,
    originalText,
    proposedText: parsed.correctedText,
    explanation: parsed.explanation,
    userEvidence,
    status: "proposed",
    createdAt: now,
    resolvedAt: null,
    sourceGeneratedAt: storedPage.generatedAt,
    provider: aiResult.provider,
    model: aiResult.model,
  };
  await mutateCorrections(userId, (items) => {
    items.push(correction);
  });
  await commitKnowledgeVault(userId, `Korrekturvorschlag für ${safe}`);
  return { correction: toCorrectionAudit(correction) };
}

export async function acceptKnowledgeCorrection(
  userId: string,
  correctionId: string
): Promise<{ correction: CorrectionAudit; page: AiWikiPageView }> {
  const existing = readCorrections(userId).find((correction) => correction.id === correctionId);
  if (!existing) throw error(404, "KNOWLEDGE_CORRECTION_NOT_FOUND", "Korrektur nicht gefunden.");
  if (existing.status === "rejected") {
    throw error(409, "KNOWLEDGE_CORRECTION_RESOLVED", "Diese Korrektur wurde bereits abgelehnt.");
  }
  let updated: StoredKnowledgeCorrection = existing;
  if (existing.status === "proposed") {
    const resolvedAt = new Date().toISOString();
    updated = await mutateCorrections(userId, (items) => {
      const target = items.find((correction) => correction.id === correctionId);
      if (!target) throw error(404, "KNOWLEDGE_CORRECTION_NOT_FOUND", "Korrektur nicht gefunden.");
      if (target.status === "rejected") {
        throw error(409, "KNOWLEDGE_CORRECTION_RESOLVED", "Diese Korrektur wurde bereits abgelehnt.");
      }
      if (target.status === "proposed") {
        target.status = "accepted";
        target.resolvedAt = resolvedAt;
      }
      return { ...target };
    });
    await commitKnowledgeVault(userId, "Nutzerkorrektur übernommen");
  }
  const response = getAiWikiPageView(userId, updated.pagePath);
  if (!response.page) {
    throw error(409, "KNOWLEDGE_WIKI_PAGE_MISSING", "Die Seite existiert nicht mehr; die Korrektur wurde gespeichert.");
  }
  return { correction: toCorrectionAudit(updated), page: response.page };
}

export async function rejectKnowledgeCorrection(
  userId: string,
  correctionId: string
): Promise<{ correction: CorrectionAudit }> {
  const existing = readCorrections(userId).find((correction) => correction.id === correctionId);
  if (!existing) throw error(404, "KNOWLEDGE_CORRECTION_NOT_FOUND", "Korrektur nicht gefunden.");
  if (existing.status === "accepted") {
    throw error(409, "KNOWLEDGE_CORRECTION_RESOLVED", "Diese Korrektur wurde bereits übernommen.");
  }
  if (existing.status === "rejected") {
    return { correction: toCorrectionAudit(existing) };
  }
  const resolvedAt = new Date().toISOString();
  const updated = await mutateCorrections(userId, (items) => {
    const target = items.find((correction) => correction.id === correctionId);
    if (!target) throw error(404, "KNOWLEDGE_CORRECTION_NOT_FOUND", "Korrektur nicht gefunden.");
    if (target.status === "accepted") {
      throw error(409, "KNOWLEDGE_CORRECTION_RESOLVED", "Diese Korrektur wurde bereits übernommen.");
    }
    if (target.status === "proposed") {
      target.status = "rejected";
      target.resolvedAt = resolvedAt;
    }
    return { ...target };
  });
  await commitKnowledgeVault(userId, "Korrekturvorschlag abgelehnt");
  return { correction: toCorrectionAudit(updated) };
}

export function listKnowledgeCorrections(
  userId: string,
  rawPagePath?: string
): { items: CorrectionAudit[] } {
  let safe: string | null = null;
  if (rawPagePath !== undefined && rawPagePath !== "") {
    safe = normalizeWikiPath(rawPagePath);
  }
  const items = readCorrections(userId).filter(
    (correction) => safe === null || correction.pagePath === safe
  );
  return { items: sortedCorrections(items) };
}

/* ---------------------------------- Graph ---------------------------------- */

export interface KnowledgeGraphQuery {
  focusPath?: string;
  focus?: string;
  depth?: number;
  types?: string[];
  source?: string;
  from?: string;
  to?: string;
}

const MAX_GRAPH_EVIDENCE = 8;

function compareDistillatesForGraph(a: KnowledgeDistillate, b: KnowledgeDistillate): number {
  if (a.sourceDate && b.sourceDate && a.sourceDate !== b.sourceDate) return b.sourceDate.localeCompare(a.sourceDate);
  if (a.sourceDate && !b.sourceDate) return -1;
  if (!a.sourceDate && b.sourceDate) return 1;
  return a.sourceKey.localeCompare(b.sourceKey);
}

export function getKnowledgeGraph(userId: string, query: KnowledgeGraphQuery): KnowledgeGraphView {
  let allowedTypes: Set<EntityType> | null = null;
  if (query.types !== undefined) {
    if (!Array.isArray(query.types)) throw error(400, "KNOWLEDGE_GRAPH_FILTER_INVALID", "Ungültiger Typfilter.");
    for (const type of query.types) {
      if (!isEntityType(type)) throw error(400, "KNOWLEDGE_GRAPH_FILTER_INVALID", `Unbekannter Entitätstyp: ${type}`);
    }
    if (query.types.length > 0) allowedTypes = new Set(query.types as EntityType[]);
  }
  const from = query.from ?? null;
  const to = query.to ?? null;
  for (const [label, value] of [
    ["from", from],
    ["to", to],
  ] as const) {
    if (value !== null && !isValidIsoDate(value)) {
      throw error(400, "KNOWLEDGE_GRAPH_FILTER_INVALID", `Datum ${label} muss YYYY-MM-DD sein.`);
    }
  }
  if (query.depth !== undefined && query.depth !== 1 && query.depth !== 2) {
    throw error(400, "KNOWLEDGE_GRAPH_FILTER_INVALID", "depth muss 1 oder 2 sein.");
  }
  const sourceFilter = typeof query.source === "string" && query.source.trim() ? query.source.trim() : null;

  const settings = getKnowledgeSettings(userId);
  const collection = collectKnowledgeSources(userId, settings.includeLocalOnly);
  const eligibleKeys = new Set(collection.sources.map((source) => source.key));
  const distillates = Object.values(readDistillates(userId))
    .filter((distillate) => eligibleKeys.has(distillate.sourceKey))
    .sort(compareDistillatesForGraph);
  const entities = listEffectiveEntityViews(userId);
  const wikiPages = readWikiPages(userId);

  // Auflösung der Entitätsnennungen gegen die effektive Entitätsliste
  // (Name/Alias + Typ). Nur aufgelöste Entitäten zählen.
  const byTypeLabel = new Map<string, EffectiveEntityView>();
  for (const entity of entities) {
    if (allowedTypes && !allowedTypes.has(entity.type)) continue;
    for (const label of [entity.name, ...entity.aliases, ...entity.explicitLabels]) {
      const normalized = normalizeEntityLabel(label);
      if (!normalized) continue;
      const key = `${entity.type}\u0000${normalized}`;
      if (!byTypeLabel.has(key)) byTypeLabel.set(key, entity);
    }
  }

  const nodeEvidenceCount = new Map<string, number>();
  interface PairAccumulator {
    a: string;
    b: string;
    evidence: KnowledgeGraphEvidence[];
  }
  const pairs = new Map<string, PairAccumulator>();

  for (const distillate of distillates) {
    if (sourceFilter && distillate.sourceKey !== sourceFilter) continue;
    if (from !== null || to !== null) {
      if (!distillate.sourceDate) continue;
      if (from !== null && distillate.sourceDate < from) continue;
      if (to !== null && distillate.sourceDate > to) continue;
    }
    for (const unit of distillate.units) {
      const resolved = new Map<string, EffectiveEntityView>();
      for (const mention of unit.entities) {
        const key = `${mention.type}\u0000${normalizeEntityLabel(mention.name)}`;
        const entity = byTypeLabel.get(key);
        if (!entity) continue;
        resolved.set(entity.id, entity);
      }
      if (resolved.size === 0) continue;
      for (const entityId of resolved.keys()) {
        nodeEvidenceCount.set(entityId, (nodeEvidenceCount.get(entityId) ?? 0) + 1);
      }
      if (resolved.size < 2) continue;
      const ids = [...resolved.keys()].sort();
      for (let i = 0; i < ids.length; i += 1) {
        for (let j = i + 1; j < ids.length; j += 1) {
          const a = ids[i];
          const b = ids[j];
          const pairKey = `${a}|${b}`;
          let accumulator = pairs.get(pairKey);
          if (!accumulator) {
            accumulator = { a, b, evidence: [] };
            pairs.set(pairKey, accumulator);
          }
          accumulator.evidence.push({
            sourceKey: distillate.sourceKey,
            sourceTitle: distillate.sourceTitle,
            sourceDate: distillate.sourceDate,
            unitId: unit.id,
            text: unit.text,
            quote: unit.quote,
            anchor: unit.anchor,
            noteId: distillate.noteId,
          });
        }
      }
    }
  }

  const nodeById = new Map<string, KnowledgeGraphNode>();
  for (const entity of entities) {
    if (allowedTypes && !allowedTypes.has(entity.type)) continue;
    const evidenceCount = nodeEvidenceCount.get(entity.id) ?? 0;
    if (evidenceCount <= 0) continue;
    const wikiPath = entityWikiPath(entity);
    nodeById.set(entity.id, {
      id: entity.id,
      label: entity.name,
      type: entity.type,
      wikiPath,
      hasWikiPage: Boolean(wikiPages[wikiPath]),
      evidenceCount,
    });
  }

  let edges: KnowledgeGraphEdge[] = [];
  for (const [pairKey, accumulator] of pairs) {
    if (!nodeById.has(accumulator.a) || !nodeById.has(accumulator.b)) continue;
    const weight = accumulator.evidence.length;
    if (weight <= 0) continue;
    edges.push({
      id: pairKey,
      source: accumulator.a,
      target: accumulator.b,
      weight,
      evidence: accumulator.evidence.slice(0, MAX_GRAPH_EVIDENCE),
    });
  }
  edges.sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id));

  let nodes: KnowledgeGraphNode[] = [...nodeById.values()].sort(
    (a, b) => a.label.localeCompare(b.label, "de") || a.id.localeCompare(b.id)
  );
  const totalNodes = nodes.length;
  const totalEdges = edges.length;

  // Fokus auflösen (Pfad, ID oder Name/Alias).
  let focusEntity: EffectiveEntityView | null = null;
  const focusPath = typeof query.focusPath === "string" ? query.focusPath.trim() : "";
  const focusRaw = typeof query.focus === "string" ? query.focus.trim() : "";
  if (focusPath) {
    focusEntity = entities.find((entity) => entityWikiPath(entity) === focusPath) ?? null;
  } else if (focusRaw) {
    focusEntity =
      entities.find((entity) => entity.id === focusRaw) ??
      entities.find((entity) => entityWikiPath(entity) === focusRaw) ??
      null;
    if (!focusEntity) {
      const normalized = normalizeEntityLabel(focusRaw);
      focusEntity =
        entities.find((entity) =>
          [entity.name, ...entity.aliases, ...entity.explicitLabels].some(
            (label) => normalizeEntityLabel(label) === normalized
          )
        ) ?? null;
    }
  }

  if (!focusPath && !focusRaw) {
    return { nodes, edges, focusNodeId: null, totalNodes, totalEdges };
  }
  if (!focusEntity) {
    return { nodes: [], edges: [], focusNodeId: null, totalNodes, totalEdges };
  }
  const focusId = focusEntity.id;
  if (allowedTypes && !allowedTypes.has(focusEntity.type)) {
    return { nodes: [], edges: [], focusNodeId: focusId, totalNodes, totalEdges };
  }
  if (!nodeById.has(focusId)) {
    const wikiPath = entityWikiPath(focusEntity);
    nodeById.set(focusId, {
      id: focusEntity.id,
      label: focusEntity.name,
      type: focusEntity.type,
      wikiPath,
      hasWikiPage: Boolean(wikiPages[wikiPath]),
      evidenceCount: 0,
    });
  }

  const adjacency = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (!adjacency.has(edge.source)) adjacency.set(edge.source, new Set());
    if (!adjacency.has(edge.target)) adjacency.set(edge.target, new Set());
    adjacency.get(edge.source)!.add(edge.target);
    adjacency.get(edge.target)!.add(edge.source);
  }
  const depth = query.depth ?? 1;
  const visited = new Set<string>([focusId]);
  let frontier: string[] = [focusId];
  for (let step = 0; step < depth; step += 1) {
    const next: string[] = [];
    for (const current of frontier) {
      for (const neighbor of adjacency.get(current) ?? []) {
        if (visited.has(neighbor)) continue;
        visited.add(neighbor);
        next.push(neighbor);
      }
    }
    frontier = next;
    if (frontier.length === 0) break;
  }
  const focusNodes = [...nodeById.values()]
    .filter((node) => visited.has(node.id))
    .sort((a, b) => a.label.localeCompare(b.label, "de") || a.id.localeCompare(b.id));
  const focusEdges = edges.filter((edge) => visited.has(edge.source) && visited.has(edge.target));
  return {
    nodes: focusNodes,
    edges: focusEdges,
    focusNodeId: focusId,
    totalNodes,
    totalEdges,
  };
}
