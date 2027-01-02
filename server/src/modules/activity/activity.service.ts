import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { knowledgeJobs, transcriptionJobs } from "../../db/schema.js";
import { readEntityRegistry } from "../entities/entity.registry.js";
import type { EntityAnalysisState } from "../entities/entity.types.js";

/**
 * User-weite, geräteübergreifende Aktivitäten (Cross-Device-Busy-Status).
 *
 * Die App zeigt keinen globalen Vollbild-Ladeoverlay mehr. Stattdessen machen
 * einzelne Bereiche (Wiki, Entitäten, To-do-Vorschläge, Reflexion,
 * Transkription) lokal sichtbar, dass sie verarbeitet werden – auf allen
 * Geräten desselben Kontos. Dafür gibt es zwei Quellen:
 *
 * 1. **In-Memory-Registry** (dieser Prozess): Operationen, die gerade innerhalb
 *    eines Requests laufen (z. B. Wiki-Kompilierung, Reflexionsanalyse,
 *    einzelne KI-Aufrufe), melden sich über `withUserActivity` an und im
 *    `finally` wieder ab. Pro Nutzer und Bereich ist genau eine solche
 *    Operation erlaubt; ein zweiter Start im selben Bereich scheitert mit
 *    `409 USER_ACTIVITY_BUSY` (der globale Error-Handler normalisiert das zu
 *    `{ error: { code, message } }`). Verschiedene Bereiche dürfen parallel
 *    laufen.
 * 2. **Abgeleitete Aktivitäten** (read-only, persisted): Hintergrundarbeit,
 *    die in der DB bzw. der Entitäts-Registry liegt und einen Server-Neustart
 *    überlebt – Wissensjobs (`knowledge_jobs`), Transkriptionsjobs
 *    (`transcription_jobs`) und die laufende Entitätsanalyse
 *    (`.entity-registry.json`). Sie werden bei jedem Abruf gelesen und
 *    erscheinen auch dann noch als aktiv, wenn der auslösende Request längst
 *    beendet ist.
 *
 * `getUserActivities` liefert beides zusammen, ohne Dubletten pro Bereich:
 * Existiert für einen Bereich bereits eine In-Memory-Aktivität, wird die
 * abgeleitete Aktivität desselben Bereichs unterdrückt (die In-Memory-Aktion
 * ist die konkrete laufende Operation; die UI braucht nur „Bereich belegt“).
 *
 * Die Exklusivprüfung gilt bewusst nur für In-Memory-Operationen: Abgeleitete
 * Zustände sind Beobachtungen (z. B. eine wartende Job-Warteschlange) und
 * dürfen Folgeoperationen wie „Retry“ oder „Analyse fortsetzen“ nicht
 * blockieren; die UI deaktiviert Bereiche anhand von `busyAreas`, und die
 * Feature-Routen serialisieren ihre eigenen Abläufe.
 */

export type ActivityArea = "wiki" | "entities" | "suggestions" | "reflection" | "transcription";

export interface UserActivity {
  /** Eindeutige Kennung der Operation (In-Memory) bzw. `derived:…` (abgeleitet). */
  key: string;
  area: ActivityArea;
  /** Deutsche, für Menschen lesbare Beschreibung des laufenden Vorgangs. */
  label: string;
  /** ISO-Zeitpunkt, seit dem der Vorgang läuft. */
  startedAt: string;
}

export interface UserActivityInput {
  key: string;
  area: ActivityArea;
  label: string;
}

export const USER_ACTIVITY_BUSY_CODE = "USER_ACTIVITY_BUSY";
export const USER_ACTIVITY_BUSY_MESSAGE =
  "In diesem Bereich verarbeitet dein Konto bereits etwas. Bitte warte, bis es fertig ist.";

/** Fehler, den der globale Error-Handler als `409 { error: { code, message } }` ausliefert. */
export class UserActivityBusyError extends Error {
  statusCode = 409;
  code = USER_ACTIVITY_BUSY_CODE;

  constructor(message = USER_ACTIVITY_BUSY_MESSAGE) {
    super(message);
    this.name = "UserActivityBusyError";
  }
}

/** In-Memory-Registry: Nutzer-ID → (Schlüssel → Aktivität). */
const activeByUser = new Map<string, Map<string, UserActivity>>();

/**
 * Legt eine In-Memory-Aktivität an. Synchron und ohne `await`, damit Prüfung
 * und Eintrag atomar sind. Ist im selben Bereich bereits irgendeine Aktivität
 * aktiv – auch eine mit demselben Schlüssel –, wird der Konflikt geworfen.
 */
