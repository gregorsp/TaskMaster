import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { config } from "../../config.js";
import { getDb } from "../../db/client.js";
import { aiDailyUsage, aiJobs } from "../../db/schema.js";
import { decryptSecret, encryptSecret } from "../../lib/secrets.js";
import {
  callProviderChat,
  clearModelCatalogCache,
  fetchGwdgCatalog,
} from "./gateway.js";
import { getDecryptedAiKey } from "./keyStore.js";
import {
  DEEPSEEK_DEFAULT_MODEL,
  GEMINI_DEFAULT_MODEL,
  resolveExplicitGwdgModel,
  selectGwdgModel,
} from "./policy.js";
import { TokenBucket } from "./tokenBucket.js";
import {
  AiFailure,
  isAiProvider,
  isAiPurpose,
  type AiChatRequest,
  type AiChatResult,
  type AiProvider,
} from "./types.js";

/**
 * Persistente KI-Job-Queue.
 *
 * Jeder Provider-Aufruf (inklusive Modellkatalog-Abruf) läuft sequenziell durch
 * diese Queue. Prompt und Ergebnis liegen verschlüsselt in `ai_jobs`; nach
 * Abschluss wird der Prompt sofort gelöscht, Ergebnisse werden nach 24 h
 * aufgeräumt. Die Queue überlebt Neustarts: unterbrochene `running`-Jobs
 * werden beim Start wieder auf `pending` gesetzt.
 */

interface QueueRuntime {
  bucket: TokenBucket;
  maxAttempts: number;
  dailyLimit: number;
  maxRetryAfterSec: number;
  retryBaseMs: number;
}

function defaultRuntime(): QueueRuntime {
  return {
    bucket: new TokenBucket(config.aiMaxRequestsPerSecond),
    maxAttempts: config.aiMaxAttempts,
    dailyLimit: config.aiDailyRequestLimit,
    maxRetryAfterSec: config.aiMaxRetryAfterSec,
    retryBaseMs: 500,
  };
}

let runtime = defaultRuntime();
let stopRequested = false;
let drainPromise: Promise<void> | null = null;
let backgroundTimer: ReturnType<typeof setInterval> | null = null;

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const RESULT_RETENTION_MS = 24 * 60 * 60 * 1000;
const INTERACTIVE_WAIT_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 25;

function dayKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function secondsUntilUtcMidnight(now = Date.now()): number {
  const date = new Date(now);
  const nextMidnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
  return Math.max(1, Math.ceil((nextMidnight - now) / 1000));
}

/** Läuft vor jedem einzelnen HTTP-Aufruf zum Anbieter (auch Modellkatalog). */
async function acquireProviderRequest(userId: string, provider: AiProvider): Promise<void> {
  const db = getDb();
  const day = dayKey();
  const existing = db
    .select({ requests: aiDailyUsage.requests })
    .from(aiDailyUsage)
    .where(and(eq(aiDailyUsage.userId, userId), eq(aiDailyUsage.provider, provider), eq(aiDailyUsage.dayKey, day)))
    .get();

  if ((existing?.requests ?? 0) >= runtime.dailyLimit) {
    throw new AiFailure({
      code: "AI_DAILY_LIMIT",
      httpStatus: 429,
      retryable: false,
      retryAfterSec: secondsUntilUtcMidnight(),
      provider,
      message: "Das lokale Tagesbudget für diesen KI-Anbieter ist erreicht. Bitte morgen erneut versuchen.",
    });
  }

  await runtime.bucket.acquire();

  if (existing) {
    db.update(aiDailyUsage)
      .set({ requests: existing.requests + 1 })
      .where(and(eq(aiDailyUsage.userId, userId), eq(aiDailyUsage.provider, provider), eq(aiDailyUsage.dayKey, day)))
      .run();
  } else {
    db.insert(aiDailyUsage).values({ userId, provider, dayKey: day, requests: 1 }).run();
  }
}

/** Für die Audio-Queue: teilt Token-Bucket und Tagesbudget mit den Chat-Aufrufen. */
export { acquireProviderRequest as acquireAiProviderRequest };

