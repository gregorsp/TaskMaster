# AGENTS.md

## Architecture

- **Monorepo** with two packages: `server/` (Fastify + TypeScript) and `web/` (React + Vite). No npm workspaces — each package has its own `package.json` and `node_modules`.
- The Fastify server doubles as the SPA host in production: it serves the built React app from `server/public/` (copied from `web/dist/` during Docker build) and falls back to `index.html` for client-side routing.
- DB is SQLite via `sql.js` (WASM, no native modules). Drizzle ORM for schema + queries. Migrations are in `server/src/db/migrations/`.
- Nightly server-side transcription (optional, `TRANSCRIBE_SERVER=true`) runs the same Parakeet model in a `worker_threads` worker via `onnxruntime-node`; the only native dependency. Everything else stays toolchain-free.
- Current schema version: `SCHEMA_VERSION = 30` (defined in `server/src/db/version.ts`). There are 33 migration files (`0000` through `0032`). Migrations from `0017` on are hand-written (no drizzle snapshot) — add the journal entry by hand and keep `when` increasing. (`0020` briefly added goals/time blocks, removed by `0021` with `users.pomodoro_settings`; `0023` `users.token_version`; `0024` `user_ai_keys`/`ai_jobs`/`ai_daily_usage` + legacy key migration; `0025` `vault_migration_*`; `0026` Vault audio columns on `recordings`, `vault_audio_blobs`, run counters; `0027` `user_audio_settings` + `transcript_revisions`; `0028` `agent_proposals` + `agent_proposal_actions`; `0029` `user_ai_model_settings` + `user_entity_ai_settings`; `0030` Mitschnitt-Felder an `notes`, `speaker` an `transcript_segments`, `note_transcript_versions`, `user_knowledge_settings`, `knowledge_jobs`; `0031` `user_knowledge_settings.auto_maintain_wiki` + `knowledge_task_suggestions`; `0032` entfernt `recordings.privacy` und `user_entity_ai_settings.include_local_only` — der `local_only`-Privacy-Modus ist vollständig entfernt.)

### Server startup flow

`server/src/index.ts`: 1. `initDb()` loads/creates the sql.js DB. 2. `getDbState()` reads `app_meta.schema_version` (fallback `__drizzle_migrations`): `FRESH` → migrate + seed admin; `UP_TO_DATE` → normal; `MIGRATION_NEEDED` → auto-migrate (`AUTO_MIGRATE=true`) or maintenance mode; `AHEAD_OF_APP` → exit 1. 3. Maintenance registers only `/api/migration`; UI shows `MigrationPage`. 4. `startAutoSave()` flushes the in-memory DB to disk. 5. `SIGINT`/`SIGTERM` stops auto-save, saves, closes.

In normal mode `index.ts` starts the AI queue (`startAiQueue`), remote audio queue (`startAudioQueue`; recovers interrupted jobs), entity analysis scheduler (`startEntityAnalysisScheduler`, 10 s), knowledge scheduler (`startKnowledgeScheduler`, ~2 s; Destillate/KI-Wiki-/To-do-Vorschlags-Jobs plus 20-s-Automatikabgleich), Vault auto-migration scheduler (`startVaultAutoMigrationScheduler`, marks interrupted runs failed) and transcription scheduler; all are stopped on shutdown/restart.

### App assembly (`server/src/app.ts`)

- Plugins: `fastifyCookie`, `fastifyCors` (`localhost:5173` dev, `true` prod), `fastifyJwt`, `fastifyMultipart` (20 MB).
- Custom JSON parser handles empty bodies; global error handler maps Zod/Fastify/custom (`statusCode`/`code`) errors to `{ error: { code, message } }`.
- Inline: `GET /api/health` (status, version, schemaVersion, migrationRequired), `GET /api/avatars/:filename` (traversal-protected, cached).
- Module plugins under `/api/*`; maintenance mode only `/api/migration`; `/api/vault` and `/api/vault/entities` are normal-mode only and owner-only (no admin/`scope=all` variant).
- With `public/`: `fastifyStatic` + SPA fallback via `setNotFoundHandler`. `wildcard: false` reads the file list at startup — **restart the server after every web build**. Missing `/assets/*` and unknown `/api/*` return 404 (never `index.html`).

## Development commands

```bash
# Backend (port 8080)
cd server
npm install
npm run db:migrate    # apply all migrations
npm run db:seed       # seed admin user (admin@taskmaster.local / admin123)
npm run dev           # tsx watch — hot reload

# Frontend (port 5173, proxies /api → 8080)
cd web
npm install
npm run dev           # Vite dev server

# Run all server tests (Vitest, in-memory DB)
cd server && npm test

# Watch mode
cd server && npm run test:watch

# Database schema changes
cd server && npm run db:generate   # creates migration from schema.ts changes
```

## Quality checks before PR

```bash
cd server && npm run build && npm test
cd web && npm run build    # tsc -b + vite build (includes PWA generation)
```

No linter or formatter configured — only `tsc` typecheck and `vitest` tests.

## Server module structure

All business logic lives under `server/src/modules/`, organized by domain:

| Module | Directory | Route prefix | Key files |
|---|---|---|---|
| Auth | `modules/auth/` | `/api/auth` | `auth.routes.ts`, `auth.service.ts`, `auth.schema.ts`, `profile.service.ts` |
| Tasks | `modules/tasks/` | `/api/tasks` | `tasks.routes.ts`, `tasks.service.ts`, `tasks.schema.ts`, `completion.service.ts` |
| Categories | `modules/categories/` | `/api/categories` | `categories.routes.ts`, `categories.service.ts`, `colors.ts` |
| Contexts | `modules/contexts/` | `/api/contexts` | `contexts.routes.ts`, `contexts.service.ts` (CRUD + `seedDefaultContexts`, `DEFAULT_CONTEXTS`) |
| Mind maps | `modules/mindmaps/` | `/api/mindmaps` | `mindmaps.routes.ts`, `mindmaps.service.ts` (brainstorming boards, nodes/edges stored as opaque JSON) |
| Users | `modules/users/` | `/api/users` | `users.routes.ts`, `users.service.ts` (`deleteUser` purge) |
| Calendar | `modules/calendar/` | `/api/calendar` | `calendar.routes.ts`, `recurrence.service.ts` |
| Planning | `modules/planning/` | `/api/planning` | `planning.routes.ts`, `planning.service.ts` |
| Daily | `modules/daily/` | `/api/daily` | `daily.routes.ts`, `daily.service.ts` |
| Notes | `modules/notes/` | `/api/notes` | `notes.routes.ts`, `notes.service.ts`, `notes.schema.ts` |
| Recordings | `modules/recordings/` | `/api/recordings` | `recordings.routes.ts`, `recordings.service.ts`, `recordings.audio.routes.ts`, `audio.storage.ts`, `playback.token.ts` |
| Transcription | `modules/transcription/` | `/api/transcription` | `transcription.routes.ts`, `overview.service.ts` (overview page: queue, live progress, ETA), `server/` (nightly run: `scheduler.ts`, `runner.ts`, `engine.ts`, `parakeet.ts`, `decode.ts`, `modelStore.ts`, `segments.ts`, `schedule.ts`, `runlog.ts`, `transcribe.worker.ts`), `audioSettings.service.ts`, `audioPreprocess.ts`, `audioAdapters.ts`, `audioQueue.ts`, `audioFailure.ts` |
| Agent | `modules/agent/` | `/api/agent` | `agent.routes.ts`, `agent.chat.ts` (Tool-Loop), `agent.tools.ts` (5 Werkzeuge), `agent.proposals.ts` (Vorschlag/Bestätigung/Transaktion), `agent.read.ts` (Lesewerkzeuge), `agent.schema.ts`, `agent.time.ts`, `agent.errors.ts` |
| Wiki | `modules/wiki/` | `/api/vault/wiki` | `wiki.compiler.ts` (deterministischer Compiler ohne KI-Aufrufe: explizite Marker + gespeicherte Entitäts-Registry, Konflikt-/Prüfkartenlogik, Status/Seiten/Detail; Routen in `vault.routes.ts`) |
| Entitäten | `modules/entities/` | `/api/vault/entities` | `entity.types.ts`, `entity.registry.ts` (Vault-Registry, Lock, atomar), `entity.evidence.ts` (deterministische Belegzitate + Backfill), `entity.settings.ts`, `entity.extract.ts` (Prompt/Validierung), `entity.analysis.ts` (Scheduler/Queue/Pausen), `entity.service.ts` (Snapshot/Entscheidungen), `entity.routes.ts` |
| Wissen | `modules/knowledge/` | `/api/knowledge` | `knowledge.types.ts`, `knowledge.store.ts` (Vault-JSON, Lock, atomar), `knowledge.transcripts.ts` (kanonische Transkriptversionen), `knowledge.sources.ts` (Quellen-Enumeration), `knowledge.ai.ts` (Prompts/Validierung/Chunking/Wiki-Merge/Overlay), `knowledge.jobs.ts` (Scheduler + Auto-Auswertung/Bestandsabgleich), `knowledge.suggestions.ts` (To-do-Abgleich, Vorschläge, Übernehmen/Ablehnen), `knowledge.service.ts` (Mitschnitt/Dossier/Wiki/Korrekturen/Graph), `knowledge.cleanup.ts`, `knowledge.routes.ts` |
| Reflexion | `modules/reflection/` | `/api/vault/reflections` | `reflection.presets.ts` (8 Built-ins, Vault-JSON-Overrides/Customs, Default), `reflection.service.ts` (FTS5-Quellen, Chat-/Analyse-Prompt, Zitatprüfung, Write-once, Provenienz; Routen in `vault.routes.ts`) |
| Aktivität | `modules/activity/` | `/api/activity` | `activity.service.ts` (In-Memory-Registry `withUserActivity`, abgeleitete Zustände aus `knowledge_jobs`/`transcription_jobs`/Entitäts-Registry), `activity.routes.ts` (user-weiter Cross-Device-Busy-Status; Routen normal-mode-only) |
| Stats | `modules/stats/` | `/api/stats` | `stats.routes.ts`, `range.ts` (shared range/timezone/day-grid + comparison period), `tasks.service.ts`, `meditation.service.ts`, `audio.service.ts` (per-day aggregates + realtime factor; also backs the ETA fallback) |
| KI | `modules/ai/` | — (intern) | `types.ts`, `keyStore.ts` (per-user encrypted keys), `models.ts` (dynamische Modelllisten, globale Modellwahl/Tool-Modell), `policy.ts` (GWDG-Empfehlungen/harte Grenzen/Zweck-Routing), `gateway.ts` (GWDG/Gemini/DeepSeek HTTP + Kataloge + error/429 parsing), `tokenBucket.ts`, `queue.ts` (persistent `ai_jobs` queue), `service.ts` (`completeForUser`) |
| Vault | `modules/vault/` | `/api/vault` | `vault.types.ts`, `vault.paths.ts` (namespace + path validation), `vault.markdown.ts` (YAML frontmatter), `vault.store.ts` (write-once raw + SHA-256 manifest), `vault.git.ts` (isomorphic-git + scaffold), `vault.index.ts` (`node:sqlite`, FTS5, optional sqlite-vec), `vault.service.ts` (entries/search/status), `vault.migration.ts` (migration center, cleanup), `vault.legacy.ts` (hide migrated legacy rows), `vault.routes.ts` |
| Journal | `modules/journal/` | `/api/journal` | `journal.routes.ts`, `journal.service.ts` |
| Meditation | `modules/meditation/` | `/api/meditation` | `meditation.routes.ts`, `meditation.service.ts` |
| Migration | `modules/migration/` | `/api/migration` | `migration.routes.ts` |

Each module follows a consistent pattern:
- **`*.routes.ts`** — Fastify plugin exporting an async function that registers routes on the app instance. Routes use `authGuard` as a `preHandler` hook (applied once per plugin via `app.addHook("preHandler", authGuard)`).
- **`*.service.ts`** — Pure functions that operate on the Drizzle DB instance from `getDb()`. No HTTP concerns.
- **`*.schema.ts`** (optional) — Zod schemas for request body/query validation.

### Middleware (`server/src/middleware/`)

| File | Purpose |
|---|---|
| `auth.hooks.ts` | Exports `authGuard` (verifies JWT from `Authorization: Bearer`, rejects refresh tokens as access tokens, reloads user existence and current `isAdmin` from the DB and populates `request.user`) and `adminGuard` (checks `request.user.isAdmin`). |
| `visibility.ts` | Exports `visibilityFilter(userId)` (SQL WHERE clause: public, creator, or assignee — no admin bypass), `isVisibleToUserSync(taskId, userId)` (fail-closed) and the async `isVisibleToUser` wrapper. Used by every task-reading module. |
| `error.handler.ts` | Fastify `setErrorHandler` that normalizes all errors to `{ error: { code, message } }`. Handles Zod validation errors (400), Fastify validation errors (400), and custom errors with `statusCode`/`code`. |

## Route registration and auth flow

