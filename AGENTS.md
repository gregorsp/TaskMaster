# AGENTS.md

## Architecture

- **Monorepo** with two packages: `server/` (Fastify + TypeScript) and `web/` (React + Vite). No npm workspaces — each package has its own `package.json` and `node_modules`.
- The Fastify server doubles as the SPA host in production: it serves the built React app from `server/public/` (copied from `web/dist/` during Docker build) and falls back to `index.html` for client-side routing.
- DB is SQLite via `sql.js` (WASM, no native modules). Drizzle ORM for schema + queries. Migrations are in `server/src/db/migrations/`.
- Nightly server-side transcription (optional, `TRANSCRIBE_SERVER=true`) runs the same Parakeet model in a `worker_threads` worker via `onnxruntime-node`; the only native dependency. Everything else stays toolchain-free.
- Current schema version: `SCHEMA_VERSION = 26` (defined in `server/src/db/version.ts`). There are 29 migration files (`0000` through `0028`). Migrations from `0017` on are hand-written (no drizzle snapshot) — add the journal entry by hand and keep `when` increasing. (`0020` briefly added goals/time blocks; `0021` removes them again and adds `users.pomodoro_settings`; `0023` adds `users.token_version`; `0024` adds `user_ai_keys`, `ai_jobs`, `ai_daily_usage` and migrates legacy AI keys; `0025` adds `vault_migration_settings`, `vault_migration_items`, `vault_migration_runs`; `0026` adds Vault-Audio-Spalten on `recordings` (raw path/SHA-256/backend/privacy/transcript path), `vault_audio_blobs` and audio counters on migration runs; `0027` adds `user_audio_settings` and `transcript_revisions`; `0028` adds `agent_proposals` and `agent_proposal_actions`.)

### Server startup flow

Defined in `server/src/index.ts`:

1. `initDb()` — initializes the sql.js WASM engine and loads/creates the DB file.
2. `getDbState()` — reads the `app_meta` table for `schema_version`; also checks for `__drizzle_migrations` as a fallback. Returns one of four states:
   - `FRESH` — no schema at all → applies all migrations and seeds the admin user.
   - `UP_TO_DATE` — `version == SCHEMA_VERSION` → normal startup.
   - `MIGRATION_NEEDED` — `version < SCHEMA_VERSION` → either auto-migrates (`AUTO_MIGRATE=true`) or starts in maintenance mode.
   - `AHEAD_OF_APP` — DB version is higher than the app → refuses to start (exit 1).
3. In maintenance mode (`MIGRATION_NEEDED` + `!autoMigrate`), only the `/api/migration` routes are registered; all other API modules are disabled. The frontend shows a `MigrationPage` with a login form and a migration trigger.
4. Auto-save: `startAutoSave()` periodically serializes the in-memory sql.js DB back to the SQLite file on disk.
5. Graceful shutdown on `SIGINT`/`SIGTERM`: stops auto-save, saves the DB to disk, closes the DB handle.

In normal mode, `index.ts` also starts the AI queue (`startAiQueue`), the remote audio queue (`startAudioQueue`; recovers interrupted remote jobs) and the Vault auto-migration scheduler (`startVaultAutoMigrationScheduler`, which first marks interrupted `running` migration runs as failed). All are stopped on shutdown/restart.

### App assembly (`server/src/app.ts`)

- Registers plugins in order: `fastifyCookie`, `fastifyCors` (origin: `localhost:5173` in dev, `true` in prod), `fastifyJwt`, `fastifyMultipart` (20 MB limit).
- Registers a custom JSON content-type parser that handles empty bodies gracefully.
- Sets the global error handler (`middleware/error.handler.ts`) which maps known errors (Zod validation, Fastify errors, custom errors with `statusCode`/`code`) to the uniform `{ error: { code, message } }` shape.
- Defines inline routes: `GET /api/health` (returns status, version, schemaVersion, migrationRequired), `GET /api/avatars/:filename` (serves profile pictures with path traversal protection and caching).
- Registers all module route plugins under `/api/*` prefixes. In migration mode, only `/api/migration` is registered.
- `/api/vault` (owner-only vault APIs) is registered only in normal mode; it has no maintenance-mode or admin variant.
- If `public/` directory exists (production), registers `fastifyStatic` and a catch-all `setNotFoundHandler` that serves `index.html` for client-side routing. Note: static files are registered with `wildcard: false`, i.e. the file list is read at startup — **restart the server after every web build**. Missing `/assets/*` and unknown `/api/*` paths get a 404 (never `index.html`, which browsers would cache under a `.js` name).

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
| Wiki | `modules/wiki/` | `/api/vault/wiki` | `wiki.compiler.ts` (deterministischer Compiler, Konflikt-/Prüfkartenlogik, Status/Seiten/Detail; Routen liegen in `vault.routes.ts`) |
| Reflexion | `modules/reflection/` | `/api/vault/reflections` | `reflection.service.ts` (FTS5-Quellen, Prompt, Zitatprüfung, Write-once-Speicherung; Route in `vault.routes.ts`) |
| Stats | `modules/stats/` | `/api/stats` | `stats.routes.ts`, `range.ts` (shared range/timezone/day-grid + comparison period), `tasks.service.ts`, `meditation.service.ts`, `audio.service.ts` (per-day aggregates + realtime factor; also backs the ETA fallback) |
| KI | `modules/ai/` | — (intern) | `types.ts`, `keyStore.ts` (per-user encrypted keys), `policy.ts` (GWDG allowlist/routing), `gateway.ts` (GWDG/Gemini/DeepSeek HTTP + error/429 parsing), `tokenBucket.ts`, `queue.ts` (persistent `ai_jobs` queue), `service.ts` (`completeForUser`) |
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