function acquireUserActivity(userId: string, input: UserActivityInput): UserActivity {
  let entries = activeByUser.get(userId);
  if (!entries) {
    entries = new Map<string, UserActivity>();
    activeByUser.set(userId, entries);
  }

  for (const active of entries.values()) {
    if (active.area === input.area) throw new UserActivityBusyError();
  }
  // Schlüssel sind eindeutig: Ein bereits belegter Schlüssel darf nicht eine
  // Aktivität aus einem anderen Bereich überschreiben.
  if (entries.has(input.key)) {
    throw new UserActivityBusyError();
  }

  const activity: UserActivity = {
    key: input.key,
    area: input.area,
    label: input.label,
    startedAt: new Date().toISOString(),
  };
  entries.set(input.key, activity);
  return activity;
}

/**
 * Meldet eine In-Memory-Aktivität an. Ist im selben Bereich bereits eine
 * Aktivität aktiv (auch mit demselben Schlüssel), wird
 * `UserActivityBusyError` (409 `USER_ACTIVITY_BUSY`) geworfen.
 */
export function beginUserActivity(userId: string, input: UserActivityInput): UserActivity {
  return acquireUserActivity(userId, input);
}

/** Meldet die Aktivität mit `key` ab (No-op, wenn sie nicht existiert). */
export function endUserActivity(userId: string, key: string): void {
  const entries = activeByUser.get(userId);
  if (!entries) return;
  entries.delete(key);
  if (entries.size === 0) activeByUser.delete(userId);
}

/**
 * Führt `fn` unter einer In-Memory-Aktivität aus und räumt sie in jedem Fall
 * wieder ab (auch bei Fehlern oder synchronen Würfen).
 *
 * ```ts
 * return withUserActivity(userId, { key: `wiki:compile`, area: "wiki", label: "Wiki wird kompiliert" }, () =>
 *   compileVaultWiki(userId)
 * );
 * ```
 *
 * Wirft `409 USER_ACTIVITY_BUSY`, wenn im selben Bereich bereits eine
 * In-Memory-Aktivität läuft – noch bevor `fn` gestartet wird.
 */
export async function withUserActivity<T>(
  userId: string,
  input: UserActivityInput,
  fn: () => Promise<T> | T
): Promise<T> {
  acquireUserActivity(userId, input);
  try {
    return await fn();
  } finally {
    endUserActivity(userId, input.key);
  }
}

/** Nur für Tests: entfernt alle In-Memory-Aktivitäten eines Nutzers. */
export function clearUserActivities(userId: string): void {
  activeByUser.delete(userId);
}

/** Nur für Tests: leert die gesamte In-Memory-Registry. */
export function resetUserActivitiesForTests(): void {
  activeByUser.clear();
}

function describeCounts(running: number, pending: number): string {
  const parts: string[] = [];
  if (running > 0) parts.push(`${running} laufend`);
  if (pending > 0) parts.push(`${pending} wartend`);
  return parts.join(", ");
}

function isoFromMs(ms: number, fallbackMs = Date.now()): string {
  return new Date(Number.isFinite(ms) ? ms : fallbackMs).toISOString();
}