- All routes live in their module's `*.routes.ts` file and are registered in `app.ts` with a prefix (e.g., `app.register(tasksRoutes, { prefix: "/api/tasks" })`).
- Each route plugin calls `app.addHook("preHandler", authGuard)` which runs before every route in that plugin. This means **every route** under `/api/tasks`, `/api/categories`, etc. requires authentication.
- The only public endpoints are `/api/auth/register`, `/api/auth/login`, `/api/auth/refresh`, `/api/health`, and `/api/avatars/:filename`.
- Auth flow: `POST /api/auth/login` returns `{ accessToken, user }` in the body and sets a `refreshToken` HttpOnly cookie (path-scoped to `/api/auth/refresh`). The web app's Axios client (`web/src/api/client.ts`) attaches the access token as a Bearer header and has a 401 interceptor that calls `/api/auth/refresh` to get a new access token transparently.
- Refresh cookie settings: `httpOnly: true`, `sameSite: "lax"`, `secure: isProd`, `path: "/api/auth/refresh"`, `maxAge: 7 days`.

## Database schema and migrations

### Schema overview (`server/src/db/schema.ts`)

38 Drizzle tables:

| Table | Purpose |
|---|---|
| `users` | User accounts: id, username, email, passwordHash, displayName, isAdmin, profilePicture, capacity, **pomodoroSettings** (JSON: work/short/long minutes, long break every N, sound — see `lib/pomodoro.ts`), confirmHabitCompletion, transcriptionLanguage, **defaultPrivate** (new tasks private by default, default true), **aiProvider** (default provider `gwdg`/`gemini`/`deepseek`), **aiKeyEncrypted** (legacy, emptied by migration 0024), **tokenVersion** (bumped on password change/logout), createdAt |
| `tasks` | Tasks with 28 columns including: title, description, dueAt, baseDate, lastCompletedAt, isCompleted, completedAt, isImportant, isUrgent, pomodoros, **pomodoroMinutes** (per-task focus length, NULL = user default), urgencyMode, urgencyValue, isPrivate, isHabit, **status** (`next`/`waiting`/`someday`; reference material is no status — the clarify wizard turns it into a note), **duration** (`under_2_min`/`15_min`) and **energy** (`low`/`high`) — kept for existing data, no longer in the UI. Value lists live only in `tasks.schema.ts` (`TASK_STATUSES`/`TASK_DURATIONS`/`TASK_ENERGIES`), German status labels only in `web/src/components/tasks/gtd.ts`, recurrenceType, recurrenceRule, parentId, plannedDate |
| `task_assignees` | Join table: taskId ↔ userId (composite PK) |
| `task_categories` | Join table: taskId ↔ categoryId (composite PK) |
| `categories` | Per-user task categories: id, name, color, createdById, createdAt |
| `contexts` | Per-user GTD contexts (Telefon, Computer, Online …): id, name, color, createdById, createdAt |
| `task_contexts` | Join table: taskId ↔ contextId (composite PK) |
| `task_events` | Audit log: id, taskId, userId, type (completed/reopened/comment), content, occurrenceDate, createdAt |
| `task_links` | Bidirectional task relationships: taskIdA ↔ taskIdB (composite PK) |
| `task_occurrences` | Individual recurrence instances: id, taskId, occurrenceDate, plannedDate, isCompleted, completedAt, completedById, note, createdAt |
| `notes` | Private notes: id, userId, kind (`text`/`audio`), title, body, **isMitschnitt** (nur Audio), **occasion**, **participantsJson**, createdAt, updatedAt |
| `recordings` | Audio of any owner: ownerType (`note`/`journal_entry`/`journal_answer`/`meditation_session`), ownerId, ordinal, filename, mimeType, byteSize, chunkCount, durationMs, language, status; **rawPath** (Vault-Original), **sha256**, **backend** (`parakeet` default / `saia` / `local`), backendModel, providerRequestId, transcriptRawPath (unveränderliches Rohtranskript im Vault). `privacy`/`local_only` wurde in Migration 0032 entfernt. |
| `vault_audio_blobs` | Per-user Dedupe-Registry: `(userId, sha256)` → `rawPath`, `byteSize`, `mimeType`, `refCount`; Refcount 0 entfernt Rohdatei + Manifest-Eintrag (GC) |
| `user_audio_settings` | Per-user Audio-Backend (`saia`/`local`/`parakeet`), lokaler Endpoint/Modell, Diarisierung, Parakeet-Aktivierung, Vokabular-Prompt; cascades with user |
| `transcript_revisions` | Append-only Verweise auf unveränderliche Rohtranskripte im Vault (recordingId, revision, rawPath, backend, model, providerRequestId); cascades with recording |
| `agent_proposals` | Task-Agent-Änderungsvorschläge: `userId` (Cascade), `status` (`pending`/`confirmed`/`rejected`/`expired`/`conflict`), `title`, `provider`, `model`, `baseFingerprint`, `digest`, `actionCount`, `expiresAt`, `createdAt`, `resolvedAt`, `confirmKey`, `selectionSignature`, `resultJson`, `error` |
| `agent_proposal_actions` | Einzelne Aktionen eines Vorschlags (`position`, `type` create/update/schedule/complete, `taskId` ohne FK, `inputJson`, `beforeJson`, `afterJson`, `beforeFingerprint`, `summary`, `effectsJson`); cascades with proposal |
| `transcription_jobs` | One job per recording: status, progressMs, epoch (revision, bumped on takeover → stale writers get 409), claimedBy, leaseUntil, attempts, error, startedAt/finishedAt (measured processing time, migration 0018), engine (`server`/`device`) |
| `transcript_segments` | Sentence segments: recordingId, idx, startMs, endMs, text (editable, timestamps stay), **speaker** (best effort, manuell korrigierbar) |
| `note_transcript_versions` | Kanonische Transkriptfassungen je Audio-Notiz: noteId, userId, version, text, segmentsJson, sha256, origin (`transcription`/`edit`), createdAt; eindeutig je Note+Version |
| `user_knowledge_settings` | Schalter der Wissens-KI je Nutzer: `auto_evaluate_mitschnitte` (0/1; seit Phase 10 allgemeiner Verarbeitungs-Schalter für alle Quellen inkl. To-do-Vorschläge, Wert bleibt erhalten), `auto_maintain_wiki` (0/1; Wiki-Automatik), updatedAt; cascades with user |
| `knowledge_jobs` | Persistente Warteschlange für Destillate/KI-Wiki/To-do-Vorschläge: userId, kind (`distillate`/`wiki`/`task_suggestions`), targetKey, status (`pending`/`running`/`done`/`failed`), error, attempts, Zeitstempel; cascades with user |
| `knowledge_task_suggestions` | Persistente To-do-Vorschläge: sourceKey/-Type/-Kind/-Title/-Date, inputSha256 (Quellhash+Action-Items), unitId/Text/Quote/AnchorJson, action (`create_task`/`update_task`/`comment_task`/`no_action`), status (`pending`/`accepted`/`rejected`/`conflict`/`info`), infoReason (`already_done`/`already_exists`/`no_action`), targetTaskId/-Title/-Fingerprint, payloadJson, rationale, resultJson, error, createdAt/resolvedAt; cascades with user |
| `journal_questions` | User-defined questions: text, position, archivedAt |
| `journal_entries` | Free-text entry per day: entryDate (`YYYY-MM-DD`), text |
| `journal_answers` | Exactly one answer per question and day: questionId, answerDate, text |
| `meditation_sessions` | Sessions: startedAt, endedAt, plannedDurationSec, actualDurationSec, note, concentration (1–5) |
| `meditation_comments` | Comments on a session: sessionId, userId, text, createdAt |
| `mindmap_boards` | Brainstorming boards: userId, title, nodes (JSON `{ nodes, extraEdges }`) |
| `app_meta` | Key-value store for app metadata (currently only `schema_version`) |
| `user_ai_keys` | Encrypted API keys per user + provider (`gwdg`/`gemini`/`deepseek`), composite PK, cascades with user |
| `ai_jobs` | Persistent KI queue: encrypted prompt/result, provider, purpose, status, attempts, retry timing, errors |
| `ai_daily_usage` | Local daily provider request budget per user/provider/day |
| `user_ai_model_settings` | Globale Textmodell-Wahl + Tool-Modell je Nutzer/Anbieter (`user_id`+`provider` PK, `model`/`tool_model` nullable, `updated_at`); cascades with user |
| `user_entity_ai_settings` | Opt-in Entitäts-KI je Nutzer (`enabled` 0, `analysis_provider` `gwdg`, `auto_threshold` 80, `question_threshold` 40, `external_providers_json` `"[]"`, `updated_at`); cascades with user. `include_local_only` wurde in Migration 0032 entfernt. |
| `vault_migration_settings` | Per-user migration mode (`manual` default / `auto`), cascades with user |
| `vault_migration_items` | Legacy source (`domain` + `source_id`) → raw path/SHA-256, status `done`/`error`, `legacy_cleaned_at`; composite PK; cascades with user |
| `vault_migration_runs` | One migration run: status (`running`/`done`/`aborted`/`failed`), total/processed/migrated/skipped/failed, error, timestamps |

### Migration workflow

When changing `server/src/db/schema.ts`:
1. `cd server && npm run db:generate` → creates a new `.sql` file in `src/db/migrations/` (auto-named like `0012_some_slug.sql`).
2. **Bump `SCHEMA_VERSION`** in `server/src/db/version.ts` (e.g., from `9` to `10`).
3. If the migration inserts data (e.g., a new default category), add `INSERT`/`UPDATE` statements by hand to the generated `.sql` file.
4. Write a migration test in `server/test/migration.test.ts`. The existing pattern: create a mock DB with the schema at version N-1, load the app schema, verify the migration upgrades it correctly.
5. **Never modify or delete an already-released migration file.** The Docker image ships the full migration history. Modifying an old migration would break existing databases that have already applied it.

### Migration runtime (`server/src/db/migrations.ts`)

- `runMigration()` reads all `.sql` files from the migrations directory in order and applies them to the current DB.
- `createBackup()` serializes the current sql.js DB to a `.sqlite` file in the backup directory before migration, with pruning of old backups (keeps at most `BACKUP_KEEP` files).
- `restoreDb(path)` restores the DB from a backup file if migration fails.

## Key design patterns and quirks

### sql.js (WASM) database

- **`sql.js` not `better-sqlite3`** — the WASM SQLite driver means no native compilation, critical for ARM64/Raspberry Pi, but changes how the DB connection is initialized (via `initSqlJs` async).
- The DB is held **in memory** as a sql.js object. The `DB_PATH` file is loaded into memory at startup and periodically flushed back to disk via `startAutoSave()`. This means:
  - All DB operations are synchronous and fast (in-memory).
  - The `getDb()` function returns a shared singleton Drizzle DB instance. Never create a new DB connection; always use `getDb()`.
  - In tests, `DB_PATH` is overridden to `:memory:` to avoid file I/O.

### Nightly server transcription (fallback)

- Off by default (`TRANSCRIBE_SERVER=true`); `startTranscriptionScheduler()` runs after `listen`, stopped on shutdown. Stale jobs are swept hourly even when off (fixes "running forever" after a crashed tab). Eligibility: `pending`, `failed` (retried forever), `claimed`/`running` with `updatedAt` > 10 min old; a live heartbeat is never taken. Takeover bumps `transcription_jobs.epoch`; stale writes get `409 JOB_REVOKED` (client discards result). Inference runs in `worker_threads` (never touches DB; main thread writes; per-job timeout terminates). Budget: 4 h/run, hard stop 08:00 local, 2 h/recording (admin runs exempt from 08:00). Model downloaded to `MODEL_DIR` (sha256 manifest), loaded per run. Opus only (WebM/Ogg); AAC/M4A unsupported. Tests stub the engine, so CI never downloads the 670 MB model.

### Private tasks visibility

- Private tasks (`isPrivate = true`) are **server-filtered**. `visibility.ts` adds a WHERE clause to all task queries: the user must be the creator, an assignee, or the task must be public. **There is deliberately no admin bypass** — admins see private tasks only if they created them or are assigned.
- Habits (`isHabit = true`) are always private and invisible to everyone else, **including admins**. All cross-user `scope=all` statistics are disabled (Phase 1); habits are only evaluated in the caller's own `scope=mine`.
- New tasks default to private per user (`users.default_private`); the client may override with an explicit `isPrivate`. Subtasks inherit the parent’s privacy — changing a parent’s privacy cascades to all descendants.
- Only the **creator** may change `isPrivate`, `assigneeIds` or delete a task. Assignees may edit content, categories, contexts and status.
- Relationship endpoints (`/links`, `/subtasks`, `/siblings`) filter by visibility, `parentId` is validated (existence + visibility + cycle), occurrence deletion is scoped to the task, and planning-draft confirmations only move visible tasks.
- **Never replicate this logic on the frontend** — it's authoritative on the server. The frontend just receives already-filtered data.

### JWT refresh is cookie-based

