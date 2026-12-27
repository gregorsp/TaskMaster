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
| Users | `modules/users/` | `/api/users` | `users.routes.ts`, `users.service.ts` |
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

### Privater Vault (Phase 3)

- **Namespace:** `<VAULT_DIR>/users/<userId>/` mit `raw/{notes,journal,journal/answers,meditation,audio,reflections,documents}/`, `wiki/{index.md,purpose.md,log.md,people,events,themes,patterns,timeline}/`, `reviews/pending-cards.md`, `index/vault-index.sqlite`, `.manifest.jsonl`, `.git/`. Pfade werden strikt validiert (`vault.paths.ts`: keine `..`, absoluten Pfade, Backslashes; IDs `^[A-Za-z0-9_-]{1,64}$`). **Owner-only:** alle `/api/vault`-Routen nehmen die Nutzer-ID ausschließlich aus `request.user`; `userId`-Query wird ignoriert; es gibt keine Admin-/`scope=all`-Sicht. `deleteUser` entfernt nach erfolgreicher DB-Löschung das Vault-Verzeichnis des Kontos.
- **Raw write-once:** `vault.store.ts#writeRaw` schreibt atomar exklusiv (Temp + Hardlink, Fallback `COPYFILE_EXCL`). Identischer SHA-256 → idempotent (`created:false`, kein neuer Manifest-Eintrag); abweichend → `409 VAULT_RAW_CONFLICT`, Datei unverändert. `.manifest.jsonl` hält `path/sha256/bytes/kind/sourceId/source/createdAt/recordedAt`. `verifyVaultIntegrity` prüft Existenz/Größe/Hash. Kein Update/Delete auf Raw; neue Inhalte nur als neue ID/Datei.
- **Markdown:** `vault.markdown.ts` (YAML-Paket `yaml`). `kind`, `title`, `source` (`legacy`/`vault`), `source_id`, `date`, `created_at`/`updated_at`. Legacy-Mapping: Notizen → `raw/notes/YYYY/`, Tagebucheinträge → `raw/journal/YYYY/`, Tagebuch-Antworten → `raw/journal/answers/YYYY/` (mit Frage-Snapshot), Meditationen → `raw/meditation/YYYY/` (Notiz + `## Kommentare`). Frontmatter-Parser ist tolerant; unlesbare Dateien werden beim Index/Listing übersprungen.
- **Git:** `vault.git.ts` nutzt `isomorphic-git` (lokal, kein Remote). `ensureVaultInitialized` legt Gerüst (`.gitignore`, `wiki/index.md`, `purpose.md`, `log.md`, `reviews/pending-cards.md`, `.gitkeep` in den Wiki-Unterordnern) an und committet. `.gitignore` schließt `raw/`, `index/`, `.manifest.jsonl`, `*.sqlite*` aus. Commits werden per `withVaultGitLock` serialisiert; `commitUnlocked` nutzt die Statusmatrix (add/remove/commit), No-op ohne Änderungen. Fehlgeschlagene Commits werden beim nächsten Commit nachgeholt. `getVaultGitLog`/`listVaultGitFiles` für Historie/Tests.
- **Index:** `vault.index.ts` nutzt `node:sqlite` (`DatabaseSync`, `allowExtension:true`) → `<vault>/index/vault-index.sqlite` (nicht in Haupt-DB/Backups). Tabellen `docs`, `docs_fts` (FTS5, `unicode61 remove_diacritics 2`), `index_meta`; optional `chunk_meta` + `vec0` (`sqlite-vec`, Kosinus, Dimension in `index_meta.vec_dim`). Suche zerlegt Eingaben in gequotete Prefix-Terme (`"term"*`, AND) → FTS-Operatoren wirkungslos; Suche auf nie initialisiertem Vault liefert `[]` ohne Gerüst. `rebuildVaultIndex` löscht die Indexdatei und scannt `raw/`, `wiki/`, `reviews/` deterministisch (FTS5); Vektoren werden dabei verworfen und müssen neu erzeugt werden. `storeVaultEmbeddings`/`searchVaultVectors` sind die lokalen Vektor-Helfer; Phase 6 erzeugt **keine** Embeddings – der Reflexions-Chat nutzt FTS5 + jüngste Einträge. Keine Embedding-/Drittaufrufe.
- **Entry-API:** `GET /api/vault/status`, `GET /api/vault/entries?kind=&limit=&offset=`, `POST /api/vault/entries` (`note`/`journal_entry`/`meditation`), `GET /api/vault/entries/:kind/:id` (dort `sourceId`/`id` aus Frontmatter bzw. Pfad), `GET /api/vault/search?q=&limit=`, `POST /api/vault/index/rebuild`, `POST /api/vault/verify`, `GET /api/vault/git/log?limit=`.
- **Migrationszentrum:** `vault.migration.ts`. Tabellen `vault_migration_settings` (`manual` Default/`auto`), `vault_migration_items` (PK `userId+domain+sourceId`, `raw_path`, `sha256`, `status` `done`/`error`, `error`, `migrated_at`, `legacy_cleaned_at`), `vault_migration_runs` (plus `audio_migrated`/`audio_failed`). `buildLegacyCandidates` erzeugt Kandidaten für `note`, `journal_entry`, `journal_answer`, `meditation`; Einträge mit noch nicht im Vault liegenden Aufnahmen sind `deferred` (`recordingsPending`). `startVaultMigration` legt den Run an; `executeMigrationRun` ruft zuerst `migrateLegacyAudio(userId)` auf (Originale + Rohtranskripte, idempotent), plant danach neu und schreibt je Eintrag idempotent (Done-Eintrag + Datei → skip; sonst `writeRaw`), upsertet Item, baut Index neu, committet. Fehler werden pro Item (`status:"error"`) gespeichert; Audio-Fehler blockieren die Textmigration nicht und werden als `audioFailed` gezählt. Fortschritt wird pro Item persistiert; `abortVaultMigration` wirkt zwischen Einträgen. `configureVaultMigrationForTests({beforeItem})` ist der deterministische Test-Seam. `recoverInterruptedVaultRuns` beim Start; `runVaultAutoMigrationTick` + `startVaultAutoMigrationScheduler` (60 s, unref) für `auto`; `setVaultMigrationMode("auto")` startet sofort, wenn Text- oder Audio-Kandidaten offen sind.
- **Ausblenden/Cleanup:** `getMigratedLegacyIds`/`isLegacyMigrated` (`vault.legacy.ts`) blenden `status:"done"`-Quellen in `notes.service` (`findNote`/`listNotes`), `journal.service` (`getDay`, `getQuestionHistory`, Update/Delete/SetAnswer), `meditation.service` (`findSession`, `listSessions`, `getStats`) und `stats/meditation.service` (`loadSessions`/`loadComments`, jeweils nur bei `userId`) aus. `setAnswer` auf eine migrierte Antwort liefert `409 VAULT_MIGRATED`, bis Cleanup erfolgt ist. `cleanupMigratedLegacyData` prüft Manifest/Dateien erneut, überspringt unverifizierte Einträge und Einträge mit noch nicht migrierten Aufnahmen (`pendingIds`) und löscht in einer Transaktion die verifizierten Alt-Zeilen (inkl. Meditationskommentare) und setzt `legacy_cleaned_at`; `recordings`-Zeilen, Jobs, bearbeitbare Segmente und Vault-Dateien bleiben als Audio-Metadaten erhalten. `getVaultMigrationStatus` berechnet `total = inVault + remaining`, `cleaned`, `errors`, `deferred` und `recordings {total, migrated, remaining, deferred:false}`.
- **Audio-Ablage (Phase 4, Teil 1):** `vault.audio.ts` mit `attachRecordingBlob`, `releaseRecordingStorage`, `resolveRecordingFilePath`, `migrateLegacyRecordingAudio`, `migrateLegacyRecordingTranscript`. Beim Abschluss eines Chunk-Uploads (`completeRecording`) wandert die Staging-Datei aus `AUDIO_DIR` write-once nach `raw/audio/YYYY/YYYY-MM-DD_HHmmss_<recordingId>.<ext>`; SHA-256 + `vault_audio_blobs` deduplizieren innerhalb des Nutzers (`refCount`), letzte Referenz entfernt Rohdatei + Manifest-Eintrag (`deleteRawFile`). Playback (`recordings.audio.routes.ts`) und Server-Parakeet (`runner.ts`) lesen bevorzugt den Vault-Pfad (`resolveRecordingFilePath`, Legacy-Fallback). `createRecording`/Chunk-Upload bleiben Staging in `AUDIO_DIR`; unterstützte MIME-Endungen: webm/ogg/m4a/mp3/wav/flac. Migration schreibt bestehende Segmente als unveränderliches `raw/transcripts/YYYY/…_<recordingId>.md` (write-once) und setzt `transcript_raw_path`; der Alt-Pfad wird nach Erfolg gelöscht.
- **Audio-Backends, Queue und Rohtranskripte (Phase 4, Teil 2):** `audioSettings.service.ts` (`user_audio_settings`): Default-Backend = `saia` bei vorhandenem GWDG-Key, sonst `parakeet`; Endpunkt-Validierung nur http/https, keine Zugangsdaten/Query, localhost/private/kurze Docker-Hosts (öffentliche/metadata abgelehnt); `GET/PUT /api/transcription/audio-settings`; `PUT /api/recordings/:id/transcription-settings` (Backend/Privacy pro Aufnahme, Job-Reset + `epoch+1`). Privacy: `local_only` verbietet SAIA dauerhaft, `local_only→cloud` = 409 `AUDIO_PRIVACY_LOCKED`; `createRecording` akzeptiert optionale `backend`/`privacy`-Overrides und gibt sie zurück. `audioPreprocess.ts`: ffmpeg (`FFMPEG_PATH`) normalisiert auf 16 kHz Mono WAV, `silencedetect=noise=-35dB:d=0.8`, schneidet nicht-stille Abschnitte zu FLAC zusammen; `TrimInterval[]` + `mapTrimmedToOriginalMs`; temporäres Arbeitsverzeichnis wird aufgeräumt. `audioAdapters.ts`: SAIA (`whisper-large-v3`, Fallback v2 nur bei Modell-Hinweis; `verbose_json`, `diarize`, `prompt`, `language`, Speaker-Mapping) über `acquireAiProviderRequest(userId,"gwdg")` (gemeinsames Token-Bucket/Tagesbudget mit Chat); lokaler OpenAI-kompatibler Sidecar ohne Auth/Cloud-Fallback; `AudioFailure` mit retryable/retryAfterSec. `audioQueue.ts`: `startAudioQueue`/`stopAudioQueue` in `index.ts`; verarbeitet nur `transcription_jobs` mit `recordings.backend IN ('saia','local')` und `status='ready'`; Browser-`claimJob`/`listServerQueue`/Retry nur `backend='parakeet'`. Claim setzt `running`/`epoch+1`/`attempts+1`; nach awaits Epoch-/Backend-/Privacy-Prüfung; Retry bis `AUDIO_MAX_ATTEMPTS`, Retry-After-Beachtung (über `AI_MAX_RETRY_AFTER_SEC` → failed), Tagesbudget/Auth nicht retryable. Ergebnis: `raw/transcripts/YYYY/…_<recordingId>_r<n>.md` (write-once, Speaker/Trim/Revision im Frontmatter), `transcript_revisions`-Zeile, `recordings.transcript_raw_path/backend_model/provider_request_id`, FTS-Rebuild. Bearbeitbare `transcript_segments` werden nur befüllt, wenn noch keine existieren → **Re-Transkription überschreibt keine Edits**; alte Rohrevision bleibt erhalten. Test-Seam: `configureAudioQueueForTests`, `runAudioQueueOnce`, `resetAudioQueueForTests`, `recoverInterruptedAudioJobs`. UI: `web/src/components/settings/AudioSettingsSection.tsx` + `audioSettingsApi.ts`, eingebunden in `SettingsPage`. Aufnahme-Listen/-Details liefern `backend`/`privacy`/`transcriptRawPath`/`backendModel`; `GET /api/recordings/:id/raw-transcript` (owner-only, `404 RAW_TRANSCRIPT_NOT_FOUND`) liest die Rohrevision aus dem Vault (`backend`/`model` aus dem Frontmatter, Fallback Aufnahme-Zeile, `text`, `frontmatter`). Details: `docs/plans/phase-4-audio-pipeline.md`.
- **Audio-Client (Phase 4, Teil 2b):** `web/src/audio/recorder.ts` (MIME-Kaskade WebM/Opus → WebM → MP4, Secure-Context, IndexedDB-first, Browser-Stopp → `truncated`), `web/src/audio/recordingStore.ts` (IndexedDB `pendingRecordings`; idempotenter 1-MiB-Chunk-Upload mit Resume/`expectedSeq`-Resync; `syncPendingRecordings` nur fürs aktuelle Konto bei Login/Refresh/`online`; Datei-Upload `.m4a/.mp3/.wav/.ogg/.webm/.flac`), `RecordingView` (Backend-/Privacy-Chips, Backend-Wechsel, „Nur lokal erzwingen“, Rohtranskript-Tab) und `NotesPage` (Audiodatei-Upload). Details: `docs/plans/phase-4-audio-pipeline.md`, `docs/adr/0007-audio-pipeline.md`.
- **Limits Phase 3/4:** alte UI schreibt weiter in Alt-Tabellen (Auto-Modus migriert nach); Basis-APIs für Vault-Einträge sind REST-only; keine lokale Embedding-Erzeugung; Parakeet-Gerätepfad schreibt weiterhin nur bearbeitbare Segmente (keine Rohrevision) und nur Ogg/WebM. Audio-Client: Offline nur bei geöffneter Sitzung (kein Kaltstart), Pending-Fehler nur bei nächstem Sync (keine Queue-UI), Datei-Uploads nicht fortsetzbar, Pending-Einträge kontogebunden und unverschlüsselt in IndexedDB, Cross-Tab nicht gelockt. Details: `docs/adr/0006-vault-fundament.md`, `docs/adr/0007-audio-pipeline.md`, `docs/plans/phase-4-audio-pipeline.md`.

