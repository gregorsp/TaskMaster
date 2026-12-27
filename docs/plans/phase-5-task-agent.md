# Phase 5 – Task-Agent: Umsetzungsstand

**Datum:** 2026-12-27

**Branch:** `feat/private-ai-vault`

**Grundlage:** [Phase-0-Bericht](phase-0-audit-und-entscheidungen.md) (Q4, Q6, Q14),
[ADR 0005](../adr/0005-ki-provider-und-job-queue.md),
[ADR 0008](../adr/0008-task-agent-vorschlaege.md)

Phase 5 (Modul C – TaskMaster-Agent) ist umgesetzt: Werkzeuge, persistente Vorschläge,
serverseitige Diffs, Bestätigungstransaktion, Idempotenz und Web-Bestätigungskarte.
MCP bleibt bewusst optional und ist nicht Teil von v1.

## Datenmodell (Migration 0028, `SCHEMA_VERSION = 26`)

- `agent_proposals`: `id`, `user_id` (FK → `users`, Cascade), `status`
  (`pending` | `confirmed` | `rejected` | `expired` | `conflict`), `title`, `provider`,
  `model`, `base_fingerprint`, `digest`, `action_count`, `expires_at`, `created_at`,
  `resolved_at`, `confirm_key`, `selection_signature`, `result_json`, `error`.
  Indizes auf `(user_id, created_at)` und `(user_id, status)`.
- `agent_proposal_actions`: `id`, `proposal_id` (FK → `agent_proposals`, Cascade),
  `position`, `type`, `task_id` (ohne FK, damit der Vorschlag Löschungen überlebt),
  `input_json` (normalisierte Aktion), `before_json` (Snapshot), `after_json` (Vorschau),
  `before_fingerprint`, `summary`, `effects_json`. Index auf
  `(proposal_id, position)`.
- Neue Konfiguration: `AGENT_PROPOSAL_TTL_MINUTES` (Default 30, min. 1, max. 1440) →
  `config.agentProposalTtlMinutes`; in `.env.example` und `docker-compose.yml` ergänzt.
- Bestehende Aufgaben-Kernfunktionen wurden für die Transaktion in synchrone Kerne
  geteilt: `getTaskSync` (Wrapper `getTask` bleibt async), `updateTaskSync` (Wrapper
  `updateTask`), `completeTaskSync` (Wrapper `completeTask`) sowie
  `getTaskDueDateConflicts(taskId, dueDate)` für die Vorabprüfung. Kein Verhalten der
  HTTP-Routen ändert sich dadurch.

## Lesewerkzeuge (`agent.read.ts`)

Alle Werkzeuge sind strikt auf Aufgaben beschränkt, die der Aufrufer erstellt hat oder
denen er zugewiesen ist (`own_or_assigned`) – öffentliche Aufgaben anderer Nutzer und
Admin-Sichten sind ausgeschlossen. Die Nutzer-ID kommt aus der Session; `userId`- oder
`scope`-Argumente werden nicht verwendet. Kein Import von Vault-, Notiz-, Tagebuch-,
Meditations- oder Audio-Modulen.

