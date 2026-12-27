# Task-Agent: eingeschränkte Werkzeuge, persistente Vorschläge und bestätigte Transaktionen

**Datum:** 2026-12-27

**Status:** angenommen (Phase 5)

**Kontext:** [Phase-0-Bericht](../plans/phase-0-audit-und-entscheidungen.md) (Q4, Q6, Q14),
[ADR 0005](0005-ki-provider-und-job-queue.md), [Phase-5-Umsetzungsstand](../plans/phase-5-task-agent.md)

## Kontext

Der Bestand hatte keine Chat-UI, keine Tool-Orchestrierung und kein Proposal-Modell. Die
Aufgaben-Schreibrouten sind mächtig (`PUT /api/tasks/:id` kann je nach Rolle Privacy,
Assignees, Elternbeziehung, Serien und `plannedDate` ändern; `complete` kennt `force` und
`cascade`). Aufgaben haben weder `updatedAt` noch Versionsfelder; einen vollständigen
Änderungslog gibt es nicht. Die Planung „Draft/Confirm“ prüft nicht, ob der bestätigte
Entwurf noch dem aktuellen Serverzustand entspricht.

Die Phase-0-Entscheidungen legen fest (Q4, Q6, Q14):

- Der Agent darf nur **vorschlagen**; bestätigt wird ausschließlich durch den
  authentifizierten Nutzer in der Web-Oberfläche.
- Erlaubt sind `create_task`, `update_task` (sichere Felder), `schedule_task` und
  `complete_task` **ohne** `force`/`cascade`, nur auf Aufgaben, die der Aufrufer erstellt
  hat oder denen er zugewiesen ist. Kein Löschen, keine Privacy-/Assignee-/Eltern-/
  Serien-/Habit-Änderungen, keine Occurrence-Edits.
- Lesewerkzeuge sind `tasks_list`, `calendar_get_slots`, `recurrences_inspect`,
  `workload_summary`; Tageskapazität in Pomodoros, nur eigene/zugewiesene Aufgaben,
  explizite Zeitzone, Sonderfälle separat.
- Task-Agent und Vault/Reflexion bleiben getrennte Datenräume: der Agent liest keine
  Vault-Inhalte und besitzt keine Vault-Werkzeuge.
- MCP ist optional und kommt erst nach einem Scoped-Token-/Revocation-Konzept; v1 ist
  Web-only.

## Entscheidung

### Datenraum und Lesewerkzeuge

- **Alle** Lesewerkzeuge und Schreibziele sind auf Aufgaben begrenzt, die der Aufrufer
  erstellt hat oder denen er zugewiesen ist (`own_or_assigned`). Öffentliche Aufgaben
  anderer Nutzer und Admin-Sichten sind bewusst nicht Teil des Agenten-Datenraums; die
  Nutzer-ID kommt ausschließlich aus `request.user`, nie aus Modellargumenten. Es gibt
  keine `userId`-/`scope`-Parameter.
- Der Agent importiert keine Vault-, Notiz-, Tagebuch-, Meditations- oder Audio-Dienste.
  Das Vault-FTS, `/api/vault` und der Reflexions-Chat sind nicht erreichbar.
- `tasks_list`: Filter nach Suche, Erledigt-Status (Default offen), GTD-Status, Wichtig,
  Überfällig, Fälligkeits-/Planungszeitraum und Limit (1–50, Default 20); sortiert nach
  Fälligkeit, dann Planungsdatum, dann Anlage; Beschreibungen werden auf 500 Zeichen
  gekürzt; `total`/`truncated` zeigen die Begrenzung an.
- `calendar_get_slots` und `workload_summary`: Tageskapazität in Pomodoros aus
  `users.capacity` (pro Wochentag); nur eigene/zugewiesene offene, nicht-Habit-Aufgaben;
  geplante Aufgaben verdrängen fällige am selben Tag (wie die bestehende Planung);
  explizit geplante Serienvorkommen zählen am `plannedDate`; überfällige und ungeplante
  Aufgaben werden separat ausgewiesen; Habits zählen nicht als Tageslast (außer explizit
  geplante Vorkommen); Zeitraum max. 31 Tage, Default heute + 6 Tage.