function msOf(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

/**
 * Abgeleitete Wissens-Aktivitäten aus `knowledge_jobs`:
 * `task_suggestions` → Bereich `suggestions`, alle anderen Arten
 * (`distillate`, `wiki`, …) → Bereich `wiki`. Nur `pending`/`running` zählen;
 * `done`/`failed` sind keine laufende Verarbeitung.
 */
function derivedKnowledgeActivities(userId: string): UserActivity[] {
  let rows: Array<{ kind: string; status: string; createdAt: unknown }> = [];
  try {
    rows = getDb()
      .select({ kind: knowledgeJobs.kind, status: knowledgeJobs.status, createdAt: knowledgeJobs.createdAt })
      .from(knowledgeJobs)
      .where(and(eq(knowledgeJobs.userId, userId), inArray(knowledgeJobs.status, ["pending", "running"])))
      .all();
  } catch {
    // Keine DB / alte Schema-Version: keine abgeleiteten Aktivitäten.
    return [];
  }
  if (rows.length === 0) return [];

  interface Group {
    running: number;
    pending: number;
    earliest: number;
  }
  const groups: Record<"wiki" | "suggestions", Group> = {
    wiki: { running: 0, pending: 0, earliest: Number.POSITIVE_INFINITY },
    suggestions: { running: 0, pending: 0, earliest: Number.POSITIVE_INFINITY },
  };
  for (const row of rows) {
    const group = row.kind === "task_suggestions" ? groups.suggestions : groups.wiki;
    if (row.status === "running") group.running += 1;
    else group.pending += 1;
    const created = msOf(row.createdAt);
    if (Number.isFinite(created) && created < group.earliest) group.earliest = created;
  }

  const activities: UserActivity[] = [];
  if (groups.wiki.running + groups.wiki.pending > 0) {
    activities.push({
      key: "derived:knowledge:wiki",
      area: "wiki",
      label: `Wissensbasis: ${describeCounts(groups.wiki.running, groups.wiki.pending)}`,
      startedAt: isoFromMs(groups.wiki.earliest),
    });
  }
  if (groups.suggestions.running + groups.suggestions.pending > 0) {
    activities.push({
      key: "derived:knowledge:suggestions",
      area: "suggestions",
      label: `To-do-Vorschläge werden erzeugt (${describeCounts(
        groups.suggestions.running,
        groups.suggestions.pending
      )})`,
      startedAt: isoFromMs(groups.suggestions.earliest),
    });
  }
  return activities;
}

/**
 * Abgeleitete Transkriptions-Aktivität aus `transcription_jobs`. Zählt
 * wartende (`pending`) sowie übernommene/laufende (`claimed`, `running`) Jobs;
 * `done`/`failed` nicht.
 */
function derivedTranscriptionActivities(userId: string): UserActivity[] {
  let rows: Array<{ createdAt: unknown }> = [];
  try {
    rows = getDb()
      .select({ createdAt: transcriptionJobs.createdAt })
      .from(transcriptionJobs)
      .where(
        and(
          eq(transcriptionJobs.userId, userId),
          inArray(transcriptionJobs.status, ["pending", "claimed", "running"])
        )
      )
      .all();
  } catch {
    return [];
  }
  if (rows.length === 0) return [];

  let earliest = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    const created = msOf(row.createdAt);
    if (Number.isFinite(created) && created < earliest) earliest = created;
  }
  return [
    {
      key: "derived:transcription:jobs",
      area: "transcription",
      label: `Transkription läuft (${rows.length})`,
      startedAt: isoFromMs(earliest),
    },
  ];
}

/**
 * Abgeleitete Entitätsanalyse aus der Vault-Registry. `state === "running"`
 * bedeutet: Der Scheduler verarbeitet gerade Quellen. Eine pausierte Analyse
 * (`state === "paused"`, `run` bleibt für die Fortsetzung erhalten) ist keine
 * laufende Verarbeitung und erscheint daher nicht als aktiv.
 */
function derivedEntityActivities(userId: string): UserActivity[] {
  let analysis: EntityAnalysisState | null = null;
  let registryUpdatedAt: unknown = null;
  try {
    const registry = readEntityRegistry(userId);
    analysis = registry.analysis ?? null;
    registryUpdatedAt = registry.updatedAt;
  } catch {
    // Fehlender/kaputter Vault: keine abgeleitete Aktivität.
    return [];
  }
  if (!analysis || analysis.state !== "running") return [];

  const run = analysis.run ?? null;
  const total = typeof run?.total === "number" ? run.total : null;
  const processed = typeof run?.processed === "number" ? run.processed : null;
  const label =
    total !== null && processed !== null
      ? `Entitätsanalyse läuft (${processed}/${total})`
      : "Entitätsanalyse läuft";
  const runStarted = typeof run?.startedAt === "string" ? Date.parse(run.startedAt) : Number.NaN;
  const startedAt = isoFromMs(Number.isFinite(runStarted) ? runStarted : msOf(registryUpdatedAt));
  return [{ key: "derived:entities:analysis", area: "entities", label, startedAt }];
}

/**
 * Liefert alle aktuell laufenden Aktivitäten eines Nutzers: zuerst die
 * In-Memory-Operationen, danach die aus persisted Zustand abgeleiteten.
 * Pro Bereich erscheint höchstens ein Eintrag (In-Memory gewinnt).
 *
 * Fragt ausschließlich den übergebenen Nutzer ab (Owner-Isolation); fehlende
 * Tabellen/Registry-Dateien werden still als „nichts aktiv“ behandelt.
 */
export function getUserActivities(userId: string): UserActivity[] {
  if (!userId) return [];
  const entries = activeByUser.get(userId);
  const inMemory: UserActivity[] = entries ? [...entries.values()].map((activity) => ({ ...activity })) : [];

  const coveredAreas = new Set<ActivityArea>(inMemory.map((activity) => activity.area));
  const derived: UserActivity[] = [];
  const candidates = [
    ...derivedKnowledgeActivities(userId),
    ...derivedEntityActivities(userId),
    ...derivedTranscriptionActivities(userId),
  ];
  for (const activity of candidates) {
    if (coveredAreas.has(activity.area)) continue;
    coveredAreas.add(activity.area);
    derived.push(activity);
  }
  return [...inMemory, ...derived];
}
