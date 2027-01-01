import { sqliteTable, text, integer, primaryKey, uniqueIndex, index } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  displayName: text("display_name").notNull(),
  isAdmin: integer("is_admin", { mode: "boolean" }).notNull().default(false),
  profilePicture: text("profile_picture"),
  capacity: text("capacity"),
  /** Pomodoro-Längen, Pausen und Ton als JSON (siehe lib/pomodoro.ts); NULL = Standard. */
  pomodoroSettings: text("pomodoro_settings"),
  confirmHabitCompletion: integer("confirm_habit_completion", { mode: "boolean" }).notNull().default(true),
  transcriptionLanguage: text("transcription_language").notNull().default("de"),
  /**
   * Nutzer-Voreinstellung: neue Aufgaben sind standardmäßig privat.
   * Der Server wendet sie an, wenn ein `POST /api/tasks` kein `isPrivate` mitschickt.
   */
  defaultPrivate: integer("default_private", { mode: "boolean" }).notNull().default(true),
  /**
   * Standard-KI-Anbieter ("gwdg" | "gemini" | "deepseek"). Die zugehörigen
   * Schlüssel liegen pro Anbieter in `user_ai_keys`.
   */
  aiProvider: text("ai_provider"),
  /**
   * Legacy-Spalte aus der Einzel-Schlüssel-Zeit. Migration 0024 verschiebt
   * vorhandene Schlüssel nach `user_ai_keys` und leert diese Spalte.
   */
  aiKeyEncrypted: text("ai_key_encrypted"),
  /**
   * Wird bei Passwortwechsel und Logout erhöht. Access- und Refresh-Tokens
   * tragen diese Revision; ältere Tokens werden sofort ungültig.
   */
  tokenVersion: integer("token_version").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/** Ein verschlüsselter API-Schlüssel pro Nutzer und KI-Anbieter. */
export const userAiKeys = sqliteTable(
  "user_ai_keys",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    encryptedKey: text("encrypted_key").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.provider] })]
);

/** Persistente Warteschlange für KI-Aufrufe (Prompt/Antwort verschlüsselt). */
export const aiJobs = sqliteTable(
  "ai_jobs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    purpose: text("purpose").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }).notNull(),
    requestEncrypted: text("request_encrypted"),
    resultEncrypted: text("result_encrypted"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    httpStatus: integer("http_status"),
    retryAfterSec: integer("retry_after_sec"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("idx_ai_jobs_status_next").on(table.status, table.nextAttemptAt),
    index("idx_ai_jobs_user_created").on(table.userId, table.createdAt),
  ]
);

/** Lokales Tagesbudget pro Anbieter; ergänzt das globale 1-Req/s-Token-Bucket. */
export const aiDailyUsage = sqliteTable(
  "ai_daily_usage",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    dayKey: text("day_key").notNull(),
    requests: integer("requests").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.provider, table.dayKey] })]
);