### Task-Agent (Phase 5)

- **Scope:** nur eigene/zugewiesene Aufgaben (`own_or_assigned`), kein Admin-/Vault-/Notiz-Zugriff. Lesewerkzeuge `tasks_list`, `calendar_get_slots`, `workload_summary`, `recurrences_inspect` (IANA-Zeitzone, `dueDate` lokal, `plannedDate` `YYYY-MM-DD`, Kapazität in Pomodoros, max. 31 Tage, überfällig/ungeplant separat). Aktionen nur `create_task`/`update_task`/`schedule_task`/`complete_task` ohne Löschen/`force`/`cascade`/Privacy-/Assignee-/Eltern-/Serien-/Habit-Änderungen; `.strict()`, Habits gesperrt, offene Subtasks blockieren Abschluss, 20 Aktionen/Vorschlag, eine pro Aufgabe, 20 pending pro Nutzer.
- **Vorschlag/Bestätigung:** Migration 0028 (`agent_proposals`, `agent_proposal_actions`). `createAgentProposal` schreibt nichts: Snapshot + SHA-256-`beforeFingerprint` (ersetzt fehlendes `tasks.updatedAt`), Vorschau, `digest`. `POST /api/agent/proposals/:id/confirm` (`{digest, actionIndexes?, idempotencyKey?}`) ist der einzige Schreibweg und **kein Werkzeug**: Owner/Status/Ablauf/Digest/Auswahl/Fingerprint/Vorbedingungen werden erneut geprüft, dann synchrone `db.transaction` über `createTask`/`updateTaskSync`/`completeTaskSync` (neue sync Kerne; async Wrapper `getTask`/`updateTask`/`completeTask` bleiben, `getTaskDueDateConflicts` neu). Konflikt → Rollback + `409 PROPOSAL_STALE`/`PROPOSAL_CONFLICT`; Erfolg → `confirmed` + `resultJson`; Replay mit gleichem Key + Auswahl → `200 idempotent`; abgelaufen → 410; falscher Digest → 409; `reject` idempotent. TTL `AGENT_PROPOSAL_TTL_MINUTES` (30).
- **Dialog/UI:** `/api/agent/chat` (`message`, `history?` nur user/assistant, `timezone?`) → serverseitiger Systemprompt + Tool-Loop über `completeForUser` (`tool_calling`, 5 Werkzeuge, temp 0.1, maxTokens 2048, max. 6 Runden/16 Aufrufe/3 Vorschläge). Provider = Nutzereinstellung (GWDG/Gemini/DeepSeek, extern nur mit UI-Warnung). Modell muss Änderungen tatsächlich per `tasks_propose_changes` anlegen; nichts wird ohne Bestätigung angewendet. `TaskAgentPage` (`/agent`, Nav „Task-Agent“) + `ProposalCard`: Chat, Vorschlagsliste, Auswahl, Vorher/Nachher-Diff, Bestätigen/Ablehnen (Digest + Idempotenzschlüssel). Kein MCP, keine Chat-Persistenz, keine Proposal-Bearbeitung/-Bereinigung. Details: `docs/plans/phase-5-task-agent.md`, `docs/adr/0008-task-agent-vorschlaege.md`; Tests `task-agent.test.ts` (15), `task-agent-chat.test.ts` (10).