- `recurrences_inspect`: listet eigene Serien (`rrule`/`on_completion`) oder prüft eine
  einzelne eigene Aufgabe; berechnet bis zu 20 Vorkommen (Default 5) ab heute/`from`
  innerhalb von zwei Jahren, markiert erledigte/geplante Vorkommen aus
  `task_occurrences`. `on_completion` hat keine berechenbare Serie; die Fälligkeit wird
  beim Abschluss gesetzt.
- **Zeitzone:** jedes Werkzeug akzeptiert eine IANA-Zeitzone (Default `Europe/Berlin`
  bzw. die beim Chat mitgesendete Browser-Zeitzone) und validiert sie. `dueAt`/
  `effectiveDueAt` sind UTC-ISO-Zeitpunkte; `dueDate` ist der lokale Kalendertag in der
  Zeitzone. `plannedDate` ist die bestehende Kalenderdatum-Konvention (UTC-Mitternacht,
  `YYYY-MM-DD`) und wird unabhängig von der Zeitzone gelesen/geschrieben.
- Kapazität wird in Pomodoros gerechnet – es gibt bewusst keine Uhrzeit-Slots.

### Aktionen und Ausschlüsse

- Aktionen sind eine geschlossene, strikt validierte Union (`.strict()`, unbekannte
  Felder werden abgelehnt):
  - `create_task`: `title`, optional `description`, `dueAt`, `plannedDate`,
    `isImportant`, `pomodoros`, `pomodoroMinutes`, `status`. Neue Aufgaben sind
    standardmäßig privat (Nutzer-Voreinstellung), ohne Assignees/Kategorien/Kontexte,
    ohne Eltern/Serie/Habit.
  - `update_task`: `taskId` und mindestens eines von `title`, `description`, `dueAt`,
    `isImportant`, `pomodoros`, `pomodoroMinutes`, `status` (jeweils mit Null-Semantik
    zum Leeren, sofern sinnvoll).
  - `schedule_task`: `taskId` + `plannedDate` (`YYYY-MM-DD` oder `null`).
  - `complete_task`: `taskId`, optional `comment`; `nextDueAt` ausschließlich bei
    `on_completion` (Pflicht, muss in der Zukunft liegen).
- Nicht erlaubt und per Schema abgelehnt: Löschen, `force`, `cascade`, `occurrenceDate`,
  `recurringCompletions`, `isPrivate`, `isHabit`, `assigneeIds`, `categoryIds`,
  `contextIds`, `parentId`, `recurrenceType`, `recurrenceRule`, `forceUpdateRecurrence`,
  `urgency*`, `duration`/`energy`; unbekannte Aktionstypen.
- Habits sind für alle Schreibaktionen gesperrt. Aufgaben mit offenen Unteraufgaben
  können nicht abgeschlossen werden (kein `force`/`cascade`). Serienaufgaben dürfen
  abgeschlossen werden; die nächste Fälligkeit berechnet der Server. Bei
  `update_task` mit `dueAt` auf einer `rrule`-Aufgabe wird – wie im Bestand – das
  Basisdatum gesetzt.
- Je Zielaufgabe höchstens eine Aktion pro Vorschlag; maximal 20 Aktionen; maximal 20
  offene Vorschläge pro Nutzer (weitere werden mit `TOO_MANY_PENDING_PROPOSALS`
  abgelehnt). Fälligkeitskonflikte mit Eltern-/Unteraufgaben werden bereits bei der
  Vorschlagserstellung geprüft (`DUE_DATE_CONFLICT`).
- No-op-Aktionen (`NO_CHANGES`) und doppelte Aufgabenaktionen werden abgelehnt; es wird
  kein leerer Vorschlag gespeichert.

### Vorschlagsspeicher, Fingerprint und Digest