32 Drizzle tables:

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
| `notes` | Private notes: id, userId, kind (`text`/`audio`), title, body, createdAt, updatedAt |
| `recordings` | Audio of any owner: ownerType (`note`/`journal_entry`/`journal_answer`/`meditation_session`), ownerId, ordinal, filename, mimeType, byteSize, chunkCount, durationMs, language, status; **rawPath** (Vault-Original), **sha256**, **backend** (`parakeet` default / `saia` / `local`), **privacy** (`local_only` default / `cloud`), backendModel, providerRequestId, transcriptRawPath (unveränderliches Rohtranskript im Vault) |
| `vault_audio_blobs` | Per-user Dedupe-Registry: `(userId, sha256)` → `rawPath`, `byteSize`, `mimeType`, `refCount`; Refcount 0 entfernt Rohdatei + Manifest-Eintrag (GC) |
| `user_audio_settings` | Per-user Audio-Backend (`saia`/`local`/`parakeet`), lokaler Endpoint/Modell, Diarisierung, Parakeet-Aktivierung, Vokabular-Prompt; cascades with user |
| `transcript_revisions` | Append-only Verweise auf unveränderliche Rohtranskripte im Vault (recordingId, revision, rawPath, backend, model, providerRequestId); cascades with recording |
| `agent_proposals` | Task-Agent-Änderungsvorschläge: `userId` (Cascade), `status` (`pending`/`confirmed`/`rejected`/`expired`/`conflict`), `title`, `provider`, `model`, `baseFingerprint`, `digest`, `actionCount`, `expiresAt`, `createdAt`, `resolvedAt`, `confirmKey`, `selectionSignature`, `resultJson`, `error` |
| `agent_proposal_actions` | Einzelne Aktionen eines Vorschlags (`position`, `type` create/update/schedule/complete, `taskId` ohne FK, `inputJson`, `beforeJson`, `afterJson`, `beforeFingerprint`, `summary`, `effectsJson`); cascades with proposal |
| `transcription_jobs` | One job per recording: status, progressMs, epoch (revision, bumped on takeover → stale writers get 409), claimedBy, leaseUntil, attempts, error, startedAt/finishedAt (measured processing time, migration 0018), engine (`server`/`device`) |
| `transcript_segments` | Sentence segments: recordingId, idx, startMs, endMs, text (editable, timestamps stay) |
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

- Off by default (`TRANSCRIBE_SERVER=true`). `startTranscriptionScheduler()` is called from `index.ts` after `listen`, stopped on shutdown. It also sweeps stale jobs **hourly even when the feature is off** — that fixes the "job shows as running forever" state after a crashed tab.
- Eligibility (`listServerQueue`): `pending`, `failed` (retried forever, by decision), and `claimed`/`running` whose `updatedAt` is older than 10 minutes. A job with a live heartbeat is never taken away from a device.
- Takeover bumps `transcription_jobs.epoch`; every write path (`PATCH /jobs/:id`, `PUT /recordings/:id/segments`) rejects a stale epoch with `409 JOB_REVOKED`. The web client treats that as "result discarded", not as an error.
- The inference runs in a `worker_threads` worker (`transcribe.worker.ts`) — it must never touch the DB; the main thread owns all writes. A per-job timeout calls `worker.terminate()`.
- Budget: 4 h per run, hard stop at 08:00 local (`config.transcriptionTz`), 2 h per recording. Admin-triggered runs are exempt from the 08:00 deadline.
- Model: downloaded at runtime into `MODEL_DIR` (sha256-verified manifest in `modelStore.ts`), loaded at the start of a run, freed after it.
- Opus only (WebM/Ogg). AAC/M4A is deliberately unsupported.
- Tests stub the engine (`RunOptions.engine`), so CI never downloads the 670 MB model.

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
- **Keys:** `user_ai_keys` speichert je Nutzer/Anbieter (`gwdg`/`gemini`/`deepseek`) einen AES-256-GCM-verschlüsselten Key. API-Antworten enthalten nur `aiKeys`-Booleans; `hasAiKey` bleibt als Aggregat. `users.ai_provider` ist der Standardanbieter. Es gibt keine Server-Fallback-Keys (`GEMINI_API_KEY`/`DEEPSEEK_API_KEY` wurden entfernt). Endpunkte: `PUT /api/auth/me/ai-key`, `DELETE /api/auth/me/ai-key?provider=…`, `PUT /api/auth/me/ai-provider`.
- **GWDG:** `GET /v1/models` wird pro Key 5 min gecacht; die Auswahl erfolgt nur aus `GWDG_ALLOWED_MODELS` (harte statische Liste) und prüft `status === "ready"`, `(External)`/`external`, `bridge/`, Service-IDs und Duplikate. Modelle außerhalb der Liste werden nie angefragt. `GWDG_REFLECTION_FORBIDDEN` sperrt EuroLLM und DeepSeek V4 Flash für Synthese/Reflexion. Kein Arcana/`saia-rag`.
- **Gemini/DeepSeek:** eigene Adapter; Tools werden für Gemini in `functionDeclarations`/`functionCall` übersetzt. Freie Anbieterwahl gilt auch für Vault/Reflexion (bewusste Nutzerentscheidung, UI-Warnung), ohne automatischen Provider-Fallback. Ein externer Anbieter wird nie still statt des gewählten verwendet.
- **Queue:** `ai_jobs` persistiert Auftrag (verschlüsselt), Status, Versuche, nächste Ausführung und Fehler. Ein Worker verarbeitet sequenziell; `startAiQueue`/`stopAiQueue` werden in `index.ts` gesteuert. Nach Erfolg/endgültigem Fehler wird der Prompt gelöscht; Ergebnisse und abgeschlossene Jobs werden nach 24 h bereinigt. Beim Start werden hängende `running`-Jobs wieder `pending`.
- **Kosten/Drosselung:** globales Token-Bucket (`AI_MAX_REQUESTS_PER_SECOND`, Default 1, Kapazität 1) für alle Provider-HTTP-Aufrufe inkl. Modellkatalog; lokales Tagesbudget pro Nutzer+Anbieter (`AI_DAILY_REQUEST_LIMIT`, Default 800) in `ai_daily_usage`. 429 respektiert `Retry-After`, `x-should-retry`, `x-ratelimit-scope`; 5xx/Netzwerk werden bis `AI_MAX_ATTEMPTS` wiederholt, 4xx nicht (GWDG-404 invalidiert den Katalog und darf erneut auflösen). Fehlermeldungen an Clients sind sicher/knapp; `AI_*`-Fehler werden nicht als Stacktrace geloggt.
- **Bestehende Endpunkte:** `/api/tasks/ai-describe` und `/api/tasks/ai-mindmap` nutzen `modules/ai`; die alte In-Memory-Key-Auflösung und die Server-Fallback-Keys sind entfernt. KI-Fehler tragen `AiFailure` mit `statusCode`/`code`/`retryAfterSec`; der globale Error-Handler übernimmt diese bei 429.
- **Maintenance-Modus:** Auth bleibt auf alten Schemata (vor 0023/0024) funktionsfähig; `userToResponse` fällt ohne `user_ai_keys` auf die Legacy-Flags zurück, `authGuard`/`getUserAuthState` überspringen den Token-Versionsvergleich, wenn `token_version` noch fehlt. Details/Entscheidungen: `docs/adr/0005-ki-provider-und-job-queue.md`.

