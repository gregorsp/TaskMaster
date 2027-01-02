import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { buildApp } from "../src/app.js";
import { initDb, closeDb, getDb, getRawDb, restoreDb } from "../src/db/client.js";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { getDbState, SCHEMA_VERSION } from "../src/db/version.js";
import { createBackup, runMigration, ensureSchemaVersion } from "../src/db/migrations.js";
import { scrypt, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  users,
  tasks,
  categories,
  taskCategories,
  notes,
  recordings,
  userEntityAiSettings,
} from "../src/db/schema.js";
import { v7 as uuid } from "uuid";
import type { FastifyInstance } from "fastify";

const KEYLEN = 64;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEYLEN, (err, k) => (err ? reject(err) : resolve(salt + ":" + k.toString("hex"))));
  });
}

/** Baut Migration 0032 (Entfernen von privacy/include_local_only) zurück. */
function rollbackLocalOnlyV30(): void {
  const columnsOf = (table: string): string[] =>
    getRawDb().exec(`PRAGMA table_info(${table})`)[0]?.values.map((row) => row[1] as string) ?? [];
  const tableExists = (table: string): boolean =>
    (getRawDb().exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table])[0]?.values.length ?? 0) > 0;
  // Die von 0032 entfernten Spalten müssen für einen erneuten Lauf von 0026/0029
  // wieder vorhanden sein, sofern die Tabellen im zurückgebauten Zustand existieren.
  if (tableExists("recordings") && !columnsOf("recordings").includes("privacy")) {
    getRawDb().run("ALTER TABLE recordings ADD COLUMN privacy text DEFAULT 'local_only' NOT NULL");
  }
  if (
    tableExists("user_entity_ai_settings") &&
    !columnsOf("user_entity_ai_settings").includes("include_local_only")
  ) {
    getRawDb().run(
      "ALTER TABLE user_entity_ai_settings ADD COLUMN include_local_only integer DEFAULT 0 NOT NULL"
    );
  }
  getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1795300000000]);
}

/** Baut die Wissens-/Mitschnitt-Erweiterungen (0030) zurück. */
function rollbackKnowledgeV28(): void {
  rollbackLocalOnlyV30();
  getRawDb().run("DROP TABLE IF EXISTS knowledge_task_suggestions");
  getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1795200000000]);
  getRawDb().run("DROP TABLE IF EXISTS knowledge_jobs");
  getRawDb().run("DROP TABLE IF EXISTS user_knowledge_settings");
  getRawDb().run("DROP TABLE IF EXISTS note_transcript_versions");
  getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1795100000000]);
  const noteColumns = getRawDb().exec("PRAGMA table_info(notes)")[0]?.values.map((row) => row[1] as string) ?? [];
  for (const column of ["is_mitschnitt", "occasion", "participants_json"]) {
    if (noteColumns.includes(column)) {
      getRawDb().run(`ALTER TABLE notes DROP COLUMN ${column}`);
    }
  }
  const segmentColumns =
    getRawDb().exec("PRAGMA table_info(transcript_segments)")[0]?.values.map((row) => row[1] as string) ?? [];
  if (segmentColumns.includes("speaker")) {
    getRawDb().run("ALTER TABLE transcript_segments DROP COLUMN speaker");
  }
}

/** Baut die Phase-4-Audio-Erweiterungen (0026) zurück, ohne Textmigration anzufassen. */
function rollbackAudioStorageV24(): void {
  rollbackKnowledgeV28();
  // 0029 (Entitäts-KI/Modellwahl) liegt oberhalb der Audio-Migrationen und wird mit zurückgebaut.
  getRawDb().run("DROP TABLE IF EXISTS user_entity_ai_settings");
  getRawDb().run("DROP TABLE IF EXISTS user_ai_model_settings");
  getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1795000000000]);
  // 0028 (Task-Agent) liegt oberhalb der Audio-Migrationen und wird mit zurückgebaut.
  getRawDb().run("DROP TABLE IF EXISTS agent_proposal_actions");
  getRawDb().run("DROP TABLE IF EXISTS agent_proposals");
  getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1794900000000]);
  getRawDb().run("DROP TABLE IF EXISTS transcript_revisions");
  getRawDb().run("DROP TABLE IF EXISTS user_audio_settings");
  getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1794800000000]);
  getRawDb().run("DROP TABLE IF EXISTS vault_audio_blobs");
  const recordingColumns =
    getRawDb().exec("PRAGMA table_info(recordings)")[0]?.values.map((row) => row[1] as string) ?? [];
  for (const column of [
    "raw_path",
    "sha256",
    "backend",
    "privacy",
    "backend_model",
    "provider_request_id",
    "transcript_raw_path",
  ]) {
    if (recordingColumns.includes(column)) {
      getRawDb().run(`ALTER TABLE recordings DROP COLUMN ${column}`);
    }
  }
  const runColumns = getRawDb().exec("PRAGMA table_info(vault_migration_runs)")[0]?.values.map((row) => row[1] as string) ?? [];
  for (const column of ["audio_migrated", "audio_failed"]) {
    if (runColumns.includes(column)) {
      getRawDb().run(`ALTER TABLE vault_migration_runs DROP COLUMN ${column}`);
    }
  }
  getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1794700000000]);
}