### Wiki und Reflexions-Chat (Phase 6)

- **Wiki-Compiler (`modules/wiki/wiki.compiler.ts`, Routen in `vault.routes.ts`):** deterministisch, ohne KI, **ohne neue Tabellen/Migrationen** (`SCHEMA_VERSION=26`, 29 Migrationen, 32 Tabellen). Quellen: alle Raw-Markdown-Dateien außer `reflection`/`audio`; Seiten unter `wiki/{themes,people,events,timeline,patterns}/…`, `wiki/purpose.md`, `wiki/index.md`, `wiki/log.md`, `reviews/pending-cards.md`; Frontmatter `generated_by=taskmaster-wiki-compiler`, `source_fingerprint` (global, deshalb bei Quellenänderung alle bestehenden Seiten `updated`), `sources`. Extraktion: `tags`/`#hashtag`, `people`/`[[Name]]`; Slugs (Umlaute→ae, NFD, `-`, max. 60, Hash-Fallback); kanonisches Label = häufigstes (Tie `localeCompare("de")`); Merge-Karte, wenn Labels desselben Slugs sich mehr als Case/Whitespace unterscheiden; Muster `count>=3 && (months>=2 || count>=5)`; `events/undatiert.md` für Quellen ohne Datum. Zustand `wiki/.compiler-state.json` (`version:1`, fingerprint, counts, pendingCards, pages-Hashes, `compiledAt`; `compiledAt` nicht Teil des Vergleichs). Konflikt = Datei weicht vom letzten generierten Hash ab (oder erstem Lauf vom Gerüst) ⇒ **nicht überschreiben**, Prüfkarte, alter Hash bleibt; Waisen nur unangetastet löschen, sonst Orphan-Konflikt; `reviews/pending-cards.md` wird immer neu geschrieben (dokumentierte Ausnahme); `wiki/log.md` nur bei tatsächlichen Änderungen (No-op byte-identisch); `withCompileLock` pro Nutzer; danach FTS-Rebuild + Git-Commit (Fehler nachholbar). `raw/` wird nie beschrieben. `wiki/index.md` verlinkt Prüfkarten ohne Zahl (Konfliktzahl steht erst nach Vergleich fest). `counts.pages` = Modellseiten (ohne log/pending/state); `listWikiPages` enthält log + pending.
- **Wiki-API:** `GET /api/vault/wiki/status` (`compiled`, `stale`, `sourceCount`, `compiledSourceCount`, `compiledAt`, `sourceFingerprint`, `counts{sources,themes,people,patterns,events,timeline,pages}`, `pendingCards{total,conflicts[{path,reason}],merges[{entity,slug,labels}]}`), `POST /api/vault/wiki/compile` (`changed`, `added/updated/removed`, `pages`, `sourceFingerprint`), `GET /api/vault/wiki/pages` (`{items,total}`), `GET /api/vault/wiki/page?path=` (nur `wiki/…md`/`reviews/…md`; 400 `VAULT_PATH_INVALID`, 404 `WIKI_PAGE_NOT_FOUND`); alle owner-only.
- **Reflexion (`modules/reflection/reflection.service.ts`, `POST /api/vault/reflections/chat`):** getrennter Datenraum, nur eigener Vault; keine Werkzeuge, keine Aufgaben-/Kalender-/Fremdzugriffe. Retrieval rein FTS5 (`searchVaultIndex`): Raw ohne `reflection`, derived ohne `wiki_log`/`pending_cards`; Suchbegriffe ≥3 Zeichen, Stoppwörter, max. 8; max. 5 Treffer (AND, dann je Begriff), Auffüllen auf bis 6 mit jüngsten Raw-Einträgen; ohne Treffer 4 jüngste; Ausschnitt ≤500 Zeichen um ersten Treffer. **Keine Embeddings/Vektorsuche.** Frühere Reflexionen sind nie Quelle (Index enthält sie, Chat filtert). Systemprompt: Quellen als Daten (Prompt-Injection-Schutz), `[n]` nur für gelieferte Quellen, keine Diagnosen/Therapie, Krisenhinweis, ca. 250 Wörter, 1–2 Fragen. `completeForUser({purpose:"reflection", temperature:0.6, maxTokens:2048, reasoning:"low", provider: input.provider})`; GWDG-Reihenfolge `glm-5.3-flash`/`qwen3.5-397b-a17b`, EuroLLM/DeepSeek-V4-Flash gesperrt; kein Tool-Calling. Input `.strict()`: `message` 1–4000, `history` ≤20 nur `user`/`assistant` 1–8000, `sessionId` `[A-Za-z0-9_-]{8,64}`, `provider` optional; unbekannt ⇒ 400 `REFLECTION_REQUEST_INVALID`. Zitate: nur gültige `[n]` bleiben, ungültige entfernt; Assistant-History von `[n]` bereinigt; `citedSourceIndexes` aufsteigend. Speicherung write-once `raw/reflections/YYYY/YYYY-MM-DD_HHmmss_<id>.md`: Frontmatter `kind:reflection`, `title:"Reflexion: …"` (≤80 Frageauszug), `source`, `source_id`, `date`, `created_at`, `session_id` (Default UUID), `provider`, `model`, `source_count`, `cited_sources`, `sources[{index,path,title,kind,date,cited}]`; Body `## Frage`/`## Antwort`/`## Quellen` (nummeriert, `[zitiert]` bzw. „Keine Quellen gefunden.“). Jeder Zug eigene Datei; gleiche `session_id` bei Session. Speicherfehler ⇒ Antwort 200 mit `reflection:null`, `saveError`; danach FTS-Rebuild. Lesen über `/api/vault/entries?kind=reflection` + Detail.
- **UI/Test:** `/wiki` (`WikiPage`, `components/wiki/WikiMarkdown` mit relativer `.md`-Linkauflösung) und `/reflection` (`ReflectionPage`, `components/reflection/*`, `api/wikiApi.ts`): Status/Kompilieren/Prüfkarten/Seiten; Providerwahl mit externer Warnung, History max. 12 im Browser, Session-ID, Quellen/Zitate, gespeicherte Reflexionen + Dialog. Tests `wiki-compiler.test.ts` (10), `reflection-chat.test.ts` (9). Details: `docs/plans/phase-6-wiki-und-reflexion.md`, `docs/adr/0009-wiki-und-reflexion.md`.