### Privater Vault und Audio (Phase 3/4)

- **Namespace/Isolation:** `<VAULT_DIR>/users/<userId>/` mit `raw/{notes,journal,journal/answers,meditation,audio,reflections,documents,transcripts}/`, `wiki/{index.md,purpose.md,log.md,people,events,themes,patterns,timeline}/`, `reviews/pending-cards.md`, `index/vault-index.sqlite`, `.manifest.jsonl`, `.git/`. Strikte Pfadvalidierung (`vault.paths.ts`; keine `..`/absoluten Pfade/Backslashes; IDs `^[A-Za-z0-9_-]{1,64}$`). Alle `/api/vault`-Routen **owner-only** (Nutzer-ID nur aus `request.user`; keine Admin-/`scope=all`-Sicht).
- **Raw write-once:** `writeRaw` atomar exklusiv (Temp+Hardlink, Fallback `COPYFILE_EXCL`); identischer SHA-256 idempotent, abweichend `409 VAULT_RAW_CONFLICT`. `.manifest.jsonl` (`path/sha256/bytes/kind/sourceId/source/createdAt/recordedAt`); `verifyVaultIntegrity`. Kein Update/Delete auf Raw; neue Inhalte nur als neue ID/Datei.
- **Markdown:** `vault.markdown.ts` (`yaml`): `kind`, `title`, `source`, `source_id`, `date`, `created_at`/`updated_at`; tolerant gegenüber unlesbaren Dateien. Legacy-Mapping: `raw/notes/YYYY/`, `raw/journal/YYYY/`, `raw/journal/answers/YYYY/` (Frage-Snapshot), `raw/meditation/YYYY/` (`## Kommentare`), `raw/transcripts/YYYY/`.
- **Git:** `isomorphic-git` lokal, kein Remote; `ensureVaultInitialized` legt Gerüst an (nie überschreibend) und committet; `.gitignore` schließt `raw/`, `index/`, `.manifest.jsonl`, `*.sqlite*` aus. Commits per `withVaultGitLock` serialisiert, Statusmatrix-basiert, No-op ohne Änderungen, Nachholen bei Fehlern.
- **Index:** `node:sqlite` (`DatabaseSync`, `allowExtension`) → `index/vault-index.sqlite` (nicht in Haupt-DB/Backups; sensible Kopie). FTS5 `unicode61 remove_diacritics 2` + `docs`/`index_meta`; optional `sqlite-vec` (`chunk_meta`/`vec0`, **ungenutzt** – Phase 6 erzeugt keine Embeddings). Suche zerlegt in gequotete Prefix-Terme (AND, FTS-Operatoren wirkungslos); nie initialisierter Vault → `[]` ohne Gerüst. `rebuildVaultIndex` löscht Indexdatei und scannt `raw/`, `wiki/`, `reviews/` deterministisch; Vektoren werden verworfen. `storeVaultEmbeddings`/`searchVaultVectors` sind ungenutzte Helfer.
- **Entry-/Migrations-API:** `GET /api/vault/status`, `/entries?kind=&limit=&offset=`, `POST /entries` (`note`/`journal_entry`/`meditation`), `/entries/:kind/:id`, `/search?q=&limit=`, `POST /index/rebuild`, `/verify`, `/git/log`. Migrationszentrum (`vault.migration.ts`): Tabellen `vault_migration_settings/items/runs`; Kandidaten `note`/`journal_entry`/`journal_answer`/`meditation`; `startVaultMigration` → `executeMigrationRun` (zuerst Audio/Transkripte, dann Items idempotent, Index-Rebuild, Commit; Fehler je Item; Abbruch zwischen Items; Auto-Scheduler 60 s + Recovery beim Start). Nach Erfolg werden Alt-Quellen aus UI/Statistik ausgeblendet (`vault.legacy.ts`); Cleanup löscht verifizierte Alt-Zeilen (2. Schritt, `legacy_cleaned_at`). `configureVaultMigrationForTests` als Test-Seam.
- **Audio (Phase 4):** `vault.audio.ts` (`attachRecordingBlob`, `releaseRecordingStorage`, `resolveRecordingFilePath`, Migration). Beim Upload-Abschluss wandert die Staging-Datei nach `raw/audio/YYYY/…_<recordingId>.<ext>` (write-once, SHA-256, `vault_audio_blobs`-Dedupe/Refcount, GC bei letzter Referenz). Playback/Server-Parakeet lesen bevorzugt den Vault-Pfad. `audioSettings.service.ts` (`user_audio_settings`): Default `saia` mit GWDG-Key, sonst `parakeet`; Endpunkt nur http/https, keine Credentials/Query, keine lokalen/metadata-Ziele; `local_only` ist harter Cloud-Deckel (`409 AUDIO_PRIVACY_LOCKED`). `audioPreprocess.ts`: ffmpeg 16 kHz Mono, `silencedetect`, FLAC-Trim, `mapTrimmedToOriginalMs`. `audioAdapters.ts`: SAIA `whisper-large-v3` (v2-Fallback nur bei Modellhinweis; `verbose_json`, `diarize`, Speaker) über gemeinsames Token-Bucket/Tagesbudget; lokaler OpenAI-Sidecar ohne Cloud-Fallback; `AudioFailure` retryable/retryAfterSec. `audioQueue.ts` (in `index.ts` gestartet): verarbeitet `transcription_jobs` für `saia`/`local`; Epoch/Backend/Privacy werden nach awaits geprüft; Retry bis `AUDIO_MAX_ATTEMPTS`/Retry-After; Ergebnis `raw/transcripts/…_r<n>.md` (write-once) + `transcript_revisions`; `transcript_segments` werden nur ohne bestehende Edits befüllt (Re-Transkription überschreibt keine Edits). Browser-Queue (`parakeet`) bleibt beim Gerät.
- **Audio-Client/UI:** `web/src/audio/recorder.ts` (WebM/Opus→WebM→MP4, IndexedDB-first, `truncated`), `recordingStore.ts` (1-MiB-Chunks, Resume/`expectedSeq`, Sync nur fürs Konto bei Login/Refresh/`online`), `RecordingView`, `NotesPage`-Upload, `AudioSettingsSection`.
- **Limits:** alte UI schreibt weiter in Alt-Tabellen; Entry-API REST-only; keine Embeddings; Parakeet-Gerätepfad nur bearbeitbare Segmente + Ogg/WebM; Audio-Client offline nur bei offener Sitzung, Pending unverschlüsselt in IndexedDB, Cross-Tab nicht gelockt. Details: `docs/plans/phase-3-vault-fundament.md`, `docs/plans/phase-4-audio-pipeline.md`, `docs/adr/0006-vault-fundament.md`, `docs/adr/0007-audio-pipeline.md`.