- Migration `0028_task_agent_proposals.sql` (`SCHEMA_VERSION = 26`) legt zwei Tabellen an:
  - `agent_proposals`: `id`, `user_id` (FK, Cascade), `status` (`pending`/`confirmed`/
    `rejected`/`expired`/`conflict`), `title`, `provider`, `model`,
    `base_fingerprint`, `digest`, `action_count`, `expires_at`, `created_at`,
    `resolved_at`, `confirm_key`, `selection_signature`, `result_json`, `error`.
  - `agent_proposal_actions`: `proposal_id` (FK, Cascade), `position`, `type`, `task_id`
    (bewusst ohne FK, damit Vorschläge Löschungen überleben und als Konflikt erkannt
    werden), `input_json`, `before_json`, `after_json`, `before_fingerprint`, `summary`,
    `effects_json`.
- Bei der Erstellung werden die Zielaufgaben geladen und **nur** gelesen: vorher-Snapshot
  (gesamte Aufgabenzeile + sortierte Assignee-IDs), SHA-256-Fingerprint, Vorschau-Snapshot
  und menschenlesbare Zusammenfassung/Effekte. Es wird nichts an Aufgaben geschrieben.
- `before_fingerprint` erkennt jede Änderung an der Zielaufgabe (inkl. Assignees, Privacy,
  Erledigt-Status, Fälligkeit, Status) zwischen Vorschlag und Bestätigung. Es gibt keine
  `updatedAt`-Spalte; der vollständige Snapshot ersetzt sie.
- Der **Digest** ist SHA-256 über Version, Nutzer-ID, Titel, Ablauf, Aktionsliste
  (Typ, Aufgabe, normalisierte Eingabe, Fingerprint). Er wird beim Bestätigen mitgesendet
  und bindet die Bestätigung an die exakt angezeigte Fassung. `base_fingerprint` fasst
  alle Ziel-Fingerprints für Anzeige/Diagnose zusammen.
- Vorschläge laufen nach `AGENT_PROPOSAL_TTL_MINUTES` (Default 30, max. 1440) ab.
  Abgelaufene `pending`-Vorschläge werden beim Lesen/Erstellen/Bestätigen/Ablehnen lazy
  auf `expired` gesetzt; Bestätigen liefert dann `410 PROPOSAL_EXPIRED`.

### Bestätigung, Transaktion und Idempotenz

- Der einzige Schreibweg ist `POST /api/agent/proposals/:id/confirm` – ein
  authentifizierter HTTP-Aufruf des Nutzers, **kein Werkzeug** und nicht über MCP
  auslösbar. Der Agent kann weder bestätigen noch ablehnen.
- Beim Bestätigen werden erneut geprüft: Eigentümerschaft des Vorschlags (fremd → 404),
  Status (`pending`), Ablauf, Digest, Auswahl (`actionIndexes` optional; Default alle;
  leer → `NO_ACTIONS_SELECTED`, unbekannt → `INVALID_ACTION_SELECTION`),
  Schreibberechtigung der Zielaufgabe und der Fingerprint je ausgewählter Aufgabe.
- Alle ausgewählten Aktionen werden in **einer synchronen `sql.js`-Transaktion**
  ausgeführt (Drizzle `db.transaction` auf derselben Verbindung; die genutzten
  Aufgaben-Kernfunktionen `createTask`, `updateTaskSync`, `completeTaskSync` und
  `getTaskSync` sind synchron und laufen innerhalb dieser Transaktion). Jede
  Vorbedingung (offene Unteraufgaben, Erledigt-Status, `nextDueAt`, Fälligkeitskonflikt,
  Serienregel) wird unmittelbar vor der Anwendung erneut geprüft. Bei jedem Fehler wird
  alles zurückgerollt; der Vorschlag wird `conflict` mit Meldung, der Aufruf liefert
  `409 PROPOSAL_STALE` (Fingerprint/Aufgabe verschwunden) bzw. `PROPOSAL_CONFLICT`
  (fachliche Vorbedingung).
- **Einmalverwendung + Idempotenz:** Nach Erfolg wird der Vorschlag `confirmed`, das
  Ergebnis (`appliedActionIndexes`, `createdTasks`, `updatedTasks` inkl. `nextDueAt`)
  gespeichert und die Auswahl signiert. Ein erneuter Aufruf ohne/mit anderem
  Idempotenzschlüssel liefert `409 PROPOSAL_ALREADY_CONFIRMED`; mit demselben
  `idempotencyKey` und derselben Auswahl wird das gespeicherte Ergebnis idempotent
  zurückgegeben (`200 { proposal, idempotent: true }`), ohne etwas erneut anzuwenden.
  Derselbe Schlüssel mit anderer Auswahl → `409 IDEMPOTENCY_CONFLICT`. Der Schlüssel wird
  nicht vorab reserviert; bei einem Fehler bleibt der Vorschlag pending (bzw. conflict bei
  Vorbedingungsfehler) und kann mit neuem Schlüssel erneut versucht werden.