describe("Migration – Version State Machine", () => {
  it("FRESH: no tables exist", async () => {
    await initDb();
    const state = getDbState(getDb(), getRawDb());
    expect(state.state).toBe("FRESH");
    expect(state.currentVersion).toBe(0);
    expect(state.targetVersion).toBe(SCHEMA_VERSION);
    closeDb();
  });

  it("Habits: is_habit and confirm_habit_completion columns exist after migration", async () => {
    await initDb();
    migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
    ensureSchemaVersion();
    const taskCols = getRawDb().exec("PRAGMA table_info(tasks)")[0].values.map((c) => c[1]);
    expect(taskCols).toContain("is_habit");
    const userCols = getRawDb().exec("PRAGMA table_info(users)")[0].values.map((c) => c[1]);
    expect(userCols).toContain("confirm_habit_completion");
    closeDb();
  });
  it("0013: slug column and unique index exist after migration", async () => {
    await initDb();
    migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
    ensureSchemaVersion();
    const taskCols = getRawDb().exec("PRAGMA table_info(tasks)")[0].values.map((c) => c[1]);
    expect(taskCols).toContain("slug");
    const indexes = getRawDb().exec("PRAGMA index_list(tasks)")[0].values.map((row) => row[1] as string);
    expect(indexes).toContain("idx_tasks_slug_unique");
    closeDb();
  });

  it("0014: notes, recordings, jobs and segments exist after migration", async () => {
    await initDb();
    migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
    ensureSchemaVersion();
    const tables = getRawDb()
      .exec("SELECT name FROM sqlite_master WHERE type = 'table'")[0]
      .values.map((row) => row[0] as string);
    expect(tables).toEqual(
      expect.arrayContaining(["notes", "recordings", "transcription_jobs", "transcript_segments"])
    );
    const userCols = getRawDb().exec("PRAGMA table_info(users)")[0].values;
    const language = userCols.find((col) => col[1] === "transcription_language");
    expect(language).toBeDefined();
    expect(language?.[4]).toBe("'de'");
    closeDb();
  });

  it("0020/0021: mindmap_boards und users.pomodoro_settings existieren, Ziele und Zeitblöcke sind wieder entfernt", async () => {
    await initDb();
    migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
    const tables = getRawDb().exec("SELECT name FROM sqlite_master WHERE type = 'table'")[0].values.map((r) => r[0]);
    expect(tables).toContain("mindmap_boards");
    expect(tables).not.toContain("goals");
    expect(tables).not.toContain("time_blocks");
    const taskCols = getRawDb().exec("PRAGMA table_info(tasks)")[0].values.map((c) => c[1] as string);
    expect(taskCols).not.toContain("goal_id");
    const userCols = getRawDb().exec("PRAGMA table_info(users)")[0].values.map((c) => c[1] as string);
    expect(userCols).toContain("pomodoro_settings");
    expect(taskCols).toContain("pomodoro_minutes");
    closeDb();
  });

  it("0023: users.token_version existiert mit Default 0 für bestehende Konten", async () => {
    await initDb();
    migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
    const userCols = getRawDb().exec("PRAGMA table_info(users)")[0].values;
    const tokenVersion = userCols.find((col) => col[1] === "token_version");
    expect(tokenVersion).toBeDefined();
    expect(tokenVersion?.[4]).toBe("0");
    closeDb();
  });

  it("UP_TO_DATE: after applying all migrations", async () => {
    await initDb();
    migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
    ensureSchemaVersion();
    const state = getDbState(getDb(), getRawDb());
    expect(state.state).toBe("UP_TO_DATE");
    expect(state.currentVersion).toBe(SCHEMA_VERSION);
    closeDb();
  });

  it("MIGRATION_NEEDED: existing DB without app_meta (old DB)", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });
    getRawDb().run("DROP TABLE IF EXISTS app_meta");
    const state = getDbState(db, getRawDb());
    expect(state.state).toBe("MIGRATION_NEEDED");
    expect(state.currentVersion).toBe(0);
    closeDb();
  });

  it("AHEAD_OF_APP: schema version higher than code", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });
    // artificially bump version
    getRawDb().run("UPDATE app_meta SET value = '99' WHERE key = 'schema_version'");
    const state = getDbState(db, getRawDb());
    expect(state.state).toBe("AHEAD_OF_APP");
    expect(state.currentVersion).toBe(99);
    closeDb();
  });
});