### Task-Agent (Phase 5)

- **Scope:** nur eigene/zugewiesene Aufgaben (`own_or_assigned`), kein Admin-/Vault-/Notiz-Zugriff. Lesewerkzeuge `tasks_list`, `calendar_get_slots`, `workload_summary`, `recurrences_inspect` (IANA-TZ, `dueDate` lokal, `plannedDate` `YYYY-MM-DD`, Kapazität in Pomodoros, max. 31 Tage). Aktionen nur `create_task`/`update_task`/`schedule_task`/`complete_task` ohne Löschen/`force`/`cascade`/Privacy-/Assignee-/Eltern-/Serien-/Habit-Änderungen; `.strict()`, Habits gesperrt, offene Subtasks blockieren Abschluss, 20 Aktionen/Vorschlag, eine pro Aufgabe, 20 pending/Nutzer.
- **Vorschlag/Bestätigung:** Migration 0028 (`agent_proposals`, `agent_proposal_actions`). `createAgentProposal` schreibt nichts: Snapshot + SHA-256-`beforeFingerprint`, Vorschau, `digest`. `POST /api/agent/proposals/:id/confirm` (`{digest, actionIndexes?, idempotencyKey?}`) ist der einzige Schreibweg und **kein Werkzeug**: Owner/Status/Ablauf/Digest/Auswahl/Fingerprint/Vorbedingungen erneut geprüft, dann synchrone `db.transaction` über `createTask`/`updateTaskSync`/`completeTaskSync`. Konflikt → Rollback + `409 PROPOSAL_STALE`/`PROPOSAL_CONFLICT`; Erfolg → `confirmed` + `resultJson`; Replay → `200 idempotent`; abgelaufen → 410; falscher Digest → 409; `reject` idempotent; TTL `AGENT_PROPOSAL_TTL_MINUTES` (30).
- **Dialog/UI:** `/api/agent/chat` (`message`, `history?` nur user/assistant, `timezone?`) → Systemprompt + Tool-Loop über `completeForUser` (`tool_calling`, 5 Werkzeuge, temp 0.1, maxTokens 2048, max. 6 Runden/16 Aufrufe/3 Vorschläge); Provider = Nutzereinstellung (extern nur mit UI-Warnung). Modell muss Änderungen tatsächlich per `tasks_propose_changes` anlegen; nichts ohne Bestätigung. `/agent` (`TaskAgentPage` + `ProposalCard`): Chat, Vorschlagsliste, Auswahl, Diff, Bestätigen/Ablehnen (Digest + Idempotenzschlüssel). Kein MCP, keine Chat-Persistenz, keine Proposal-Bearbeitung/-Bereinigung. Details: `docs/plans/phase-5-task-agent.md`, `docs/adr/0008-task-agent-vorschlaege.md`; Tests `task-agent.test.ts` (15), `task-agent-chat.test.ts` (10).

### Wiki und Reflexions-Chat (Phase 6)