function getJob(jobId: string) {
  return getDb().select().from(aiJobs).where(eq(aiJobs.id, jobId)).get();
}

function markDone(jobId: string, result: AiChatResult): void {
  const now = new Date();
  getDb()
    .update(aiJobs)
    .set({
      status: "done",
      resultEncrypted: encryptSecret(JSON.stringify(result)),
      requestEncrypted: null,
      errorCode: null,
      errorMessage: null,
      httpStatus: null,
      retryAfterSec: null,
      finishedAt: now,
      updatedAt: now,
    })
    .where(eq(aiJobs.id, jobId))
    .run();
}

function markFailed(jobId: string, failure: AiFailure): void {
  const now = new Date();
  getDb()
    .update(aiJobs)
    .set({
      status: "failed",
      requestEncrypted: null,
      resultEncrypted: null,
      errorCode: failure.code,
      errorMessage: failure.message,
      httpStatus: failure.httpStatus,
      retryAfterSec: failure.retryAfterSec ?? null,
      finishedAt: now,
      updatedAt: now,
    })
    .where(eq(aiJobs.id, jobId))
    .run();
}

function scheduleRetry(
  jobId: string,
  failure: AiFailure,
  nextAttemptAt: Date
): void {
  const now = new Date();
  getDb()
    .update(aiJobs)
    .set({
      status: "pending",
      nextAttemptAt,
      errorCode: failure.code,
      errorMessage: failure.message,
      httpStatus: failure.httpStatus,
      retryAfterSec: failure.retryAfterSec ?? null,
      updatedAt: now,
    })
    .where(eq(aiJobs.id, jobId))
    .run();
}

function asFailure(error: unknown): AiFailure {
  if (error instanceof AiFailure) return error;
  return new AiFailure({
    code: "AI_INTERNAL_ERROR",
    httpStatus: 500,
    retryable: false,
    message: "Bei der KI-Anfrage ist ein interner Fehler aufgetreten.",
  });
}