describe("Migration – runMigration", () => {
  it("applies pending migrations and sets schema version", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });
    getRawDb().run("DROP TABLE IF EXISTS app_meta");

    let state = getDbState(db, getRawDb());
    expect(state.state).toBe("MIGRATION_NEEDED");

    runMigration();

    state = getDbState(db, getRawDb());
    expect(state.state).toBe("UP_TO_DATE");
    expect(state.currentVersion).toBe(SCHEMA_VERSION);
    closeDb();
  });

  it("runMigration on fresh DB applies all and sets version", async () => {
    await initDb();
    const db = getDb();

    runMigration();

    const state = getDbState(db, getRawDb());
    expect(state.state).toBe("UP_TO_DATE");
    closeDb();
  });

  it("0024: verschiebt Legacy-KI-Schlüssel nach user_ai_keys und leert die Altspalte", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // 0024 (und die darauf aufbauende 0025) zurückbauen, damit die Migration
    // auf einem Legacy-Zustand läuft.
    getRawDb().run("DROP TABLE user_ai_keys");
    getRawDb().run("DROP TABLE ai_jobs");
    getRawDb().run("DROP TABLE ai_daily_usage");
    rollbackAudioStorageV24();
    getRawDb().run("DROP TABLE vault_migration_items");
    getRawDb().run("DROP TABLE vault_migration_runs");
    getRawDb().run("DROP TABLE vault_migration_settings");
    getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1794500000000]);
    getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1794600000000]);
    getRawDb().run("UPDATE app_meta SET value = '21' WHERE key = 'schema_version'");

    const uid = uuid();
    db.insert(users).values({
      id: uid,
      username: "legacy_ai",
      email: "legacy-ai@test.com",
      passwordHash: "salt:hash",
      displayName: "Legacy AI",
      aiProvider: "deepseek",
      aiKeyEncrypted: "legacy.encrypted.value",
      createdAt: new Date(),
    }).run();

    runMigration();

    const migrated = getRawDb().exec(
      "SELECT provider, encrypted_key FROM user_ai_keys WHERE user_id = ?",
      [uid]
    )[0].values;
    expect(migrated).toEqual([["deepseek", "legacy.encrypted.value"]]);
    const legacy = getRawDb().exec("SELECT ai_key_encrypted FROM users WHERE id = ?", [uid])[0].values[0][0];
    expect(legacy).toBeNull();
    closeDb();
  });

  it("0025: legt die Vault-Migrationstabellen an und erhält bestehende Daten", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // 0025 zurückbauen, damit die Migration auf einem Legacy-Zustand (Schema 22) läuft.
    rollbackAudioStorageV24();
    getRawDb().run("DROP TABLE vault_migration_items");
    getRawDb().run("DROP TABLE vault_migration_runs");
    getRawDb().run("DROP TABLE vault_migration_settings");
    getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1794600000000]);
    getRawDb().run("UPDATE app_meta SET value = '22' WHERE key = 'schema_version'");

    const uid = uuid();
    db.insert(users).values({
      id: uid,
      username: "vault_legacy",
      email: "vault-legacy@test.com",
      passwordHash: "salt:hash",
      displayName: "Vault Legacy",
      createdAt: new Date(),
    }).run();

    runMigration();

    const tables = getRawDb()
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'vault_migration_%' ORDER BY name")[0]
      .values.map((row) => row[0] as string);
    expect(tables).toEqual(["vault_migration_items", "vault_migration_runs", "vault_migration_settings"]);
    const preserved = getRawDb().exec("SELECT COUNT(*) FROM users WHERE id = ?", [uid])[0].values[0][0];
    expect(preserved).toBe(1);
    const state = getDbState(db, getRawDb());
    expect(state.state).toBe("UP_TO_DATE");
    closeDb();
  });

  it("0026: ergänzt Vault-Audio-Spalten, Blob-Registry und Lauf-Zähler bei Bestandsaufnahmen", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    const uid = uuid();
    const noteId = uuid();
    const recordingId = uuid();
    const now = new Date();
    db.insert(users).values({
      id: uid,
      username: "audio_legacy",
      email: "audio-legacy@test.com",
      passwordHash: "salt:hash",
      displayName: "Audio Legacy",
      createdAt: now,
    }).run();
    db.insert(notes).values({
      id: noteId,
      userId: uid,
      kind: "audio",
      title: "Altaufnahme",
      createdAt: now,
      updatedAt: now,
    }).run();
    db.insert(recordings).values({
      id: recordingId,
      userId: uid,
      ownerType: "note",
      ownerId: noteId,
      ordinal: 0,
      filename: `${recordingId}.ogg`,
      mimeType: "audio/ogg;codecs=opus",
      startedAt: now,
      createdAt: now,
    }).run();

    rollbackAudioStorageV24();
    getRawDb().run("UPDATE app_meta SET value = '23' WHERE key = 'schema_version'");

    runMigration();

    const recordingColumns = getRawDb()
      .exec("PRAGMA table_info(recordings)")[0]
      .values.map((row) => row[1] as string);
    for (const column of [
      "raw_path",
      "sha256",
      "backend",
      "backend_model",
      "provider_request_id",
      "transcript_raw_path",
    ]) {
      expect(recordingColumns).toContain(column);
    }
    expect(recordingColumns).not.toContain("privacy");
    const tables = getRawDb()
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vault_audio_blobs'")[0]
      .values.map((row) => row[0] as string);
    expect(tables).toEqual(["vault_audio_blobs"]);
    const runColumns = getRawDb()
      .exec("PRAGMA table_info(vault_migration_runs)")[0]
      .values.map((row) => row[1] as string);
    expect(runColumns).toEqual(expect.arrayContaining(["audio_migrated", "audio_failed"]));

    // Bestandsaufnahme bleibt erhalten und bekommt sichere Defaults.
    const row = getRawDb()
      .exec("SELECT backend, raw_path, sha256 FROM recordings WHERE id = ?", [recordingId])[0]
      .values[0] as [string, string | null, string | null];
    expect(row).toEqual(["parakeet", null, null]);
    closeDb();
  });

  it("0027: legt Audio-Backend-Einstellungen und Transkript-Revisionen an und erhält Nutzerdaten", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    rollbackKnowledgeV28();
    getRawDb().run("DROP TABLE transcript_revisions");
    getRawDb().run("DROP TABLE user_audio_settings");
    getRawDb().run("DROP TABLE agent_proposal_actions");
    getRawDb().run("DROP TABLE agent_proposals");
    getRawDb().run("DROP TABLE user_entity_ai_settings");
    getRawDb().run("DROP TABLE user_ai_model_settings");
    getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1795000000000]);
    getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1794900000000]);
    getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1794800000000]);
    getRawDb().run("UPDATE app_meta SET value = '24' WHERE key = 'schema_version'");

    const uid = uuid();
    db.insert(users).values({
      id: uid,
      username: "audio_settings_legacy",
      email: "audio-settings-legacy@test.com",
      passwordHash: "salt:hash",
      displayName: "Audio Settings Legacy",
      createdAt: new Date(),
    }).run();

    runMigration();

    const tables = getRawDb()
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('user_audio_settings', 'transcript_revisions') ORDER BY name")[0]
      .values.map((row) => row[0] as string);
    expect(tables).toEqual(["transcript_revisions", "user_audio_settings"]);
    const preserved = getRawDb().exec("SELECT COUNT(*) FROM users WHERE id = ?", [uid])[0].values[0][0];
    expect(preserved).toBe(1);
    expect(getDbState(db, getRawDb()).state).toBe("UP_TO_DATE");
    closeDb();
  });

  it("0028: legt Task-Agent-Vorschlagstabellen an und erhält bestehende Aufgaben", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    const uid = uuid();
    const taskId = uuid();
    const now = new Date();
    db.insert(users).values({
      id: uid,
      username: "agent_legacy",
      email: "agent-legacy@test.com",
      passwordHash: "salt:hash",
      displayName: "Agent Legacy",
      createdAt: now,
    }).run();
    db.insert(tasks).values({
      id: taskId,
      title: "Bestehende Aufgabe",
      isPrivate: true,
      recurrenceType: "none",
      createdById: uid,
      createdAt: now,
    }).run();

    rollbackKnowledgeV28();
    getRawDb().run("DROP TABLE agent_proposal_actions");
    getRawDb().run("DROP TABLE agent_proposals");
    getRawDb().run("DROP TABLE user_entity_ai_settings");
    getRawDb().run("DROP TABLE user_ai_model_settings");
    getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1795000000000]);
    getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1794900000000]);
    getRawDb().run("UPDATE app_meta SET value = '25' WHERE key = 'schema_version'");

    runMigration();

    const tables = getRawDb()
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('agent_proposal_actions', 'agent_proposals') ORDER BY name")[0]
      .values.map((row) => row[0] as string);
    expect(tables).toEqual(["agent_proposal_actions", "agent_proposals"]);
    const preserved = getRawDb().exec("SELECT COUNT(*) FROM tasks WHERE id = ?", [taskId])[0].values[0][0];
    expect(preserved).toBe(1);

    // Defaults: Status ist pending; Aktionen hängen per FK am Vorschlag.
    const proposalId = uuid();
    getRawDb().run(
      "INSERT INTO agent_proposals (id, user_id, title, base_fingerprint, digest, action_count, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [proposalId, uid, "Vorschlag", "fp", "digest", 1, now.getTime() + 60_000, now.getTime()]
    );
    const status = getRawDb().exec("SELECT status FROM agent_proposals WHERE id = ?", [proposalId])[0].values[0][0];
    expect(status).toBe("pending");
    getRawDb().run(
      "INSERT INTO agent_proposal_actions (id, proposal_id, position, type, task_id, input_json, summary, effects_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [uuid(), proposalId, 0, "update_task", taskId, "{}", "Test", "[]"]
    );
    const actionCount = getRawDb().exec("SELECT COUNT(*) FROM agent_proposal_actions WHERE proposal_id = ?", [proposalId])[0].values[0][0];
    expect(actionCount).toBe(1);
    expect(getDbState(db, getRawDb()).state).toBe("UP_TO_DATE");
    closeDb();
  });

  it("0029: legt Modellwahl- und Entitäts-KI-Einstellungen mit sicheren Defaults an", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    const uid = uuid();
    const now = new Date();
    db.insert(users).values({
      id: uid,
      username: "entity_settings_legacy",
      email: "entity-settings-legacy@test.com",
      passwordHash: "salt:hash",
      displayName: "Entity Settings Legacy",
      createdAt: now,
    }).run();

    rollbackKnowledgeV28();
    getRawDb().run("DROP TABLE user_entity_ai_settings");
    getRawDb().run("DROP TABLE user_ai_model_settings");
    getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1795000000000]);
    getRawDb().run("UPDATE app_meta SET value = '26' WHERE key = 'schema_version'");

    runMigration();

    const tables = getRawDb()
      .exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('user_ai_model_settings', 'user_entity_ai_settings') ORDER BY name"
      )[0]
      .values.map((row) => row[0] as string);
    expect(tables).toEqual(["user_ai_model_settings", "user_entity_ai_settings"]);
    const preserved = getRawDb().exec("SELECT COUNT(*) FROM users WHERE id = ?", [uid])[0].values[0][0];
    expect(preserved).toBe(1);

    // Modellwahl: ein Eintrag pro Nutzer+Anbieter, Modell/Tool-Modell optional.
    getRawDb().run(
      "INSERT INTO user_ai_model_settings (user_id, provider, model, tool_model, updated_at) VALUES (?, ?, ?, ?, ?)",
      [uid, "gwdg", "glm-5.3", "qwen3.6-35b-a3b", now.getTime()]
    );
    const modelRow = getRawDb()
      .exec("SELECT provider, model, tool_model FROM user_ai_model_settings WHERE user_id = ?", [uid])[0]
      .values[0];
    expect(modelRow).toEqual(["gwdg", "glm-5.3", "qwen3.6-35b-a3b"]);

    // Entitäts-KI: opt-in aus, GWDG, Schwellen 80/40.
    getRawDb().run(
      "INSERT INTO user_entity_ai_settings (user_id, updated_at) VALUES (?, ?)",
      [uid, now.getTime()]
    );
    const entityRow = getRawDb()
      .exec(
        "SELECT enabled, analysis_provider, auto_threshold, question_threshold, external_providers_json FROM user_entity_ai_settings WHERE user_id = ?",
        [uid]
      )[0]
      .values[0];
    expect(entityRow).toEqual([0, "gwdg", 80, 40, "[]"]);
    const entityColumns = getRawDb()
      .exec("PRAGMA table_info(user_entity_ai_settings)")[0]
      .values.map((row) => row[1] as string);
    expect(entityColumns).not.toContain("include_local_only");
    expect(getDbState(db, getRawDb()).state).toBe("UP_TO_DATE");
    closeDb();
  });

  it("0030: ergänzt Mitschnitt-Felder, Transkriptversionen, Wissens-Einstellungen und Jobs", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    const uid = uuid();
    const noteId = uuid();
    const now = new Date();
    db.insert(users).values({
      id: uid,
      username: "knowledge_legacy",
      email: "knowledge-legacy@test.com",
      passwordHash: "salt:hash",
      displayName: "Knowledge Legacy",
      createdAt: now,
    }).run();
    db.insert(notes).values({
      id: noteId,
      userId: uid,
      kind: "audio",
      title: "Bestandsaufnahme",
      createdAt: now,
      updatedAt: now,
    }).run();

    rollbackKnowledgeV28();
    getRawDb().run("UPDATE app_meta SET value = '27' WHERE key = 'schema_version'");

    runMigration();

    const tables = getRawDb()
      .exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('note_transcript_versions','user_knowledge_settings','knowledge_jobs') ORDER BY name"
      )[0]
      .values.map((row) => row[0] as string);
    expect(tables).toEqual(["knowledge_jobs", "note_transcript_versions", "user_knowledge_settings"]);

    const noteCols = getRawDb().exec("PRAGMA table_info(notes)")[0].values.map((row) => row[1] as string);
    expect(noteCols).toEqual(expect.arrayContaining(["is_mitschnitt", "occasion", "participants_json"]));
    const segmentCols = getRawDb().exec("PRAGMA table_info(transcript_segments)")[0].values.map((row) => row[1] as string);
    expect(segmentCols).toContain("speaker");
    const preserved = getRawDb()
      .exec("SELECT is_mitschnitt, occasion, participants_json FROM notes WHERE id = ?", [noteId])[0]
      .values[0];
    expect(preserved).toEqual([0, null, "[]"]);
    expect(getDbState(db, getRawDb()).state).toBe("UP_TO_DATE");
    closeDb();
  });

  it("0031: ergänzt Wiki-Automatik-Flag und To-do-Vorschläge-Tabelle", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });
    ensureSchemaVersion();

    const uid = uuid();
    const now = new Date().getTime();
    db.insert(users).values({
      id: uid,
      username: "suggestion_legacy",
      email: "suggestion-legacy@test.com",
      passwordHash: "salt:hash",
      displayName: "Suggestion Legacy",
      createdAt: new Date(now),
    }).run();
    getRawDb().run(
      "INSERT INTO user_knowledge_settings (user_id, auto_evaluate_mitschnitte, updated_at) VALUES (?, 1, ?)",
      [uid, now]
    );

    // Auf Stand 28 zurückbauen (0031/0032 entfernen), dann echte Migration prüfen.
    getRawDb().run("DROP TABLE IF EXISTS knowledge_task_suggestions");
    getRawDb().run("ALTER TABLE user_knowledge_settings DROP COLUMN auto_maintain_wiki");
    getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1795200000000]);
    rollbackLocalOnlyV30();
    getRawDb().run("UPDATE app_meta SET value = '28' WHERE key = 'schema_version'");
    const before = getRawDb().exec("PRAGMA table_info(user_knowledge_settings)")[0].values.map((row) => row[1] as string);
    expect(before).not.toContain("auto_maintain_wiki");
    expect(getDbState(db, getRawDb()).state).toBe("MIGRATION_NEEDED");

    runMigration();

    expect(getDbState(db, getRawDb()).state).toBe("UP_TO_DATE");
    const cols = getRawDb().exec("PRAGMA table_info(user_knowledge_settings)")[0].values;
    const wikiColumn = cols.find((col) => col[1] === "auto_maintain_wiki");
    expect(wikiColumn).toBeDefined();
    expect(wikiColumn?.[4]).toBe("0");
    const settingsRow = getRawDb()
      .exec("SELECT auto_evaluate_mitschnitte, auto_maintain_wiki FROM user_knowledge_settings WHERE user_id = ?", [uid])[0]
      .values[0];
    expect(settingsRow).toEqual([1, 0]);

    const tables = getRawDb()
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_task_suggestions'")[0]
      .values.map((row) => row[0]);
    expect(tables).toEqual(["knowledge_task_suggestions"]);
    const suggestionCols = getRawDb()
      .exec("PRAGMA table_info(knowledge_task_suggestions)")[0]
      .values.map((row) => row[1] as string);
    expect(suggestionCols).toEqual(
      expect.arrayContaining([
        "source_key",
        "input_sha256",
        "unit_id",
        "action",
        "status",
        "target_task_fingerprint",
        "payload_json",
      ])
    );
    closeDb();
  });

  it("0032: entfernt recordings.privacy und user_entity_ai_settings.include_local_only und erhält Bestandsdaten", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });
    ensureSchemaVersion();

    const uid = uuid();
    const noteId = uuid();
    const recordingId = uuid();
    const now = new Date();
    db.insert(users).values({
      id: uid,
      username: "local_only_legacy",
      email: "local-only-legacy@test.com",
      passwordHash: "salt:hash",
      displayName: "Local Only Legacy",
      createdAt: now,
    }).run();
    db.insert(notes).values({
      id: noteId,
      userId: uid,
      kind: "audio",
      title: "Ehemals lokal markierte Aufnahme",
      createdAt: now,
      updatedAt: now,
    }).run();
    db.insert(recordings).values({
      id: recordingId,
      userId: uid,
      ownerType: "note",
      ownerId: noteId,
      ordinal: 0,
      filename: `${recordingId}.ogg`,
      mimeType: "audio/ogg;codecs=opus",
      status: "ready",
      backend: "parakeet",
      startedAt: now,
      createdAt: now,
    }).run();
    db.insert(userEntityAiSettings).values({
      userId: uid,
      enabled: 1,
      analysisProvider: "gwdg",
      autoThreshold: 85,
      questionThreshold: 45,
      externalProvidersJson: "[]",
      updatedAt: now.getTime(),
    }).run();

    // Alt-Schema 29 wiederherstellen: Spalten ergänzen, 0032 als ausstehend markieren.
    getRawDb().run("ALTER TABLE recordings ADD COLUMN privacy text DEFAULT 'local_only' NOT NULL");
    getRawDb().run("ALTER TABLE user_entity_ai_settings ADD COLUMN include_local_only integer DEFAULT 0 NOT NULL");
    getRawDb().run("UPDATE user_entity_ai_settings SET include_local_only = 1 WHERE user_id = ?", [uid]);
    getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1795300000000]);
    getRawDb().run("UPDATE app_meta SET value = '29' WHERE key = 'schema_version'");
    expect(getDbState(db, getRawDb()).state).toBe("MIGRATION_NEEDED");
    expect(
      getRawDb().exec("SELECT privacy FROM recordings WHERE id = ?", [recordingId])[0].values[0][0]
    ).toBe("local_only");
    expect(
      getRawDb().exec("SELECT include_local_only FROM user_entity_ai_settings WHERE user_id = ?", [uid])[0]
        .values[0][0]
    ).toBe(1);

    runMigration();

    expect(getDbState(db, getRawDb()).state).toBe("UP_TO_DATE");
    const recordingColumns = getRawDb()
      .exec("PRAGMA table_info(recordings)")[0]
      .values.map((row) => row[1] as string);
    expect(recordingColumns).not.toContain("privacy");
    const entityColumns = getRawDb()
      .exec("PRAGMA table_info(user_entity_ai_settings)")[0]
      .values.map((row) => row[1] as string);
    expect(entityColumns).not.toContain("include_local_only");

    // Bestandsdaten bleiben erhalten; die ehemals lokale Aufnahme ist cloud-fähig.
    const recordingRow = getRawDb()
      .exec("SELECT backend, status, mime_type FROM recordings WHERE id = ?", [recordingId])[0]
      .values[0];
    expect(recordingRow).toEqual(["parakeet", "ready", "audio/ogg;codecs=opus"]);
    const entityRow = getRawDb()
      .exec(
        "SELECT enabled, analysis_provider, auto_threshold, question_threshold, external_providers_json FROM user_entity_ai_settings WHERE user_id = ?",
        [uid]
      )[0]
      .values[0];
    expect(entityRow).toEqual([1, "gwdg", 85, 45, "[]"]);
    closeDb();
  });

  it("0012: repairs corrupted planned_date literal from broken 0008 migration", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Need a user + task so the corruption actually affects rows
    const salt = randomBytes(16).toString("hex");
    const pw = await hashPassword("test", salt);
    const uid = uuid();
    db.insert(users).values({
      id: uid, username: "repair_user", email: "repair@test.com",
      passwordHash: pw, displayName: "Repair", isAdmin: true, createdAt: new Date(),
    }).run();
    getRawDb().run(
      `INSERT INTO tasks (id, title, is_completed, is_important, is_urgent, is_private, recurrence_type, created_by_id, created_at)
       VALUES ('t1', 'Repair me', 0, 0, 0, 0, 'none', ?, ?)`,
      [uid, Date.now()]
    );

    // Simulate the corruption introduced by 0008_boring_impossible_man:
    // the old tasks table had no planned_date column, so SQLite treated the
    // double-quoted "planned_date" as a string literal in the INSERT..SELECT.
    getRawDb().run("UPDATE tasks SET planned_date = 'planned_date'");
    const corrupted = getRawDb().exec("SELECT COUNT(*) FROM tasks WHERE planned_date = 'planned_date'")[0].values[0][0] as number;
    expect(corrupted).toBe(1);

    // Simulate a pre-0013 install: remove the slug column and its unique index
    getRawDb().run("DROP INDEX IF EXISTS idx_tasks_slug_unique");
    getRawDb().run("ALTER TABLE tasks DROP COLUMN slug");

    // Bump the version back and remove the 0012+ journal records so all
    // migrations from 0012 on are considered pending again (simulating the
    // pre-update prod DB). All later migrations are dropped too, otherwise the
    // simulated DB would be in an impossible state (0014 applied without 0013).
    getRawDb().run("UPDATE app_meta SET value = '9' WHERE key = 'schema_version'");
    const j = JSON.parse(readFileSync("./src/db/migrations/meta/_journal.json", "utf8"));
    const dropFrom = j.entries.findIndex((entry: { tag: string }) => entry.tag === "0012_repair_planned_date");
    expect(dropFrom).toBeGreaterThan(0);
    for (const entry of j.entries.slice(dropFrom)) {
      getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [entry.when]);
    }

    // Undo what those migrations built, so re-applying them is a real upgrade
    // rather than a duplicate CREATE. (0013's slug column is dropped above.)
    for (const table of [
      "transcript_segments",
      "transcription_jobs",
      "recordings",
      "notes",
      "journal_answers",
      "journal_entries",
      "journal_questions",
      "meditation_comments",
      "meditation_sessions",
    ]) {
      getRawDb().run(`DROP TABLE IF EXISTS ${table}`);
    }
    getRawDb().run("ALTER TABLE users DROP COLUMN transcription_language");
    // 0019 (Nutzer-Kategorien/Kontexte/Aufgabefelder) ebenfalls zurückbauen,
    // damit die Migration beim erneuten Lauf nicht auf doppelte Spalten läuft.
    getRawDb().run("DROP TABLE IF EXISTS task_contexts");
    getRawDb().run("DROP TABLE IF EXISTS contexts");
    for (const column of ["default_private", "ai_provider", "ai_key_encrypted"]) {
      getRawDb().run(`ALTER TABLE users DROP COLUMN ${column}`);
    }
    for (const column of ["status", "duration", "energy"]) {
      getRawDb().run(`ALTER TABLE tasks DROP COLUMN ${column}`);
    }
    // 0020/0021 (Mindmaps, Pomodoro-Einstellungen) ebenso.
    getRawDb().run("DROP TABLE IF EXISTS mindmap_boards");
    getRawDb().run("DROP TABLE IF EXISTS user_ai_keys");
    getRawDb().run("DROP TABLE IF EXISTS ai_jobs");
    getRawDb().run("DROP TABLE IF EXISTS ai_daily_usage");
    rollbackAudioStorageV24();
    getRawDb().run("DROP TABLE IF EXISTS vault_migration_items");
    getRawDb().run("DROP TABLE IF EXISTS vault_migration_runs");
    getRawDb().run("DROP TABLE IF EXISTS vault_migration_settings");
    getRawDb().run("ALTER TABLE users DROP COLUMN pomodoro_settings");
    getRawDb().run("ALTER TABLE users DROP COLUMN token_version");
    getRawDb().run("ALTER TABLE tasks DROP COLUMN pomodoro_minutes");
    let state = getDbState(db, getRawDb());
    expect(state.state).toBe("MIGRATION_NEEDED");

    runMigration();

    state = getDbState(db, getRawDb());
    expect(state.state).toBe("UP_TO_DATE");
    expect(state.currentVersion).toBe(SCHEMA_VERSION);

    const remaining = getRawDb().exec("SELECT COUNT(*) FROM tasks WHERE planned_date = 'planned_date'")[0].values[0][0] as number;
    expect(remaining).toBe(0);
    const isNull = getRawDb().exec("SELECT planned_date FROM tasks WHERE id = 't1'")[0].values[0][0];
    expect(isNull).toBeNull();

    // 0013 re-applied: slug column with unique index and backfilled legacy rows
    const slugCols = getRawDb().exec("PRAGMA table_info(tasks)")[0].values.map((c) => c[1] as string);
    expect(slugCols).toContain("slug");
    const nullSlugs = getRawDb().exec("SELECT COUNT(*) FROM tasks WHERE slug IS NULL")[0].values[0][0] as number;
    expect(nullSlugs).toBe(0);
    const t1Slug = getRawDb().exec("SELECT slug FROM tasks WHERE id = 't1'")[0].values[0][0];
    expect(typeof t1Slug).toBe("string");
    expect(String(t1Slug).length).toBeGreaterThan(5);
    const indexes = getRawDb().exec("PRAGMA index_list(tasks)")[0].values.map((row) => row[1] as string);
    expect(indexes).toContain("idx_tasks_slug_unique");
    closeDb();
  });
});