- **Wiki-Compiler (`modules/wiki/wiki.compiler.ts`, Routen in `vault.routes.ts`):** deterministisch, ohne KI, **ohne neue Tabellen/Migrationen**. Quellen: Raw-Markdown außer `reflection`/`audio`; Seiten `wiki/{themes,people,events,timeline,patterns}/…`, `purpose.md`, `index.md`, `log.md`, `reviews/pending-cards.md`; Frontmatter `generated_by=taskmaster-wiki-compiler`, globaler `source_fingerprint` (Quellenänderung ⇒ alle bestehenden Seiten `updated`), `sources`. Extraktion: `tags`/`#hashtag`, `people`/`[[Name]]`; Slugs (Umlaute→ae, NFD, `-`, max. 60, Hash-Fallback); kanonisches Label = häufigstes (Tie `localeCompare("de")`); Merge-Karte bei Labels desselben Slugs, die sich mehr als Case/Whitespace unterscheiden; Muster `count>=3 && (months>=2 || count>=5)`; `events/undatiert.md`. Zustand `wiki/.compiler-state.json` (`version:1`, fingerprint, counts, pendingCards, pages-Hashes, `compiledAt`; ohne `compiledAt` im Vergleich). Konflikt = Datei weicht vom letzten generierten Hash ab (oder beim ersten Lauf vom Gerüst) ⇒ **nicht überschreiben**, Prüfkarte, alter Hash bleibt; Waisen nur unangetastet löschen, sonst Orphan-Konflikt; `pending-cards.md` immer neu (dokumentierte Ausnahme); `log.md` nur bei Änderungen (No-op byte-identisch); `withCompileLock`; danach FTS-Rebuild + Git-Commit (Fehler nachholbar). `raw/` nie beschreiben. `wiki/index.md` verlinkt Prüfkarten ohne Zahl; `counts.pages` = Modellseiten (ohne log/pending/state), `listWikiPages` enthält log+pending.
- **Wiki-API:** `GET /api/vault/wiki/status` (`compiled`, `stale`, `sourceCount`, `compiledSourceCount`, `compiledAt`, `sourceFingerprint`, `counts{sources,themes,people,patterns,events,timeline,pages}`, `pendingCards{total,conflicts[{path,reason}],merges[{entity,slug,labels}]}`), `POST /wiki/compile` (`changed`, `added/updated/removed`, `pages`), `GET /wiki/pages`, `GET /wiki/page?path=` (nur `wiki/…md`/`reviews/…md`; 400 `VAULT_PATH_INVALID`, 404 `WIKI_PAGE_NOT_FOUND`); owner-only.
- **Reflexion (`modules/reflection/reflection.service.ts`, `POST /api/vault/reflections/chat`):** getrennter Datenraum, nur eigener Vault; keine Werkzeuge/Aufgaben/Kalender/Fremdzugriffe. Retrieval rein FTS5: Raw ohne `reflection`, derived ohne `wiki_log`/`pending_cards`; Begriffe ≥3 Zeichen, Stoppwörter, max. 8; max. 5 Treffer (AND, dann je Begriff), Auffüllen auf 6 mit jüngsten Raw-Einträgen; ohne Treffer 4 jüngste; Ausschnitt ≤500 um ersten Treffer. **Keine Embeddings.** Frühere Reflexionen nie Quelle (Index hat sie, Chat filtert). Prompt: Quellen als Daten (Prompt-Injection), `[n]` nur für gelieferte Quellen, keine Diagnosen/Therapie, Krisenhinweis, ~250 Wörter, 1–2 Fragen. `completeForUser({purpose:"reflection", temperature:0.6, maxTokens:2048, reasoning:"low", provider: input.provider})`; GWDG `glm-5.3-flash`/`qwen3.5-397b-a17b`, EuroLLM/DeepSeek-V4-Flash gesperrt; keine Tools. Input `.strict()`: `message` 1–4000, `history` ≤20 nur user/assistant 1–8000, `sessionId` `[A-Za-z0-9_-]{8,64}`, `provider` optional; sonst 400 `REFLECTION_REQUEST_INVALID`. Zitate: nur gültige `[n]` bleiben; ungültige entfernt; Assistant-History von `[n]` bereinigt. Speicherung write-once `raw/reflections/YYYY/YYYY-MM-DD_HHmmss_<id>.md`: Frontmatter `kind:reflection`, `title:"Reflexion: …"`, `source`, `source_id`, `date`, `created_at`, `session_id` (Default UUID), `provider`, `model`, `source_count`, `cited_sources`, `sources[{index,path,title,kind,date,cited}]`; Body `## Frage`/`## Antwort`/`## Quellen` (`[zitiert]` bzw. „Keine Quellen gefunden.“). Jeder Zug eigene Datei; gleiche `session_id` bei Session. Speicherfehler ⇒ 200 mit `reflection:null`, `saveError`; danach FTS-Rebuild. Lesen über `/entries?kind=reflection` + Detail.
- **UI/Test:** `/wiki` (`WikiPage`, `components/wiki/WikiMarkdown`: relative `.md`-Links bleiben im Wiki) und `/reflection` (`ReflectionPage`, `components/reflection/*`, `api/wikiApi.ts`): Providerwahl mit externer Warnung, History max. 12, Session-ID, Quellen/Zitate, gespeicherte Reflexionen + Dialog. Tests `wiki-compiler.test.ts` (10), `reflection-chat.test.ts` (9). Details: `docs/plans/phase-6-wiki-und-reflexion.md`, `docs/adr/0009-wiki-und-reflexion.md`.

### Kontolöschung, Backup und Betrieb (Phase 7)