/** Migrationszentrum: pro Nutzer gewählter Modus ("manual" | "auto"). */
export const vaultMigrationSettings = sqliteTable("vault_migration_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  mode: text("mode").notNull().default("manual"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * Zuordnung Alt-Daten → Vault-Rohdatei. Eine Zeile pro migriertem Alt-Eintrag
 * (`status: "done" | "error"`). Nach der endgültigen Löschung der Alt-Kopie
 * bleibt die Zeile mit `legacyCleanedAt` als Nachweis erhalten.
 */
export const vaultMigrationItems = sqliteTable(
  "vault_migration_items",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    sourceId: text("source_id").notNull(),
    rawPath: text("raw_path").notNull(),
    sha256: text("sha256").notNull(),
    status: text("status").notNull().default("done"),
    error: text("error"),
    migratedAt: integer("migrated_at", { mode: "timestamp_ms" }).notNull(),
    legacyCleanedAt: integer("legacy_cleaned_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.domain, table.sourceId] }),
    index("idx_vault_migration_items_user_domain").on(table.userId, table.domain),
  ]
);

/** Ein Migrationslauf (Fortschritt, Abbruch, Ergebnis) pro Nutzer. */
export const vaultMigrationRuns = sqliteTable(
  "vault_migration_runs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("running"),
    total: integer("total").notNull().default(0),
    processed: integer("processed").notNull().default(0),
    migrated: integer("migrated").notNull().default(0),
    skipped: integer("skipped").notNull().default(0),
    failed: integer("failed").notNull().default(0),
    audioMigrated: integer("audio_migrated").notNull().default(0),
    audioFailed: integer("audio_failed").notNull().default(0),
    error: text("error"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("idx_vault_migration_runs_user").on(table.userId, table.startedAt)]
);

export const categories = sqliteTable("categories", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  color: text("color").notNull(),
  createdById: text("created_by_id")
    .notNull()
    .references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

export const tasks = sqliteTable("tasks", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  description: text("description"),
  dueAt: integer("due_at", { mode: "timestamp_ms" }),
  baseDate: integer("base_date", { mode: "timestamp_ms" }),
  lastCompletedAt: integer("last_completed_at", { mode: "timestamp_ms" }),
  isCompleted: integer("is_completed", { mode: "boolean" }).notNull().default(false),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  completedById: text("completed_by_id").references(() => users.id),
  isImportant: integer("is_important", { mode: "boolean" }).notNull().default(false),
  isUrgent: integer("is_urgent", { mode: "boolean" }).notNull().default(false),
  pomodoros: integer("pomodoros"),
  /** Eigene Fokus-Länge pro Pomodoro für diese Aufgabe (Minuten); NULL = persönlicher Standard. */
  pomodoroMinutes: integer("pomodoro_minutes"),
  urgencyMode: text("urgency_mode").notNull().default("before_days"),
  urgencyValue: integer("urgency_value"),
  isPrivate: integer("is_private", { mode: "boolean" }).notNull().default(false),
  isHabit: integer("is_habit", { mode: "boolean" }).notNull().default(false),
  /**
   * GTD-Status: "next" (Nächster Schritt), "waiting" (Warten auf),
   * "someday" (Irgendwann) oder NULL. Ersetzt die früheren GTD-Kategorien.
   * Ein „Projekt" ist keine Ausprägung dieses Feldes, sondern eine Aufgabe mit
   * mindestens einer Unteraufgabe.
   */
  status: text("status"),
  /** Geschätzte Dauer, Werte siehe `TASK_DURATIONS` in tasks.schema.ts (oder NULL). */
  duration: text("duration"),
  /** Energiebedarf, Werte siehe `TASK_ENERGIES` in tasks.schema.ts (oder NULL). */
  energy: text("energy"),
  recurrenceType: text("recurrence_type").notNull().default("none"),
  recurrenceRule: text("recurrence_rule"),
  parentId: text("parent_id"),
  plannedDate: integer("planned_date", { mode: "timestamp_ms" }),
  createdById: text("created_by_id")
    .notNull()
    .references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  slug: text("slug"),
}, (table) => [uniqueIndex("idx_tasks_slug_unique").on(table.slug)]);

export const taskAssignees = sqliteTable(
  "task_assignees",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
  },
  (table) => [primaryKey({ columns: [table.taskId, table.userId] })]
);

export const taskCategories = sqliteTable(
  "task_categories",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    categoryId: text("category_id")
      .notNull()
      .references(() => categories.id),
  },
  (table) => [primaryKey({ columns: [table.taskId, table.categoryId] })]
);

/**
 * GTD-Kontexte (Telefon, Computer, Online, Zuhause, Besorgungen, Uni …).
 * Wie Kategorien gehören sie genau einem Nutzer; in der Anzeige werden
 * gleichnamige Kontexte verschiedener Nutzer gruppiert.
 */
export const contexts = sqliteTable(
  "contexts",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    color: text("color").notNull(),
    createdById: text("created_by_id")
      .notNull()
      .references(() => users.id),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("idx_contexts_owner").on(table.createdById)]
);

export const taskContexts = sqliteTable(
  "task_contexts",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    contextId: text("context_id")
      .notNull()
      .references(() => contexts.id),
  },
  (table) => [primaryKey({ columns: [table.taskId, table.contextId] })]
);