| Werkzeug | Eingaben | Ausgabe / Semantik |
|---|---|---|
| `tasks_list` | `search`, `completed` (`open`/`completed`/`all`, Default `open`), `gtdStatus` (`next`/`waiting`/`someday`/`none`), `important`, `overdue`, `dueFrom`, `dueTo`, `plannedFrom`, `plannedTo`, `limit` (1–50, Default 20), `timezone` | DTOs mit `id`, `title`, `description` (max. 500 Zeichen), `status`, `isCompleted`, `isImportant`, `isHabit`, `dueAt`, `effectiveDueAt`, `dueDate` (lokal), `plannedDate` (`YYYY-MM-DD`), `pomodoros`, `pomodoroMinutes`, `recurrenceType`, `recurrenceRule`, `parentId`, `isProject`, `openSubtasks`, `isOverdue`, `isUrgent`, `createdAt`, `completedAt`, `lastCompletedAt`; `scope`, `timezone`, `today`, `total`, `count`, `truncated`. Sortierung: Fälligkeit, Planungsdatum, Anlage. |
| `calendar_get_slots` | `from`, `to` (Default heute … +6 Tage, max. 31 Tage), `timezone` | Tageskapazität in Pomodoros aus `users.capacity`; pro Tag `capacityPomodoros`, `usedPomodoros`, `freePomodoros`, `overloadPomodoros`, `overloaded`, `entries` (max. 25, `entriesTruncated`). Einträge `planned`/`due` für Aufgaben; explizit geplante Serienvorkommen mit `occurrenceId`/`occurrenceDate`. Zusätzlich `overdue`, `unscheduled`, `excludedHabits`, `capacityConfigured`, `note`. Geplante Aufgabe verdrängt fällige am selben Tag; keine Uhrzeitslots. |
| `workload_summary` | `from`, `to`, `timezone` | Summen (`capacityPomodoros`, `usedPomodoros`, `freePomodoros`, `overloadPomodoros`, `overloadedDays`, `openTasks`, `overdueTasks`, `unscheduledTasks`), Tageswerte ohne Eintragsliste, `overdue`/`unscheduled` (max. 20 Titel), `excludedHabits`, `capacityConfigured`. Ohne Kapazität: `capacityConfigured=false`, Kapazität 0 → Tage mit Last gelten als überlastet. |
| `recurrences_inspect` | `taskId?`, `count` (1–20, Default 5), `limit` (1–20, Default 10), `from`, `timezone` | Serien eigener Aufgaben (`rrule`, `on_completion`) oder eine einzelne Aufgabe. Vorkommen inkl. erledigt/geplant aus `task_occurrences`, `hasMore`, `nextDueAt`, `note`. `on_completion` hat keine berechenbare Serie. |

Zeitzonen: IANA-Validierung; Default `Europe/Berlin` (bzw. die vom Client gesendete
Browser-Zeitzone). `dueAt`/`effectiveDueAt` sind UTC-ISO; `dueDate` ist der lokale
Kalendertag. `plannedDate` ist die bestehende Kalenderdatum-Konvention (UTC-Mitternacht,
`YYYY-MM-DD`) und damit zeitzonenunabhängig. Datumsfilter sind inklusiv.

Sonderfälle: Habits zählen nicht als Tageslast (außer explizit geplante Vorkommen);
überfällige und ungeplante Aufgaben werden separat ausgewiesen. `own_or_assigned` wird
über `createdById = userId OR task_assignees.userId = userId` bestimmt; `openSubtasks`
und `isProject` berücksichtigen alle direkten Kinder (für die Abschluss-Vorbedingung).

## Aktionen und Ausschlüsse (`agent.schema.ts`)

- `create_task`: `title`; optional `description`, `dueAt`, `plannedDate`, `isImportant`,
  `pomodoros`, `pomodoroMinutes`, `status`. Kein `parentId`, keine Assignees/Kategorien/
  Kontexte/Serie/Habit/Privacy. Standardprivat gemäß Nutzereinstellung; Ersteller wird
  zugewiesen.
- `update_task`: `taskId`; mindestens eines von `title`, `description`, `dueAt`,
  `isImportant`, `pomodoros`, `pomodoroMinutes`, `status`. `null` leert (außer `title`);
  leere Beschreibung wird zu `null`.
- `schedule_task`: `taskId`, `plannedDate` (`YYYY-MM-DD` oder `null`).
- `complete_task`: `taskId`, optional `comment` (max. 2000), `nextDueAt` nur bei
  `on_completion` (Pflicht, Zukunft, ISO mit Versatz); ohne `force`/`cascade`.