- **Kontolöschung (`users.service.ts#deleteUser`):** löscht alle nutzerbezogenen Daten in einer `db.transaction` (Kind→Eltern, da viele FKs kein Cascade haben): eigene Aufgaben samt Abhängigkeiten; fremde Aufgaben bleiben – Assignees/Events des Kontos weg, `completedById` → NULL, fremde Unteraufgaben gelöster Projekte `parentId = NULL`, Kategorien/Kontexte auch aus fremden Aufgaben gelöst; Notizen, Aufnahmen (Jobs/Segmente/Revisionen), Journal, Meditation, Mindmaps, KI-/Vault-Metadaten/Vorschläge. Danach Dateien: Profilbild, Vault-Verzeichnis, Audio-Staging. Letzter Admin `403 LAST_ADMIN`, Admin-only, unbekannte ID 404. Tests: `account-deletion.test.ts` (2).
- **Backup/Restore/Purge:** Runbook `docs/operations/backup-restore-purge.md` (Datenorte, konsistentes Volume-Backup, Restore-Checkliste, Löschgrenzen, Aufbewahrung). DB (sql.js, Auto-Save 5 s) + Vault + Audio + Avatare nur gemeinsam sichern; Index ist rebuildbar; Migrationsbackups enthalten nur die DB; Backups sind Klartext und außerhalb des App-Schutzmodells. Restore-Smoke (Temp-Umgebung): Backup → Datenverzeichnis entfernt → Restore → Login, Altdaten, Vault-Notiz, Wiki-Status/Seiten und `/api/vault/verify` ok. `prodbackup/` ist gitignoriert.
- **Deployment/CI:** `docker-compose.yml` reicht alle dokumentierten Variablen durch; `.env.example` um `HOST`/`NODE_ENV` und Runbook-Hinweis ergänzt. `.github/workflows/ci.yml` baut Multi-Arch (amd64+arm64, ohne Push) und führt mit dem amd64-Image `scripts/docker-smoke.mjs` aus (Health/Schema 26, SPA-Routen, 401-Schutz, Wiki-Kompilierung + No-op, Pfadfehler, Reflexion ohne Key). Lokal kein Docker-Daemon (Docker Desktop defekt), daher Container-Smoke nur in CI; das Smoke-Skript lief lokal gegen `dist` grün, `docker compose config` grün.
- **Performance (Benchmark 250 Notizen, 21 Themen, 7 Personen, 24 Monate):** Kalt-Kompilierung 1,66 s (89 Seiten, 91 Markdown-Dateien, 0,9 MB), No-op 0,37 s, `getWikiStatus` ~0,22 s (liest Raw-Dateien), `listWikiPages` 0,09 s, Seitenlesen 1 ms, FTS-Rebuild 0,40 s, FTS-Suche 5,5 ms, Reflexions-Retrieval 0,31 s (6 Quellen, ~5-KB-Prompt); Heap 33→43 MB (Peak 49 MB), RSS 162→242 MB (sql.js + isomorphic-git). Ausreichend für Homelab; `getWikiStatus` ist O(Raw-Dateien).
- **MCP:** bewusst nicht in v1 (Phase 0: optional erst mit Scoped-Token-/Revocation-Konzept); Task-Agent/Reflexion bleiben Web-only.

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

- **Inbox** (`uncategorized=true`): open top-level tasks of mine (created by or assigned to the user) without category, status or subtasks. Projects and subtasks count as organized; other users' public tasks never appear.
- **Project** = task with subtasks; its steps are the subtasks in creation order. **Next step automation** (`advanceNextStep` in `tasks.service.ts`, the single place for this rule): a new subtask without status becomes `next` if the project has none; completing, deleting or moving a `next` step (or setting it to `waiting`/`someday`/…) promotes the oldest open subtask without status. `waiting`/`someday` are never promoted. `POST /complete` returns `nextStep`; projects carry `nextStep` (current step or `null`).
- **Stalled** = open project whose `nextStep` is `null`.
- `GET /api/tasks/review` → `{ inboxCount, somedayCount, stalledProjects, waiting }` (visible tasks only).
- **Startup reconcile**: `reconcileNextSteps()` runs once at boot (not in maintenance mode) so projects from before the automation get their `next` step. Idempotent.
- **Pomodoro timer** (`web/src/pomodoro/`): global `PomodoroProvider` (state per device in `localStorage`, end-timestamp timing), `PomodoroWidget` in header/tab title; dialog for next step, pause/skip/stop, complete task (→ next step); Web Audio chime, vibration, optional notification. Lengths from `user.pomodoroSettings` (settings page), per-task `tasks.pomodoro_minutes`; planning counts pomodoros regardless of length; mobile only rings while app is open.
- **Capture**: `QuickCapture` is the one capture field (header dialog in `AppShell` + inbox tab).
- **Mind maps**: `BrainstormingPage` stores boards on the server (one-time import of the old `localStorage` key `taskmaster_gtd_mindmaps_v1`). Nodes remember `gtdTaskId`; only nodes whose own task is completed/deleted are pruned, and deleting a node deletes only its linked tasks (never by title match).
- `urgent=true` filters on the computed urgency, not the stored `is_urgent` column.
- **Duration/energy** (`tasks.duration`/`tasks.energy`) are deliberately no longer edited or shown in the UI (time is planned in pomodoros; energy is not plannable). The columns, API fields and exact filters remain for existing data. New status values need no migration (plain text column) — add them to `tasks.schema.ts`, `tasksApi.ts` types and `gtd.ts` labels.

### Task links

- Bidirectional directional links between any two tasks (stored in `task_links`).
- Frontend visualizes these as an interactive directed acyclic graph using **@xyflow/react** and **dagre**.
- `GET /api/tasks/:id/links` returns all linked tasks. `POST /api/tasks/:id/links` creates a link (with self-link prevention and visibility checks). `DELETE /api/tasks/:id/links/:linkedTaskId` removes a link.