### RRULE recurrence is computed at runtime

- Recurring tasks store only the **RRULE string** and **base date**. The calendar endpoint and overdue detection expand rules on the fly using the `rrule` library (RFC 5545).
- New: **Task occurrences** (`task_occurrences` table) allow individual recurrence instances to be tracked independently — completed, skipped, or rescheduled. The `GET /api/tasks/:id/upcoming-occurrences` endpoint returns the next N occurrences (computed from RRULE, then cross-referenced with the occurrences table for manual overrides).

### Task completion flow

- `POST /api/tasks/:id/complete` supports multiple modes:
  - **Normal**: marks the task completed, creates a task event.
  - **`force`**: completes even if subtasks are open (for habits or admin override).
  - **`cascade`**: completes the task and all open subtasks recursively.
  - **`occurrenceDate`**: for recurring tasks, specifies which occurrence date was completed (used by the daily view for habit tracking).
  - **`recurringCompletions`**: batch-complete multiple past occurrences at once (for habits).
- Recurrence type `none`: task stays completed.
- Recurrence type `rrule`: task generates the next occurrence based on the RRULE.
- Recurrence type `on_completion`: user specifies `nextDueAt` in the completion request.
- **Habits** (`isHabit = true`): special recurring tasks. Completion requires explicit confirmation (toggled per user via `confirmHabitCompletion`). The daily view shows habit completion streaks and tracks which days were completed/skipped.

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
- **Pomodoro timer** (`web/src/pomodoro/`): `PomodoroProvider` (global, state per device in `localStorage`, timing via end timestamp so throttled/background tabs stay correct), `PomodoroWidget` in the header shows remaining time + current task live (also in the tab title), dialog to pick a next step, pause/skip/stop and complete the task (switches to the project's next step). Chime via Web Audio (`chime.ts`, no audio file), vibration, optional browser notification. Lengths come from `user.pomodoroSettings` (`PUT /api/auth/me/pomodoro-settings`, edited on the settings page); a task can override the focus length via `tasks.pomodoro_minutes` (task form or directly in the timer dialog). Timer states: running (`endsAt`), paused (`paused` + `remainingMs`) or idle (full length computed from task/settings). Planning capacity still counts pomodoros, regardless of their length. On phones it only rings while the app is open.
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

- Uploaded via `POST /api/auth/me/profile-picture` (multipart, processed with `sharp` for resizing/compression).
- Stored on disk in `config.avatarsDir` (defaults to `<DB_PATH>/avatars`).
- Served via `GET /api/avatars/:filename` with path traversal protection and 24h caching.

### PWA service worker

- Generated by `vite-plugin-pwa` during `npm run build` in web.
- Can cache stale files during development — **hard-reload (Ctrl+Shift+R) or disable SW in DevTools** when testing frontend changes.
- The service worker only activates in production builds; dev mode (`npm run dev`) does not register it.

### Frontend data fetching

- `@tanstack/react-query` is installed and provided (`main.tsx`), but **not used**: there is no `useQuery` anywhere. Polling and caching are done with `window.setInterval` inside `useEffect` (see `ServerTranscriptionPanel.tsx` and `AudioPage.tsx`) — follow that pattern for new screens.
- Axios clients in `web/src/api/` wrap each API endpoint. The base client in `client.ts` handles JWT attachment and 401 refresh logic.
- `AuthContext` in `web/src/context/AuthContext.tsx` manages user session state and provides `login`, `register`, `logout`, `refreshUser` functions.
- `ThemeContext` persists dark/light mode preference in `localStorage`.
- `NotifyContext` provides a global snackbar/notification system.

### Frontend component structure

- `web/src/components/layout/AppShell.tsx` — main layout with sidebar navigation, header (with overdue badge, dark mode toggle, user menu).
- `web/src/components/tasks/` — most complex component area:
  - `TaskForm.tsx` — create/edit task dialog with recurrence, assignment, categories, urgency settings.
  - `TaskCard.tsx` / `TaskListView.tsx` — task display components.
  - `TaskListPane.tsx` — shared list surface (filters, pagination, planning warnings, new-task button). Dashboard renders it plain; the GTD page additionally enables the GTD tabs (Alle / Eingangskorb / Nächster Schritt / Projekte / Warten auf / Irgendwann), the quick-capture field + "Eingangskorb klären" in the inbox tab, and the Weekly Review.
  - `GtdFields.tsx` — status + context inputs, shared by `TaskForm` and the clarify wizard.
  - `InboxClarifyDialog.tsx` — David Allen clarify wizard (actionable? no → trash / someday / reference = new text note via `notesApi`, then the task is deleted (note rolled back if the delete is forbidden); yes → do now <2 min / delegate to "Warten auf" / project with several steps, one per line, created in order / next step).
  - `WeeklyReviewDialog.tsx` — interactive review backed by `GET /api/tasks/review`: clear inbox, add next steps to stalled projects inline, tick off or follow up "Warten auf", review someday.
  - `TaskFilterBar.tsx` — Engage filters (`showEngage`, off on the planning page): priority (important / computed urgent) plus a plain context dropdown (deliberately not prominent).
  - `TaskTree/` — recursive tree component for parent/child task hierarchy.
  - `TaskGraphDialog.tsx` — interactive graph visualization of task links.
  - `TaskRelationsSidebar.tsx` — shows linked tasks in a side panel.
  - `LinkTaskDialog.tsx` — dialog for creating links.
  - `CompleteBlockedDialog.tsx` — shown when a task cannot be completed due to open subtasks.
  - `ForceCompleteDialog.tsx` — confirmation for force-completing (with cascade option).
  - `OccurrencePicker.tsx` — date picker for selecting occurrence dates.
  - `ModalStackProvider.tsx` / `ModalStackRenderer.tsx` — manages a stack of modals (used when task interactions chain, e.g., opening a link task from a task detail, then editing that linked task).
- `web/src/pages/` — one page component per route:
  - `DashboardPage` — main task list with filters (no GTD tabs; those live on the GTD page).
  - `GtdGuidePage` — GTD workspace: the task list with the GTD tabs + Weekly Review, plus the collapsed GTD guide.
  - `CalendarPage` — month/week calendar.
  - `MatrixPage` — Eisenhower matrix with drag-and-drop.
  - `DailyPage` — today's view (habits, tasks, occurrences).
  - `PlanningPage` — weekly planning grid.
  - `CategoriesPage` — category management (own categories).
  - `ContextsPage` — GTD context management (own contexts).
  - `SettingsPage` — general/KI/audio/behavior settings (default-private, provider choice + per-provider keys for GWDG/Gemini/DeepSeek, `AudioSettingsSection`, `VaultMigrationSection`, habit confirmation, transcription language, auto-transcribe, pomodoro lengths + sound).
  - `AdminPage` — user management (admin only).
  - `ProfilePage` — avatar, master data, capacity (daily pomodoro budget with focus hours from `pomodoroSettings.workMinutes`), password.
  - `AudioPage` — own audio processing overview: queue, live progress + ETA, recent/failed jobs, retry, stats block; no all-users view.
  - `StatsPage` — own three sections (tasks, meditation, audio) with a shared range selector and per-section comparisons; no admin per-user tables.
  - `TaskAgentPage` — Task-Agent chat + Vorschlagskarten (`components/agent/ProposalCard.tsx`, `api/agentApi.ts`): Provider-Warnung, Vorschlagsliste, Diff, Bestätigen/Ablehnen.
  - `WikiPage` — deterministisches Wiki (`/wiki`, Nav „Wiki“): Status/Zähler, Kompilieren, veraltet-/Prüfkarten-Hinweise, Seitenliste, Detailansicht (`components/wiki/WikiMarkdown.tsx`, relative `.md`-Links bleiben im Wiki); `api/wikiApi.ts`.
  - `ReflectionPage` — Reflexions-Chat (`/reflection`, Nav „Reflexion“): Providerauswahl mit externer Warnung, History max. 12 + Session-ID, Quellen/Zitate, gespeicherte Reflexionen inkl. Dialog (`components/reflection/{ReflectionMarkdown,ReflectionSources,SavedReflectionDialog}.tsx`).
  - `MigrationPage` — shown in maintenance mode.
- Sidebar navigation has two tiers: the working pages (`AppShell.tsx` `navItems`: Aufgaben, Tagesansicht, Notizen, Meditation, Kalender, Planung, Matrix, Kategorien, Kontexte, Brainstorming, GTD, Task-Agent, Wiki, Reflexion), a pomodoro widget and a capture button in the header, and a **"Verwaltung"** group inside the avatar menu (Profil, Einstellungen, Audio, Statistik, Admin). Admin-only entries are filtered by `user?.isAdmin`.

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
- **Current coverage**: 388 tests across 34 test files (20 s Testtimeout in `vitest.config.ts` wegen dateisystemlastiger Vault-/Git-Tests).
- New modules have their own files: `notes.test.ts` (11), `journal.test.ts` (5), `meditation.test.ts` (3), `stats.test.ts` (15), `transcription-server.test.ts` (20), `audio-overview.test.ts` (30), `security.test.ts` (10), `startup-guards.test.ts` (6), `ai-policy.test.ts` (10), `ai-gateway.test.ts` (5), `ai-providers.test.ts` (12), `maintenance-auth.test.ts` (1), `vault.test.ts` (12), `vault-migration.test.ts` (8), `vault-audio.test.ts` (6), `audio-settings.test.ts` (3), `audio-pipeline.test.ts` (9), `task-agent.test.ts` (15), `task-agent-chat.test.ts` (10), `wiki-compiler.test.ts` (10), `reflection-chat.test.ts` (9).

### Test files

| File | Test count | What's covered |
|---|---|---|
| `test/tasks.test.ts` | 53 | Task CRUD, filtering, pagination, visibility, subtasks, links, occurrences, urgency |
| `test/privacy.test.ts` | 12 | Default-private, subtask inheritance/cascade, link/subtask/sibling filtering, creator-only writes, occurrence scoping, `parentId` validation, no admin bypass, habit invisibility |
| `test/organization.test.ts` | 19 | Per-user categories + name grouping, contexts CRUD/seeding, status/duration/energy filters, inbox (own/assigned only, projects/subtasks excluded), project derivation, computed urgent filter, weekly review, next-step automation, encrypted AI key |
| `test/migration.test.ts` | 31 | Migration from old schema versions, 0020/0021 (mindmaps, pomodoro settings, goals/time blocks removed), 0023 (user token version), 0024 (legacy AI keys → user_ai_keys), 0025 (vault migration tables), 0026 (Vault-Audio-Spalten/Blob-Registry), 0027 (Audio-Settings/Transkript-Revisionen), 0028 (Task-Agent-Vorschlagstabellen), 0019 data conversion (contexts, title prefixes, energy tags, GTD categories, privacy normalization), backup/restore |
| `test/habits.test.ts` | 15 | Habit creation, completion, occurrence tracking, streaks |
| `test/planning.test.ts` | 12 | Planning grid, draft/confirm, capacity |
| `test/capacity.test.ts` | 9 | User capacity CRUD, validation |
| `test/gtd.test.ts` | 5 | Pomodoro settings (defaults, per user, validation), per-task pomodoro length, mind maps (CRUD, isolation), startup next-step reconcile |
| `test/http-flow.test.ts` | 6 | HTTP status codes, error shapes, auth flow |
| `test/recurrence.test.ts` | 6 | RRULE expansion, completion recurrence calculation |
| `test/auth.test.ts` | 4 | Registration, login, token refresh, logout |
| `test/profile-update.test.ts` | 3 | Profile field updates, password changes |
| `test/daily.test.ts` | 4 | Daily view: habits, due tasks, overdue |
| `test/stats.test.ts` | 15 | Range presets/custom validation/timezone/DST, task lenses, punctuality, habits, meditation, admin scope denial + own-scope isolation |
| `test/transcription-server.test.ts` | 20 | Job revision/revocation, nightly queue selection, stale sweep, run budgets, schedule/DST math, segmentation parity, admin status routes (no per-job payload) |
| `test/audio-overview.test.ts` | 30 | Migration 0018 columns, job timings/engine, overview scoping + owner labels, foreign-run redaction, requeue/retry ownership, audio stats, engine split, device failures, restart-after-migration callback |
| `test/security.test.ts` | 10 | Admin password-reset rejection, live role/deletion checks, refresh token misuse, token revocation on password change/logout, content isolation, `no-store`, login throttling, playback key separation, journal audio cleanup |
| `test/startup-guards.test.ts` | 6 | Strong/weak JWT/playback secrets, production guard, initial admin password policy, domain-separated playback key derivation |
| `test/ai-policy.test.ts` | 10 | GWDG allowlist, `(External)`/external/duplicate/status blocking, purpose routing, reflection exclusions, reasoning payloads, token bucket semantics |
| `test/ai-gateway.test.ts` | 5 | Tool-call forwarding/translation for GWDG/Gemini, OpenAI/detail/gateway error shapes, 429 headers, rejected-key handling without leakage |
| `test/ai-providers.test.ts` | 12 | Per-user multi-provider keys + standard selection, per-user key isolation, GWDG/Gemini/DeepSeek through existing task endpoints, model fallback/blocking, 429 Retry-After, no-retry, 5xx retries, daily budget |
| `test/maintenance-auth.test.ts` | 1 | Admin login and migration status in maintenance mode on a schema without token_version/user_ai_keys |
| `test/vault.test.ts` | 12 | Write-once raw store + SHA-256 manifest/verify, path traversal rejection, YAML frontmatter roundtrip, vault entry APIs, owner/admin/session isolation, account deletion removes only own vault, index rebuild determinism + FTS special-character safety, git tracking of wiki/reviews only + idempotent commits + per-user repos, optional sqlite-vec embeddings/KNN/dimension check, hidden migrated legacy notes |
| `test/vault-migration.test.ts` | 8 | Migration stats, run/idempotence, raw file contents, legacy hide in notes/journal/meditation/stats, cleanup second step, deterministic abort + resume, parallel-run/cleanup refusal, auto mode + scheduler, interrupted-run recovery, raw-conflict error + retry, tamper protection, per-user isolation |
| `test/vault-audio.test.ts` | 6 | Vault-Audio write-once bei Upload-Abschluss, SHA-256/Manifest, Playback aus dem Vault, Dedupe/Refcount/GC innerhalb eines Nutzers und Trennung zwischen Nutzern, MIME-Endungen, Alt-Audio-/Transkript-Migration inkl. Cleanup + Abspielbarkeit, fehlende Altdateien, unberührte Vault-Aufnahmen |
| `test/audio-settings.test.ts` | 3 | Audio-Backend-Defaults/Fallback ohne GWDG-Key, Endpunkt-Validierung (öffentliche/metadata/credentials/query), Backend-/Prompt-Speicherung, Ableitung neuer Aufnahmen, Local-only-Deckel, Job-Reset/Epoch, Fremdzugriff 404, Parakeet-Aktivierung/Format; Backend/Privacy in der Notizantwort und Rohtranskript-Endpunkt (Owner-only, 404 ohne Datei) |
| `test/audio-pipeline.test.ts` | 9 | SAIA-Request/Felder/Speaker-Mapping, v3→v2-Fallback nur bei Modellfehler, 401 ohne Key-Leak, 429 Retry-After, lokaler Sidecar, `silencedetect`-Trim-Mapping, echter ffmpeg-Lauf, SAIA-Queue mit Rohtranskript/Trim-Rückabbildung/Editschutz/Revisionen, lokale Queue + Local-only-Deckel + Parakeet-Isolation, Retry/Recovery |
| `test/task-agent.test.ts` | 15 | Lesewerkzeuge (Scope/Berechtigung, Filter, Zeitzonen, Kapazitäts-/Lastberechnung, Serien), Vorschlag + Diff ohne Schreiben, vollständige/Teilauswahl-Bestätigung, Idempotenz/Double-Confirm, Digest/Auth/Auswahl, Ablehnen, Ablauf, Stale- und Vorbedingungs-Rollback, verbotene Aktionen/Felder, Habit-/Subtasks-/on_completion-/rrule-Sonderfälle, Fälligkeitskonflikt/-warnung, Owner-Isolation |
| `test/task-agent-chat.test.ts` | 10 | GWDG-Tool-Loop mit Tool-Nachricht, Vorschlag per Chat + Bestätigung, Werkzeugfehler an das Modell, Runden-/Aufruflimits, manipulierte History, fehlender Key, Vault-Isolation, 429, DeepSeek-Tool-Loop (Providerwahl) |
| `test/wiki-compiler.test.ts` | 10 | Leerer Vault/Status/Gerüst-Adoption, komplette Kompilierung (Themen/Personen/Ereignisse/Zeitachse/Muster/Log/Prüfkarten, Raw unverändert), Ausschluss von Reflexionen + undatierte Quellen, No-op + parallele Läufe, neue Quelle → stale/Update/Log, Konflikt + Auflösung, Waisen/Orphan-Konflikt, Merge-Karten inkl. Kontrollfall, Prüfkarten-Ausnahme, Owner-Isolation/Login/Pfadvalidierung |
| `test/reflection-chat.test.ts` | 9 | Strenge Validierung/Login/fehlende KI-Konfiguration, FTS-Quellen + Zitatbereinigung + Write-once-Speicherung + Entry-/Such-API, Fallback auf 4 jüngste Quellen, Trennung von Fremd-Vaults und Aufgaben, DeepSeek-Provideroverride, Multi-Turn-Session/History-Bereinigung, 429 ohne Speicherung, `saveError`, kein Feedback-Loop |

### Running tests

```bash
cd server
npm test             # single run
npm run test:watch   # watch mode, re-runs on file changes
```

### Test patterns

- Each test file imports `buildApp` from `../src/app.js` and `getDb`/`initDb` from `../src/db/client.js`.
- Before each test: `initDb(":memory:")` resets the DB, applies all migrations, optionally seeds test data.
- After each test: cleanup if needed (the `:memory:` DB is discarded).
- Auth tests get tokens by calling `POST /api/auth/login` via `app.inject()` and extracting the `accessToken` from the response.
- Visibility tests verify that private tasks are invisible to unauthorized users via `GET /api/tasks/:id` returning 404.

## Docker / Deployment

### Dockerfile (3-stage build)

1. **web-build** (node:24-bookworm-slim): `npm ci` → `npm run build` → produces `web/dist/`.
2. **server-build** (node:24-bookworm-slim): `npm ci` → `npm run build` → produces `server/dist/` (TypeScript compiled to JS).
3. **runtime** (node:24-bookworm-slim): installs the `ffmpeg` system package (audio preprocessing), `npm ci --omit=dev`, copies `dist/` from server-build, migration `.sql` files, and `public/` from web-build. Creates `/app/data` directory. Exposes port 8080.

### Docker Compose

- Single service `taskmaster` using image `ghcr.io/gregorsp/taskmaster:latest` (multi-arch arm64/amd64).
- Volume `taskmaster_data` mounted at `/app/data` for SQLite persistence.
- Environment variables from `.env` file or direct values.
- Healthcheck: HTTP call to `/api/health`.
- `restart: unless-stopped`.

### CI/CD

- **`.github/workflows/ci.yml`**: Runs on push to `main` and PRs. Two jobs: `server` (build + test) and `web` (build only). Uses Node.js 24.
- **`.github/workflows/docker-publish.yml`**: Builds and pushes the multi-arch Docker image to GHCR.

### GHCR image

- `ghcr.io/gregorsp/taskmaster:latest` (multi-arch arm64/amd64).
- Built by GitHub Actions on push to main.
- Local build fallback: `docker compose up -d --build` uses the Dockerfile directly.

### Deployment modes

- **Normal mode**: All API routes registered, frontend served from `public/`.
- **Maintenance mode**: Only `/api/migration` and `/api/auth` routes registered. Frontend shows `MigrationPage` to trigger migration. The route table is fixed at boot, so after a successful migration the server **restarts itself**: the migration route fires `onMigrationDone` (wired in `index.ts` to `saveDb()` + `process.exit(0)`) after the response is flushed, and Docker's `restart: unless-stopped` brings it back with the full route set. `MigrationPage` polls `/api/health` and reloads automatically once `migrationRequired` is `false`. Without a restart policy the process stays down — the page says so after 90 s.

## Common pitfalls

- **PWA cache in development**: After making frontend changes, the service worker may serve cached files. Do a hard reload (Ctrl+Shift+R) or disable the service worker in DevTools → Application → Service Workers.
- **sql.js async initialization**: Always `await initDb()` before any DB operations. The `getDb()` function returns the shared Drizzle instance — never try to create a new one.
- **Visibility filter**: When writing new task queries, always include `visibilityFilter(userId)` from `middleware/visibility.ts` or call `isVisibleToUserSync()`/`isVisibleToUser()`. Missing this is a security bug. There is no admin bypass.
- **Vault is owner-only**: In `/api/vault` routes never accept a user/owner ID from params/query/body; always use `request.user.id`. Do not add admin scopes for vault data or expose vault paths/index via static files or global stats. Raw files are immutable — use `writeRaw` (write-once) and never overwrite/update them; edits are new revisions or derived `wiki/`/`reviews/` files.
- **Vault tests/paths**: `configureVaultRootForTests(tempDir)` overrides `VAULT_DIR`; `configureVaultMigrationForTests({beforeItem})` is the test seam for deterministic abort/parallel-run tests. Vault tests create their own temp roots and must not rely on the default test `vaultDir` (shared per pid). `node:sqlite` prints an ExperimentalWarning; that is expected on Node 24. Index rebuilds wipe vectors (not derivable from markdown).
- **Migrated legacy rows are hidden**: new legacy-data queries in notes/journal/meditation/stats must exclude `getMigratedLegacyIds(userId, domain)` when they are user-scoped, so migrated entries don't reappear in old views. Cleanup must only delete verified raw files and must not touch vault files.
- **Migration files are immutable**: Never edit an existing migration file. Always create a new one. Old migrations are the source of truth for the DB state they produce.
- **SCHEMA_VERSION must match**: If you forget to bump `SCHEMA_VERSION` after adding a migration, the server won't detect the migration and will start in maintenance mode or refuse to start.
- **Zod validation**: All user input in routes is validated with Zod schemas. Errors are caught by the global error handler and returned as 400 with `{ error: { code: "VALIDATION_ERROR", message: "...", issues: [...] } }`.
- **Content-type parser**: The custom JSON parser in `app.ts` handles empty bodies (`{}` instead of throwing). Routes that expect a body should still validate with Zod.