- The refresh token is an **HttpOnly cookie** (not in `localStorage`), making it inaccessible to JavaScript and resistant to XSS.
- The web app uses an Axios interceptor (`web/src/api/client.ts`) to auto-refresh on 401 responses.
- The interceptor queues concurrent requests during a refresh to avoid multiple simultaneous refresh calls.
- `authGuard` prüft Nutzer und aktuelle Admin-Rolle bei jedem Request gegen die DB; Demotion und Löschung greifen sofort. Refresh-Tokens werden als Bearer-Token abgelehnt.
- Access- und Refresh-Tokens tragen `users.token_version`; Passwortwechsel und Logout erhöhen die Revision, sodass alte Tokens sofort ungültig werden. Der Refresh-Endpunkt prüft die Revision und löscht das Cookie bei Widerruf.
- Login ist pro E-Mail (5 Fehlversuche) und IP (30 Fehlversuche) in einem 15-Minuten-Fenster begrenzt (`lib/loginThrottle.ts`); bei Sperre gibt es `429` mit `Retry-After`.

### Admin-Ausschluss (Phase 1)

- Admins können fremde Konten **nicht per Passwortreset übernehmen**: `PUT /api/users/:id` lehnt `password` ab (strict schema). Das eigene Passwort ändert man über `/api/auth/me/password`; Admin-Änderungen an Stammdaten, Rolle und Kapazität bleiben erlaubt.
- `scope=all` ist für Aufgaben-, Meditations- und Audio-Statistik sowie für `GET /api/transcription/overview` und `POST /api/transcription/requeue` für **alle** Aufrufer `403`. Admins sehen dort nur eigene Daten.
- `POST /api/transcription/jobs/:id/retry` ist für alle eigentümergebunden; fremde IDs liefern `404`. Die alten Admin-Bypässe (`resetJobById`, globales Requeue) wurden entfernt.
- `GET /api/transcription/server` bleibt Admin-Betriebsstatus, liefert aber nur aggregierte Zähler, Zeitplan, Modellstatus und Lauf-Historie – **keine** Job-/Aufnahme-IDs, Fehlertexte oder fremden Aufnahmen.
- Die eigene Audio-Übersicht redigiert fremde laufende Aufnahmen (`run.current = null`), auch wenn deren Wartezeit in die ETA einfließt.
- Abspiel-URLs signieren mit `config.playbackTokenSecret` (eigenes `PLAYBACK_TOKEN_SECRET` oder domänengetrennte Ableitung aus `JWT_SECRET`), nicht mit dem JWT-Secret.
- API-Antworten tragen standardmäßig `Cache-Control: no-store`; Avatare setzen ihr öffentliches Cache-Control explizit. Audio-Streams sind `no-store`.
- Das Löschen eines Tagebucheintrags entfernt jetzt auch Aufnahmen, Jobs, Segmente und Dateien. Fehler beim Datei-Löschen werden nicht mehr verschluckt.
- **Schutzgrenze:** Host-Root, Docker-Volume, DB-Kopien und Backups sind weiterhin im Klartext und außerhalb des App-Schutzmodells. Details: `docs/adr/0004-sicherheitsgrenze-und-admin-ausschluss.md`.

### KI-Provider und Queue (Phase 2)

- `modules/ai/` kapselt alle KI-Aufrufe. `completeForUser(userId, request)` löst den Standardanbieter des Nutzers (oder einen expliziten Override) auf, prüft den per-Nutzer-Key und schiebt den Auftrag durch die persistente Queue.
- **Keys:** `user_ai_keys` speichert je Nutzer/Anbieter (`gwdg`/`gemini`/`deepseek`) einen AES-256-GCM-Key; API-Antworten nur `aiKeys`-Booleans + `hasAiKey`. `users.ai_provider` ist Standardanbieter; keine Server-Fallback-Keys. Endpunkte `PUT /api/auth/me/ai-key`, `DELETE /api/auth/me/ai-key?provider=…`, `PUT /api/auth/me/ai-provider`.
- **GWDG/Modellwahl:** Kataloge mit Nutzer-Key, 5-min-Cache (`refresh=1`); die frühere Allowlist ist nur noch Empfehlung. Gesperrt: extern markierte, `bridge/`/Service-IDs, nicht bereite, doppelte IDs; Nicht-Chat ausgeblendet. Empfehlungen/Warnungen/Tool-Modelle: Phase 8. Kein Arcana/`saia-rag`.
- **Gemini/DeepSeek:** eigene Adapter; Tools für Gemini als `functionDeclarations`/`functionCall`. Freie Anbieterwahl auch für Vault/Reflexion (UI-Warnung), kein automatischer Provider-Fallback.
- **Queue:** `ai_jobs` persistiert Auftrag (verschlüsselt), Status, Versuche, nächste Ausführung, Fehler; ein Worker, sequenziell; `startAiQueue`/`stopAiQueue` in `index.ts`. Prompt wird nach Abschluss gelöscht, Ergebnisse/abgeschlossene Jobs nach 24 h bereinigt; hängende `running`-Jobs werden beim Start `pending`.
- **Kosten/Drosselung:** Token-Bucket (`AI_MAX_REQUESTS_PER_SECOND`, Default 1, Kapazität 1) für alle Provider-HTTP-Aufrufe inkl. Katalog; Tagesbudget pro Nutzer+Anbieter (`AI_DAILY_REQUEST_LIMIT`, 800) in `ai_daily_usage`. 429 respektiert `Retry-After`/`x-should-retry`/`x-ratelimit-scope`; 5xx/Netzwerk bis `AI_MAX_ATTEMPTS`, 4xx nicht (GWDG-404 invalidiert den Katalog). Fehlermeldungen sicher/knapp; `AI_*` nie als Stacktrace.
- **Bestehende Endpunkte:** `/api/tasks/ai-describe`/`ai-mindmap` nutzen `modules/ai`; `AiFailure` (`statusCode`/`code`/`retryAfterSec`) wird vom Error-Handler bei 429 übernommen.
- **Maintenance-Modus:** Auth funktioniert auf alten Schemata (vor 0023/0024); `userToResponse` nutzt Legacy-Flags ohne `user_ai_keys`, `authGuard` überspringt Token-Version ohne `token_version`. ADR 0005.

### Privater Vault und Audio (Phase 3/4)

- **Namespace/Isolation:** `<VAULT_DIR>/users/<userId>/` mit `raw/{notes,journal,journal/answers,meditation,audio,reflections,documents,transcripts}/`, `wiki/{index.md,purpose.md,log.md,people,places,organizations,events,themes,patterns,timeline}/` (+ Phase-8 `.entity-registry.json`), `reviews/pending-cards.md`, `index/vault-index.sqlite`, `.manifest.jsonl`, `.git/`. Strikte Pfadvalidierung (`vault.paths.ts`; keine `..`/absoluten Pfade/Backslashes; IDs `^[A-Za-z0-9_-]{1,64}$`). Alle `/api/vault`-Routen **owner-only** (Nutzer-ID nur aus `request.user`; keine Admin-/`scope=all`-Sicht).
- **Raw write-once:** `writeRaw` atomar exklusiv (Temp+Hardlink, Fallback `COPYFILE_EXCL`); identischer SHA-256 idempotent, abweichend `409 VAULT_RAW_CONFLICT`. `.manifest.jsonl` (`path/sha256/bytes/kind/sourceId/source/createdAt/recordedAt`); `verifyVaultIntegrity`. Kein Update/Delete auf Raw; neue Inhalte nur als neue ID/Datei.
- **Markdown/Git:** `vault.markdown.ts` (`yaml`): `kind`, `title`, `source`, `source_id`, `date`, `created_at`/`updated_at`; Legacy-Mapping `raw/{notes,journal,journal/answers,meditation,transcripts}/YYYY/`. `isomorphic-git` lokal ohne Remote; `.gitignore` schließt `raw/`, `index/`, `.manifest.jsonl`, `*.sqlite*` aus; `withVaultGitLock`, Statusmatrix-Commit, No-op ohne Änderungen, Nachholen bei Fehlern.
- **Index:** `node:sqlite` → `index/vault-index.sqlite` (nicht in Haupt-DB/Backups; sensible Kopie). FTS5 `unicode61 remove_diacritics 2` + `docs`/`index_meta`; optional `sqlite-vec` (`chunk_meta`/`vec0`, **ungenutzt**, keine Embeddings). Suche = gequotete Prefix-Terme (AND); nie initialisierter Vault → `[]` ohne Gerüst. `rebuildVaultIndex` scannt `raw/`, `wiki/`, `reviews/` deterministisch; Vektoren werden verworfen.
- **Entry-/Migrations-API:** `GET /api/vault/status`, `/entries`, `POST /entries` (`note`/`journal_entry`/`meditation`), `/entries/:kind/:id`, `/search`, `POST /index/rebuild`, `/verify`, `/git/log`. Migrationszentrum (`vault.migration.ts`; Tabellen `vault_migration_settings/items/runs`): Kandidaten `note`/`journal_entry`/`journal_answer`/`meditation`; `startVaultMigration` → `executeMigrationRun` (Audio/Transkripte, dann Items idempotent, Index-Rebuild, Commit; Fehler je Item; Abbruch zwischen Items; Auto-Scheduler 60 s + Recovery). Alt-Quellen werden ausgeblendet (`vault.legacy.ts`); Cleanup löscht verifizierte Alt-Zeilen (`legacy_cleaned_at`). **Auto-Modus nur Altbestand:** Die Grenze ist der Aktivierungszeitpunkt (`vault_migration_settings.updated_at`); danach neu erstellte Notizen/Einträge werden weder vom Scheduler noch von einem laufenden Auto-Lauf erfasst und bleiben bearbeitbar. Explizite manuelle Läufe erfassen weiterhin alles. **Laufende Meditationssitzungen (`ended_at IS NULL`) werden nie migriert** (weder auto noch manuell), weil die Aufnahme erst beim Beenden hochgeladen wird. **Meditationen bleiben sichtbar:** `/api/meditation/sessions` mischt zusätzlich die Vault-Rohdateien aus `raw/meditation/` als schreibgeschützte Sessions (`archived: true`, inkl. `rawPath`; Aufnahmen aus `recordings`, Kommentare/Notiz aus dem Body); `/api/meditation/stats` und `/api/stats/meditation` zählen sie mit. Legacy-Sessions tragen `archived: false`. Schreibzugriffe auf Archiv-Sessions bleiben 404 (`findSession`/`vault.legacy.ts`); nach Cleanup bleiben Archiv und Aufnahmen lesbar. **Notizen bleiben sichtbar:** `notes.archive.ts` liest `raw/notes/`; `/api/notes` mischt Legacy- und Archivnotizen (`archived: true`, `rawPath`), Suche/Filter/limit/cursor gelten für beide, Aufnahmen/Transkripte kommen aus den verbliebenen `recordings`. `GET /api/notes/:id` liefert Archivnotizen schreibgeschützt, `PATCH`/`DELETE` bleiben 404; nach Cleanup bleiben sie samt Aufnahmen lesbar. Neue Audio-Rohdateien tragen `is_mitschnitt`/`occasion`/`participants`; ältere werden bis zum Cleanup aus der Legacy-Zeile ergänzt. `configureVaultMigrationForTests` als Seam.
- **Audio (Phase 4; `local_only` in Phase 11 entfernt):** `vault.audio.ts` (Staging → `raw/audio/YYYY/…_<recordingId>.<ext>`, write-once, SHA-256, `vault_audio_blobs`-Dedupe/Refcount, GC). Playback/Server-Parakeet lesen bevorzugt den Vault-Pfad. `audioSettings.service.ts` (`user_audio_settings`): Default `saia` mit GWDG-Key, sonst `parakeet`; Endpoint nur http/https, keine Credentials/Query/metadata-Ziele. **Kein `local_only`-Privacy-Modus mehr** (Migration 0032): keine `privacy`-Spalte, kein `AUDIO_PRIVACY_LOCKED`, keine Privacy-Sperre in Queue/Recordings; `local` ist nur noch eine Backend-Wahl. `audioPreprocess.ts`: ffmpeg 16 kHz Mono, `silencedetect`, FLAC-Trim, `mapTrimmedToOriginalMs`. `audioAdapters.ts`: SAIA `whisper-large-v3` (v2-Fallback nur bei Modellhinweis; `verbose_json`, `diarize`), lokaler OpenAI-Sidecar ohne Cloud-Fallback; gemeinsames Token-Bucket/Tagesbudget; `AudioFailure` retryable/retryAfterSec. `audioQueue.ts` (in `index.ts` gestartet): `transcription_jobs` für `saia`/`local`; Epoch/Backend nach awaits geprüft; Retry bis `AUDIO_MAX_ATTEMPTS`/Retry-After; Ergebnis `raw/transcripts/…_r<n>.md` + `transcript_revisions`; Bearbeiten schützt Segmente vor Überschreiben.
- **Audio-Client/UI:** `web/src/audio/recorder.ts` (WebM/Opus→WebM→MP4, IndexedDB-first, `truncated`; `testAudioRecording()`/`describeRecordingError()` für den ~0,6-s-Vorabtest, gibt bei fehlendem Mikrofon, verweigerter Berechtigung o. ä. vor dem Start eine deutsche Meldung; `stop()` liefert nach Browser-Stopp das gespeicherte Ergebnis), `recordingStore.ts` (1-MiB-Chunks, Resume/`expectedSeq`, Sync nur fürs Konto bei Login/Refresh/`online`), `RecordingView`, `NotesPage`-Upload, `AudioSettingsSection`. `MeditationPage`: Vorabtest beim Einschalten von „Aufnehmen“ und ggf. vor dem Start (Fehler ⇒ keine Session, kein Timer); „Starten“ prüft vor `createSession`; `finish()` stoppt zuerst den Recorder (Upload legt `recordings` an), dann `PATCH /meditation/sessions/:id` – Fehler beim Session-PATCH verhindern so nicht mehr den Aufnahmeabschluss. Archiv-Sessions erscheinen mit Chip „Vault-Archiv“, schreibgeschütztem Dialog (keine Sterne/Kommentare/Löschen), aber Audio/Transkript/Notiz. Erfolgloser Vorabtest setzt den Schalter zurück; die Meditation kann ohne Aufnahme starten.
- **Limits:** alte UI schreibt weiter in Alt-Tabellen; Entry-API REST-only; keine Embeddings; Parakeet-Gerätepfad nur bearbeitbare Segmente + Ogg/WebM; Audio-Client offline nur bei offener Sitzung, Pending unverschlüsselt in IndexedDB, Cross-Tab nicht gelockt. Details: `docs/plans/phase-3-vault-fundament.md`, `docs/plans/phase-4-audio-pipeline.md`, `docs/adr/0006-vault-fundament.md`, `docs/adr/0007-audio-pipeline.md`.

