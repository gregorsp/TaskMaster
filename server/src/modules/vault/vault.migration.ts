import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { getDb } from "../../db/client.js";
import {
  journalAnswers,
  journalEntries,
  journalQuestions,
  meditationComments,
  meditationSessions,
  notes,
  recordings,
  transcriptSegments,
  vaultMigrationItems,
  vaultMigrationRuns,
  vaultMigrationSettings,
} from "../../db/schema.js";
import { ensureVaultDirs, getRawStats, rawPathExists, verifyVaultIntegrity, writeRaw } from "./vault.store.js";
import { serializeVaultMarkdown, sha256Hex } from "./vault.markdown.js";
import { getVaultIndexStatus, rebuildVaultIndex } from "./vault.index.js";
import { commitVaultChanges, ensureVaultInitialized } from "./vault.git.js";
import { migrateLegacyRecordingAudio, migrateLegacyRecordingTranscript } from "./vault.audio.js";
import {
  localDateKey,
  rawJournalAnswerPath,
  rawJournalEntryPath,
  rawMeditationPath,
  rawNotePath,
} from "./vault.paths.js";
import {
  LEGACY_DOMAIN_LABELS,
  LEGACY_VAULT_DOMAINS,
  VaultError,
  type LegacyVaultDomain,
} from "./vault.types.js";

export type VaultMigrationMode = "manual" | "auto";