- Strikt abgelehnt: unbekannte Aktionstypen; `delete_task`; `force`, `cascade`,
  `occurrenceDate`, `recurringCompletions`, `isPrivate`, `isHabit`, `assigneeIds`,
  `categoryIds`, `contextIds`, `parentId`, `recurrenceType`, `recurrenceRule`,
  `forceUpdateRecurrence`, `urgency*`, `duration`, `energy`; `dueAt`/`nextDueAt` als
  reines Datum oder ohne Versatz; `plannedDate` als Zeitstempel; leere Liste; > 20
  Aktionen; mehrere Aktionen für dieselbe Aufgabe.
- Vorabprüfungen: `TASK_NOT_FOUND` (fremd/nicht vorhanden, auch Admin), `HABIT_NOT_SUPPORTED`,
  `SUBTASKS_OPEN`, `TASK_ALREADY_COMPLETED`, `NEXT_DUE_AT_REQUIRED`,
  `NEXT_DUE_AT_IN_PAST`, `NEXT_DUE_AT_NOT_ALLOWED`, `INVALID_RECURRENCE`,
  `DUE_DATE_CONFLICT`, `NO_CHANGES`, `DUPLICATE_TASK_ACTION`. Fehler werden dem Modell
  strukturiert zurückgegeben; es wird kein Vorschlag gespeichert.

## Vorschläge, Diff, Fingerprint und Digest (`agent.proposals.ts`)

- `createAgentProposal`: validiert Aktionen, prüft Schreibzugriff und Vorbedingungen, lädt
  Zielaufgaben **ohne zu schreiben**, erzeugt:
  - `beforeJson` = vollständiger Aufgaben-Snapshot inkl. sortierter Assignee-IDs,
  - `beforeFingerprint` = SHA-256 über diesen Snapshot,
  - `afterJson` = Vorschau (bei `create` die geplanten Felder; bei `update`/`schedule` die
    erwarteten Werte; bei `complete` Erledigt bzw. neue Fälligkeit),
  - `summary` und `effects` (z. B. Projekt-Nächster-Schritt-Hinweis, Warnung „Geplantes
    Datum liegt nach der Fälligkeit“, Serien-/Kommentarhinweise),
  - `digest` = SHA-256 über Version, Nutzer-ID, Titel, Ablauf und alle Aktionen
    (Typ, Ziel, Eingabe, Fingerprint).
- `base_fingerprint` fasst die Aktions-Fingerprints zusammen.
- Der API-Diff wird beim Lesen aus den gespeicherten `changes` berechnet:
  `{ field, label, before, after }` mit deutschen Labels (Titel, Beschreibung, Status,
  Wichtig, Pomodoros, Fokuslänge (Minuten), Fällig am, Geplant für, Erledigt). Bei
  `rrule`-Aufgaben zeigt `dueAt` das Basisdatum; bei `on_completion` zeigt der Abschluss
  die neue Fälligkeit; bei `rrule`-Abschluss gibt es keine Feldänderung (Effekte erklären
  die Serienberechnung).
- Grenzen: 20 Aktionen pro Vorschlag, 20 offene Vorschläge pro Nutzer, TTL
  `AGENT_PROPOSAL_TTL_MINUTES` (Default 30). Abgelaufene Vorschläge werden lazy auf
  `expired` gesetzt (`error` mit Hinweis).
- Vorschläge sind owner-only und überleben Aufgabenlöschungen als Konflikt-Nachweis.

## Bestätigung (`confirmAgentProposal`)

1. Body: `{ digest, actionIndexes?, idempotencyKey? }` (strict; Key 8–120 Zeichen,
   `[A-Za-z0-9_.:-]+`). Auswahl ohne Duplikate, 0-basiert; `[]` → 400
   `NO_ACTIONS_SELECTED`.