### Task-Agent (Phase 5)

- **Scope:** nur eigene/zugewiesene Aufgaben (`own_or_assigned`), kein Admin-/Vault-/Notiz-Zugriff. Lesewerkzeuge `tasks_list`, `calendar_get_slots`, `workload_summary`, `recurrences_inspect` (IANA-TZ, `dueDate` lokal, `plannedDate` `YYYY-MM-DD`, Kapazität in Pomodoros, max. 31 Tage). Aktionen nur `create_task`/`update_task`/`schedule_task`/`complete_task` ohne Löschen/`force`/`cascade`/Privacy-/Assignee-/Eltern-/Serien-/Habit-Änderungen; `.strict()`, Habits gesperrt, offene Subtasks blockieren Abschluss, 20 Aktionen/Vorschlag, eine pro Aufgabe, 20 pending/Nutzer.
- **Vorschlag/Bestätigung:** Migration 0028 (`agent_proposals`, `agent_proposal_actions`). `createAgentProposal` schreibt nichts (Snapshot, `beforeFingerprint`, `digest`). `POST /api/agent/proposals/:id/confirm` (`{digest, actionIndexes?, idempotencyKey?}`) ist der einzige Schreibweg und **kein Werkzeug**: Owner/Status/Ablauf/Digest/Auswahl/Fingerprint/Vorbedingungen erneut geprüft, dann `db.transaction` über `createTask`/`updateTaskSync`/`completeTaskSync`. Konflikt → Rollback + `409 PROPOSAL_*`; Replay `200 idempotent`; abgelaufen 410; falscher Digest 409; `reject` idempotent; TTL 30 min.
- **Dialog/UI:** `/api/agent/chat` (`message`, `history?` nur user/assistant, `timezone?`) → Systemprompt + Tool-Loop über `completeForUser` (`tool_calling`, 5 Werkzeuge, temp 0.1, maxTokens 2048, max. 6 Runden/16 Aufrufe/3 Vorschläge); Provider = Nutzereinstellung (extern nur mit UI-Warnung); Tool-Modell = `toolModel ?? Empfehlung` (Phase 8). Modell muss Änderungen per `tasks_propose_changes` anlegen; nichts ohne Bestätigung. `/agent` (`TaskAgentPage` + `ProposalCard`): Chat, Vorschläge, Diff, Bestätigen/Ablehnen. Kein MCP, keine Chat-Persistenz. Details: `docs/plans/phase-5-task-agent.md`, `docs/adr/0008-task-agent-vorschlaege.md`; Tests `task-agent.test.ts` (15), `task-agent-chat.test.ts` (10).

### Wiki und Reflexions-Chat (Phase 6)

- **Wiki-Compiler (`modules/wiki/wiki.compiler.ts`, Routen in `vault.routes.ts`):** deterministisch; ruft selbst **keine KI/Netzwerkdienste** auf. Quellen: Raw-Markdown außer `reflection`/`audio`; Seiten `wiki/{themes,people,places,organizations,events,timeline,patterns}/…` + `purpose.md`, `index.md`, `log.md`, `reviews/pending-cards.md`; Frontmatter `generated_by`, globaler `source_fingerprint` (Quellenänderung ⇒ alle Seiten `updated`), `sources`; `counts` inkl. `places`/`organizations`. Extraktion: `tags`/`#hashtag`, `people`/`[[Name]]`, optional `places`/`organizations`; Slugs (Umlaute→ae, NFD, `-`, max. 60, Hash-Fallback); kanonisches Label = häufigstes; Merge-Karte bei Labels desselben Slugs, die sich mehr als Case/Whitespace unterscheiden; Muster `count>=3 && (months>=2 || count>=5)`; `events/undatiert.md`. Zustand `wiki/.compiler-state.json` (`version:1`, fingerprint, entityFingerprint, counts, pendingCards, page-Hashes, `compiledAt`; ohne `compiledAt` verglichen). Konflikt = Datei weicht vom letzten generierten Hash ab (oder beim ersten Lauf vom Gerüst) ⇒ **nicht überschreiben**, Prüfkarte; Waisen nur unangetastet löschen; `pending-cards.md` immer neu (Ausnahme); `log.md` nur bei Änderungen (No-op byte-identisch); `withCompileLock`; danach FTS-Rebuild + Git-Commit (Fehler nachholbar). `raw/` nie beschreiben; `counts.pages` = Modellseiten, `listWikiPages` enthält log+pending. Phase 8: `entityFingerprint` (Registry + `enabled` + zulässige Quellpfade) im Zustand; Entitätsseiten kennzeichnen „KI-erkannt“/Prozent/Anbieter/Modell/Quelllink, explizite Marker bleiben unmarkiert; KI-Fragen stehen im Wiki-Untermenü **Entitäten**, nicht in `pending-cards.md`. **Phase 11 (content-first):** keine H1-/Intro-/Meta-Texte mehr im Body; allgemeine Erklärungen auf `purpose.md`; strukturierte Frontmatter für die Info-Seitenleiste (`months`, `entity_count`, `ai_entity_count`, `pattern_count`, `event_group_count`, `month_count`, `first_seen`/`last_seen`); Quellen-/Erwähnungslisten und `KI-erkannt` je Erwähnung bleiben Inhalt.
- **Wiki-API:** `GET /api/vault/wiki/status` (`compiled`, `stale`, `sourceCount`, `compiledSourceCount`, `compiledAt`, `sourceFingerprint`, `counts`, `pendingCards`), `POST /wiki/compile`, `GET /wiki/pages`, `GET /wiki/page?path=` (nur `wiki/…md`/`reviews/…md`; 400/404); owner-only.
- **Reflexion (`modules/reflection/reflection.service.ts`, Routen in `vault.routes.ts`; Phase 11 siehe unten):** getrennter Datenraum, nur eigener Vault; keine Werkzeuge/Aufgaben/Kalender/Fremdzugriffe. Retrieval rein FTS5: Raw ohne `reflection`, derived ohne `wiki_log`/`pending_cards`; Begriffe ≥3 Zeichen, Stoppwörter, max. 8; Chat: max. 5 Treffer, Auffüllen auf 6 mit jüngsten Raw-Einträgen, ohne Treffer 4 jüngste, Ausschnitt ≤500; Analyse: bis 16 Quellen/Auszug ≤900. **Keine Embeddings.** Frühere Reflexionen (auch Analysen) nie Quelle. Prompt: funktionale Grundregeln (Quellen als Daten, `[n]` nur für gelieferte Quellen, keine erfundenen Fakten, Deutsch/Phasenformat) + Methodenblock + Quellenblock; **kein Safety-Block, kein Krisenhinweis, keine Diagnose-/Medikamentenregeln** (bewusste Nutzerentscheidung, Q25/ADR 0012). Chat: `purpose:"reflection"`, temp 0.6, maxTokens 2048, reasoning low; Analyse: maxTokens 4096. Provider ohne Angabe: **GWDG, wenn GWDG-Key vorhanden**, sonst bestehender Default; expliziter Provider bleibt explizit, kein Fallback. Keine Tools. Inputs `.strict()`: Chat `message` 1–4000, `history` ≤20 user/assistant 1–8000, `sessionId` `[A-Za-z0-9_-]{8,64}`, `provider?`, `presetId?`, `analysisId?`; Analyse `message`, `provider?`, `sessionId?`, `presetId?`. Zitate: nur gültige `[n]`; ungültige und Assistant-History-Nummern entfernt. Speicherung write-once `raw/reflections/YYYY/YYYY-MM-DD_HHmmss_<id>.md` mit `kind:reflection`, `phase` (`analysis`/`chat`), `preset_id`/`preset_name`/`preset_kind`/`preset_version`/`preset_prompt_sha256`, `session_id`, `provider`, `model`, `cited_sources`, `sources[...]`, Chat ggf. `analysis_id`; Body Chat `## Frage`/`## Antwort`/`## Quellen`, Analyse `## Frage`/`## Analyse`/`## Quellen`. Speicherfehler ⇒ 200 mit `reflection:null`, `saveError`; danach FTS-Rebuild. Lesen über `/entries?kind=reflection`.
- **UI/Test:** `/wiki` (`WikiPage` + `components/wiki/*`: content-first, Info-Seitenleiste/`(i)`, Tab-Zustand, `BusyArea`/`useActivity("wiki")`, Merge-Link auf Entitätsseiten); `/reflection` (`ReflectionPage`, `components/reflection/*`, `api/wikiApi.ts`): Preset-Auswahl (Default aus Einstellungen, pro Gespräch fixiert), Analyse→Chat, lokales Diktat, Providerwahl mit GWDG-Default/externer Bestätigung, History max. 12, Quellen/Zitate, gespeicherte Analysen + Chats mit Stil-Badge. `/settings` enthält „Reflexion & Gesprächsstile“ (Standard, einsehen/bearbeiten/zurücksetzen/duplizieren/eigene). Tests `wiki-compiler.test.ts` (12), `entity-ai.test.ts` (27), `reflection-chat.test.ts` (9), `reflection-presets.test.ts` (15). Details: `docs/plans/phase-6-wiki-und-reflexion.md`, `docs/adr/0009-wiki-und-reflexion.md`, `docs/adr/0012-reflexion-presets-analyse-activity.md`.

### Kontolöschung, Backup und Betrieb (Phase 7)

- **Kontolöschung (`users.service.ts#deleteUser`):** löscht alle nutzerbezogenen Daten in einer `db.transaction` (Kind→Eltern): eigene Aufgaben samt Abhängigkeiten; fremde Aufgaben bleiben – Assignees/Events weg, `completedById` → NULL, fremde Unteraufgaben gelöster Projekte `parentId = NULL`, Kategorien/Kontexte gelöst; Notizen, Aufnahmen (Jobs/Segmente/Revisionen), Journal, Meditation, Mindmaps, KI-/Vault-Metadaten/Vorschläge, `user_ai_model_settings`, `user_entity_ai_settings`. Danach Dateien: Profilbild, Vault-Verzeichnis (inkl. Entitäts-Registry), Audio-Staging. Letzter Admin `403 LAST_ADMIN`, Admin-only, unbekannte ID 404. Tests: `account-deletion.test.ts` (2).
- **Backup/Restore/Purge:** Runbook `docs/operations/backup-restore-purge.md` (Datenorte, konsistentes Volume-Backup, Restore-Checkliste, Löschgrenzen, Aufbewahrung). DB (sql.js, Auto-Save 5 s) + Vault + Audio + Avatare nur gemeinsam sichern; Index ist rebuildbar; Migrationsbackups enthalten nur die DB; Backups sind Klartext und außerhalb des App-Schutzmodells. Restore-Smoke (Temp-Umgebung): Backup → Datenverzeichnis entfernt → Restore → Login, Altdaten, Vault-Notiz, Wiki-Status/Seiten und `/api/vault/verify` ok. `prodbackup/` ist gitignoriert.
- **Deployment/CI:** `docker-compose.yml` reicht alle dokumentierten Variablen durch; `.env.example` um `HOST`/`NODE_ENV` und Runbook-Hinweis ergänzt. `.github/workflows/ci.yml` baut Multi-Arch (amd64+arm64, ohne Push) und führt mit dem amd64-Image `scripts/docker-smoke.mjs` aus (Health/Schema 30, SPA-Routen inkl. `/task-suggestions`, 401-Schutz, Wiki-Kompilierung + No-op, Pfadfehler, Reflexion ohne Key, Entitäten-/Modelllisten-Smoke; 30 Prüfungen). Lokal kein Docker-Daemon (Docker Desktop defekt), daher Container-Smoke nur in CI; das Smoke-Skript lief lokal gegen `dist` grün.
- **Performance (250 Notizen, 21 Themen, 7 Personen, 24 Monate):** Kalt-Kompilierung 1,66 s (89 Seiten), No-op 0,37 s, `getWikiStatus` ~0,22 s, FTS-Rebuild 0,40 s, Suche 5,5 ms, Retrieval 0,31 s; Heap 33→43 MB, RSS 162→242 MB.
- **MCP:** bewusst nicht in v1 (Phase 0: optional erst mit Scoped-Token-/Revocation-Konzept); Task-Agent/Reflexion bleiben Web-only.