export interface MigrationRunInfo {
  id: string;
  status: "running" | "done" | "aborted" | "failed";
  total: number;
  processed: number;
  migrated: number;
  skipped: number;
  failed: number;
  audioMigrated: number;
  audioFailed: number;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface MigrationDomainStats {
  domain: LegacyVaultDomain;
  label: string;
  total: number;
  inVault: number;
  remaining: number;
  errors: number;
  cleaned: number;
  deferred: number;
}

export interface VaultMigrationStatus {
  mode: VaultMigrationMode;
  running: boolean;
  run: MigrationRunInfo | null;
  domains: MigrationDomainStats[];
  totals: {
    total: number;
    inVault: number;
    remaining: number;
    errors: number;
    cleaned: number;
    deferred: number;
  };
  recordings: { total: number; migrated: number; remaining: number; deferred: boolean };
  vault: { entries: number; bytes: number };
  index: {
    exists: boolean;
    documents: number;
    ftsEnabled: boolean;
    vectorEnabled: boolean;
    lastRebuiltAt: string | null;
  };
}

/**
 * Migrationszentrum (Phase 3): überführt die textuellen Alt-Daten (Notizen,
 * Tagebucheinträge, Tagebuch-Antworten, Meditationen inkl. Kommentare) in
 * unveränderliche Vault-Rohdateien. Einträge mit Audioaufnahmen werden bewusst
 * erst zusammen mit der Audio-Pipeline (Phase 4) migriert und bis dahin in der
 * Statistik als `deferred` ausgewiesen.
 *
 * Ablauf:
 * 1. `run` schreibt je Eintrag eine Rohdatei (write-once) und verifiziert den
 *    SHA-256 gegen das Manifest; Fehler werden pro Eintrag gespeichert.
 * 2. Erfolgreich migrierte Einträge verschwinden aus den alten Ansichten
 *    (`getMigratedLegacyIds`), bleiben aber in der Alt-DB.
 * 3. `cleanup` löscht als bewusster zweiter Schritt die Alt-Kopien, nachdem die
 *    Rohdateien erneut gegen ihren SHA-256 geprüft wurden.
 */

interface MigrationCandidate {
  domain: LegacyVaultDomain;
  sourceId: string;
  createdAt: Date;
  /** Aufnahmen des Eintrags, deren Original noch nicht im Vault liegt. */
  recordingsPending: string[];
  recordingIds: string[];
  rawPath: string;
  content: string;
}

interface ActiveRun {
  runId: string;
  abortRequested: boolean;
  /**
   * Nur für automatische Läufe: Es werden ausschließlich Alt-Einträge bis zu
   * diesem Zeitpunkt erfasst. Neu erstellte Legacy-Einträge (z. B. eine Notiz
   * vom Handy) dürfen nicht im laufenden Betrieb in den Vault wandern und aus
   * der gewohnten Ansicht verschwinden.
   */
  candidateCutoff?: Date;
}

const activeRuns = new Map<string, ActiveRun>();

let testHook: { beforeItem?: (candidate: { domain: LegacyVaultDomain; sourceId: string }) => void | Promise<void> } | null =
  null;

/** Test-Seam: erlaubt deterministische Abbrüche zwischen zwei Einträgen. */
export function configureVaultMigrationForTests(
  options: { beforeItem?: (candidate: { domain: LegacyVaultDomain; sourceId: string }) => void | Promise<void> } | null
): void {
  testHook = options;
}

function key(domain: string, sourceId: string): string {
  return `${domain}:${sourceId}`;
}

interface OwnerRecordings {
  ids: string[];
  pendingIds: string[];
}

function groupRecordings(userId: string): Map<string, OwnerRecordings> {
  const rows = getDb()
    .select({
      id: recordings.id,
      ownerType: recordings.ownerType,
      ownerId: recordings.ownerId,
      rawPath: recordings.rawPath,
    })
    .from(recordings)
    .where(eq(recordings.userId, userId))
    .all();
  const map = new Map<string, OwnerRecordings>();
  for (const row of rows) {
    const mapKey = key(row.ownerType, row.ownerId);
    const entry = map.get(mapKey) ?? { ids: [], pendingIds: [] };
    entry.ids.push(row.id);
    if (!row.rawPath) entry.pendingIds.push(row.id);
    map.set(mapKey, entry);
  }
  return map;
}

function buildNoteContent(
  note: typeof notes.$inferSelect,
  recordingIds: string[]
): { rawPath: string; content: string } {
  const rawPath = rawNotePath(note.id, note.createdAt);
  let participants: string[] = [];
  try {
    const parsed = JSON.parse(note.participantsJson ?? "[]") as unknown;
    if (Array.isArray(parsed)) {
      participants = parsed.filter((name): name is string => typeof name === "string");
    }
  } catch {
    participants = [];
  }
  const frontmatter = {
    kind: "note",
    title: note.title,
    source: "legacy",
    source_id: note.id,
    date: localDateKey(note.createdAt),
    note_kind: note.kind,
    created_at: note.createdAt.toISOString(),
    updated_at: note.updatedAt.toISOString(),
    // Damit die schreibgeschützte Archivansicht auch nach dem Cleanup der
    // Legacy-Zeile die Mitschnitt-Metadaten kennt.
    ...(note.kind === "audio"
      ? {
          is_mitschnitt: note.isMitschnitt,
          occasion: note.occasion,
          participants,
        }
      : {}),
    ...(recordingIds.length > 0 ? { recordings: recordingIds } : {}),
  };
  return { rawPath, content: serializeVaultMarkdown(frontmatter, note.body ?? "") };
}

function buildJournalEntryContent(
  entry: typeof journalEntries.$inferSelect,
  recordingIds: string[]
): { rawPath: string; content: string } {
  const rawPath = rawJournalEntryPath(entry.id, entry.entryDate);
  const frontmatter = {
    kind: "journal_entry",
    title: `Tagebuch ${entry.entryDate}`,
    source: "legacy",
    source_id: entry.id,
    date: entry.entryDate,
    created_at: entry.createdAt.toISOString(),
    updated_at: entry.updatedAt.toISOString(),
    ...(recordingIds.length > 0 ? { recordings: recordingIds } : {}),
  };
  return { rawPath, content: serializeVaultMarkdown(frontmatter, entry.text) };
}

function buildJournalAnswerContent(
  answer: typeof journalAnswers.$inferSelect,
  questionText: string,
  recordingIds: string[]
): { rawPath: string; content: string } {
  const rawPath = rawJournalAnswerPath(answer.id, answer.answerDate);
  const frontmatter = {
    kind: "journal_answer",
    title: questionText,
    source: "legacy",
    source_id: answer.id,
    date: answer.answerDate,
    question_id: answer.questionId,
    question: questionText,
    created_at: answer.createdAt.toISOString(),
    updated_at: answer.updatedAt.toISOString(),
    ...(recordingIds.length > 0 ? { recordings: recordingIds } : {}),
  };
  return { rawPath, content: serializeVaultMarkdown(frontmatter, answer.text) };
}

function buildMeditationContent(
  session: typeof meditationSessions.$inferSelect,
  comments: Array<typeof meditationComments.$inferSelect>,
  recordingIds: string[]
): { rawPath: string; content: string } {
  const date = localDateKey(session.startedAt);
  const rawPath = rawMeditationPath(session.id, session.startedAt);
  const frontmatter = {
    kind: "meditation",
    title: `Meditation ${date}`,
    source: "legacy",
    source_id: session.id,
    date,
    started_at: session.startedAt.toISOString(),
    ended_at: session.endedAt ? session.endedAt.toISOString() : null,
    planned_duration_sec: session.plannedDurationSec,
    actual_duration_sec: session.actualDurationSec,
    concentration: session.concentration,
    created_at: session.createdAt.toISOString(),
    ...(recordingIds.length > 0 ? { recordings: recordingIds } : {}),
  };
  const parts: string[] = [];
  const note = (session.note ?? "").trim();
  if (note) parts.push(note);
  if (comments.length > 0) {
    const blocks = comments
      .slice()
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .map((comment) => `### ${comment.createdAt.toISOString()}\n\n${comment.text}\n`);
    parts.push(`## Kommentare\n\n${blocks.join("\n")}`);
  }
  return { rawPath, content: serializeVaultMarkdown(frontmatter, parts.join("\n\n")) };
}

/** Ermittelt alle Alt-Einträge des Nutzers und den erwarteten Vault-Inhalt. */
export function buildLegacyCandidates(userId: string): MigrationCandidate[] {
  const db = getDb();
  const recordingsByOwner = groupRecordings(userId);
  const candidates: MigrationCandidate[] = [];

  const noteRows = db.select().from(notes).where(eq(notes.userId, userId)).orderBy(asc(notes.createdAt), asc(notes.id)).all();
  for (const note of noteRows) {
    const recordingRefs = recordingsByOwner.get(key("note", note.id)) ?? { ids: [], pendingIds: [] };
    const recordingIds = recordingRefs.ids;
    const { rawPath, content } = buildNoteContent(note, recordingIds);
    candidates.push({
      domain: "note",
      sourceId: note.id,
      createdAt: note.createdAt,
      recordingsPending: recordingRefs.pendingIds,
      recordingIds,
      rawPath,
      content,
    });
  }

  const entryRows = db
    .select()
    .from(journalEntries)
    .where(eq(journalEntries.userId, userId))
    .orderBy(asc(journalEntries.createdAt), asc(journalEntries.id))
    .all();
  for (const entry of entryRows) {
    const recordingRefs = recordingsByOwner.get(key("journal_entry", entry.id)) ?? { ids: [], pendingIds: [] };
    const recordingIds = recordingRefs.ids;
    const { rawPath, content } = buildJournalEntryContent(entry, recordingIds);
    candidates.push({
      domain: "journal_entry",
      sourceId: entry.id,
      createdAt: entry.createdAt,
      recordingsPending: recordingRefs.pendingIds,
      recordingIds,
      rawPath,
      content,
    });
  }

  const questionRows = db
    .select({ id: journalQuestions.id, text: journalQuestions.text })
    .from(journalQuestions)
    .where(eq(journalQuestions.userId, userId))
    .all();
  const questionTexts = new Map(questionRows.map((row) => [row.id, row.text]));
  const answerRows = db
    .select()
    .from(journalAnswers)
    .where(eq(journalAnswers.userId, userId))
    .orderBy(asc(journalAnswers.answerDate), asc(journalAnswers.id))
    .all();
  for (const answer of answerRows) {
    const recordingRefs = recordingsByOwner.get(key("journal_answer", answer.id)) ?? { ids: [], pendingIds: [] };
    const recordingIds = recordingRefs.ids;
    const questionText = questionTexts.get(answer.questionId) ?? "Tagebuch-Antwort";
    const { rawPath, content } = buildJournalAnswerContent(answer, questionText, recordingIds);
    candidates.push({
      domain: "journal_answer",
      sourceId: answer.id,
      createdAt: answer.createdAt,
      recordingsPending: recordingRefs.pendingIds,
      recordingIds,
      rawPath,
      content,
    });
  }

  const sessionRows = db
    .select()
    .from(meditationSessions)
    .where(eq(meditationSessions.userId, userId))
    .orderBy(asc(meditationSessions.startedAt), asc(meditationSessions.id))
    .all();
  const sessionIds = sessionRows.map((row) => row.id);
  const commentRows = sessionIds.length
    ? db.select().from(meditationComments).where(inArray(meditationComments.sessionId, sessionIds)).all()
    : [];
  for (const session of sessionRows) {
    const recordingRefs = recordingsByOwner.get(key("meditation_session", session.id)) ?? { ids: [], pendingIds: [] };
    const recordingIds = recordingRefs.ids;
    const comments = commentRows.filter((comment) => comment.sessionId === session.id);
    const { rawPath, content } = buildMeditationContent(session, comments, recordingIds);
    candidates.push({
      domain: "meditation",
      sourceId: session.id,
      createdAt: session.startedAt,
      recordingsPending: recordingRefs.pendingIds,
      recordingIds,
      rawPath,
      content,
    });
  }

  const order: Record<LegacyVaultDomain, number> = { note: 0, journal_entry: 1, journal_answer: 2, meditation: 3 };
  return candidates.sort(
    (a, b) =>
      order[a.domain] - order[b.domain] ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.sourceId.localeCompare(b.sourceId)
  );
}

function getItemRows(userId: string): Array<typeof vaultMigrationItems.$inferSelect> {
  return getDb().select().from(vaultMigrationItems).where(eq(vaultMigrationItems.userId, userId)).all();
}

function upsertDoneItem(input: {
  userId: string;
  domain: LegacyVaultDomain;
  sourceId: string;
  rawPath: string;
  sha256: string;
}): void {
  getDb()
    .insert(vaultMigrationItems)
    .values({
      userId: input.userId,
      domain: input.domain,
      sourceId: input.sourceId,
      rawPath: input.rawPath,
      sha256: input.sha256,
      status: "done",
      error: null,
      migratedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [vaultMigrationItems.userId, vaultMigrationItems.domain, vaultMigrationItems.sourceId],
      set: {
        rawPath: input.rawPath,
        sha256: input.sha256,
        status: "done",
        error: null,
        migratedAt: new Date(),
      },
    })
    .run();
}

function upsertErrorItem(input: {
  userId: string;
  domain: LegacyVaultDomain;
  sourceId: string;
  rawPath: string;
  sha256: string;
  error: string;
}): void {
  getDb()
    .insert(vaultMigrationItems)
    .values({
      userId: input.userId,
      domain: input.domain,
      sourceId: input.sourceId,
      rawPath: input.rawPath,
      sha256: input.sha256,
      status: "error",
      error: input.error.slice(0, 500),
      migratedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [vaultMigrationItems.userId, vaultMigrationItems.domain, vaultMigrationItems.sourceId],
      set: {
        rawPath: input.rawPath,
        sha256: input.sha256,
        status: "error",
        error: input.error.slice(0, 500),
        migratedAt: new Date(),
      },
    })
    .run();
}

function rowToRunInfo(row: typeof vaultMigrationRuns.$inferSelect, active: boolean): MigrationRunInfo {
  if (row.status === "running" && !active) {
    return {
      id: row.id,
      status: "failed",
      total: row.total,
      processed: row.processed,
      migrated: row.migrated,
      skipped: row.skipped,
      failed: row.failed,
      audioMigrated: row.audioMigrated,
      audioFailed: row.audioFailed,
      error: row.error ?? "Durch Serverneustart unterbrochen.",
      startedAt: row.startedAt.toISOString(),
      finishedAt: (row.finishedAt ?? new Date()).toISOString(),
    };
  }
  return {
    id: row.id,
    status: row.status as MigrationRunInfo["status"],
    total: row.total,
    processed: row.processed,
    migrated: row.migrated,
    skipped: row.skipped,
    failed: row.failed,
    audioMigrated: row.audioMigrated,
    audioFailed: row.audioFailed,
    error: row.error,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
  };
}

export function getMigrationMode(userId: string): VaultMigrationMode {
  const row = getDb().select().from(vaultMigrationSettings).where(eq(vaultMigrationSettings.userId, userId)).get();
  return row?.mode === "auto" ? "auto" : "manual";
}

/**
 * Altbestand-Grenze des Auto-Modus: Beim Aktivieren wird der Zeitpunkt in
 * `vault_migration_settings.updated_at` festgehalten. Nur Einträge, die zu
 * diesem Zeitpunkt bereits existierten, werden automatisch migriert. Später
 * erzeugte Notizen (etwa vom Handy) bleiben in der normalen, bearbeitbaren
 * Ansicht. Für einen expliziten Lauf über das Migrationszentrum gilt diese
 * Grenze nicht.
 */
function getAutoMigrationCutoff(userId: string): Date | null {
  const row = getDb().select().from(vaultMigrationSettings).where(eq(vaultMigrationSettings.userId, userId)).get();
  return row?.mode === "auto" ? row.updatedAt : null;
}

export async function getVaultMigrationStatus(userId: string): Promise<VaultMigrationStatus> {
  const db = getDb();
  const mode = getMigrationMode(userId);
  const autoCutoff = mode === "auto" ? getAutoMigrationCutoff(userId) : null;
  const items = getItemRows(userId);
  const alreadyMigratedIds = new Set(
    items.filter((item) => item.status === "done").map((item) => item.sourceId)
  );
  const allCandidates = buildLegacyCandidates(userId);
  const candidates = autoCutoff
    ? allCandidates.filter(
        (candidate) =>
          candidate.createdAt.getTime() <= autoCutoff.getTime() ||
          alreadyMigratedIds.has(candidate.sourceId)
      )
    : allCandidates;
  const running = activeRuns.has(userId);
  const latestRow = db
    .select()
    .from(vaultMigrationRuns)
    .where(eq(vaultMigrationRuns.userId, userId))
    .orderBy(desc(vaultMigrationRuns.startedAt))
    .limit(1)
    .get();
  const run = latestRow ? rowToRunInfo(latestRow, running) : null;

  const domains: MigrationDomainStats[] = LEGACY_VAULT_DOMAINS.map((domain) => {
    const domainCandidates = candidates.filter((candidate) => candidate.domain === domain);
    const domainItems = items.filter((item) => item.domain === domain);
    const done = domainItems.filter((item) => item.status === "done");
    const doneIds = new Set(done.map((item) => item.sourceId));
    const cleaned = done.filter((item) => item.legacyCleanedAt !== null).length;
    const legacyRows = domainCandidates.length;
    const remaining = domainCandidates.filter((candidate) => !doneIds.has(candidate.sourceId)).length;
    const errors = domainCandidates.filter(
      (candidate) => !doneIds.has(candidate.sourceId) && domainItems.some((item) => item.sourceId === candidate.sourceId && item.status === "error")
    ).length;
    const deferred = domainCandidates.filter(
      (candidate) => !doneIds.has(candidate.sourceId) && candidate.recordingsPending.length > 0
    ).length;
    return {
      domain,
      label: LEGACY_DOMAIN_LABELS[domain],
      total: legacyRows + cleaned,
      inVault: done.length,
      remaining,
      errors,
      cleaned,
      deferred,
    };
  });

  const totals = domains.reduce(
    (sum, entry) => ({
      total: sum.total + entry.total,
      inVault: sum.inVault + entry.inVault,
      remaining: sum.remaining + entry.remaining,
      errors: sum.errors + entry.errors,
      cleaned: sum.cleaned + entry.cleaned,
      deferred: sum.deferred + entry.deferred,
    }),
    { total: 0, inVault: 0, remaining: 0, errors: 0, cleaned: 0, deferred: 0 }
  );

  const recordingRows = db
    .select({ id: recordings.id, rawPath: recordings.rawPath })
    .from(recordings)
    .where(eq(recordings.userId, userId))
    .all();
  const recordingCount = recordingRows.length;
  const recordingMigrated = recordingRows.filter((row) => Boolean(row.rawPath)).length;

  const vaultStats = getRawStats(userId);
  return {
    mode,
    running,
    run,
    domains,
    totals,
    recordings: {
      total: recordingCount,
      migrated: recordingMigrated,
      remaining: recordingCount - recordingMigrated,
      // Audio ist ab Phase 4 Teil der regulären Migration (nicht mehr dauerhaft deferred).
      deferred: false,
    },
    vault: { entries: vaultStats.entries, bytes: vaultStats.rawBytes },
    index: getVaultIndexStatus(userId),
  };
}

export async function setVaultMigrationMode(
  userId: string,
  mode: VaultMigrationMode
): Promise<{ mode: VaultMigrationMode; started: boolean }> {
  if (mode !== "manual" && mode !== "auto") {
    throw new VaultError(400, "VAULT_MIGRATION_MODE_INVALID", "Unbekannter Migrationsmodus.");
  }
  const now = new Date();
  getDb()
    .insert(vaultMigrationSettings)
    .values({ userId, mode, updatedAt: now })
    .onConflictDoUpdate({ target: vaultMigrationSettings.userId, set: { mode, updatedAt: now } })
    .run();
  if (mode === "auto") {
    const started = startAutoMigrationIfPending(userId);
    return { mode, started };
  }
  return { mode, started: false };
}

function pendingMigratableCandidates(userId: string, cutoff?: Date): MigrationCandidate[] {
  const candidates = buildLegacyCandidates(userId);
  const doneKeys = new Set(
    getItemRows(userId)
      .filter((item) => item.status === "done")
      .map((item) => key(item.domain, item.sourceId))
  );
  // Laufende Meditationssitzungen dürfen nicht migriert werden: Die Aufnahme
  // wird erst beim Beenden hochgeladen. Eine mitten in der Sitzung migrierte
  // Session ist aus der Alt-Ansicht ausgeblendet; das abschließende PATCH
  // (ended_at/Dauer/Notiz) liefe ins Leere und die Aufnahme ginge verloren.
  // Das gilt für manuelle Läufe genauso wie für den Auto-Modus.
  const activeMeditations = new Set(
    getDb()
      .select({ id: meditationSessions.id })
      .from(meditationSessions)
      .where(and(eq(meditationSessions.userId, userId), isNull(meditationSessions.endedAt)))
      .all()
      .map((row) => row.id)
  );
  return candidates.filter(
    (candidate) =>
      (cutoff === undefined || candidate.createdAt.getTime() <= cutoff.getTime()) &&
      !(candidate.domain === "meditation" && activeMeditations.has(candidate.sourceId)) &&
      candidate.recordingsPending.length === 0 && !doneKeys.has(key(candidate.domain, candidate.sourceId))
  );
}

/** Gibt es Alt-Aufnahmen, deren Original noch nicht im Vault liegt? */
function hasPendingLegacyAudio(userId: string, cutoff?: Date): boolean {
  return (
    getDb()
      .select({ rawPath: recordings.rawPath, createdAt: recordings.createdAt })
      .from(recordings)
      .where(eq(recordings.userId, userId))
      .all()
      .some(
        (row) =>
          !row.rawPath &&
          (cutoff === undefined || row.createdAt.getTime() <= cutoff.getTime())
      )
  );
}

/**
 * Überführt alle Alt-Aufnahmen (Original + bestehendes Transkript) in den
 * Vault. Wird am Anfang eines Migrationslaufs ausgeführt und ist idempotent.
 */
export function migrateLegacyAudio(
  userId: string,
  cutoff?: Date
): { total: number; migrated: number; failed: number } {
  const db = getDb();
  const rows = db
    .select()
    .from(recordings)
    .where(eq(recordings.userId, userId))
    .all()
    .filter((row) => cutoff === undefined || row.createdAt.getTime() <= cutoff.getTime());
  let total = 0;
  let migrated = 0;
  let failed = 0;
  for (const row of rows) {
    let current = row;
    if (!current.rawPath || !rawPathExists(userId, current.rawPath)) {
      total += 1;
      const result = migrateLegacyRecordingAudio(userId, current);
      if (result.migrated) migrated += 1;
      else failed += 1;
      current = db.select().from(recordings).where(eq(recordings.id, row.id)).get() ?? current;
    }
    if (current.rawPath) {
      const segments = db
        .select()
        .from(transcriptSegments)
        .where(eq(transcriptSegments.recordingId, current.id))
        .all();
      try {
        migrateLegacyRecordingTranscript(userId, current, segments);
      } catch {
        // Ein Transkript-Fehler verhindert die Audio-Migration nicht; Retry beim nächsten Lauf.
      }
    }
  }
  return { total, migrated, failed };
}

export function startVaultMigration(
  userId: string,
  options?: { candidateCutoff?: Date }
): MigrationRunInfo {
  if (activeRuns.has(userId)) {
    throw new VaultError(409, "VAULT_MIGRATION_RUNNING", "Für diesen Nutzer läuft bereits eine Migration.");
  }
  const candidateCutoff = options?.candidateCutoff;
  const pending = pendingMigratableCandidates(userId, candidateCutoff);
  const now = new Date();
  const runId = uuid();
  getDb()
    .insert(vaultMigrationRuns)
    .values({
      id: runId,
      userId,
      status: "running",
      total: pending.length,
      processed: 0,
      migrated: 0,
      skipped: 0,
      failed: 0,
      error: null,
      startedAt: now,
      finishedAt: null,
    })
    .run();
  activeRuns.set(userId, { runId, abortRequested: false, candidateCutoff });
  const runRow = getDb().select().from(vaultMigrationRuns).where(eq(vaultMigrationRuns.id, runId)).get()!;
  const info = rowToRunInfo(runRow, true);

  void executeMigrationRun(userId, runId).catch((error) => {
    try {
      const message = error instanceof Error ? error.message : "Unbekannter Fehler";
      getDb()
        .update(vaultMigrationRuns)
        .set({ status: "failed", error: message.slice(0, 500), finishedAt: new Date() })
        .where(eq(vaultMigrationRuns.id, runId))
        .run();
    } catch {
      // DB nicht mehr verfügbar
    }
    activeRuns.delete(userId);
  });

  return info;
}

async function executeMigrationRun(
  userId: string,
  runId: string
): Promise<void> {
  const db = getDb();
  const active = activeRuns.get(userId);
  const candidateCutoff = active?.candidateCutoff;
  let migrated = 0;
  let skipped = 0;
  let failed = 0;
  let processed = 0;
  let aborted = false;
  let audio = { total: 0, migrated: 0, failed: 0 };

  const updateCounters = (): void => {
    db.update(vaultMigrationRuns)
      .set({ processed, migrated, skipped, failed })
      .where(eq(vaultMigrationRuns.id, runId))
      .run();
  };

  try {
    // Gerüst/Repository anlegen; ein Git-Fehler darf die Rohdaten-Migration nicht verhindern.
    try {
      await ensureVaultInitialized(userId);
    } catch {
      ensureVaultDirs(userId);
    }

    // 1. Alt-Aufnahmen und -Transkripte in den Vault überführen. Danach können
    //    auch Einträge mit Aufnahmen (Notizen, Tagebuch, Meditation) migriert werden.
    try {
      audio = migrateLegacyAudio(userId, candidateCutoff);
    } catch {
      // Audio-Fehler blockieren die Textmigration nicht; Zähler bleiben 0.
    }
    const candidates = pendingMigratableCandidates(userId, candidateCutoff);
    db.update(vaultMigrationRuns)
      .set({
        total: candidates.length,
        audioMigrated: audio.migrated,
        audioFailed: audio.failed,
      })
      .where(eq(vaultMigrationRuns.id, runId))
      .run();

    const doneKeys = new Set(
      getItemRows(userId)
        .filter((item) => item.status === "done")
        .map((item) => key(item.domain, item.sourceId))
    );

    for (const candidate of candidates) {
      if (!active || active.abortRequested) {
        aborted = true;
        break;
      }
      if (testHook?.beforeItem) {
        await testHook.beforeItem({ domain: candidate.domain, sourceId: candidate.sourceId });
      }
      if (!active || active.abortRequested) {
        aborted = true;
        break;
      }

      const candidateKey = key(candidate.domain, candidate.sourceId);
      const alreadyDone = doneKeys.has(candidateKey);

      try {
        // Schneller Idempotenzpfad: Eintrag ist bereits als migriert vermerkt und
        // die Rohdatei existiert. Hash-/Manifestabweichungen deckt verify/repair ab.
        if (alreadyDone && rawPathExists(userId, candidate.rawPath)) {
          skipped += 1;
          processed += 1;
          updateCounters();
          continue;
        }
        const result = writeRaw(userId, {
          path: candidate.rawPath,
          content: candidate.content,
          kind: candidate.domain,
          sourceId: candidate.sourceId,
          source: "legacy",
          createdAt: candidate.createdAt.toISOString(),
        });
        upsertDoneItem({
          userId,
          domain: candidate.domain,
          sourceId: candidate.sourceId,
          rawPath: result.path,
          sha256: result.sha256,
        });
        doneKeys.add(candidateKey);
        if (result.created) migrated += 1;
        else skipped += 1;
      } catch (error) {
        failed += 1;
        const message = error instanceof Error ? error.message : "Unbekannter Fehler";
        try {
          upsertErrorItem({
            userId,
            domain: candidate.domain,
            sourceId: candidate.sourceId,
            rawPath: candidate.rawPath,
            sha256: sha256Hex(candidate.content),
            error: message,
          });
        } catch {
          // Fehlerprotokollierung darf den Lauf nicht abbrechen.
        }
      }
      processed += 1;
      updateCounters();
    }

    // Index aus den Dateien neu aufbauen; Fehler hier machen die Migration nicht rückgängig.
    try {
      await rebuildVaultIndex(userId);
    } catch {
      // Index bleibt beim nächsten Rebuild nachholbar.
    }
    try {
      await commitVaultChanges(userId, aborted ? "Vault: Migration abgebrochen" : "Vault: Alt-Daten migriert");
    } catch {
      // Git-Commit wird beim nächsten Commit idempotent nachgeholt.
    }

    db.update(vaultMigrationRuns)
      .set({
        status: aborted ? "aborted" : "done",
        processed,
        migrated,
        skipped,
        failed,
        audioMigrated: audio.migrated,
        audioFailed: audio.failed,
        finishedAt: new Date(),
      })
      .where(eq(vaultMigrationRuns.id, runId))
      .run();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unbekannter Fehler";
    db.update(vaultMigrationRuns)
      .set({
        status: "failed",
        processed,
        migrated,
        skipped,
        failed,
        audioMigrated: audio.migrated,
        audioFailed: audio.failed,
        error: message.slice(0, 500),
        finishedAt: new Date(),
      })
      .where(eq(vaultMigrationRuns.id, runId))
      .run();
  } finally {
    activeRuns.delete(userId);
  }
}

export function abortVaultMigration(userId: string): boolean {
  const active = activeRuns.get(userId);
  if (!active) return false;
  active.abortRequested = true;
  return true;
}

function startAutoMigrationIfPending(userId: string): boolean {
  if (activeRuns.has(userId)) return false;
  // Der Auto-Modus migriert nur den Altbestand, der beim Aktivieren bereits
  // vorhanden war. Neu erstellte Notizen/Einträge bleiben bearbeitbar und
  // erscheinen weiterhin in ihrer gewohnten Ansicht.
  const cutoff = getAutoMigrationCutoff(userId);
  if (!cutoff) return false;
  if (
    pendingMigratableCandidates(userId, cutoff).length === 0 &&
    !hasPendingLegacyAudio(userId, cutoff)
  ) {
    return false;
  }
  try {
    startVaultMigration(userId, { candidateCutoff: cutoff });
    return true;
  } catch {
    return false;
  }
}

/** Ein Durchlauf des Hintergrund-Schedulers für alle Nutzer mit Modus "auto". */
export async function runVaultAutoMigrationTick(): Promise<string[]> {
  const rows = getDb().select().from(vaultMigrationSettings).where(eq(vaultMigrationSettings.mode, "auto")).all();
  const started: string[] = [];
  for (const row of rows) {
    if (startAutoMigrationIfPending(row.userId)) started.push(row.userId);
  }
  return started;
}

let autoTimer: ReturnType<typeof setInterval> | null = null;

export function startVaultAutoMigrationScheduler(options?: { intervalMs?: number }): void {
  recoverInterruptedVaultRuns();
  const interval = options?.intervalMs ?? 60_000;
  if (autoTimer) clearInterval(autoTimer);
  autoTimer = setInterval(() => {
    void runVaultAutoMigrationTick().catch(() => {});
  }, interval);
  autoTimer.unref?.();
  void runVaultAutoMigrationTick().catch(() => {});
}

export function stopVaultAutoMigrationScheduler(): void {
  if (autoTimer) {
    clearInterval(autoTimer);
    autoTimer = null;
  }
}

/** Beim Start: als `running` zurückgebliebene Läufe als unterbrochen markieren. */
export function recoverInterruptedVaultRuns(): number {
  const now = new Date();
  const running = getDb().select().from(vaultMigrationRuns).where(eq(vaultMigrationRuns.status, "running")).all();
  for (const run of running) {
    getDb()
      .update(vaultMigrationRuns)
      .set({
        status: "failed",
        error: "Durch Serverneustart unterbrochen – bitte erneut starten.",
        finishedAt: now,
      })
      .where(eq(vaultMigrationRuns.id, run.id))
      .run();
  }
  return running.length;
}

export interface VaultCleanupResult {
  deleted: {
    notes: number;
    journalEntries: number;
    journalAnswers: number;
    meditationSessions: number;
    meditationComments: number;
  };
  skippedWithRecordings: number;
  skippedUnverified: number;
  cleaned: number;
}

/**
 * Zweiter Schritt: löscht die Alt-DB-Kopien bereits migrierter, verifizierter
 * Einträge. Die Vault-Rohdateien bleiben unverändert. Einträge, deren Aufnahmen
 * noch nicht im Vault liegen, werden übersprungen. Sind die Aufnahmen migriert,
 * bleiben die `recordings`-Zeilen als Vault-Audio-Metadaten bestehen; gelöscht
 * werden nur die alten Inhaltstabellen (Notiz/Tagebuch/Meditation).
 */
export function cleanupMigratedLegacyData(userId: string): VaultCleanupResult {
  if (activeRuns.has(userId)) {
    throw new VaultError(409, "VAULT_MIGRATION_RUNNING", "Während einer laufenden Migration ist kein Cleanup möglich.");
  }
  const db = getDb();
  const items = getItemRows(userId).filter((item) => item.status === "done" && item.legacyCleanedAt === null);
  const integrity = verifyVaultIntegrity(userId);
  const badPaths = new Set([...integrity.missing, ...integrity.mismatches].map((entry) => entry.path));
  const recordingsByOwner = groupRecordings(userId);
  const result: VaultCleanupResult = {
    deleted: { notes: 0, journalEntries: 0, journalAnswers: 0, meditationSessions: 0, meditationComments: 0 },
    skippedWithRecordings: 0,
    skippedUnverified: 0,
    cleaned: 0,
  };

  db.transaction((tx) => {
    const now = new Date();
    for (const item of items) {
      if (badPaths.has(item.rawPath) || !rawPathExists(userId, item.rawPath)) {
        result.skippedUnverified += 1;
        continue;
      }
      const domain = item.domain as LegacyVaultDomain;
      const ownerType =
        domain === "note"
          ? "note"
          : domain === "journal_entry"
            ? "journal_entry"
            : domain === "journal_answer"
              ? "journal_answer"
              : "meditation_session";
      const ownerRecordings = recordingsByOwner.get(key(ownerType, item.sourceId));
      if (ownerRecordings && ownerRecordings.pendingIds.length > 0) {
        result.skippedWithRecordings += 1;
        continue;
      }

      if (domain === "note") {
        const existing = tx
          .select({ id: notes.id })
          .from(notes)
          .where(and(eq(notes.id, item.sourceId), eq(notes.userId, userId)))
          .get();
        tx.delete(notes).where(and(eq(notes.id, item.sourceId), eq(notes.userId, userId))).run();
        if (existing) result.deleted.notes += 1;
      } else if (domain === "journal_entry") {
        const existing = tx
          .select({ id: journalEntries.id })
          .from(journalEntries)
          .where(and(eq(journalEntries.id, item.sourceId), eq(journalEntries.userId, userId)))
          .get();
        tx.delete(journalEntries)
          .where(and(eq(journalEntries.id, item.sourceId), eq(journalEntries.userId, userId)))
          .run();
        if (existing) result.deleted.journalEntries += 1;
      } else if (domain === "journal_answer") {
        const existing = tx
          .select({ id: journalAnswers.id })
          .from(journalAnswers)
          .where(and(eq(journalAnswers.id, item.sourceId), eq(journalAnswers.userId, userId)))
          .get();
        tx.delete(journalAnswers)
          .where(and(eq(journalAnswers.id, item.sourceId), eq(journalAnswers.userId, userId)))
          .run();
        if (existing) result.deleted.journalAnswers += 1;
      } else {
        const commentRows = tx
          .select({ id: meditationComments.id })
          .from(meditationComments)
          .where(eq(meditationComments.sessionId, item.sourceId))
          .all();
        tx.delete(meditationComments).where(eq(meditationComments.sessionId, item.sourceId)).run();
        result.deleted.meditationComments += commentRows.length;
        const existing = tx
          .select({ id: meditationSessions.id })
          .from(meditationSessions)
          .where(and(eq(meditationSessions.id, item.sourceId), eq(meditationSessions.userId, userId)))
          .get();
        tx.delete(meditationSessions)
          .where(and(eq(meditationSessions.id, item.sourceId), eq(meditationSessions.userId, userId)))
          .run();
        if (existing) result.deleted.meditationSessions += 1;
      }

      // Auch wenn die Alt-Zeile bereits anderweitig entfernt wurde: als bereinigt markieren.
      tx.update(vaultMigrationItems)
        .set({ legacyCleanedAt: now })
        .where(
          and(
            eq(vaultMigrationItems.userId, userId),
            eq(vaultMigrationItems.domain, item.domain),
            eq(vaultMigrationItems.sourceId, item.sourceId)
          )
        )
        .run();
      result.cleaned += 1;
    }
  });

  return result;
}
