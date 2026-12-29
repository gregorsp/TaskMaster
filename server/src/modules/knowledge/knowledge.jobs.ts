import { and, asc, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { getDb } from "../../db/client.js";
import { knowledgeJobs, notes } from "../../db/schema.js";
import { completeForUser } from "../ai/service.js";
import { AiFailure } from "../ai/types.js";
import { getEntityAiSettings } from "../entities/entity.settings.js";
import { normalizeEntityLabel } from "../entities/entity.types.js";
import { isLegacyMigrated } from "../vault/vault.legacy.js";
import { VaultError } from "../vault/vault.types.js";
import { listEffectiveEntityViews } from "../wiki/wiki.compiler.js";
import {
  KnowledgeAiError,
  applyAcceptedCorrections,
  batchWikiUnits,
  buildKnowledgeChunks,
  buildDistillationMessages,
  buildWikiMessages,
  collectRelevantWikiUnits,
  computeWikiCoverage,
  computeWikiInputFingerprint,
  knownEntitiesFromViews,
  listEntityPageTargets,
  mergeDistillationResults,
  mergeWikiBatches,
  parseDistillationResponse,
  parseEntityWikiPath,
  parseWikiResponse,
  WIKI_BATCH_CHARS,
  type ParsedChunkDistillation,
  type ParsedWikiResponse,
  type WikiUnitRef,
} from "./knowledge.ai.js";
import { collectKnowledgeSources, parseKnowledgeSourceKey } from "./knowledge.sources.js";
import {
  commitKnowledgeVault,
  getKnowledgeSettings,
  mutateDistillates,
  mutateWikiPages,
  readWikiPages,
  readCorrections,
  readDistillates,
} from "./knowledge.store.js";
import {
  createCanonicalTranscriptVersion,
  type NoteTranscriptOrigin,
  type NoteTranscriptVersionRow,
} from "./knowledge.transcripts.js";
import {
  KNOWLEDGE_JOB_KINDS,
  type KnowledgeDistillate,
  type KnowledgeJobKind,
  type KnowledgeJobStatus,
  type KnowledgeParticipant,
  type StoredKnowledgeWikiPage,
} from "./knowledge.types.js";

/**
 * Persistenter Scheduler der Wissens-KI (`knowledge_jobs`).
 *
 * - Intervall ~2 s, ein Worker, sequenzielle Abarbeitung. `running`-Jobs werden
 *   beim Start auf `pending` zurückgesetzt.
 * - Ein Zielschlüssel wird nicht doppelt eingereiht, solange ein Job dafür
 *   pending/running ist.
 * - Jobfehler werden sichtbar am Job gespeichert; bereits gespeicherte
 *   Destillate/Seiten bleiben erhalten und werden beim Lesen als `stale`
 *   erkannt.
 * - Nach einem Destillat werden leere Mitschnitt-Metadaten (Anlass,
 *   Teilnehmende) befüllt – manuelle Werte nie überschrieben, nie Aufgaben
 *   angelegt.
 */

export type KnowledgeJobRow = typeof knowledgeJobs.$inferSelect;

export class KnowledgeJobError extends Error {
  readonly code: string;
  constructor(message: string, code = "KNOWLEDGE_JOB_FAILED") {
    super(message);
    this.name = "KnowledgeJobError";
    this.code = code;
  }
}

export interface EnqueueKnowledgeJobResult {
  id: string;
  created: boolean;
  alreadyQueued: boolean;
  status: KnowledgeJobStatus;
}

const SCHEDULER_INTERVAL_MS = 2_000;
const MAX_JOBS_PER_TICK = 200;

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let queueChain: Promise<unknown> = Promise.resolve();

function enqueueQueueRun<T>(task: () => Promise<T>): Promise<T> {
  const run = queueChain.then(task, task);
  queueChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function isKnowledgeJobKind(value: unknown): value is KnowledgeJobKind {
  return typeof value === "string" && (KNOWLEDGE_JOB_KINDS as readonly string[]).includes(value);
}

function truncateError(value: string, maxLength = 500): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return "Die Verarbeitung ist fehlgeschlagen.";
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}\u2026`;
}

function safeJobError(error: unknown): string {
  if (error instanceof AiFailure) return truncateError(error.message || "Die KI-Anfrage ist fehlgeschlagen.");
  if (error instanceof KnowledgeAiError) return truncateError(error.message);
  if (error instanceof KnowledgeJobError) return truncateError(error.message);
  if (error instanceof VaultError) return truncateError(error.message);
  return "Die Wissens-Verarbeitung ist fehlgeschlagen.";
}

/* ------------------------------ Einreihen/Jobs ----------------------------- */

/**
 * Reiht einen Job ein, sofern nicht bereits ein pending/running-Job für
 * denselben Nutzer, dieselbe Art und denselben Zielschlüssel existiert.
 */
export async function enqueueKnowledgeJob(
  userId: string,
  kind: KnowledgeJobKind,
  targetKey: string
): Promise<EnqueueKnowledgeJobResult> {
  if (!isKnowledgeJobKind(kind)) {
    throw new VaultError(400, "KNOWLEDGE_JOB_INVALID", "Unbekannter Job-Typ.");
  }
  const target = typeof targetKey === "string" ? targetKey.trim() : "";
  if (!target || target.length > 1000 || /[\u0000-\u001f\u007f]/.test(target)) {
    throw new VaultError(400, "KNOWLEDGE_JOB_TARGET_INVALID", "Ungültiges Job-Ziel.");
  }
  const db = getDb();
  const existing = db
    .select()
    .from(knowledgeJobs)
    .where(
      and(
        eq(knowledgeJobs.userId, userId),
        eq(knowledgeJobs.kind, kind),
        eq(knowledgeJobs.targetKey, target),
        inArray(knowledgeJobs.status, ["pending", "running"])
      )
    )
    .orderBy(asc(knowledgeJobs.createdAt), asc(knowledgeJobs.id))
    .limit(1)
    .get();
  if (existing) {
    return {
      id: existing.id,
      created: false,
      alreadyQueued: true,
      status: existing.status as KnowledgeJobStatus,
    };
  }
  const now = new Date();
  const row: KnowledgeJobRow = {
    id: uuid(),
    userId,
    kind,
    targetKey: target,
    status: "pending",
    error: null,
    attempts: 0,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    updatedAt: now,
  };
  db.insert(knowledgeJobs).values(row).run();
  return { id: row.id, created: true, alreadyQueued: false, status: "pending" };
}

export async function enqueueDistillate(
  userId: string,
  sourceKey: string
): Promise<EnqueueKnowledgeJobResult> {
  if (!parseKnowledgeSourceKey(sourceKey)) {
    throw new VaultError(400, "KNOWLEDGE_SOURCE_KEY_INVALID", "Ungültiger Quellenschlüssel.");
  }
  return enqueueKnowledgeJob(userId, "distillate", sourceKey);
}

export async function enqueueWikiPage(
  userId: string,
  pagePath: string
): Promise<EnqueueKnowledgeJobResult> {
  if (!parseEntityWikiPath(pagePath)) {
    throw new VaultError(400, "KNOWLEDGE_WIKI_PATH_INVALID", "Nur Entitätsseiten können KI-generiert werden.");
  }
  return enqueueKnowledgeJob(userId, "wiki", pagePath);
}

export function getLatestKnowledgeJob(
  userId: string,
  kind: KnowledgeJobKind,
  targetKey: string
): KnowledgeJobRow | null {
  try {
    const row = getDb()
      .select()
      .from(knowledgeJobs)
      .where(
        and(
          eq(knowledgeJobs.userId, userId),
          eq(knowledgeJobs.kind, kind),
          eq(knowledgeJobs.targetKey, targetKey)
        )
      )
      .orderBy(desc(knowledgeJobs.createdAt), desc(knowledgeJobs.id))
      .limit(1)
      .get();
    return row ?? null;
  } catch {
    return null;
  }
}

/** Setzt beim Scheduler-Start hängen gebliebene `running`-Jobs auf `pending`. */
export function resetRunningKnowledgeJobs(): void {
  try {
    const now = new Date();
    getDb()
      .update(knowledgeJobs)
      .set({ status: "pending", startedAt: null, updatedAt: now })
      .where(eq(knowledgeJobs.status, "running"))
      .run();
  } catch {
    // Schema vor Migration 0030: nichts zurückzusetzen.
  }
}

/* -------------------------------- Verarbeitung ------------------------------ */

function parseParticipantsJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  } catch {
    return [];
  }
}

/**
 * Befüllt bei Mitschnitt-Notizen ausschließlich leere Felder (`occasion`,
 * `participants_json`). Manuelle Eingaben bleiben unangetastet; es werden
 * niemals Aufgaben angelegt.
 */
function autoFillNoteMetadata(
  userId: string,
  noteId: string,
  content: { occasion: string | null; participants: KnowledgeParticipant[] }
): void {
  const db = getDb();
  const row = db
    .select({
      id: notes.id,
      kind: notes.kind,
      isMitschnitt: notes.isMitschnitt,
      occasion: notes.occasion,
      participantsJson: notes.participantsJson,
    })
    .from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.userId, userId)))
    .get();
  if (!row || row.kind !== "audio" || !row.isMitschnitt) return;
  const now = new Date();
  const occasion = (content.occasion ?? "").trim();
  if (occasion && (!row.occasion || !row.occasion.trim())) {
    db.update(notes)
      .set({ occasion: occasion.slice(0, 200), updatedAt: now })
      .where(
        and(
          eq(notes.id, noteId),
          eq(notes.userId, userId),
          or(isNull(notes.occasion), eq(notes.occasion, ""))
        )
      )
      .run();
  }
  const existing = parseParticipantsJson(row.participantsJson);
  const names = [
    ...new Set(
      content.participants
        .map((participant) => participant.name.trim())
        .filter((name) => name.length > 0)
    ),
  ].slice(0, 60);
  if (existing.length === 0 && names.length > 0) {
    db.update(notes)
      .set({ participantsJson: JSON.stringify(names), updatedAt: now })
      .where(
        and(
          eq(notes.id, noteId),
          eq(notes.userId, userId),
          or(
            isNull(notes.participantsJson),
            eq(notes.participantsJson, ""),
            eq(notes.participantsJson, "[]")
          )
        )
      )
      .run();
  }
}

/**
 * Im Automatikmodus bleiben vorhandene KI-Wissensseiten nach einer neuen
 * Auswertung nicht auf "veraltet" stehen: Betroffene Entitäten (Nennungen im
 * Destillat, aufgelöst gegen die effektive Entitätsliste) werden automatisch
 * neu generiert. Es werden nur bereits vorhandene KI-Seiten aktualisiert –
 * neue Seiten entstehen weiterhin explizit über "KI-Seite erzeugen" bzw.
 * "Alle KI-Seiten aktualisieren".
 */
async function enqueueAffectedWikiPages(userId: string, distillate: KnowledgeDistillate): Promise<void> {
  const pages = readWikiPages(userId);
  const pageEntries = Object.entries(pages);
  if (pageEntries.length === 0) return;
  const entities = listEffectiveEntityViews(userId);
  const mentionedIds = new Set<string>();
  for (const unit of distillate.units) {
    for (const mention of unit.entities) {
      const normalized = normalizeEntityLabel(mention.name);
      if (!normalized) continue;
      for (const entity of entities) {
        if (entity.type !== mention.type) continue;
        const labels = [entity.name, ...entity.aliases, ...entity.explicitLabels];
        if (labels.some((label) => normalizeEntityLabel(label) === normalized)) {
          mentionedIds.add(entity.id);
        }
      }
    }
    // Zusätzlich direkte Namensnennungen im Aussagentext berücksichtigen,
    // falls das Modell eine bekannte Entität nicht in `entities` aufgeführt hat.
    const haystack = unit.text.toLocaleLowerCase("de-DE");
    for (const entity of entities) {
      if (entity.name.length < 3) continue;
      if (haystack.includes(entity.name.toLocaleLowerCase("de-DE"))) mentionedIds.add(entity.id);
    }
  }
  if (mentionedIds.size === 0) return;
  for (const [pagePath, page] of pageEntries) {
    if (!mentionedIds.has(page.entity.id)) continue;
    try {
      await enqueueWikiPage(userId, pagePath);
    } catch {
      // Ein einzelner Folgejob darf das erfolgreiche Destillat nicht kippen.
    }
  }
}

/**
 * Verarbeitet einen Destillat-Job. Liefert ein Folgeziel, wenn sich die Quelle
 * während der KI-Aufrufe geändert hat (dann wird nach Abschluss erneut
 * eingereiht, damit das Destillat nicht still veraltet stehen bleibt).
 */
async function runDistillateJob(
  userId: string,
  sourceKey: string
): Promise<{ kind: KnowledgeJobKind; targetKey: string } | null> {
  const includeLocalOnly = getEntityAiSettings(userId).includeLocalOnly;
  const collection = collectKnowledgeSources(userId, includeLocalOnly);
  const source = collection.sources.find((candidate) => candidate.key === sourceKey);
  if (!source) {
    if (collection.all.some((candidate) => candidate.key === sourceKey)) {
      throw new KnowledgeJobError(
        "Die Quelle ist lokal-only und „Lokal-only Quellen einbeziehen“ ist ausgeschaltet.",
        "LOCAL_ONLY_EXCLUDED"
      );
    }
    throw new KnowledgeJobError("Die Quelle existiert nicht mehr.", "SOURCE_NOT_FOUND");
  }
  const chunks = buildKnowledgeChunks(source);
  if (chunks.length === 0) {
    throw new KnowledgeJobError("Die Quelle enthält keinen auswertbaren Text.", "SOURCE_EMPTY");
  }
  const knownEntities = knownEntitiesFromViews(listEffectiveEntityViews(userId));
  const parsedChunks: ParsedChunkDistillation[] = [];
  let provider = "unknown";
  let model = "unknown";
  for (let index = 0; index < chunks.length; index += 1) {
    const result = await completeForUser(userId, {
      purpose: "synthesis",
      messages: buildDistillationMessages({
        source: {
          key: source.key,
          sourceType: source.sourceType,
          title: source.title,
          kind: source.kind,
          date: source.date,
          isTranscript: source.isTranscript,
        },
        chunk: chunks[index],
        chunkIndex: index,
        chunkCount: chunks.length,
        knownEntities,
      }),
      temperature: 0.1,
      maxTokens: 8192,
    });
    provider = result.provider;
    model = result.model || "unknown";
    parsedChunks.push(parseDistillationResponse(result.content, chunks[index]));
  }
  const merged = mergeDistillationResults(parsedChunks);
  // Wurde die Quelle während der KI-Aufrufe gelöscht? Dann nichts speichern,
  // damit keine Geister-Destillate zurückbleiben.
  const currentCollection = collectKnowledgeSources(userId, includeLocalOnly);
  if (!currentCollection.all.some((candidate) => candidate.key === sourceKey)) {
    throw new KnowledgeJobError("Die Quelle wurde während der Verarbeitung entfernt.", "SOURCE_NOT_FOUND");
  }
  const distillate: KnowledgeDistillate = {
    sourceKey: source.key,
    sourceType: source.sourceType,
    sourceTitle: source.title,
    sourceKind: source.kind,
    sourceDate: source.date,
    noteId: source.noteId,
    isTranscript: source.isTranscript,
    inputSha256: source.canonicalHash,
    transcriptVersion: source.transcriptVersion,
    provider,
    model,
    generatedAt: new Date().toISOString(),
    summary: merged.summary,
    participants: merged.participants,
    occasion: merged.occasion,
    topics: merged.topics,
    units: merged.units,
    localOnly: source.localOnly,
  };
  await mutateDistillates(userId, (items) => {
    items[source.key] = distillate;
  });
  await commitKnowledgeVault(userId, `Wissens-Destillat aktualisiert (${source.title})`);
  if (source.sourceType === "note" && source.noteId) {
    try {
      autoFillNoteMetadata(userId, source.noteId, merged);
    } catch {
      // Metadaten-Auto-Fill ist Komfort; das Destillat bleibt gespeichert.
    }
  }
  // Quellinhalt während des Laufs geändert? Dann direkt Folgejob einreihen.
  try {
    const current = currentCollection.sources.find((candidate) => candidate.key === sourceKey);
    if (current && current.canonicalHash !== source.canonicalHash) {
      return { kind: "distillate", targetKey: sourceKey };
    }
  } catch {
    // Erneute Enumeration fehlgeschlagen – nächster Sync/Scheduler holt es nach.
  }
  // Automatikmodus: vorhandene KI-Seiten betroffener Entitäten direkt
  // aktualisieren, damit "automatisch alles" nicht auf einen manuellen Klick
  // zur Wiki-Aktualisierung wartet.
  try {
    if (getKnowledgeSettings(userId).autoEvaluateMitschnitte) {
      await enqueueAffectedWikiPages(userId, distillate);
    }
  } catch {
    // Seiten bleiben als veraltet sichtbar; manuelles Aktualisieren funktioniert.
  }
  return null;
}

async function runWikiJob(userId: string, pagePath: string): Promise<void> {
  if (!parseEntityWikiPath(pagePath)) {
    throw new KnowledgeJobError("Nur Entitätsseiten können KI-generiert werden.", "WIKI_PATH_INVALID");
  }
  const target = listEntityPageTargets(userId).find((candidate) => candidate.pagePath === pagePath);
  if (!target) {
    throw new KnowledgeJobError("Die Entitätsseite existiert nicht mehr (Entität entfernt oder umbenannt).", "ENTITY_NOT_FOUND");
  }
  const includeLocalOnly = getEntityAiSettings(userId).includeLocalOnly;
  const collection = collectKnowledgeSources(userId, includeLocalOnly);
  const eligibleByKey = new Map(collection.sources.map((source) => [source.key, source]));
  const distillates = readDistillates(userId);
  const eligibleDistillates = Object.values(distillates).filter((distillate) => eligibleByKey.has(distillate.sourceKey));
  const totalUnits = eligibleDistillates.reduce((sum, distillate) => sum + distillate.units.length, 0);
  const relevant = collectRelevantWikiUnits(target.entity, eligibleDistillates);
  if (relevant.length === 0) {
    throw new KnowledgeJobError(
      "Keine belegten Destillat-Bausteine für diese Entität gefunden. Bitte zuerst die Quellen auswerten.",
      "NO_RELEVANT_UNITS"
    );
  }
  const acceptedCorrections = readCorrections(userId)
    .filter((correction) => correction.pagePath === pagePath && correction.status === "accepted")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const batches = batchWikiUnits(relevant, WIKI_BATCH_CHARS);
  const unitIndex: Map<string, WikiUnitRef> = new Map(relevant.map((ref) => [ref.unitId, ref]));
  const parsedBatches: ParsedWikiResponse[] = [];
  let provider = "unknown";
  let model = "unknown";
  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    const result = await completeForUser(userId, {
      purpose: "synthesis",
      messages: buildWikiMessages({
        entity: {
          id: target.entity.id,
          name: target.entity.name,
          type: target.entity.type,
          slug: target.entity.slug,
          aliases: target.entity.aliases,
        },
        batch,
        batchIndex: index,
        batchCount: batches.length,
        acceptedCorrections,
      }),
      temperature: 0.2,
      maxTokens: 8192,
    });
    provider = result.provider;
    model = result.model || "unknown";
    // Tolerant: Jede Unit-ID aus der relevanten Gesamtmenge ist ein gültiger
    // Beleg; der Prompt bittet dennoch, nur IDs des aktuellen Batches zu nutzen.
    parsedBatches.push(parseWikiResponse(result.content, new Set(unitIndex.keys())));
  }
  const merged = mergeWikiBatches(parsedBatches, unitIndex);
  const withCorrections = applyAcceptedCorrections(merged, acceptedCorrections);
  // Zwischenzeitlich gelöschte Quellen/Entitäten dürfen nicht in einer neu
  // gespeicherten Seite als Geister-Belege stehen bleiben.
  const finalCollection = collectKnowledgeSources(userId, includeLocalOnly);
  const finalEligibleKeys = new Set(finalCollection.sources.map((source) => source.key));
  const citedSourceKeys = new Set(
    [
      ...withCorrections.summary,
      ...withCorrections.prose.flatMap((section) => section.blocks),
      ...withCorrections.steckbrief,
      ...withCorrections.conflicts,
    ].flatMap((block) => block.citations.map((citation) => citation.sourceKey))
  );
  if ([...citedSourceKeys].some((sourceKey) => !finalEligibleKeys.has(sourceKey))) {
    throw new KnowledgeJobError(
      "Eine belegte Quelle wurde während der Generierung entfernt; die Seite wurde nicht gespeichert.",
      "SOURCE_REMOVED"
    );
  }
  if (!finalCollection.sources.length && citedSourceKeys.size > 0) {
    throw new KnowledgeJobError("Die Quellen sind nicht mehr verfügbar.", "SOURCE_REMOVED");
  }
  if (!listEntityPageTargets(userId).some((candidate) => candidate.pagePath === pagePath)) {
    throw new KnowledgeJobError("Die Entitätsseite existiert nicht mehr.", "ENTITY_NOT_FOUND");
  }
  const currentSourceHashes = new Map(collection.sources.map((source) => [source.key, source.canonicalHash]));
  const inputFingerprint = computeWikiInputFingerprint(target.entity, relevant, currentSourceHashes);
  const coverage = computeWikiCoverage({
    totalEligibleSources: collection.sources.length,
    totalUnits,
    relevantUnits: relevant,
    localOnlyExcluded: collection.excludedLocalOnly,
  });
  const page: StoredKnowledgeWikiPage = {
    pagePath,
    entity: {
      id: target.entity.id,
      name: target.entity.name,
      type: target.entity.type,
      slug: target.entity.slug,
    },
    generatedAt: new Date().toISOString(),
    provider,
    model,
    inputFingerprint,
    coverage,
    ...withCorrections,
  };
  await mutateWikiPages(userId, (pages) => {
    pages[pagePath] = page;
  });
  await commitKnowledgeVault(userId, `KI-Wiki-Seite aktualisiert (${target.entity.name})`);
}

function nextPendingJob(userId: string | null): KnowledgeJobRow | null {
  const db = getDb();
  const conditions = [eq(knowledgeJobs.status, "pending")];
  if (userId) conditions.push(eq(knowledgeJobs.userId, userId));
  const row = db
    .select()
    .from(knowledgeJobs)
    .where(and(...conditions))
    .orderBy(asc(knowledgeJobs.createdAt), asc(knowledgeJobs.id))
    .limit(1)
    .get();
  return row ?? null;
}

function claimJob(job: KnowledgeJobRow): KnowledgeJobRow {
  const now = new Date();
  const attempts = job.attempts + 1;
  getDb()
    .update(knowledgeJobs)
    .set({ status: "running", attempts, startedAt: now, finishedAt: null, error: null, updatedAt: now })
    .where(and(eq(knowledgeJobs.id, job.id), eq(knowledgeJobs.status, "pending")))
    .run();
  return { ...job, status: "running", attempts, startedAt: now, finishedAt: null, error: null, updatedAt: now };
}

function markJobDone(jobId: string): void {
  const now = new Date();
  getDb()
    .update(knowledgeJobs)
    .set({ status: "done", error: null, finishedAt: now, updatedAt: now })
    .where(eq(knowledgeJobs.id, jobId))
    .run();
}

function markJobFailed(jobId: string, message: string): void {
  const now = new Date();
  getDb()
    .update(knowledgeJobs)
    .set({ status: "failed", error: message, finishedAt: now, updatedAt: now })
    .where(eq(knowledgeJobs.id, jobId))
    .run();
}

async function processClaimedJob(job: KnowledgeJobRow): Promise<void> {
  const claimed = claimJob(job);
  try {
    let followUp: { kind: KnowledgeJobKind; targetKey: string } | null = null;
    if (claimed.kind === "distillate") {
      followUp = await runDistillateJob(claimed.userId, claimed.targetKey);
    } else if (claimed.kind === "wiki") {
      await runWikiJob(claimed.userId, claimed.targetKey);
    } else {
      throw new KnowledgeJobError("Unbekannter Job-Typ.", "KNOWLEDGE_JOB_INVALID");
    }
    markJobDone(claimed.id);
    if (followUp) {
      try {
        await enqueueKnowledgeJob(claimed.userId, followUp.kind, followUp.targetKey);
      } catch {
        // Folgejob konnte nicht eingereiht werden; Sync/Scheduler holt es nach.
      }
    }
  } catch (error) {
    markJobFailed(claimed.id, safeJobError(error));
  }
}

async function runKnowledgeQueue(userId: string | null): Promise<number> {
  let processed = 0;
  for (;;) {
    const job = nextPendingJob(userId);
    if (!job) break;
    await processClaimedJob(job);
    processed += 1;
    if (processed >= MAX_JOBS_PER_TICK) break;
  }
  return processed;
}

/** Ein Scheduler-Durchlauf: arbeitet alle fälligen Jobs sequenziell ab. */
export function runKnowledgeJobsTick(): Promise<number> {
  return enqueueQueueRun(() => runKnowledgeQueue(null));
}

/**
 * Nur für Tests/Integration: arbeitet alle aktuell wartenden Jobs (optional
 * eines Nutzers) sequenziell ab und liefert die Anzahl verarbeiteter Jobs.
 */
export function processPendingKnowledgeJobsForTests(userId?: string): Promise<number> {
  return enqueueQueueRun(() => runKnowledgeQueue(userId ?? null));
}

/** Wartet/verarbeitet bis keine pending-Jobs mehr vorhanden sind (oder Timeout). */
export async function drainKnowledgeJobs(userId?: string, timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    await processPendingKnowledgeJobsForTests(userId);
    if (!nextPendingJob(userId ?? null)) return;
    if (Date.now() - started > timeoutMs) return;
  }
}

export function startKnowledgeScheduler(options?: { intervalMs?: number }): void {
  const interval = options?.intervalMs ?? SCHEDULER_INTERVAL_MS;
  resetRunningKnowledgeJobs();
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = setInterval(() => {
    void runKnowledgeJobsTick().catch(() => {});
  }, interval);
  schedulerTimer.unref?.();
  void runKnowledgeJobsTick().catch(() => {});
}

export function stopKnowledgeScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

/* --------------------------------- Auto-Hooks ------------------------------- */

/**
 * Prüft die Automatik-Einstellung, Mitschnitt-Status, Transkript, Anbieter und
 * Schlüssel und reiht – nur dann – ein Destillat für die Notiz ein. Wirft nie;
 * ein bereits frisches Destillat wird nicht erneut eingereiht.
 */
export async function maybeAutoEvaluateNote(
  userId: string,
  noteId: string
): Promise<{ queued: boolean; alreadyQueued?: boolean }> {
  try {
    const settings = getKnowledgeSettings(userId);
    if (!settings.autoEvaluateMitschnitte) return { queued: false };
    const note = getDb()
      .select({ id: notes.id, kind: notes.kind, isMitschnitt: notes.isMitschnitt })
      .from(notes)
      .where(and(eq(notes.id, noteId), eq(notes.userId, userId)))
      .get();
    if (!note || note.kind !== "audio" || !note.isMitschnitt) return { queued: false };
    if (isLegacyMigrated(userId, "note", noteId)) return { queued: false };
    const includeLocalOnly = getEntityAiSettings(userId).includeLocalOnly;
    const collection = collectKnowledgeSources(userId, includeLocalOnly);
    const source = collection.sources.find((candidate) => candidate.key === `note:${noteId}`);
    // Kein (kanonisches) Transkript oder lokal-only und nicht freigegeben.
    if (!source) return { queued: false };
    if (!settings.aiProvider || !settings.hasAiKey) return { queued: false };
    const distillate = readDistillates(userId)[source.key];
    if (distillate && distillate.inputSha256 === source.canonicalHash) return { queued: false };
    const result = await enqueueDistillate(userId, source.key);
    return { queued: true, alreadyQueued: result.alreadyQueued };
  } catch {
    return { queued: false };
  }
}

/**
 * Bequemer Hook für die Notiz-/Transkriptions-Seite: legt bei geändertem
 * Inhalt eine neue kanonische Transkriptversion an und stößt danach die
 * automatische Auswertung (falls aktiviert) an.
 */
export async function runAutoAfterCanonicalChange(
  userId: string,
  noteId: string,
  origin: NoteTranscriptOrigin
): Promise<{ version: NoteTranscriptVersionRow | null; queued: boolean; alreadyQueued?: boolean }> {
  const version = await createCanonicalTranscriptVersion(userId, noteId, origin);
  const auto = await maybeAutoEvaluateNote(userId, noteId);
  return { version, ...auto };
}