### KI-Entitätserkennung und Modellwahl (Phase 8)

- **Modellwahl:** `user_ai_model_settings` (globales Textmodell + Tool-Modell je Anbieter, `NULL` = Empfehlung/altes Routing). `models.ts`: `tool_calling` → `toolModel ?? Empfehlung`; `entity_extraction` → `model ?? Empfehlung`; `task_ai`/`synthesis`/`reflection` → `model`, sonst altes Zweck-Routing; `audio_test` unverändert. `GET/PUT /api/auth/me/ai-models` (ohne Key 200 `hasKey:false, models:[]`; `userToResponse.aiModels`); Kataloge GWDG `/v1/models`, Gemini `/v1beta/models` (paginiert), DeepSeek `/models`; 5-min-Cache, keine Ersatzliste. Gewähltes Modell wird im Queue-Job gesnapshottet, **nie still ersetzt** (`AI_MODEL_*`; Analyse pausiert `model`). Queue priorisiert Interaktives vor `entity_extraction`.
- **Registry/API:** `modules/entities/`; Routen unter `/api/vault/entities`: `GET /`, `PUT /settings`, `POST /analysis/{continue,cancel,retry-failed,reanalyze}`, `POST /manual`, `POST /questions/:id/answer`, `PUT /questions/:id/note`, `POST /:id/{rename,type,merge,split,ignore}`, `DELETE /:id`, `DELETE /ignored/:id`. Registry `wiki/.entity-registry.json` (v1: Entitäten, Aliase, explizite Labels, Erwähnungen, Fragen inkl. `userNote`, Ignorierliste, Trennungen, Quellenstatus, Analyse) — atomar + `withEntityRegistryLock`, Git-versioniert, Klartext im Vault; Einstellungen in der DB. Owner-only.
- **Freitext-Hinweise an offenen Fragen:** `userNote` („Was ist das?“, max. 1000 Zeichen); `PUT /questions/:id/note` speichert für alle offenen Fragen derselben Oberfläche. Der Hinweis geht als Kontext in den Extraktionsprompt und die betroffenen Quellen werden gezielt neu geprüft (laufender Lauf wird ergänzt, Pause bleibt); nicht mehr offene Fragen werden nicht mehr als Prompt-Kontext genutzt. UI: Textfeld „Was ist das? – Hinweis für die KI“ je Fragekarte.
- **Opt-in/Quellen:** Default aus; `enabled`, `analysisProvider` (`gwdg`; Gemini/DeepSeek nur nach `externalProviders`-Freigabe, sonst `ENTITY_PROVIDER_LOCKED`), `autoThreshold` 80, `questionThreshold` 40 (`auto > question`). Quellen = Vault-Raw ohne `reflection`/`audio` plus DB-/Audio-Notizquellen; **kein `local_only`/`includeLocalOnly` mehr** (Phase 11) – alle auswertbaren Quellen werden ohne Opt-in einbezogen; Alt-Daten erst nach Migration (Snapshot-Hinweis). Externe nur nach Freigabe + UI-Warnung; Ausschalten blendet KI-Entitäten/-Aliase aus, Registry bleibt.
- **Extraktion/Regeln:** deutscher Prompt, 4 Typen; Body bei 60.000 Zeichen gekürzt (kein Chunking); max. 100 Erwähnungen validiert (Prompt 60), 300 bekannte Entitäten, 250 ignorierte Labels; **kein JSON-Modus** → tolerantes Parsen + strenge Validierung + ein Inhalts-Retry; ungültig ⇒ Quelle `failed`. Konfidenz 0–100 = Modell-Selbsteinschätzung (nicht kalibriert). Schwellen wirken beim Anwenden (nur künftige Analysen): `>= auto` anlegen/verknüpfen; `question..<auto` Merge-/Typ-/vage Frage; `< question` verwerfen. Explizite Marker typfest/autoritativ, nie automatisch mit anderem expliziten Marker fusioniert (nur Frage); explizite Entitäten nicht entfernbar/typänderbar, ignorieren erlaubt. Gleicher Slug/andere Schreibweise ⇒ Merge-Frage. „Ja“/„Nein, getrennt“ (Trennung dauerhaft gemerkt)/„Später“; manuell anlegen/umbenennen/Typ/Merge/Split/Ignorieren/Entfernen; KI-Entitäten nie still löschen; Modellwechsel ohne Auto-Reanalyse; Voll-Rescan erhält Entscheidungen.
- **Analyse/Pausen:** Scheduler 10 s, sequenziell je Nutzer, ein Queue-Job je Quelle (`purpose: entity_extraction`); Quellenfehler blockieren nicht; Retry via `retry-failed` (neuer SHA-256 nur für zuvor erfolgreiche Quellen). Pausen `budget` (`resumeAfter`, Auto-Fortsetzung), `model`, `key_missing`, `provider`, `cancelled`, `error`; Auto-Fortsetzung bei geändertem Modell/Anbieter/Key bzw. `resumeAfter`; Cancel nach aktueller Quelle; Auto-Kompilierung nach Änderungen/Entscheidungen.
- **Wiki:** weiter deterministisch, **keine KI-/Netzaufrufe** zur Kompilierzeit; liest Registry-Daten nur bei `enabled`. 4 Typen/Ordner (`themes`,`people`,`places`,`organizations`; Muster `thema-`,`person-`,`ort-`,`organisation-`), optionale Frontmatter `places`/`organizations`, `WikiCounts` + `places`/`organizations`; Entitätsseiten „KI-erkannt“/Prozent/Anbieter/Modell/Quelllink + explizit/KI-Aufschlüsselung, explizite Marker unmarkiert; `entityFingerprint` im Zustand (`stale` erkennt Registry/Enabled/Quellfreigabe); KI-Fragen im Untermenü **Entitäten**, nicht in Prüfkarten.
- **Tests/Grenzen:** `entity-ai.test.ts` (27, inkl. Belegzitate/Zielwahl), `migration.test.ts` (35; 0029–0032), `wiki-compiler.test.ts` (12); Smoke 30/30 (Schema 30). **Live-Smoke GWDG OK** (synthetisch): Katalog 14 Modelle, `qwen3.6-35b-a3b` verfügbar; „Cornelia Meyer“ (explizit) + „Conny“ (Meditation) → echte Zuordnung **90 %** ⇒ Auto-Link, Alias, 2 Quellen (1 explizit, 1 KI), Wiki-Seite mit KI-erkannt/GWDG/Prozent und Aufschlüsselung. Fragepfad (74 %) nur gemockt getestet. Grenzen: kein Chunking, Konfidenz unkalibriert, kein synthetischer Benchmark, GWDG-Toolfähigkeit nur Qwen3.6/Qwen3.8, externe Tool-Modelle laufzeitabhängig, Registry Klartext im Vault. Seit Phase 10 fließen zusätzlich die nicht-Vault-Wissensquellen (DB-Notizen inkl. Audio-Transkript, Meditation, Tagebuch) in Entitätsanalyse und deterministisches Wiki ein; die wirksame Aktivierung ist `entityAi.enabled || autoMaintainWiki`. Details: `docs/plans/phase-8-ki-entitaetserkennung.md`, `docs/adr/0011-ki-entitaetserkennung-und-modellwahl.md`.

### Mitschnitte, Wissensdestillate, KI-Wiki und Entitäten-Graph (Phase 9)

- **Leitentscheidungen:** Alles bleibt Notiz; Audio-Notizen können beim Erstellen oder nachträglich als Mitschnitt markiert werden (`notes.is_mitschnitt`, optional `occasion`, `participants_json`). Kein eigener Bereich/Reiter; Filter/Badge in Notizen. Kein Einwilligungs-Hinweis, keine automatische Löschung; manuelles Löschen entfernt die ganze Ableitungskette. Kein lokaler Text-LLM; der `local_only`-Privacy-Modus wurde in Phase 11 vollständig entfernt (alle Quellen ohne Opt-in). Standard ist manueller Start „KI auswerten“; optionaler Schalter „Neue Mitschnitte automatisch auswerten“ (`user_knowledge_settings`) – Phase 10 erweitert diesen Schalter auf alle Quellen inkl. To-do-Vorschlägen (siehe unten).
- **Transkripte:** Pro Audio-Notiz genau eine kanonische, versionierte Fassung (`note_transcript_versions`), erzeugt bei Transkriptionsabschluss und Segmentbearbeitung; Rohtranskripte bleiben Audit. Segmente haben `speaker`; `PUT /api/recordings/:id/segments` akzeptiert Speaker. Aufnahme-Limit 4 h / 512 MiB; Remote-ASR wird ab 45 min in 20-min-FLAC-Blöcke geteilt und über die Trim-/Originalzeit zurückgemappt. Raw-Transkripte von Notizen werden von Roh-Dateien + Manifest entfernt; die alten Compiler/Entity-Pfade bleiben unverändert (deterministischer Anhang), die neue Wissens-KI nutzt ausschließlich kanonische Transkripte.
- **Wissensmodul (`modules/knowledge/`, `/api/knowledge`):** `knowledge.jobs.ts` verarbeitet `knowledge_jobs` sequenziell (~2 s Scheduler). `knowledge.sources.ts` enumeriert alle auswertbaren Quellen (Raw-Markdown ohne reflection/audio/Notiz-Transkripte, unmigrierte DB-Notizen/Tagebuch/Meditation, Audio-Notizen via kanonisches Transkript). `knowledge.ai.ts` nutzt `completeForUser` mit `purpose: "synthesis"`, deutschem Prompt, tolerantem JSON-Parsing und Validierung; Destillat-Chunks ~14k Zeichen, Wiki-Batches ~14k; Belege müssen wörtlich im Chunk vorkommen. Destillate/Wiki/Korrekturen liegen als verstecktes Vault-JSON unter `wiki/.knowledge/{distillates,wiki-pages,corrections}.json` (nicht `.md`, nicht in Wiki-Liste/Index/Reflexion; Git-versioniert). `deleteUser` purgt die neuen Tabellen, Vault entfernt JSON.
- **Destillat/Dossier:** `DistilledUnit` (fact/decision/open_question/action_item) mit wörtlichem Beleg, Anker (Segment/Zeit), Entitätsnennungen, optional Verantwortliche/Frist. Auto-Fill von Anlass/Teilnehmenden nur wenn leer. Dossier-UI im Notiz-Dialog; To-dos nur Vorschläge, Aufgabe erst nach Bestätigung via bestehender Task-API.
- **KI-Wiki/Korrekturen:** Nur Entitätsseiten (`wiki/{people,organizations,places,themes}/{slug}.md`); deterministischer Compiler bleibt Basis/Anhang. KI-Seite: Kurzfassung, Fließtext, freier belegter Steckbrief (kein festes Schema, keine Web-Anreicherung), Widersprüche, Coverage. Blöcke mit stabilen IDs (`summary-N`, `prose-N`, `steckbrief-N`, `conflict-N`), Inline-Zitate mit Quelle/Datum/Quote/Anker. Korrekturvorschlag (`replace` mit Mausauswahl innerhalb eines Blocks oder `add`) wird synchron per KI erzeugt, gespeichert (`proposed`), erst nach Bestätigung `accepted`; Overlay beim Lesen/Generieren; Audit-Historie; lokale-only Blöcke sind für Cloud-Korrekturen blockiert. `GET /api/knowledge/wiki/page?path=`, `POST /wiki/build`, `POST /corrections`, `POST /corrections/:id/{accept,reject}`, `GET /corrections`.
- **Graph:** `GET /api/knowledge/graph`; ungerichtete, ungelabelte Kanten aus gemeinsamem Vorkommen in derselben Destillat-Aussage (keine Beziehungsextraktion). Auflösung gegen effektive Entitäten (Name/Alias+Typ); nur aufgelöste Entitäten; Filter Typ/Quelle/Zeit, Fokus 1–2 Schritte (BFS), Evidenzliste gekappt. UI dritter Wiki-Tab `?tab=graph` (React Flow + dagre); Knotenklick öffnet Wiki-Seite, Kantenklick Evidenzpanel, Zitat öffnet Quell-Dialog.
- **Sicherheit/Isolation:** Alle `/api/knowledge`-Routen owner-only (`request.user.id`); keine Admin-/scope-all-Sicht. Vault-JSON atomar + per-User-Lock; `knowledge.cleanup.ts` entfernt bei Notizlöschung Rohtranskripte, Versionen, Destillat, zitierende KI-Seiten/Korrekturen, Jobs und prunet Registry-Erwähnungen (manuelle Entscheidungen bleiben). Tests: `knowledge-core.test.ts` (15), `mitschnitt-audio.test.ts` (13), `migration.test.ts` (34). Details: `docs/plans/phase-9-mitschnitte-und-wissen.md`.