- Auswahl einzelner Aktionen ist sicher, weil jede Aufgabe höchstens einmal vorkommt und
  Aktionen nicht auf im selben Vorschlag erzeugte Aufgaben verweisen. Unausgewählte
  Aktionen werden nicht geprüft und nicht angewendet.
- `POST /api/agent/proposals/:id/reject` lehnt einen `pending`-Vorschlag ab (idempotent
  bei bereits abgelehnt/abgelaufen/konflikt); nach Bestätigung → `409`.
- Vorschläge werden nur für den Eigentümer gelistet/gelesen (`GET /api/agent/proposals`,
  `GET /api/agent/proposals/:id`); es gibt keine Admin-Sicht.

### Agent-Dialog und Provider

- `POST /api/agent/chat` nimmt `{ message, history?, timezone? }` (strict; History nur
  `user`/`assistant`, max. 20 Einträge à 8000 Zeichen, Nachricht max. 4000). Der Client
  liefert nur Text; Systemprompt, Werkzeugdefinitionen und Werkzeugergebnisse bleiben
  serverseitig.
- Der Server baut den Systemprompt mit Datum/Uhrzeit in der Zeitzone, Datenraumgrenzen,
  Aktionsumfang, Bestätigungspflicht und Planungssemantik. Der Tool-Loop ruft
  `completeForUser` mit `purpose: "tool_calling"`, `tools` (genau fünf), `toolChoice:
  "auto"`, `temperature: 0.1`, `maxTokens: 2048`, `reasoning: "off"` auf. Die
  Anbieterwahl folgt der Nutzereinstellung (Q5/Q12): GWDG (Tool-fähige Allowlist),
  Gemini oder DeepSeek; kein automatischer Provider-Fallback. Für externe Anbieter warnt
  die UI vor der Übertragung von Aufgabeninhalten.
- Grenzen: maximal 6 Modellrunden, 16 Werkzeugaufrufe und 3 erfolgreiche Vorschläge pro
  Nachricht; Fehlende-/ungültige Werkzeugargumente werden als strukturierte
  Werkzeugfehler (`{ error: { code, message } }`) an das Modell zurückgegeben, nie roh an
  den Client. Unerwartete Werkzeugfehler werden als generischer `TOOL_FAILED` gemeldet.
  KI-Fehler (`AiFailure`) laufen über den bestehenden Error-Handler (429 samt
  `Retry-After`), ohne Vorschlag.
- Modell-Hinweis: In einem Live-Smoke mit `qwen3.6-35b-a3b` rief das Modell zunächst nur
  `tasks_list` auf und behauptete dennoch, ein Vorschlag stehe bereit. Der Systemprompt
  wurde daraufhin explizit um den Pflicht-Ablauf „lesen → `tasks_propose_changes`
  aufrufen → erst dann Bestätigung ankündigen“ ergänzt; der erneute Live-Lauf war
  erfolgreich. Der Server wendet nichts ohne Bestätigung an; eine rein textliche
  Fehlbehauptung des Modells bleibt jedoch grundsätzlich möglich und wird nicht als
  Schreibvorgang interpretiert.
- Das Chat-Gedächtnis lebt nur im Client-State (nicht in der DB); Vorschläge bleiben
  unabhängig davon persistent und sind nach einem Neuladen über die Liste sichtbar.

### Web-Oberfläche

- Neue Seite `/agent` („Task-Agent“ in der Navigation) mit Chat, Provider-Anzeige,
  Warnung bei externen Anbietern, Hinweis auf fehlende Keys (Link zu den Einstellungen),
  Fehler-/Retry-Zustand und Vorschlagsliste (offene zuerst, aufgelöste danach).