2. Reihenfolge der Prüfungen: fremder/unbekannter Vorschlag → 404; Status:
   - `confirmed`: gleicher Key + gleiche Auswahl → `200 { proposal, idempotent: true }`
     mit gespeichertem Ergebnis; gleicher Key + andere Auswahl → `409
     IDEMPOTENCY_CONFLICT`; sonst `409 PROPOSAL_ALREADY_CONFIRMED`;
   - `expired` → `410 PROPOSAL_EXPIRED`; `rejected` → `409 PROPOSAL_REJECTED`;
     `conflict` → `409 PROPOSAL_CONFLICT`;
   - Digest falsch → `409 PROPOSAL_DIGEST_MISMATCH` (Vorschlag bleibt pending);
   - Auswahl ungültig → 400 `INVALID_ACTION_SELECTION`.
3. **Transaktion** (synchron, `db.transaction` auf der sql.js-Verbindung): Für jede
   ausgewählte Aktion wird die Zielaufgabe erneut geladen, Schreibzugriff geprüft,
   Snapshot + Fingerprint mit `before_fingerprint` verglichen (Abweichung →
   `PROPOSAL_STALE`), Vorbedingungen erneut geprüft und die Aktion über
   `createTask`/`updateTaskSync`/`completeTaskSync` angewendet. Danach wird der Vorschlag
   auf `confirmed` gesetzt, `resolvedAt`, `confirmKey`, `selectionSignature`,
   `resultJson` gespeichert. Jede Ausnahme rollt alles zurück; der Vorschlag wird
   `conflict` mit Meldung, der Aufruf liefert `409 PROPOSAL_STALE` oder
   `PROPOSAL_CONFLICT`.
4. Ergebnis: `appliedActionIndexes`, `createdTasks` (`actionIndex`, `id`, `title`),
   `updatedTasks` (`actionIndex`, `id`, `title`, `nextDueAt`).
5. `confirm` ist kein Werkzeug des Modells. `reject` ist idempotent und nach Bestätigung
   `409 PROPOSAL_ALREADY_CONFIRMED`.

## Agent-Dialog (`agent.chat.ts`, `agent.tools.ts`)

- `POST /api/agent/chat` Body `{ message, history?, timezone? }`; History nur
  `user`/`assistant` (max. 20 × 8000 Zeichen), Nachricht max. 4000; `userId` nicht
  akzeptierbar. Antwort `{ reply, provider, model, proposals, toolRounds }`.
- Systemprompt: Rolle, Datenraum (nur eigene/zugewiesene Aufgaben, kein Vault/Notizen/
  Tagebuch/Meditation/Audio), Pflicht zur Werkzeugnachfrage vor Aussagen, Ablauf bei
  Änderungen (lesen → `tasks_propose_changes` → erst dann Bestätigung ankündigen),
  Aktionsgrenzen, Bestätigung nur durch Nutzer, Zeitzonen-/Datumskonvention,
  Planungssemantik, Antwortstil. Enthält aktuelles Datum/Uhrzeit in der Zeitzone.
- Tool-Loop: `completeForUser` mit `purpose: "tool_calling"`, genau fünf Werkzeuge,
  `toolChoice: "auto"`, `temperature: 0.1`, `maxTokens: 2048`, `reasoning: "off"`.
  Maximal 6 Modellrunden, 16 Werkzeugaufrufe und 3 erfolgreiche Vorschläge pro Nachricht.
  Werkzeugergebnisse gehen als `role: "tool"` (mit `tool_call_id`/`name`) zurück;
  Fehler als `{ error: { code, message } }`. Vorschlagsergebnis enthält `proposalId`,
  `status: "pending"` und den Hinweis, dass nichts angewendet wurde.
- Provider folgt `users.ai_provider` (Q5/Q12): GWDG (Allowlist, Tool-fähige Modelle),
  Gemini, DeepSeek; kein automatischer Anbieter-Fallback. Externe Anbieter erhalten die
  Aufgabeninhalte nur nach Nutzerwahl; die UI warnt entsprechend. Fehlender
  Anbieter/Key → `400 AI_PROVIDER_NOT_SET`.