export const taskEvents = sqliteTable("task_events", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id),
  userId: text("user_id")
    .notNull()
    .references(() => users.id),
  type: text("type").notNull(),
  content: text("content"),
  occurrenceDate: integer("occurrence_date", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

export const taskLinks = sqliteTable(
  "task_links",
  {
    taskIdA: text("task_id_a")
      .notNull()
      .references(() => tasks.id),
    taskIdB: text("task_id_b")
      .notNull()
      .references(() => tasks.id),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.taskIdA, table.taskIdB] })]
);

export const taskOccurrences = sqliteTable("task_occurrences", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id),
  occurrenceDate: integer("occurrence_date", { mode: "timestamp_ms" }).notNull(),
  plannedDate: integer("planned_date", { mode: "timestamp_ms" }),
  isCompleted: integer("is_completed", { mode: "boolean" }).notNull().default(false),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  completedById: text("completed_by_id").references(() => users.id),
  note: text("note"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

export const notes = sqliteTable(
  "notes",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    /** Audio-Notiz ist als Mitschnitt markiert (Gespräche/Meetings). */
    isMitschnitt: integer("is_mitschnitt", { mode: "boolean" }).notNull().default(false),
    /** Optionaler Anlass eines Mitschnitts. */
    occasion: text("occasion"),
    /** Optionale Teilnehmernamen als JSON-Array. */
    participantsJson: text("participants_json").notNull().default("[]"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("idx_notes_user_created").on(table.userId, table.createdAt)]
);

export const recordings = sqliteTable(
  "recordings",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    ownerType: text("owner_type").notNull(),
    ownerId: text("owner_id").notNull(),
    ordinal: integer("ordinal").notNull().default(0),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    byteSize: integer("byte_size").notNull().default(0),
    chunkCount: integer("chunk_count").notNull().default(0),
    durationMs: integer("duration_ms").notNull().default(0),
    language: text("language").notNull().default("de"),
    status: text("status").notNull().default("uploading"),
    /** Vault-relativer Pfad der unveränderlichen Originaldatei (`raw/audio/...`). */
    rawPath: text("raw_path"),
    /** SHA-256 des Originals (Dedupe/Manifest). */
    sha256: text("sha256"),
    /** Aktives Transkriptions-Backend (`saia` | `local` | `parakeet`). */
    backend: text("backend").notNull().default("parakeet"),
    /** Datenschutzgrenze der Aufnahme: `cloud` (SAIA erlaubt) oder `local_only` (harter Deckel). */
    privacy: text("privacy").notNull().default("local_only"),
    backendModel: text("backend_model"),
    providerRequestId: text("provider_request_id"),
    /** Vault-Pfad des unveränderlichen Rohtranskripts (Markdown, write-once). */
    transcriptRawPath: text("transcript_raw_path"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("idx_recordings_owner").on(table.ownerType, table.ownerId)]
);

/**
 * Dedupe-Registry für Audio-Blobs innerhalb eines Nutzer-Vaults: gleicher
 * SHA-256 → dieselbe Rohdatei; `refCount` zählt referenzierende Aufnahmen.
 * Beim Erreichen von 0 wird die Rohdatei samt Manifest-Eintrag entfernt.
 */
export const vaultAudioBlobs = sqliteTable(
  "vault_audio_blobs",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sha256: text("sha256").notNull(),
    rawPath: text("raw_path").notNull(),
    byteSize: integer("byte_size").notNull(),
    mimeType: text("mime_type").notNull(),
    refCount: integer("ref_count").notNull().default(1),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.sha256] })]
);