- `ProposalCard`: Status-Chip, Ablaufzeit, Hinweis „Noch nicht übernommen“,
  Aktionsauswahl (alle ausgewählt), Zusammenfassung/Effekte, Vorher/Nachher-Diff der
  Serverfelder, Ergebnisübersicht nach Bestätigung, Konflikt-/Ablaufanzeige,
  Bestätigen/Ablehnen. Der Confirm sendet Digest, Auswahl und einen pro Versuch
  erzeugten Idempotenzschlüssel (bei Retry desselben Versuchs wiederverwendet, bei
  Auswahländerung neu). Die Seite schreibt ausschließlich über den Confirm-/Reject-
  Endpunkt, nie über Aufgaben-Schreibrouten.
- Der Diff wird serverseitig aus den gespeicherten Aktionen berechnet
  (`before`/`after`/`changes` mit deutschen Feldbezeichnungen); die Oberfläche ist kein
  Bestätigungs-Shortcut und kann keine Aktionen hinzufügen oder verändern.

### Bewusst nicht enthalten (v1)

- Kein MCP-Adapter, keine externen Tool-Sessions; der interne Tool-Layer ist so
  geschnitten, dass ein späterer Transport nur Authentifizierung/Scope ergänzen müsste.
- Kein Löschen, kein `force`/`cascade`, keine Occurrence-/Assignee-/Privacy-/Serien-/
  Habit-Änderungen, keine Kategorie-/Kontext-Änderungen (nicht in Q4).
- Keine Bearbeitung eines bestehenden Vorschlags (nur bestätigen/ablehnen/neu
  vorschlagen), kein Chat-Verlauf in der DB, keine Freitext-Kommentare außerhalb von
  `complete_task`.
- Keine automatische Kollisionsauflösung: Änderungen an Zielaufgaben zwischen Vorschlag
  und Bestätigung führen zu `PROPOSAL_STALE`/`conflict` und verlangen einen neuen
  Vorschlag.

## Konsequenzen

- **Positiv:** Der Agent kann nützlich planen und Aufgaben pflegen, ohne direkte
  Schreibrechte zu erhalten. Jede Änderung ist sichtbar (Diff), begrenzt (eigene/
  zugewiesene Aufgaben, feste Aktionen), ablauffähig nur durch den Nutzer, gegen
  zwischenzeitliche Änderungen abgesichert und all-or-nothing. Vault-/Reflexionsdaten
  bleiben getrennt; Providerwahl folgt der Nutzereinstellung.
- **Kosten/Risiken:** Vorschläge speichern Aufgaben-Snapshots (Titel, Beschreibung) in
  der Haupt-DB; das ist beabsichtigt, aber ein zusätzlicher Datenbestand. Der
  Fingerprint ist streng: Jede Änderung an der Zielaufgabe (auch eine Zuweisung) macht
  den Vorschlag ungültig. Aktionen können indirekt den Nächsten Schritt eines Projekts
  verändern; trifft eine weitere Aktion dieselbe Aufgabe, schlägt die Transaktion als
  Konflikt fehl. Die Qualität hängt vom gewählten Modell ab; der Tool-Loop ist auf
  wenige Runden/Aufrufe begrenzt. Der `tasks_propose_changes`-Aufruf kann an
  Modellvalidierung scheitern (striktes Schema); Fehler werden dem Modell gemeldet.
- **Datenschutz:** Der Agent liest nur eigene/zugewiesene Aufgaben und sendet sie an den
  in den Einstellungen gewählten KI-Anbieter – bei Gemini/DeepSeek ausdrücklich extern
  (UI-Warnung). Kein Vault-/Notiz-/Tagebuch-/Audio-Zugriff, keine Arcana-Nutzung. Die
  Bestätigung ist kein Modellwerkzeug und über MCP nicht erreichbar; MCP bleibt einem
  späteren Scoped-Token-Konzept vorbehalten.
- **Offen für Phase 6/7:** Reflexions-Chat (nur Vault, getrennte Session), Wiki-
  Kompilierung, optional MCP mit Scoped-Token/Revocation, ggf. Chat-Persistenz,
  Aufräumen alter Proposal-Snapshots, weitere Aktionsfelder nur nach bewusster
  Q4-Erweiterung.