### Automatische Verarbeitung und To-do-Vorschläge (Phase 10)

- **Zwei Automatik-Schalter** (`user_knowledge_settings`): `auto_evaluate_mitschnitte` ist jetzt der allgemeine Verarbeitungs-Schalter für **alle** Quellen (Notizen Text+Audio inkl. Mitschnitte, Meditationen, Tagebuch-Einträge/-Antworten, Vault-Dokumente) inkl. To-do-Vorschlägen; `auto_maintain_wiki` aktiviert die Wiki-Automatik. Beide zusammen = Vollautomatik. Schalter 1 holt beim Einschalten den Bestand nach (fehlende/stale Destillate; für frische Destillate einmalig Vorschläge ohne Neudestillation). Fehlt Anbieter/Schlüssel, pausiert die Automatik und läuft automatisch weiter, sobald beides da ist. Die Entity-KI wirkt bei aktiver Wiki-Automatik mit (`isEntityAiEffectivelyEnabled`), auch wenn ihr eigener Schalter aus ist.
- **Auslöser:** Notizen (Anlegen/PATCH), Transkription/Segmente, Meditationen (Anlegen/Beenden/Kommentare), Tagebuch (Eintrag/Antwort) rufen `maybeAutoProcessSource`; ein periodischer Abgleich im Knowledge-Scheduler (20 s) verarbeitet Vault-Dokumente und den Bestand. Manuelle Auswertungen (Mitschnitt „KI auswerten“, `POST /api/knowledge/sync`) erzeugen ebenfalls für alle Quellentypen Vorschläge.
- **Wiki-Automatik:** Nach jedem Destillat werden betroffene KI-Wissensseiten aktualisiert **und fehlende Seiten** bekannter betroffener Entitäten erzeugt (`enqueueAffectedWikiPages(..., {includeMissing:true})`); das deterministische Wiki wird gebündelt (Debounce) kompiliert. Die Entitäts-KI analysiert zusätzlich die nicht-Vault-Quellen (`note:<id>`, `meditation:<id>`, `journal_entry:<id>`, `journal_answer:<id>`) und wird effektiv durch `enabled || autoMaintainWiki` aktiviert; deterministischer Compiler/`listEffectiveEntityViews` binden diese DB-Quellen ein. Schwellen/offene Fragen bleiben unverändert.
- **Vorschläge (`knowledge.suggestions.ts`, Tabelle `knowledge_task_suggestions`):** Nach dem Destillat reiht `knowledge_jobs` einen `task_suggestions`-Job ein, wenn `action_item`s existieren (sonst werden offene Vorschläge der Quelle geleert). Der Job lädt Action-Items (max. 60), offene eigene/zugewiesene Nicht-Habit-Aufgaben (max. 300), erledigte Kandidaten (Token-Match + zuletzt erledigte, max. 60), Kategorien/Kontexte und ruft die KI (`purpose:"synthesis"`, temp 0.1, maxTokens 4096) für den Abgleich. Ergebnis je Item: `create_task` (Titel, Beschreibung, Frist, Wichtigkeit, Planung, GTD-Status, Kategorie/Kontexte, Pomodoros – nur bei klarem Kontextbezug), `update_task` (nur Beschreibung + Frist), `comment_task` oder `no_action` (`already_done`/`already_exists`/`no_action`). Beleg (`Beleg: „…“`) und klickbarer Quellenlink (`Quelle: [Label „Titel“ (Datum)](sourcePath)`) hängt der Server an; Deep-Links: `/notes?note=`, `/meditation?session=`, `/daily?date=…#tagebuch`, `/source?key=`. Grundlage ist SHA-256 über Quellhash + Action-Items; unveränderte Grundlagen werden nicht neu erzeugt; neue Grundlage ersetzt offene (`pending`/`info`) Vorschläge der Quelle; verworfene bleiben für denselben Inhalt verworfen. Quellenlöschung entfernt offene Vorschläge (Notes, Meditation, Tagebuch). Zielaufgaben-Fingerprint schützt vor Konflikten.
- **API:** `GET /api/knowledge/task-suggestions` (pending+info, `failed`, Zähler), `GET /task-suggestions/count?sourceKey=`, `POST /task-suggestions/:id/accept` (`create_task`: `{fields}` = CreateTask-Eingabe; `update_task`: `{descriptionAppend?, dueAt?}`; `comment_task`: `{comment}`), `POST /task-suggestions/:id/reject`, `POST /task-suggestions/retry`. Übernehmen prüft Zielaufgabe/Ownership/Habit/Erledigt/Fingerprint erneut in einer Transaktion; Konflikt → 409 + Status `conflict`; explizite Update-Felder unterdrücken Payload-Fallbacks (Frist bleibt unverändert, wenn `dueAt` weggelassen wird). Owner-only, strikt validiert. Fehlgeschlagene Abgleiche erscheinen in der Liste mit „Erneut versuchen“.
- **UI:** `/task-suggestions` (`TaskSuggestionsPage`, Komponenten unter `components/suggestions/`) gruppiert nach Quelle, Karten je Aktion/Info, Fehler+Retry, Polling; „Neu anlegen“ öffnet den bestehenden `TaskForm` vorbefüllt und übergibt per `onSubmitOverride` an `acceptTaskSuggestion`, Ergänzen/Kommentieren nutzen kompakte Dialoge mit Diff/editierbarem Text. `TaskListPane` zeigt auf `/` nur bei Filter „Offen“ (nicht `/gtd`) ein Info-Banner mit Anzahl + Link; `AppShell` zeigt bei Anstieg der offenen Vorschläge einen einmaligen Toast mit „Ansehen“. `NoteDialog` und Meditation-Session-Dialog zeigen Links auf die Vorschlagsseite; das Mitschnitt-Dossier hat keinen direkten „Als Aufgabe anlegen“-Button mehr, sondern Status-Chips je To-do + Link. `/settings#knowledge-settings` enthält beide Schalter, Bestandsdialog, Fortschritt, Pause-Hinweise; die Entitäts-KI zeigt sich bei aktiver Wiki-Automatik als aktiviert. `Markdown` macht interne/externe Links klickbar; `/source?key=` zeigt Vault-Quellen schreibgeschützt. Details: `docs/plans/phase-10-to-do-vorschlaege.md`.
- **Tests:** `task-suggestions.test.ts` (6: Abgleich/Validierung/Idempotenz, Übernehmen/Ablehnen/Konflikt, Fehlerliste/Retry, Deep-Links/Beleg, Automatik-Bestandsabgleich + Hooks für Notiz/Tagebuch/Meditation); `knowledge-core.test.ts` (15, inkl. Wiki-Automatik erzeugt fehlende Seite), `entity-ai.test.ts` (27), `wiki-compiler.test.ts` (12), `migration.test.ts` (35). Gesamt: 44 Dateien / 489 Tests (Phase 11; inkl. `reflection-presets.test.ts` 15 und `activity.test.ts` 9).

### Phase 11 – Wiki-Umbau, Belegzitate, Cross-Device-Aktivität, `local_only`-Entfall (2027-01-02)

- **Entitäten:** deterministische Belegzitate (`entity.evidence.ts`), gespeichert an Erwähnung/Frage, Backfill + `quoteStale`; UI in `QuestionCard`/`EntityCard` mit „Quelle öffnen“ (`/source?key=`). Merge-Fragen akzeptieren `targetEntityId` (gleicher Typ, nicht ignoriert); `EntitiesPanel` liest `?mergeEntity=<slug>&mergeType=<type>` von der Entitäts-Wiki-Seite und öffnet den Merge-Dialog. `BusyArea`/`useActivity("entities")` blockieren die Entitätsfläche inkl. Cross-Device.
- **Wiki:** Compiler content-first (keine H1/Intro/Meta im Body; Infos auf `purpose.md`; Frontmatter u. a. `months`, `entity_count`, `ai_entity_count`, `pattern_count`, `event_group_count`, `month_count`, `first_seen`/`last_seen`). UI: Info-Seitenleiste (Desktop) + `(i)`/Accordion (mobil), kompakte KI-Kennzeichnung, keine 8 Kacheln, hierarchisierte Update-Aktionen, gemountete Tabs, lokale Skeleton-/`BusyArea`-Ladezustände, Merge-Link auf Entitätsseiten. Details: `docs/adr/0012-reflexion-presets-analyse-activity.md`.
- **Laden/Activity:** `LoadingProvider`, `LoadingContext`, `loadingTracker` und der globale Axios-Loading-Tracker sind gelöscht; `BootScreen` ersetzt `null`-Gates; `BusyArea` blockiert Bereiche, ohne Inhalte zu leeren. `modules/activity`: `withUserActivity` (In-Memory, exklusiv pro Nutzer+Bereich, 409 `USER_ACTIVITY_BUSY`), abgeleitete Aktivitäten aus `knowledge_jobs`/`transcription_jobs`/Entitäts-Registry, `GET /api/activity`; `ActivityProvider` pollt 2,5 s und liefert `useActivity()`. Integriert in Wiki, Entitäten, Vorschläge, Reflexion, AudioPage (blockiert), NotesPage (Statusbanner); Busy→Idle lädt nach. `wiki:compile`, `reflection:analysis`, `reflection:chat` sind in-memory gewrappt; Knowledge-/AI-Wiki-/Entity-/Transkriptions-/Suggestion-Jobs sind abgeleitet.
- **Reflexion:** 8 Built-in-Gesprächsstile in `modules/reflection/reflection.presets.ts` (`frei` Default, `cbt`, `personzentriert`, `act`, `mi`, `loesungsfokussiert`, `adler`, `freud` experimentell), pro User überschreibbar/zurücksetzbar, eigene Stile (Vault-JSON `wiki/.reflection-presets.json`, max. 50), Standardstil in Einstellungen, Preset pro Gespräch fixiert, Provenienz-Frontmatter. Zweistufig: `POST /reflections/analysis` (bis 16 Quellen/900 Zeichen, 800–1500 Wörter, `phase: analysis`, maxTokens 4096), `POST /reflections/chat` mit `analysisId`. GWDG ist Default, wenn Key vorhanden; externe Anbieter nur bestätigt. Lokales Diktat via `DictateButton` (kein Audio-Archiv), verbesserte Vorprüfung/Status/MIME-Fallback. **Kein Safety-Block/Disclaimer/Krisenhilfe/Safety-Tests** (ausdrückliche Nutzerentscheidung, dokumentiert in ADR 0012).
- **`local_only` entfernt:** Migration 0032 löscht `recordings.privacy` und `user_entity_ai_settings.include_local_only`; alle `local_only`/`includeLocalOnly`/`localOnlyExcluded`/`AUDIO_PRIVACY_LOCKED`-Pfade, UI-Schalter/-Chips/-Zähler und Testannahmen sind entfernt. Frühere `local_only`-Aufnahmen sind cloud-fähig; `local`-Backend, Parakeet und Diktat bleiben. `SCHEMA_VERSION = 30`.
- **Tests/Verifikation:** Server 44 Dateien / 489 Tests grün (inkl. `reflection-presets.test.ts` 15, `activity.test.ts` 9, `entity-ai.test.ts` 27, `wiki-compiler.test.ts` 12, `migration.test.ts` 35); Web `npx tsc -b` und Produktionsbuild (mit workspace-lokalem `TEMP` wegen umgebungsbedingtem esbuild-Temp-Fehler) grün; Live-Smoke: Schema 30, 8 Presets, Default/Custom/Reset, Wiki-Kompilierung, SPA `/wiki` 200, keine `includeLocalOnly`-Felder.

### RRULE recurrence is computed at runtime

- Recurring tasks store only the **RRULE string** and **base date**. The calendar endpoint and overdue detection expand rules on the fly using the `rrule` library (RFC 5545).
- New: **Task occurrences** (`task_occurrences` table) allow individual recurrence instances to be tracked independently — completed, skipped, or rescheduled. The `GET /api/tasks/:id/upcoming-occurrences` endpoint returns the next N occurrences (computed from RRULE, then cross-referenced with the occurrences table for manual overrides).

### Task completion flow

`POST /api/tasks/:id/complete` supports `force`, `cascade`, `occurrenceDate`, `recurringCompletions`; default marks completed + task event. `recurrenceType`: `none` stays done, `rrule` computes next occurrence, `on_completion` takes `nextDueAt`. Habits (`isHabit`) require `confirmHabitCompletion`; daily view tracks streaks/skips.

### Task hierarchy