async function processJob(job: typeof aiJobs.$inferSelect): Promise<void> {
  const db = getDb();
  const now = new Date();
  const attempts = job.attempts + 1;
  db.update(aiJobs)
    .set({
      status: "running",
      attempts,
      startedAt: job.startedAt ?? now,
      updatedAt: now,
    })
    .where(and(eq(aiJobs.id, job.id), eq(aiJobs.status, "pending")))
    .run();

  try {
    if (!isAiProvider(job.provider)) {
      throw new AiFailure({
        code: "AI_PROVIDER_INVALID",
        httpStatus: 500,
        retryable: false,
        message: "Der gespeicherte KI-Anbieter ist ungültig.",
      });
    }
    const provider = job.provider;

    const rawRequest = decryptSecret(job.requestEncrypted);
    let request: AiChatRequest;
    try {
      if (!rawRequest) throw new Error("empty");
      const parsed: unknown = JSON.parse(rawRequest);
      if (!parsed || typeof parsed !== "object") throw new Error("invalid");
      const candidate = parsed as Partial<AiChatRequest>;
      if (!isAiPurpose(candidate.purpose) || !Array.isArray(candidate.messages) || candidate.messages.length === 0) {
        throw new Error("invalid");
      }
      request = candidate as AiChatRequest;
    } catch {
      throw new AiFailure({
        code: "AI_QUEUE_UNREADABLE",
        httpStatus: 500,
        retryable: false,
        message: "Der gespeicherte KI-Auftrag konnte nicht gelesen werden.",
      });
    }

    const apiKey = getDecryptedAiKey(job.userId, provider);
    const acquire = () => acquireProviderRequest(job.userId, provider);

    const hasTools = Boolean(request.tools?.length);
    const explicitModel = typeof request.model === "string" && request.model.trim() ? request.model.trim() : null;
    let model: string;
    if (provider === "gwdg") {
      const rows = await fetchGwdgCatalog(apiKey, acquire);
      model = explicitModel
        ? resolveExplicitGwdgModel(rows, explicitModel, { purpose: request.purpose, hasTools })
        : selectGwdgModel(rows, request.purpose, hasTools);
    } else if (explicitModel) {
      model = explicitModel;
    } else if (provider === "gemini") {
      model = GEMINI_DEFAULT_MODEL;
    } else {
      model = DEEPSEEK_DEFAULT_MODEL;
    }

    const result = await callProviderChat({ provider, apiKey, model, request, acquire });
    markDone(job.id, result);
  } catch (error) {
    let failure = asFailure(error);
    // Bei ausdrücklich gewähltem Modell gibt es keinen stillen Wechsel und
    // keinen langen Retry auf ein mutmaßlich ungültiges Modell: sofort sichtbar
    // scheitern, damit Chat bzw. Analyse den Nutzer zur Auswahl auffordern.
    let explicitModelRequested = false;
    try {
      const decoded = decryptSecret(job.requestEncrypted);
      if (decoded) {
        const parsed = JSON.parse(decoded) as Partial<AiChatRequest>;
        explicitModelRequested = typeof parsed.model === "string" && parsed.model.trim().length > 0;
      }
    } catch {
      explicitModelRequested = false;
    }
    if (
      explicitModelRequested &&
      (failure.code === "AI_MODEL_UNAVAILABLE" ||
        failure.code === "AI_MODEL_NOT_ALLOWED" ||
        failure.code === "AI_MODEL_UNSUPPORTED_TOOLS" ||
        failure.code === "AI_BAD_REQUEST" ||
        failure.code === "AI_NO_ALLOWED_MODEL")
    ) {
      failure = new AiFailure({
        code: failure.code,
        httpStatus: failure.httpStatus === 502 ? 409 : failure.httpStatus,
        retryable: false,
        provider: failure.provider,
        message: failure.message,
      });
    }
    const retryAfterMs = (failure.retryAfterSec ?? 0) * 1000;
    const tooLongToWait = retryAfterMs > runtime.maxRetryAfterSec * 1000;
    const canRetry =
      failure.retryable && attempts < job.maxAttempts && !tooLongToWait && !stopRequested;

    if (canRetry) {
      const backoffMs = runtime.retryBaseMs * 2 ** (attempts - 1);
      const waitMs = Math.max(backoffMs, retryAfterMs);
      scheduleRetry(job.id, failure, new Date(Date.now() + waitMs));
    } else {
      markFailed(job.id, failure);
    }
  }
}

async function drainLoop(): Promise<void> {
  for (;;) {
    if (stopRequested) return;
    const job = getDb()
      .select()
      .from(aiJobs)
      .where(eq(aiJobs.status, "pending"))
      .orderBy(
        // Interaktive Aufträge haben Vorrang vor der Hintergrund-Analyse.
        sql`CASE WHEN ${aiJobs.purpose} = 'entity_extraction' THEN 1 ELSE 0 END`,
        asc(aiJobs.nextAttemptAt),
        asc(aiJobs.createdAt)
      )
      .limit(1)
      .get();
    if (!job) return;
    const waitMs = job.nextAttemptAt.getTime() - Date.now();
    if (waitMs > 0) {
      await realSleep(Math.min(waitMs, 250));
      continue;
    }
    await processJob(job);
  }
}

export function ensureAiQueueDraining(): Promise<void> {
  if (!drainPromise) {
    drainPromise = drainLoop().finally(() => {
      drainPromise = null;
    });
  }
  return drainPromise;
}

/** Nur für Tests: stellt eine schnelle, deterministische Runtime ein. */
export function configureAiQueueForTests(overrides: {
  requestsPerSecond?: number;
  maxAttempts?: number;
  dailyLimit?: number;
  maxRetryAfterSec?: number;
  retryBaseMs?: number;
}): void {
  const requestsPerSecond = overrides.requestsPerSecond ?? 1000;
  runtime = {
    bucket: new TokenBucket(requestsPerSecond),
    maxAttempts: overrides.maxAttempts ?? config.aiMaxAttempts,
    dailyLimit: overrides.dailyLimit ?? config.aiDailyRequestLimit,
    maxRetryAfterSec: overrides.maxRetryAfterSec ?? config.aiMaxRetryAfterSec,
    retryBaseMs: overrides.retryBaseMs ?? 5,
  };
}