/** Per-User-Einstellungen für die Audio-Pipeline (Backend, lokaler Sidecar, Prompt, Diarize). */
export const userAudioSettings = sqliteTable("user_audio_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Bevorzugtes Backend (`saia` | `local` | `parakeet`); SAIA nur mit hinterlegtem GWDG-Key. */
  backend: text("backend").notNull().default("saia"),
  localEndpoint: text("local_endpoint"),
  localModel: text("local_model").notNull().default("whisper-1"),
  diarize: integer("diarize", { mode: "boolean" }).notNull().default(true),
  parakeetEnabled: integer("parakeet_enabled", { mode: "boolean" }).notNull().default(false),
  /** Optionaler Vokabular-Prompt (freigegebene Namen/Begriffe), max. 500 Zeichen. */
  prompt: text("prompt"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/** Append-only Verweise auf unveränderliche Rohtranskript-Revisionen im Vault. */
export const transcriptRevisions = sqliteTable(
  "transcript_revisions",
  {
    id: text("id").primaryKey(),
    recordingId: text("recording_id")
      .notNull()
      .references(() => recordings.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    rawPath: text("raw_path").notNull(),
    backend: text("backend").notNull(),
    model: text("model"),
    providerRequestId: text("provider_request_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("idx_transcript_revisions_recording").on(table.recordingId, table.revision)]
);

export const transcriptionJobs = sqliteTable(
  "transcription_jobs",
  {
    id: text("id").primaryKey(),
    recordingId: text("recording_id")
      .notNull()
      .references(() => recordings.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    status: text("status").notNull().default("pending"),
    progressMs: integer("progress_ms").notNull().default(0),
    /**
     * Revision des Jobs. Wird bei jeder Übernahme erhöht; ein Client, der mit
     * einer veralteten Revision schreibt, bekommt 409 JOB_REVOKED. Damit kann
     * der nächtliche Server-Lauf einen Job übernehmen, ohne dass ein noch
     * laufender Tab das Ergebnis später überschreibt.
     */
    epoch: integer("epoch").notNull().default(0),
    claimedBy: text("claimed_by"),
    leaseUntil: integer("lease_until", { mode: "timestamp_ms" }),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    /**
     * Wann die Verarbeitung tatsächlich begann bzw. endete. Nur so lässt sich
     * die Bearbeitungsdauer (und damit der Echtzeitfaktor) je Aufnahme messen –
     * `updated_at` wird bei jedem Heartbeat überschrieben, `created_at` ist der
     * Upload. Beide Felder sind nullbar: Zeilen von vor Migration 0018 und Jobs,
     * die noch nie gelaufen sind, haben keine Zeiten.
     */
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    /**
     * Wer den Job abgearbeitet hat: `"server"` (Nachtlauf) oder `"device"`
     * (Browser-Tab). Browser und Server rechnen dramatisch unterschiedlich
     * schnell – ohne dieses Feld würde ein Median über beide den ETA-Fallback
     * verfälschen.
     */
    engine: text("engine"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_transcription_jobs_recording").on(table.recordingId),
    index("idx_transcription_jobs_user_status").on(table.userId, table.status),
  ]
);

export const transcriptSegments = sqliteTable(
  "transcript_segments",
  {
    id: text("id").primaryKey(),
    recordingId: text("recording_id")
      .notNull()
      .references(() => recordings.id),
    idx: integer("idx").notNull(),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    text: text("text").notNull(),
    /** Best-effort-Sprecherkennzeichnung (z. B. SPEAKER_00), manuell änderbar. */
    speaker: text("speaker"),
  },
  (table) => [uniqueIndex("idx_transcript_segments_recording_idx").on(table.recordingId, table.idx)]
);

/**
 * Kanonische Transkriptfassungen einer Audio-Notiz. Rohtranskripte bleiben als
 * Audit/Version erhalten; nur die jeweils höchste Version wird destilliert und
 * in KI-Wiki/Graph verwendet.
 */
export const noteTranscriptVersions = sqliteTable(
  "note_transcript_versions",
  {
    id: text("id").primaryKey(),
    noteId: text("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    text: text("text").notNull(),
    segmentsJson: text("segments_json").notNull(),
    sha256: text("sha256").notNull(),
    origin: text("origin").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_note_transcript_versions_note_version").on(table.noteId, table.version),
    index("idx_note_transcript_versions_user").on(table.userId),
  ]
);

/** Schalter der Wissens-KI (Migration 0030). */
export const userKnowledgeSettings = sqliteTable("user_knowledge_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  autoEvaluateMitschnitte: integer("auto_evaluate_mitschnitte").notNull().default(0),
  /** Wiki-Automatik (Migration 0031): Entitäts-KI, KI-Seiten und Wiki-Kompilierung. */
  autoMaintainWiki: integer("auto_maintain_wiki").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/** Persistente Warteschlange für Destillate und KI-Wiki-Seiten. */
export const knowledgeJobs = sqliteTable(
  "knowledge_jobs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    targetKey: text("target_key").notNull(),
    status: text("status").notNull().default("pending"),
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("idx_knowledge_jobs_status_created").on(table.status, table.createdAt),
    index("idx_knowledge_jobs_user_status").on(table.userId, table.status),
  ]
);

/**
 * Persistente To-do-Vorschläge der Wissens-KI (Migration 0031).
 *
 * Vorschläge werden nach dem Destillat aus `action_item`-Einheiten erzeugt und
 * gegen bestehende Aufgaben abgeglichen. Sie schreiben nichts an Aufgaben –
 * erst das ausdrückliche Übernehmen setzt die Aktion in einer Transaktion um.
 */
export const knowledgeTaskSuggestions = sqliteTable(
  "knowledge_task_suggestions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sourceKey: text("source_key").notNull(),
    sourceType: text("source_type").notNull(),
    sourceKind: text("source_kind").notNull().default(""),
    sourceTitle: text("source_title").notNull(),
    sourceDate: text("source_date"),
    /** Hash über Quellhash + Action-Items: erkennt unveränderte Vorschlagsgrundlagen. */
    inputSha256: text("input_sha256").notNull(),
    unitId: text("unit_id").notNull(),
    unitText: text("unit_text").notNull(),
    unitQuote: text("unit_quote").notNull().default(""),
    /** In der Quelle genannte verantwortliche Person – nur Hinweis, keine Zuweisung. */
    unitOwner: text("unit_owner"),
    unitAnchorJson: text("unit_anchor_json"),
    action: text("action").notNull(),
    /** pending | accepted | rejected | conflict | info */
    status: text("status").notNull().default("pending"),
    infoReason: text("info_reason"),
    targetTaskId: text("target_task_id"),
    targetTaskTitle: text("target_task_title"),
    targetTaskFingerprint: text("target_task_fingerprint"),
    payloadJson: text("payload_json").notNull().default("{}"),
    rationale: text("rationale"),
    resultJson: text("result_json"),
    error: text("error"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("idx_knowledge_task_suggestions_user_status").on(table.userId, table.status),
    index("idx_knowledge_task_suggestions_user_source").on(table.userId, table.sourceKey),
    index("idx_knowledge_task_suggestions_user_created").on(table.userId, table.createdAt),
  ]
);

export const journalQuestions = sqliteTable(
  "journal_questions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    text: text("text").notNull(),
    position: integer("position").notNull().default(0),
    archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("idx_journal_questions_user").on(table.userId, table.position)]
);

export const journalEntries = sqliteTable(
  "journal_entries",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    entryDate: text("entry_date").notNull(),
    text: text("text").notNull().default(""),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("idx_journal_entries_user_date").on(table.userId, table.entryDate)]
);

export const journalAnswers = sqliteTable(
  "journal_answers",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    questionId: text("question_id")
      .notNull()
      .references(() => journalQuestions.id),
    answerDate: text("answer_date").notNull(),
    text: text("text").notNull().default(""),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_journal_answers_unique").on(table.userId, table.questionId, table.answerDate),
    index("idx_journal_answers_user_date").on(table.userId, table.answerDate),
  ]
);

export const meditationSessions = sqliteTable(
  "meditation_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    endedAt: integer("ended_at", { mode: "timestamp_ms" }),
    plannedDurationSec: integer("planned_duration_sec"),
    actualDurationSec: integer("actual_duration_sec").notNull().default(0),
    note: text("note"),
    concentration: integer("concentration"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("idx_meditation_user_started").on(table.userId, table.startedAt)]
);

export const meditationComments = sqliteTable(
  "meditation_comments",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    sessionId: text("session_id")
      .notNull()
      .references(() => meditationSessions.id),
    text: text("text").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("idx_meditation_comments_session").on(table.sessionId, table.createdAt)]
);

/** Brainstorming-Mindmaps (vorher nur im localStorage des Browsers). `nodes` = JSON. */
export const mindmapBoards = sqliteTable(
  "mindmap_boards",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id),
    title: text("title").notNull(),
    nodes: text("nodes").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("idx_mindmap_boards_user").on(table.userId)]
);

export const appMeta = sqliteTable("app_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/**
 * Persistenter Änderungsvorschlag des Task-Agenten. Der Agent darf nur
 * Vorschläge anlegen; angewendet wird ausschließlich nach Bestätigung durch den
 * angemeldeten Nutzer (einmalig, mit Digest und Ablauf).
 */
export const agentProposals = sqliteTable(
  "agent_proposals",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `pending` | `confirmed` | `rejected` | `expired` | `conflict` */
    status: text("status").notNull().default("pending"),
    title: text("title").notNull(),
    provider: text("provider"),
    model: text("model"),
    /** Hash über alle Zielaufgaben-Stände bei Erstellung des Vorschlags. */
    baseFingerprint: text("base_fingerprint").notNull(),
    /** Stabiler Digest über Definition + Ablauf; muss beim Bestätigen mitgesendet werden. */
    digest: text("digest").notNull(),
    actionCount: integer("action_count").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
    /** Idempotenzschlüssel der erfolgreichen Bestätigung (nur für Replay). */
    confirmKey: text("confirm_key"),
    selectionSignature: text("selection_signature"),
    resultJson: text("result_json"),
    error: text("error"),
  },
  (table) => [
    index("idx_agent_proposals_user_created").on(table.userId, table.createdAt),
    index("idx_agent_proposals_user_status").on(table.userId, table.status),
  ]
);

/**
 * Einzelne Aktion eines Vorschlags. `before_json`/`after_json` sind Snapshot
 * bzw. Vorschau (keine ungeprüfte Übernahme); `before_fingerprint` erkennt
 * Änderungen an der Zielaufgabe zwischen Vorschlag und Bestätigung.
 */
export const agentProposalActions = sqliteTable(
  "agent_proposal_actions",
  {
    id: text("id").primaryKey(),
    proposalId: text("proposal_id")
      .notNull()
      .references(() => agentProposals.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    type: text("type").notNull(),
    taskId: text("task_id"),
    inputJson: text("input_json").notNull(),
    beforeJson: text("before_json"),
    afterJson: text("after_json"),
    beforeFingerprint: text("before_fingerprint"),
    summary: text("summary").notNull(),
    effectsJson: text("effects_json").notNull(),
  },
  (table) => [index("idx_agent_proposal_actions_proposal").on(table.proposalId, table.position)]
);

/**
 * Globale Modellwahl je Anbieter (Phase 8). `model` gilt für alle Textfunktionen
 * inklusive der KI-Entitätserkennung; `toolModel` nur für den Task-Agent.
 * NULL bedeutet: Empfehlung/Default des Anbieters verwenden.
 */
export const userAiModelSettings = sqliteTable(
  "user_ai_model_settings",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    model: text("model"),
    toolModel: text("tool_model"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.provider] })]
);

/**
 * Einstellungen der opt-in KI-Entitätserkennung. Die eigentliche Registry
 * (Entitäten, Aliase, Fragen, Ignorierliste, Analysezustand) liegt als JSON im
 * Vault des Nutzers, nicht in der Haupt-DB.
 */
export const userEntityAiSettings = sqliteTable("user_entity_ai_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  enabled: integer("enabled").notNull().default(0),
  analysisProvider: text("analysis_provider").notNull().default("gwdg"),
  autoThreshold: integer("auto_threshold").notNull().default(80),
  questionThreshold: integer("question_threshold").notNull().default(40),
  includeLocalOnly: integer("include_local_only").notNull().default(0),
  externalProvidersJson: text("external_providers_json").notNull().default("[]"),
  updatedAt: integer("updated_at").notNull(),
});