- Live-Smoke-Hinweis: Der erste Lauf mit `qwen3.6-35b-a3b` rief nur `tasks_list` auf und
  behauptete dennoch einen fertigen Vorschlag. Nach Schärfung des Systemprompts
  (Pflicht-Ablauf, Verbot der Bestätigungs-Ankündigung ohne Tool-Aufruf) war der
  erneute Lauf erfolgreich.

## HTTP-API

| Methode | Pfad | Zweck |
|---|---|---|
| POST | `/api/agent/chat` | Dialogzug mit Werkzeug-Loop; Antwort `{ reply, provider, model, proposals, toolRounds }` |
| GET | `/api/agent/proposals?limit=` | Eigene Vorschläge (pending zuerst, neueste zuerst, max. 50) → `{ items }` |
| GET | `/api/agent/proposals/:id` | Eigener Vorschlag mit Aktionen, Diff, Ergebnis, Digest |
| POST | `/api/agent/proposals/:id/confirm` | Bestätigen (ganz oder Teilauswahl) → `{ proposal, idempotent }` |
| POST | `/api/agent/proposals/:id/reject` | Ablehnen → `{ proposal }` |

Alle Routen unter `/api/agent` sind angemeldet + owner-only; `userId` kommt aus dem
Token. Fehlercodes: `PROPOSAL_NOT_FOUND` (404), `PROPOSAL_EXPIRED` (410),
`PROPOSAL_STALE`/`PROPOSAL_CONFLICT`/`PROPOSAL_DIGEST_MISMATCH`/
`PROPOSAL_ALREADY_CONFIRMED`/`PROPOSAL_REJECTED`/`IDEMPOTENCY_CONFLICT` (409),
`NO_ACTIONS_SELECTED`/`INVALID_ACTION_SELECTION`/`INVALID_CONFIRM_REQUEST` (400).
KI-Fehler laufen über den globalen Handler (429 mit `Retry-After`).

## Web-Oberfläche

- `web/src/api/agentApi.ts`: Typen und Aufrufe; einheitliche Fehlermeldungs-Extraktion.
- `web/src/pages/TaskAgentPage.tsx` (`/agent`, Navigation „Task-Agent“): Chatverlauf im
  Component-State (max. 12 Nachrichten als History, nicht persistiert), Provider-Chip,
  Warnung bei Gemini/DeepSeek, Key-Hinweis mit Link zu den Einstellungen, Senden per
  Button/Strg+Enter, „Agent arbeitet…“-Fortschritt, Fehler mit Retry, Vorschlagsliste
  (offene zuerst, aufgelöste danach, max. 20).
- `web/src/components/agent/ProposalCard.tsx`: Status-Chip (Offen/Bestätigt/Abgelehnt/
  Abgelaufen/Konflikt), Ablaufzeit, „Noch nicht übernommen“, Aktions-Checkboxen,
  Zusammenfassung/Effekte, Vorher/Nachher-Diff der Serverfelder, Ergebnisübersicht
  (erstellte/aktualisierte Aufgaben, nächste Fälligkeit), Fehler-/Konfliktanzeige,
  „Bestätigen (n)“ und „Ablehnen“. `digest` und `actionIndexes` werden mitgesendet; der
  Idempotenzschlüssel wird pro Auswahlversuch erzeugt und bei einem Retry desselben
  Versuchs wiederverwendet. Die Seite ruft ausschließlich die Agent-Endpunkte auf –
  keine Aufgaben-Schreibrouten.
- `App.tsx`/`AppShell.tsx`: Route und Navigationseintrag ergänzt.

## Verifikation