describe("Migration – 0019 Nutzer-Organisation", () => {
  async function prepareLegacyV16Database() {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    const salt = randomBytes(16).toString("hex");
    const pw = await hashPassword("legacy123456", salt);
    const uid = uuid();

    db.insert(users).values({
      id: uid, username: "legacy19", email: "legacy19@test.com",
      passwordHash: pw, displayName: "Legacy", isAdmin: false, createdAt: new Date(),
    }).run();

    const insertTask = (row: {
      id: string; title: string; description?: string | null;
      isPrivate?: boolean; parentId?: string | null;
    }) => {
      db.insert(tasks).values({
        id: row.id,
        title: row.title,
        description: row.description ?? null,
        isPrivate: row.isPrivate ?? false,
        recurrenceType: "none",
        parentId: row.parentId ?? null,
        createdById: uid,
        createdAt: new Date(),
      }).run();
    };

    insertTask({ id: "t_phone", title: "@Telefon: Anrufen", description: "Rückruf 2 min" });
    insertTask({ id: "t_energy", title: "Sport", description: "Training energie:hoch" });
    insertTask({ id: "t_duration", title: "Kurz", description: "Kram 15 min" });
    insertTask({ id: "t_project", title: "Projekt", isPrivate: true });
    insertTask({ id: "t_child", title: "Schritt", isPrivate: false, parentId: "t_project" });
    insertTask({ id: "t_status", title: "Warten", isPrivate: true });

    db.insert(categories).values([
      { id: "cat_next", name: "Nächste Schritte", color: "#e06c00", createdById: uid, createdAt: new Date() },
      { id: "cat_project", name: "Projekte", color: "#d4a017", createdById: uid, createdAt: new Date() },
    ]).run();
    db.insert(taskCategories).values([
      { taskId: "t_status", categoryId: "cat_next" },
      { taskId: "t_project", categoryId: "cat_project" },
    ]).run();

    // 0019 zurückbauen und als ausstehend markieren.
    getRawDb().run("DROP TABLE IF EXISTS task_contexts");
    getRawDb().run("DROP TABLE IF EXISTS contexts");
    for (const column of ["default_private", "ai_provider", "ai_key_encrypted"]) {
      getRawDb().run(`ALTER TABLE users DROP COLUMN ${column}`);
    }
    for (const column of ["status", "duration", "energy"]) {
      getRawDb().run(`ALTER TABLE tasks DROP COLUMN ${column}`);
    }
    // 0020/0021 bauen auf 0019 auf und werden mit zurückgebaut.
    getRawDb().run("DROP TABLE IF EXISTS mindmap_boards");
    getRawDb().run("DROP TABLE IF EXISTS user_ai_keys");
    getRawDb().run("DROP TABLE IF EXISTS ai_jobs");
    getRawDb().run("DROP TABLE IF EXISTS ai_daily_usage");
    rollbackAudioStorageV24();
    getRawDb().run("DROP TABLE IF EXISTS vault_migration_items");
    getRawDb().run("DROP TABLE IF EXISTS vault_migration_runs");
    getRawDb().run("DROP TABLE IF EXISTS vault_migration_settings");
    getRawDb().run("ALTER TABLE users DROP COLUMN pomodoro_settings");
    getRawDb().run("ALTER TABLE users DROP COLUMN token_version");
    getRawDb().run("ALTER TABLE tasks DROP COLUMN pomodoro_minutes");
    getRawDb().run("UPDATE app_meta SET value = '16' WHERE key = 'schema_version'");
    for (const when of [1794000000000, 1794100000000, 1794200000000, 1794300000000, 1794400000000, 1794500000000, 1794600000000, 1794700000000, 1794800000000, 1794900000000]) {
      getRawDb().run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [when]);
    }

    return uid;
  }

  it("legt Standard-Kontexte für bestehende Nutzer an", async () => {
    const uid = await prepareLegacyV16Database();
    runMigration();

    const rows = getRawDb().exec("SELECT name FROM contexts WHERE created_by_id = ?", [uid])[0].values
      .map((row) => row[0] as string)
      .sort();
    expect(rows).toEqual(["Besorgungen", "Computer", "Online", "Telefon", "Uni", "Zuhause"].sort());

    const version = getRawDb().exec("SELECT value FROM app_meta WHERE key = 'schema_version'")[0].values[0][0];
    expect(version).toBe(String(SCHEMA_VERSION));
    closeDb();
  });

  it("überführt @Kontext-Präfixe in Kontexte und entfernt sie aus dem Titel", async () => {
    const uid = await prepareLegacyV16Database();
    runMigration();

    const title = getRawDb().exec("SELECT title FROM tasks WHERE id = 't_phone'")[0].values[0][0];
    expect(title).toBe("Anrufen");

    const linked = getRawDb().exec(
      `SELECT c.name FROM task_contexts tc JOIN contexts c ON c.id = tc.context_id
       WHERE tc.task_id = 't_phone' AND c.created_by_id = ?`,
      [uid]
    )[0]?.values;
    expect(linked).toHaveLength(1);
    expect(linked?.[0][0]).toBe("Telefon");
    closeDb();
  });

  it("überführt Energie- und Dauer-Tags in eigene Felder", async () => {
    await prepareLegacyV16Database();
    runMigration();

    const energy = getRawDb().exec("SELECT energy, description FROM tasks WHERE id = 't_energy'")[0].values[0];
    expect(energy[0]).toBe("high");
    expect(energy[1]).toBe("Training");

    const duration = getRawDb().exec("SELECT duration, description FROM tasks WHERE id = 't_duration'")[0].values[0];
    expect(duration[0]).toBe("15_min");
    expect(duration[1]).toBe("Kram");

    const phone = getRawDb().exec("SELECT duration, description FROM tasks WHERE id = 't_phone'")[0].values[0];
    expect(phone[0]).toBe("under_2_min");
    expect(phone[1]).toBe("Rückruf");
    closeDb();
  });

  it("überführt GTD-Kategorien in den Status und löst sie auf", async () => {
    await prepareLegacyV16Database();
    runMigration();

    const status = getRawDb().exec("SELECT status FROM tasks WHERE id = 't_status'")[0].values[0][0];
    expect(status).toBe("next");

    const remainingCategories = getRawDb().exec(
      "SELECT COUNT(*) FROM categories WHERE lower(name) IN ('projekte', 'nächste schritte')"
    )[0].values[0][0] as number;
    expect(remainingCategories).toBe(0);

    const links = getRawDb().exec(
      "SELECT COUNT(*) FROM task_categories WHERE category_id IN ('cat_next', 'cat_project')"
    )[0].values[0][0] as number;
    expect(links).toBe(0);
    closeDb();
  });

  it("normalisiert die Privatheit von Unteraufgaben auf die Wurzel", async () => {
    await prepareLegacyV16Database();
    runMigration();

    const child = getRawDb().exec("SELECT is_private FROM tasks WHERE id = 't_child'")[0].values[0][0];
    expect(child).toBe(1);

    const defaultPrivate = getRawDb().exec("SELECT default_private FROM users")[0].values[0][0];
    expect(defaultPrivate).toBe(1);
    closeDb();
  });
});