- Tasks can have a **parent** via the `parentId` field. Child tasks are called **subtasks**.
- A task **cannot be completed** if it has open (uncompleted) subtasks, unless `force` or `cascade` is used.
- A task **cannot be deleted** if it has open subtasks (returns 409 with `code: "HAS_OPEN_SUBTASKS"`).
- `GET /api/tasks/:id/subtasks` returns direct children. `GET /api/tasks/:id/siblings` returns tasks sharing the same parent.

### GTD

- **Inbox** (`uncategorized=true`): open top-level tasks of mine (created/assigned) without category, status or subtasks; projects/subtasks count as organized; other users' public tasks never appear.
- **Project** = task with subtasks; steps in creation order. `advanceNextStep` (single place for the rule): a new subtask without status becomes `next` if the project has none; completing/deleting/moving a `next` step (or setting it to `waiting`/`someday`) promotes the oldest open subtask without status. `waiting`/`someday` never promoted. `POST /complete` returns `nextStep`; projects carry `nextStep` (or `null`). **Stalled** = open project with `nextStep = null`.
- `GET /api/tasks/review` → `{ inboxCount, somedayCount, stalledProjects, waiting }` (visible tasks only). `reconcileNextSteps()` runs once at boot (not maintenance) and is idempotent.
- **Pomodoro timer** (`web/src/pomodoro/`): global `PomodoroProvider` (per-device `localStorage`, end-timestamp timing), `PomodoroWidget` in header/tab title; next-step dialog, pause/skip/stop, complete task (→ next step), Web Audio chime, vibration, optional notification. Lengths from `user.pomodoroSettings` and per-task `pomodoro_minutes`; planning counts pomodoros regardless of length; mobile rings only while open.
- **Capture/Mind maps:** `QuickCapture` is the one capture field (header + inbox tab). `BrainstormingPage` stores boards server-side (one-time import of `taskmaster_gtd_mindmaps_v1`); nodes remember `gtdTaskId`; only completed/deleted own tasks prune; deleting a node deletes only its linked tasks (never title match).
- `urgent=true` filters computed urgency, not `is_urgent`. **Duration/energy** columns/API/filters remain for old data but are no longer edited/shown (time in pomodoros; energy not plannable). New status values need no migration — add to `tasks.schema.ts`, `tasksApi.ts`, `gtd.ts`.

### Task links, urgency, planning, daily

- Links: bidirectional `task_links`; graph UI via @xyflow/react + dagre; `GET/POST /api/tasks/:id/links`, `DELETE .../:linkedTaskId` (self-link prevention, visibility checks).
- Urgency: `urgencyMode` = `before_days` (default) or `fixed_date`; computed urgency drives matrix/daily; `urgent=true` filters computed urgency, not stored `is_urgent`.
- Planning: `GET /api/planning?from=&to=&userId?` (admins any user); draft/confirm via `PUT /api/planning/draft` (writes `plannedDate`), `DELETE /api/planning/draft`, `POST /api/planning/confirm`; capacity JSON `{hoursPerDay, daysPerWeek}` shown against workload.
- Daily: `GET /api/daily?date=YYYY-MM-DD` → habits (occurrences), due tasks, upcoming occurrences, overdue.
- Profile pictures: `POST/DELETE /api/auth/me/profile-picture` (multipart, sharp), stored in `config.avatarsDir`, served by `GET /api/avatars/:filename` (traversal-protected, 24 h cache). PWA SW is generated by `vite-plugin-pwa` on build; may serve stale files in dev — hard-reload; production only. **Update-Popup:** `registerType: "prompt"` (kein automatisches `skipWaiting`/`clientsClaim`); `usePwaUpdate` registriert per `virtual:pwa-register/react`, prüft beim Start/online/Fokus/Sichtbarkeit und alle 60 s per `registration.update()`, und `UpdateAvailableDialog` (global in `main.tsx`) bietet „Später“/„Jetzt neu laden“. Der Reload sendet `SKIP_WAITING`, lauscht auf `controllerchange` und hat einen 5-s-Fallback.

### Frontend data fetching

- `@tanstack/react-query` is installed but **not used**: polling/caching use `window.setInterval` in `useEffect` — follow that pattern for new screens. `NotesPage` lädt die Liste zusätzlich still beim Zurückkehren in den Tab/Fokus/online und alle 15 s nach, damit auf anderen Geräten erstellte Notizen ohne manuellen Reload erscheinen. Axios clients in `web/src/api/` wrap endpoints; `client.ts` handles JWT attachment + 401 refresh. `AuthContext` (login/register/logout/refreshUser), `ThemeContext` (localStorage), `NotifyContext` (snackbar). **Laden/Blockieren (Phase 11):** kein globaler `LoadingProvider`/Backdrop und kein Axios-Loading-Tracker mehr; `ActivityProvider`/`useActivity()` pollt `/api/activity` (2,5 s) für user-weite Aktivitäten, `BusyArea` blockiert Bereiche lokal (`aria-busy`, `inert`, `LinearProgress`), `BootScreen` ersetzt die früheren `null`-Boot-Gates.

### Frontend component structure

- `web/src/components/layout/AppShell.tsx` — main layout: sidebar nav, header (overdue badge, dark-mode toggle, user menu, Pomodoro widget, QuickCapture).
- `web/src/components/tasks/` — task UI: `TaskForm`, `TaskCard`/`TaskListView`, `TaskListPane` (shared list; GTD tabs, quick capture, Weekly Review), `GtdFields`, `InboxClarifyDialog`, `WeeklyReviewDialog`, `TaskFilterBar`, `TaskTree/`, `TaskGraphDialog` (@xyflow/react+dagre), `TaskRelationsSidebar`, `LinkTaskDialog`, `CompleteBlockedDialog`, `ForceCompleteDialog`, `OccurrencePicker`, `ModalStackProvider`/`ModalStackRenderer`.
- `web/src/pages/` (one per route): `DashboardPage`, `GtdGuidePage`, `CalendarPage`, `MatrixPage`, `DailyPage` (Tagebuch-Anker `#tagebuch`), `PlanningPage`, `CategoriesPage`, `ContextsPage`, `SettingsPage` (general/AI keys+provider+**Modellwahl**/KI-Erkennung/Wissen & Mitschnitte/audio, vault migration, habit confirm, transcription, pomodoro), `AdminPage`, `ProfilePage`, `AudioPage`, `StatsPage`, `TaskAgentPage` (`/agent`, chat + `components/agent/ProposalCard`), `TaskSuggestionsPage` (`/task-suggestions`), `SourcePage` (`/source?key=`), `WikiPage` (`/wiki`, status/compile/pending cards/pages + `components/wiki/WikiMarkdown` + Untermenü **Entitäten**), `ReflectionPage` (`/reflection`, provider choice/history/sources/saved + `components/reflection/*`), `MigrationPage`; `MeditationPage` unterstützt `?session=<id>`. `components/suggestions/` enthält Karten/Dialoge für To-do-Vorschläge.
- Sidebar: working pages (`AppShell.tsx` `navItems`: Aufgaben, Tagesansicht, Notizen, Meditation, Kalender, Planung, Matrix, Kategorien, Kontexte, Brainstorming, GTD, Task-Agent, Wiki, Reflexion); „Verwaltung“ im Avatar-Menü (Profil, Einstellungen, Audio, Statistik, Admin; Admin-only gefiltert).

## Environment and config

### Config validation (`server/src/config.ts`)

All environment variables are live-validated by **zod** at import time. Invalid values crash the process with a clear error on boot. Never catches; fail fast.

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8080` | HTTP port inside the container |
| `HOST` | `0.0.0.0` | Bind address |
| `DB_PATH` | `./data/taskmaster.db` | Path to SQLite file; overridden to `:memory:` in test mode |
| `JWT_SECRET` | `change-me-in-production-123456` | **Must be set in production**, min 32 random chars; placeholders/defaults are rejected by `lib/startupGuards.ts`. |
| `PLAYBACK_TOKEN_SECRET` | derived from `JWT_SECRET` | Optional separate signing key for audio playback URLs; if set, min 32 random chars. |
| `JWT_ACCESS_TTL` | `15m` | ms-format duration string |
| `JWT_REFRESH_TTL` | `7d` | ms-format duration string |
| `NODE_ENV` | `development` | `development` / `production` / `test` |
| `AUTO_MIGRATE` | `true` (dev) / `false` (prod) | Auto-apply migrations on startup? `false` → maintenance mode |
| `BACKUP_DIR` | `<DB_PATH>/backups` | Directory for pre-migration backups |
| `BACKUP_KEEP` | `5` | Max number of backup files to retain |
| `AUDIO_DIR` | `<DB_PATH>/audio` | Audio recording storage |
| `VAULT_DIR` | `<DB_PATH>/vault` | Per-user Private Vault directory (used from Phase 3; in container `/app/data/vault`) |
| `TRANSCRIBE_SERVER` | `false` | Nightly server-side transcription on/off |
| `TRANSCRIBE_AT` | `03:00` | Run time `HH:MM` in `TRANSCRIPTION_TZ` |
| `TRANSCRIPTION_TZ` | `Europe/Berlin` | Time zone for `TRANSCRIBE_AT` (Docker runs in UTC by default) |
| `TRANSCRIBE_BUDGET_MINUTES` | `240` | Budget per run |
| `TRANSCRIBE_JOB_MINUTES` | `120` | Compute limit per recording |
| `MODEL_DIR` | `<DB_PATH>/models` | Speech model location |
| `AI_MAX_REQUESTS_PER_SECOND` | `1` | Global token bucket for provider HTTP calls (including GWDG catalog) |
| `AI_MAX_ATTEMPTS` | `3` | Max attempts per AI job including the first |
| `AI_DAILY_REQUEST_LIMIT` | `800` | Local daily request budget per user + provider |
| `AI_MAX_RETRY_AFTER_SEC` | `60` | Max automatic wait for 429/Retry-After; longer waits fail with Retry-After |
| `AI_REQUEST_TIMEOUT_MS` | `120000` | Per-request provider HTTP timeout |
| `AUDIO_MAX_ATTEMPTS` | `3` | Max attempts per remote audio transcription job (SAIA/local sidecar), including the first |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg binary for ASR preprocessing (16 kHz mono, silence removal); installed in the Docker runtime image |
| `AGENT_PROPOSAL_TTL_MINUTES` | `30` | Gültigkeitsdauer eines Task-Agent-Vorschlags in Minuten (1–1440) |
| `ADMIN_EMAIL` | `admin@taskmaster.local` | Email for initial admin (read directly from `process.env` in `index.ts`, not via config) |
| `ADMIN_PASSWORD` | `admin123` | Password for initial admin (read directly from `process.env`). On first production seed, min 12 chars; `admin123`/placeholders are rejected. |

Key behaviors by `NODE_ENV`:
- `development`: CORS allows `http://localhost:5173`, verbose Fastify logging, refresh cookie NOT `secure`, `AUTO_MIGRATE` defaults to `true`, `ADMIN_EMAIL`/`ADMIN_PASSWORD` defaults are used.
- `production`: CORS allows configured origin, reduced logging, refresh cookie `secure`, `AUTO_MIGRATE` defaults to `false`; startup fails with weak `JWT_SECRET` or weak initial `ADMIN_PASSWORD`.
- `test`: DB is `:memory:`, avatarsDir/backupDir are empty strings (no file I/O).

The `.env` file is git-ignored; use `.env.example` as a template.

## Testing

### Test infrastructure

- **Framework**: Vitest (`server/package.json` → `"test": "vitest run"`, `"test:watch": "vitest"`).
- **Database**: In-memory SQLite (`DB_PATH` is `:memory:` when `NODE_ENV=test`).
- **HTTP**: Tests use Fastify's `inject()` method to call routes without a running server. Each test file builds a fresh app instance via `buildApp()` and seeds the necessary data.
- **Current coverage**: 489 tests across 44 test files (20 s Testtimeout in `vitest.config.ts`).

### Test files