| Prüfung | Ergebnis |
|---|---|
| `cd server && npm run build` | erfolgreich |
| `cd server && npm test` | **369/369 Tests in 32 Dateien grün** (20 s Timeout) |
| `cd web && npm run build` | `tsc -b` + Vite + PWA + Copy nach `server/public` erfolgreich |
| `test/task-agent.test.ts` (15) | Lesewerkzeuge (Scope, Filter, Zeitzonen, Kapazität, Serien), Vorschlag + Diff, Bestätigung aller/ausgewählter Aktionen, Digest/Auth/Auswahl, Ablehnen, Ablauf, Stale-/Rollback, Vorbedingungs-Rollback, verbotene Aktionen/Felder, Abschluss-Sonderfälle, Fälligkeitswarnungen/-konflikte, Owner-Isolation |
| `test/task-agent-chat.test.ts` (10) | GWDG-Tool-Loop inkl. Tool-Nachricht, Vorschlag per Chat + Bestätigung, Werkzeugfehler an das Modell, Runden-/Aufruflimits, manipulative History, fehlender Key, Vault-Isolation, 429-Handling, DeepSeek-Tool-Loop |
| `test/migration.test.ts` (31) | 0028-Schema + Rückbau; bestehende Rollback-Helfer um Agent-Tabellen/Zeitstempel erweitert |
| Live-Smoke GWDG (synthetische Aufgaben, Key nur zur Laufzeit, nie geloggt) | **Erfolgreich:** Modell rief `tasks_list` (2 Suchen) → `tasks_propose_changes` (schedule + update) → Vorschlag pending → Bestätigung 200 → `Bericht schreiben` auf 2026-12-29 geplant, `Einkauf erledigen` wichtig; 4 GWDG-Requests inkl. Modellkatalog. Vorheriger Lauf deckte die Pflicht-Tool-Nutzung auf; Prompt danach geschärft. Temporäre Dateien entfernt. |
| `git diff --check` | clean (nur CRLF-Hinweise) |

## Bewusste Grenzen / offene Punkte

- Kein MCP-Adapter in v1; die Bestätigung ist ausschließlich ein authentifizierter
  Web-Aufruf und kein Modellwerkzeug.
- Kein Löschen, kein `force`/`cascade`, keine Occurrence-/Assignee-/Privacy-/Serien-/
  Habit-/Kategorie-/Kontext-Änderungen.
- Vorschläge sind nicht editierbar; bei Konflikt/Ablauf muss ein neuer Vorschlag
  erstellt werden. Unausgewählte Aktionen werden nicht geprüft/angewendet.
- Chatverlauf wird nicht persistiert; Vorschläge bleiben persistent. Alte Vorschläge
  werden nicht automatisch gelöscht (nur als `expired` markiert); ein Aufräumjob kann in
  Phase 7 ergänzt werden.
- Eine rein textliche Fehlbehauptung des Modells („Vorschlag steht bereit“, ohne
  Werkzeugaufruf) ist trotz Prompt-Härtung nicht ausgeschlossen; der Server wendet
  nichts ohne Bestätigung an, und die UI zeigt ausschließlich echte Vorschläge aus der
  DB.
- Der Tool-Loop ist auf 6 Runden/16 Aufrufe/3 Vorschläge begrenzt; sehr umfangreiche
  Änderungen müssen in mehrere Nachrichten/Vorschläge aufgeteilt werden.
- Kein separater ChatGPT-artiger Verlauf, keine Streaming-Antworten; jede Nachricht
  wartet auf den vollständigen Tool-Loop (mehrere Provider-Aufrufe, Token-Bucket und
  Tagesbudget werden geteilt).

## Nächster Schritt

Phase 6 (Wiki-Kompilierung + Reflexions-/Mentoring-Chat) mit getrenntem Vault-Datenraum,
Quellen-/Zitatbezügen und Provider-/Modellwahl; danach Phase 7 (Härtung, Backup/Restore/
Purge, Docker-/ARM64-Smoke, ggf. MCP mit Scoped-Token-Konzept).