### Urgency modes

- Tasks have an `urgencyMode` field: `"before_days"` (default) or `"fixed_date"`.
- `before_days`: task becomes urgent `urgencyValue` days before its due date.
- `fixed_date`: task becomes urgent on the specific date in `urgencyValue` (as a timestamp).
- This is used by the Eisenhower matrix and the daily view to surface tasks that are becoming urgent.

### Planning system

- `GET /api/planning?from=&to=&userId?` returns a weekly grid of tasks with planned dates. Admins can view any user's plan by passing `userId`.
- The planning view uses a **draft/confirm** workflow:
  - `PUT /api/planning/draft` saves changes as draft entries (stored in the tasks table as `plannedDate`).
  - `DELETE /api/planning/draft` discards all draft changes.
  - `POST /api/planning/confirm` finalizes the planning.
- User **capacity** (`capacity` field on users, stored as JSON with `{ hoursPerDay: number, daysPerWeek: number[] }`) is displayed in the planning view to show workload against capacity.

### Daily view

- `GET /api/daily?date=YYYY-MM-DD` aggregates:
  - Habits (with completion status for the given date, using `task_occurrences` for tracking).
  - Tasks due on that date.
  - Upcoming occurrences for recurring tasks.
  - Overdue tasks.

### Profile pictures

`POST /api/auth/me/profile-picture` (multipart, `sharp` resize/compress), stored in `config.avatarsDir` (`<DB_PATH>/avatars`), served via `GET /api/avatars/:filename` (traversal-protected, 24 h cache).

### PWA service worker

Generated by `vite-plugin-pwa` on `npm run build`; can serve stale files in dev — hard-reload (Ctrl+Shift+R) or disable SW. Only active in production builds.

### Frontend data fetching

- `@tanstack/react-query` is installed but **not used**: polling/caching use `window.setInterval` in `useEffect` — follow that pattern for new screens. Axios clients in `web/src/api/` wrap endpoints; `client.ts` handles JWT attachment + 401 refresh. `AuthContext` (login/register/logout/refreshUser), `ThemeContext` (localStorage), `NotifyContext` (snackbar).

### Frontend component structure

- `web/src/components/layout/AppShell.tsx` — main layout: sidebar nav, header (overdue badge, dark-mode toggle, user menu, Pomodoro widget, QuickCapture).
- `web/src/components/tasks/` — task UI: `TaskForm`, `TaskCard`/`TaskListView`, `TaskListPane` (shared list; GTD page adds tabs, quick capture + „Eingangskorb klären“, Weekly Review), `GtdFields`, `InboxClarifyDialog` (trash/someday/reference note/do now/delegate/project/next step; note rolled back if delete forbidden), `WeeklyReviewDialog` (`GET /api/tasks/review`), `TaskFilterBar` (priority + context), `TaskTree/`, `TaskGraphDialog` (links graph, @xyflow/react+dagre), `TaskRelationsSidebar`, `LinkTaskDialog`, `CompleteBlockedDialog`, `ForceCompleteDialog`, `OccurrencePicker`, `ModalStackProvider`/`ModalStackRenderer` (modal stack for chained interactions).
- `web/src/pages/` (one per route): `DashboardPage` (list), `GtdGuidePage` (GTD tabs + guide), `CalendarPage`, `MatrixPage`, `DailyPage`, `PlanningPage`, `CategoriesPage`, `ContextsPage`, `SettingsPage` (general/AI keys+provider/audio settings, vault migration, habit confirm, transcription language/auto-transcribe, pomodoro), `AdminPage`, `ProfilePage` (avatar, master data, capacity, password), `AudioPage` (own queue/progress/ETA/retry/stats), `StatsPage` (own tasks/meditation/audio, range + comparison), `TaskAgentPage` (`/agent`, chat + `components/agent/ProposalCard`), `WikiPage` (`/wiki`, status/compile/pending cards/pages + `components/wiki/WikiMarkdown`), `ReflectionPage` (`/reflection`, provider choice/history/sources/saved list + `components/reflection/*`), `MigrationPage`.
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
- **Current coverage**: 390 tests across 35 test files (20 s Testtimeout in `vitest.config.ts` wegen dateisystemlastiger Vault-/Git-Tests).
- New modules have their own files: `notes.test.ts` (11), `journal.test.ts` (5), `meditation.test.ts` (3), `stats.test.ts` (15), `transcription-server.test.ts` (20), `audio-overview.test.ts` (30), `security.test.ts` (10), `startup-guards.test.ts` (6), `ai-policy.test.ts` (10), `ai-gateway.test.ts` (5), `ai-providers.test.ts` (12), `maintenance-auth.test.ts` (1), `vault.test.ts` (12), `vault-migration.test.ts` (8), `vault-audio.test.ts` (6), `audio-settings.test.ts` (3), `audio-pipeline.test.ts` (9), `task-agent.test.ts` (15), `task-agent-chat.test.ts` (10), `wiki-compiler.test.ts` (10), `reflection-chat.test.ts` (9), `account-deletion.test.ts` (2).

### Test files