| File | Count | What's covered |
|---|---|---|
| `test/tasks.test.ts` | 53 | CRUD, filters, pagination, visibility, subtasks, links, occurrences, urgency |
| `test/privacy.test.ts` | 12 | Default-private, subtask cascade, relation filtering, creator-only writes, occurrence scoping, `parentId`, no admin bypass, habit invisibility |
| `test/organization.test.ts` | 19 | Categories/contexts, filters, inbox, project derivation, urgent filter, weekly review, next-step automation, encrypted AI key |
| `test/migration.test.ts` | 35 | Migrations from old schemas (0020–0032), 0019 data conversion, 0029 entity/model defaults, 0030 Mitschnitt/Wissen, 0031 Wiki-Automatik/To-do-Vorschläge, 0032 Entfernung von `local_only`/`include_local_only`, backup/restore |
| `test/task-suggestions.test.ts` | 6 | KI-Abgleich der To-do-Vorschläge, Beleg/Quelle/Deep-Links, Übernehmen/Ablehnen/Konflikt, Fehlerliste/Retry, Automatik-Bestandsabgleich und Quellen-Hooks |
| `test/habits.test.ts` | 15 | Habit creation, completion, occurrences, streaks |
| `test/planning.test.ts` | 12 | Planning grid, draft/confirm, capacity |
| `test/capacity.test.ts` | 9 | User capacity CRUD/validation |
| `test/gtd.test.ts` | 5 | Pomodoro settings/lengths, mind maps, startup reconcile |
| `test/http-flow.test.ts` | 6 | HTTP status codes, error shapes, auth flow |
| `test/recurrence.test.ts` | 6 | RRULE expansion, completion recurrence |
| `test/auth.test.ts` | 4 | Register, login, refresh, logout |
| `test/profile-update.test.ts` | 3 | Profile updates, password changes |
| `test/daily.test.ts` | 4 | Daily view: habits, due tasks, overdue |
| `test/stats.test.ts` | 15 | Ranges/timezone/DST, task lenses, punctuality, habits, meditation, admin-scope denial |
| `test/transcription-server.test.ts` | 20 | Job revision/revocation, nightly queue, stale sweep, budgets, schedule/DST, segments, admin status without payloads |
| `test/audio-overview.test.ts` | 30 | Migration 0018, job timings/engine, overview scoping/redaction, requeue ownership, audio stats, device failures |
| `test/security.test.ts` | 10 | Admin password-reset rejection, live role/deletion checks, refresh misuse, token revocation, content isolation, `no-store`, login throttle, playback keys, journal audio cleanup |
| `test/startup-guards.test.ts` | 6 | JWT/playback secret guards, production guard, admin password policy, playback key derivation |
| `test/ai-policy.test.ts` | 10 | GWDG allowlist/external/duplicates/status, purpose routing, reflection exclusions, reasoning payloads, token bucket |
| `test/ai-gateway.test.ts` | 5 | Tool-call forwarding/translation (GWDG/Gemini), OpenAI/detail/gateway errors, 429 headers, rejected-key handling |
| `test/ai-providers.test.ts` | 12 | Per-user keys/standard selection/isolation, GWDG/Gemini/DeepSeek endpoints, model fallback/blocking, 429/Retry-After, retries, daily budget |
| `test/maintenance-auth.test.ts` | 1 | Admin login/migration in maintenance mode on old schema |
| `test/vault.test.ts` | 11 | Write-once raw + manifest/verify, traversal, YAML, entry APIs, owner/admin isolation, account delete removes own vault, index determinism + FTS safety, git scope/commits, sqlite-vec helpers, schreibgeschützte Legacy-Notizen aus dem Vault |
| `test/vault-migration.test.ts` | 8 | Stats/run/idempotence, raw contents, Legacy-Ausblendung (Notizen/Meditationen als Vault-Archiv sichtbar), cleanup, abort/resume, auto scheduler, recovery, conflicts, tampering, isolation |
| `test/vault-audio.test.ts` | 6 | Vault audio write-once/refcount/GC, playback, MIME endings, legacy audio/transcript migration + cleanup |
| `test/notes-visibility.test.ts` | 3 | Auto-Modus stoppt an der Aktivierungsgrenze (neue Handy-Notiz bleibt bearbeitbar); migrierte Vault-Notizen bleiben in Liste/Detail/Suche schreibgeschützt und nach Cleanup sichtbar; Mitschnitt-Metadaten überleben das Cleanup |
| `test/meditation-archive.test.ts` | 3 | Vault-Archivsessions gemischt mit Legacy (Limit, Sortierung), Notiz/Kommentar-Parser, Audio nach Cleanup, Statistik, Schreibschutz, Owner-Isolation |
| `test/meditation-migration-race.test.ts` | 2 | Laufende Session wird weder auto noch manuell migriert; Aufnahme landet erst nach Beenden mit Referenz im Vault; PATCH bleibt erreichbar |
| `test/audio-settings.test.ts` | 3 | Backend defaults/endpoint validation/prompt/job reset/owner 404; Wechsel auf SAIA unabhängig vom bisherigen Backend; raw-transcript endpoint |
| `test/audio-pipeline.test.ts` | 9 | SAIA fields/speaker/fallback, 401/429, local sidecar, ffmpeg/silencedetect trim, queue raw transcript/edit protection/retries |
| `test/task-agent.test.ts` | 15 | Read tools/scope/timezones/workload/recurrence; proposal+diff; confirm full/partial; idempotency; digest; stale rollback; forbidden actions; habit/subtask/rrule cases; isolation |
| `test/task-agent-chat.test.ts` | 10 | GWDG tool loop + proposal confirm, tool errors/limits, manipulated history, missing key, vault isolation, 429, DeepSeek tool loop |
| `test/wiki-compiler.test.ts` | 12 | Status/first run, full compile, raw untouched, reflection exclusion + undated, no-op/parallel (mit `USER_ACTIVITY_BUSY`), content-first/H1-frei/Frontmatter, legacy-log cleanup, stale/update/log, conflict/resolve, orphans, merge cards, pending-cards exception, isolation/path validation |
| `test/reflection-chat.test.ts` | 9 | Validation/login/no config, FTS sources + citation cleanup + write-once + entry/search API, recent fallback, vault/task isolation, DeepSeek override, multi-turn session/history, 429, saveError, no feedback loop |
| `test/account-deletion.test.ts` | 2 | Full purge of user-owned rows/files (tasks incl. foreign assignees/subtasks/events, notes, journal, meditation, mindmaps, recordings/jobs/segments/revisions/staging, AI/settings/proposals, vault) with foreign data preserved; admin/non-admin/404/last-admin guards; legacy-only account |
| `test/entity-ai.test.ts` | 27 | Model lists/selection/tool model, pause/no-fallback, budget auto-resume, failed-source retry, cancel/continue, thresholds, type/merge questions, explicit-marker authority, Teamarbeit link, manual corrections, scheduler/external release, reanalysis preservation, question notes, Belegzitate/Backfill/Stale, alternative Merge-Ziele |
| `test/mitschnitt-audio.test.ts` | 13 | Mitschnitt-Metadaten/Filter, Speaker, kanonische Transkriptversionen, Auto-Auswertung, Chunking langer Aufnahmen (SAIA/local/ffmpeg), 4h/512MiB-Limits, Löschung inkl. Rohtranskripte |
| `test/knowledge-core.test.ts` | 15 | Wissen-Einstellungen/Quellen ohne Lokal-only-Filter, Quellen-Enumeration, Destillat/Belege/Anker/Dossier/Auto-Fill, KI-Wiki/Korrekturen/Overlay/Staleness, belegter Graph mit Filtern/Fokus, Bereinigung der Ableitungskette |
| `test/reflection-presets.test.ts` | 15 | 8 Built-ins/Default, Override+Reset, Custom-CRUD+Validierung+Limit, Default/Fallback, Prompt-Vorschau, Vault-JSON/FTS/Parallelität, Analyse (Quellen/Provenienz/saveError), Analyse→Chat, Custom-Default, GWDG-Default, Owner-Isolation |
| `test/activity.test.ts` | 9 | 401/leer, In-Memory sichtbar/aufgeräumt, Exklusivität pro Bereich, 409 `USER_ACTIVITY_BUSY`, abgeleitete Knowledge-/Transkriptions-/Entity-Aktivitäten, Dedupe, Owner-Isolation |

### Running tests

```bash
cd server
npm test             # single run
npm run test:watch   # watch mode, re-runs on file changes
```

### Test patterns

- `beforeEach`: `await initDb()` + `migrate(getDb(), { migrationsFolder: "./src/db/migrations" })`; tokens via `POST /api/auth/login` + `app.inject()`; isolation checks use foreign IDs → 404. Vault tests use own temp roots (`configureVaultRootForTests`) and `configureVaultMigrationForTests` seams.

## Docker / Deployment

- **Dockerfile (3 stages):** web-build (`npm ci`, `npm run build` → `web/dist`); server-build (`dist`, migrations, `public/`); runtime (node:24-slim + `ffmpeg`, `npm ci --omit=dev`, `/app/data`, port 8080).
- **Compose:** service `taskmaster`, image `ghcr.io/gregorsp/taskmaster:latest`, volume `taskmaster_data:/app/data`, all `.env.example` variables passed through, healthcheck `/api/health`, `restart: unless-stopped`; backup runbook `docs/operations/backup-restore-purge.md`.
- **CI/CD:** `ci.yml` runs `server` (build+test), `web` (build), `docker` (multi-arch amd64+arm64 build, load amd64, `scripts/docker-smoke.mjs`); `docker-publish.yml` pushes multi-arch to GHCR. Docker Desktop is broken locally, so container smoke runs in CI; script verified locally against `dist`, `docker compose config` green.
- **Deployment modes:** normal (all routes, SPA from `public/`); maintenance (only `/api/migration` + `/api/auth`, `MigrationPage`). After migration `onMigrationDone` saves DB and exits; `restart: unless-stopped` restores full routes; `MigrationPage` polls `/api/health` and reloads when `migrationRequired=false` (without restart policy it stays down; page notes 90 s).

## Common pitfalls

- **PWA cache in development**: After making frontend changes, the service worker may serve cached files. Do a hard reload (Ctrl+Shift+R) or disable the service worker in DevTools → Application → Service Workers.
- **sql.js async initialization**: Always `await initDb()` before any DB operations. The `getDb()` function returns the shared Drizzle instance — never try to create a new one.
- **Visibility filter**: When writing new task queries, always include `visibilityFilter(userId)` from `middleware/visibility.ts` or call `isVisibleToUserSync()`/`isVisibleToUser()`. Missing this is a security bug. There is no admin bypass.
- **Vault is owner-only**: In `/api/vault` routes never accept a user/owner ID from params/query/body; always use `request.user.id`. Do not add admin scopes for vault data or expose vault paths/index via static files or global stats. Raw files are immutable — use `writeRaw` (write-once) and never overwrite/update them; edits are new revisions or derived `wiki/`/`reviews/` files.
- **Account deletion purges explicitly**: Most user-owned FKs (`tasks`, `notes`, `recordings`, `journal_*`, `meditation_*`, `mindmap_boards`, …) are `NO ACTION`. Extend `deleteUser` in FK-safe order whenever a new user-owned table appears and keep `account-deletion.test.ts` green; files (vault, audio staging, avatar) are removed only after the DB transaction succeeds.
- **Vault tests/paths**: `configureVaultRootForTests(tempDir)` overrides `VAULT_DIR`; `configureVaultMigrationForTests({beforeItem})` is the test seam for deterministic abort/parallel-run tests. Vault tests create their own temp roots and must not rely on the default test `vaultDir` (shared per pid). `node:sqlite` prints an ExperimentalWarning; that is expected on Node 24. Index rebuilds wipe vectors (not derivable from markdown).
- **Migrated legacy rows are hidden**: new legacy-data queries in notes/journal/meditation/stats must exclude `getMigratedLegacyIds(userId, domain)` when they are user-scoped, so migrated entries don't reappear in old views. Cleanup must only delete verified raw files and must not touch vault files.
- **Migration files are immutable**: Never edit an existing migration file. Always create a new one. Old migrations are the source of truth for the DB state they produce.
- **SCHEMA_VERSION must match**: If you forget to bump `SCHEMA_VERSION` after adding a migration, the server won't detect the migration and will start in maintenance mode or refuse to start.
- **Zod validation**: All user input in routes is validated with Zod schemas. Errors are caught by the global error handler and returned as 400 with `{ error: { code: "VALIDATION_ERROR", message: "...", issues: [...] } }`.
- **Content-type parser**: The custom JSON parser in `app.ts` handles empty bodies (`{}` instead of throwing). Routes that expect a body should still validate with Zod.
- **Entity-Registry/Modellwahl:** Entitätsdaten liegen nur in `wiki/.entity-registry.json` im Vault (nicht in DB/Backups); alle Schreibzugriffe unter `withEntityRegistryLock`, atomar; Einstellungen in `user_ai_model_settings`/`user_entity_ai_settings`; `deleteUser` purgt beide Tabellen + Vault. Der Compiler liest die Registry ohne KI-Aufrufe; KI-Fragen stehen im Untermenü Entitäten, nicht in `pending-cards.md`.
- **Entitätsregeln:** Explizite Marker sind typfest, autoritativ, nicht entfernbar und werden nie automatisch mit einem anderen expliziten Marker fusioniert (nur Merge-Frage). Schwellen wirken nur auf künftige Analysen (`auto > question`); „Alles neu analysieren“ erhält Nutzerentscheidungen; Modellwechsel löst keine Reanalyse aus; KI-Entitäten werden nie still gelöscht.
- **Kein stiller Modell-Fallback:** Der Queue-Job snapshottet `request.model`; ein ungültiges explizit gewähltes Modell wird nicht durch ein anderes ersetzt (Analyse pausiert `model`). Tool-Modelle bei GWDG nur `qwen3.6-35b-a3b`/`qwen3.8-27b`; externe Tool-Modelle sind laufzeitabhängig. `local_only`/`includeLocalOnly` existieren seit Phase 11 nicht mehr; es gibt keine Privacy-Sperre für Aufnahmen/Transkripte. Die Reflexion verwendet ohne explizite Providerwahl GWDG, sofern ein GWDG-Key vorhanden ist; kein automatischer Provider-Fallback.