describe("Migration – createBackup", () => {
  it("does not crash when BACKUP_DIR is empty (test env)", async () => {
    await initDb();
    migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
    const path = createBackup();
    expect(path).toBe("");
    closeDb();
  });
});

describe("Migration – ensureSchemaVersion", () => {
  it("upserts schema version", async () => {
    await initDb();
    migrate(getDb(), { migrationsFolder: "./src/db/migrations" });

    getRawDb().run("UPDATE app_meta SET value = '0' WHERE key = 'schema_version'");
    let state = getDbState(getDb(), getRawDb());
    expect(state.currentVersion).toBe(0);

    ensureSchemaVersion();
    state = getDbState(getDb(), getRawDb());
    expect(state.currentVersion).toBe(SCHEMA_VERSION);
    closeDb();
  });
});

describe("Migration – restoreDb", () => {
  it("restores DB from a backup export", async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    const salt = randomBytes(16).toString("hex");
    const pw = await hashPassword("test", salt);
    db.insert(users).values({
      id: uuid(), username: "testuser", email: "test@test.com",
      passwordHash: pw, displayName: "Test", isAdmin: true, createdAt: new Date(),
    }).run();

    const raw = getRawDb();
    const backup = Buffer.from(raw.export());

    // modify DB
    raw.run("DELETE FROM users WHERE email = 'test@test.com'");
    const afterDelete = raw.exec("SELECT COUNT(*) as c FROM users")[0].values[0][0] as number;
    expect(afterDelete).toBe(0);

    // write backup to temp file
    const { writeFileSync, unlinkSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tmpFile = path.join(os.tmpdir(), `tm-restore-test-${uuid()}.db`);
    writeFileSync(tmpFile, backup);

    await restoreDb(tmpFile);

    const restored = getRawDb().exec("SELECT COUNT(*) as c FROM users")[0].values[0][0] as number;
    expect(restored).toBe(1);

    unlinkSync(tmpFile);
    closeDb();
  });
});