export function resetAiQueueForTests(): void {
  runtime = defaultRuntime();
  stopRequested = false;
  clearModelCatalogCache();
}

export function enqueueAiJob(userId: string, provider: AiProvider, request: AiChatRequest): string {
  const now = new Date();
  const id = uuid();
  getDb()
    .insert(aiJobs)
    .values({
      id,
      userId,
      provider,
      purpose: request.purpose,
      status: "pending",
      attempts: 0,
      maxAttempts: runtime.maxAttempts,
      nextAttemptAt: now,
      requestEncrypted: encryptSecret(JSON.stringify(request)),
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

/**
 * Stellt eine Anfrage in die persistente Queue und wartet auf das Ergebnis.
 * Der Aufruf ist für interaktive Endpunkte gedacht; Batch-Aufrufer können
 * `enqueueAiJob` separat nutzen (in Phase 2 noch nicht als Route exponiert).
 */
export async function submitAiRequest(options: {
  userId: string;
  provider: AiProvider;
  request: AiChatRequest;
}): Promise<AiChatResult> {
  const jobId = enqueueAiJob(options.userId, options.provider, options.request);
  void ensureAiQueueDraining().catch(() => {});
  const started = Date.now();

  for (;;) {
    const row = getJob(jobId);
    if (!row) {
      throw new AiFailure({
        code: "AI_JOB_NOT_FOUND",
        httpStatus: 500,
        retryable: false,
        message: "Der KI-Auftrag ging verloren.",
      });
    }
    if (row.status === "done") {
      const decoded = decryptSecret(row.resultEncrypted);
      if (!decoded) {
        throw new AiFailure({
          code: "AI_RESULT_UNREADABLE",
          httpStatus: 500,
          retryable: false,
          message: "Das Ergebnis des KI-Auftrags konnte nicht gelesen werden.",
        });
      }
      try {
        return JSON.parse(decoded) as AiChatResult;
      } catch {
        throw new AiFailure({
          code: "AI_RESULT_INVALID",
          httpStatus: 500,
          retryable: false,
          message: "Das Ergebnis des KI-Auftrags war ungültig.",
        });
      }
    }
    if (row.status === "failed") {
      throw new AiFailure({
        code: row.errorCode ?? "AI_FAILED",
        httpStatus: row.httpStatus ?? 502,
        retryable: false,
        retryAfterSec: row.retryAfterSec ?? undefined,
        provider: row.provider as AiProvider,
        message: row.errorMessage ?? "Die KI-Anfrage ist fehlgeschlagen.",
      });
    }
    if (Date.now() - started > INTERACTIVE_WAIT_TIMEOUT_MS) {
      throw new AiFailure({
        code: "AI_QUEUE_TIMEOUT",
        httpStatus: 504,
        retryable: true,
        provider: options.provider,
        message: "Die KI-Anfrage hat zu lange gedauert. Bitte später erneut versuchen.",
      });
    }
    await realSleep(POLL_INTERVAL_MS);
  }
}

function pruneOldAiJobs(): void {
  const cutoff = new Date(Date.now() - RESULT_RETENTION_MS);
  getDb()
    .delete(aiJobs)
    .where(and(inArray(aiJobs.status, ["done", "failed"]), lt(aiJobs.finishedAt, cutoff)))
    .run();
}

/** Wird aus `index.ts` nach dem Start aufgerufen (nicht in Tests). */
export function startAiQueue(): void {
  stopRequested = false;
  const now = new Date();
  getDb()
    .update(aiJobs)
    .set({ status: "pending", nextAttemptAt: now, updatedAt: now })
    .where(eq(aiJobs.status, "running"))
    .run();
  pruneOldAiJobs();
  clearModelCatalogCache();
  if (!backgroundTimer) {
    backgroundTimer = setInterval(() => {
      void ensureAiQueueDraining().catch(() => {});
    }, 2000);
    backgroundTimer.unref?.();
  }
  void ensureAiQueueDraining().catch(() => {});
}

export function stopAiQueue(): void {
  stopRequested = true;
  if (backgroundTimer) {
    clearInterval(backgroundTimer);
    backgroundTimer = null;
  }
}