| File | Count | What's covered |
|---|---|---|
| `test/tasks.test.ts` | 53 | CRUD, filters, pagination, visibility, subtasks, links, occurrences, urgency |
| `test/privacy.test.ts` | 12 | Default-private, subtask cascade, relation filtering, creator-only writes, occurrence scoping, `parentId`, no admin bypass, habit invisibility |
| `test/organization.test.ts` | 19 | Categories/contexts, filters, inbox, project derivation, urgent filter, weekly review, next-step automation, encrypted AI key |
| `test/migration.test.ts` | 31 | Migrations from old schemas (0020–0028), 0019 data conversion, backup/restore |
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
| `test/vault.test.ts` | 12 | Write-once raw + manifest/verify, traversal, YAML, entry APIs, owner/admin isolation, account delete removes own vault, index determinism + FTS safety, git scope/commits, sqlite-vec helpers, hidden legacy notes |
| `test/vault-migration.test.ts` | 8 | Stats/run/idempotence, raw contents, legacy hiding, cleanup, abort/resume, auto scheduler, recovery, conflicts, tampering, isolation |
| `test/vault-audio.test.ts` | 6 | Vault audio write-once/refcount/GC, playback, MIME endings, legacy audio/transcript migration + cleanup |
| `test/audio-settings.test.ts` | 3 | Backend defaults/endpoint validation/prompt/local-only lock/job reset/owner 404; raw-transcript endpoint |
| `test/audio-pipeline.test.ts` | 9 | SAIA fields/speaker/fallback, 401/429, local sidecar, ffmpeg/silencedetect trim, queue raw transcript/edit protection/retries |
| `test/task-agent.test.ts` | 15 | Read tools/scope/timezones/workload/recurrence; proposal+diff; confirm full/partial; idempotency; digest; stale rollback; forbidden actions; habit/subtask/rrule cases; isolation |
| `test/task-agent-chat.test.ts` | 10 | GWDG tool loop + proposal confirm, tool errors/limits, manipulated history, missing key, vault isolation, 429, DeepSeek tool loop |
| `test/wiki-compiler.test.ts` | 10 | Status/first run, full compile, raw untouched, reflection exclusion + undated, no-op/parallel, stale/update/log, conflict/resolve, orphans, merge cards, pending-cards exception, isolation/path validation |
| `test/reflection-chat.test.ts` | 9 | Validation/login/no config, FTS sources + citation cleanup + write-once + entry/search API, recent fallback, vault/task isolation, DeepSeek override, multi-turn session/history, 429, saveError, no feedback loop |
| `test/account-deletion.test.ts` | 2 | Full purge of user-owned rows/files (tasks incl. foreign assignees/subtasks/events, notes, journal, meditation, mindmaps, recordings/jobs/segments/revisions/staging, AI/settings/proposals, vault) with foreign data preserved; admin/non-admin/404/last-admin guards; legacy-only account |

### Running tests

```bash
cd server
npm test             # single run
npm run test:watch   # watch mode, re-runs on file changes
```

### Test patterns

- `beforeEach`: `await initDb()` + `migrate(getDb(), { migrationsFolder: "./src/db/migrations" })`; tokens via `POST /api/auth/login` + `app.inject()`; isolation checks use foreign IDs → 404. Vault tests use own temp roots (`configureVaultRootForTests`) and `configureVaultMigrationForTests` seams.

## Docker / Deployment

### Dockerfile (3-stage build)

1. **web-build** (node:24-bookworm-slim): `npm ci` → `npm run build` → produces `web/dist/`.
2. **server-build** (node:24-bookworm-slim): `npm ci` → `npm run build` → produces `server/dist/` (TypeScript compiled to JS).
3. **runtime** (node:24-bookworm-slim): installs the `ffmpeg` system package (audio preprocessing), `npm ci --omit=dev`, copies `dist/` from server-build, migration `.sql` files, and `public/` from web-build. Creates `/app/data` directory. Exposes port 8080.

### Docker Compose

- Single service `taskmaster` using image `ghcr.io/gregorsp/taskmaster:latest` (multi-arch arm64/amd64).
- Volume `taskmaster_data` mounted at `/app/data` for SQLite persistence.
- Environment variables from `.env` or direct values; Compose reicht alle in `.env.example` dokumentierten Laufzeitvariablen durch (`AUTO_MIGRATE`, `BACKUP_*`, `AUDIO_DIR`, `MODEL_DIR`, `FFMPEG_PATH`, `TRANSCRIBE_*`, `VAULT_DIR`, AI-Drosselung, Agent-TTL).
- Healthcheck: HTTP call to `/api/health`.
- `restart: unless-stopped`.
- Backup/Restore/Purge: `docs/operations/backup-restore-purge.md` (DB, Vault, Audio und Avatare gemeinsam sichern; Klartextgrenze beachten).

### CI/CD

- **`.github/workflows/ci.yml`**: Runs on push to `main` and PRs. Three jobs: `server` (build + test), `web` (build only), `docker` (Multi-Arch-Build linux/amd64+arm64 ohne Push, amd64-Image laden und mit `scripts/docker-smoke.mjs` im Container prüfen). Uses Node.js 24.
- **`.github/workflows/docker-publish.yml`**: Builds and pushes the multi-arch Docker image to GHCR.
- **Lokaler Docker-Stand dieser Entwicklungsmaschine:** Docker Desktop startet nicht (Registry-Key/`linuxkit iso path`); `docker compose config` ist grün, der Container-Smoke erfolgt in CI, `scripts/docker-smoke.mjs` wurde lokal gegen `dist` verifiziert.

### GHCR image

- `ghcr.io/gregorsp/taskmaster:latest` (multi-arch arm64/amd64).
- Built by GitHub Actions on push to main.
- Local build fallback: `docker compose up -d --build` uses the Dockerfile directly.

### Deployment modes

- **Normal mode**: All API routes registered, frontend served from `public/`.
- **Maintenance mode**: Only `/api/migration` + `/api/auth`; frontend shows `MigrationPage`. The route table is fixed at boot, so after successful migration the route fires `onMigrationDone` (`saveDb()` + `process.exit(0)` in `index.ts`) and Docker `restart: unless-stopped` brings the full route set back. `MigrationPage` polls `/api/health` and reloads when `migrationRequired=false` (without restart policy it stays down; page notes that after 90 s).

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