describe("Migration – API Routes (maintenance mode)", () => {
  let app: FastifyInstance;
  let adminToken: string;

  beforeAll(async () => {
    await initDb();
    const db = getDb();
    migrate(db, { migrationsFolder: "./src/db/migrations" });
    ensureSchemaVersion();

    const salt = randomBytes(16).toString("hex");
    const pw = await hashPassword("admin123admin", salt);
    db.insert(users).values({
      id: uuid(), username: "admin_mig", email: "admin_mig@test.com",
      passwordHash: pw, displayName: "Admin", isAdmin: true, createdAt: new Date(),
    }).run();

    app = await buildApp({ migrationMode: true });
    await app.ready();

    const login = await app.inject({
      method: "POST", url: "/api/auth/login",
      payload: { email: "admin_mig@test.com", password: "admin123admin" },
    });
    adminToken = login.json().accessToken;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
  });

  it("GET /api/migration/status requires admin auth", async () => {
    const res = await app.inject({
      method: "GET", url: "/api/migration/status",
    });
    expect(res.statusCode).toBe(401);
  });

  it("GET /api/migration/status returns status for admin", async () => {
    const res = await app.inject({
      method: "GET", url: "/api/migration/status",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveProperty("migrationRequired");
    expect(body).toHaveProperty("currentVersion");
    expect(body).toHaveProperty("targetVersion");
    expect(body).toHaveProperty("state");
  });

  it("POST /api/migration/run requires admin auth", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/migration/run",
    });
    expect(res.statusCode).toBe(401);
  });

  it("POST /api/migration/run returns success when already up to date", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/migration/run",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.message).toContain("already up to date");
  });

  it("Health endpoint shows migrationRequired in maintenance mode", async () => {
    const res = await app.inject({
      method: "GET", url: "/api/health",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.migrationRequired).toBe(true);
    expect(body.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it("Data routes are not registered in maintenance mode", async () => {
    expect(app.hasRoute({ method: "GET", url: "/api/tasks" })).toBe(false);
    expect(app.hasRoute({ method: "GET", url: "/api/categories" })).toBe(false);
    expect(app.hasRoute({ method: "GET", url: "/api/users" })).toBe(false);
    expect(app.hasRoute({ method: "GET", url: "/api/calendar" })).toBe(false);
  });
});
