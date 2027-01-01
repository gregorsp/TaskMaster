# Phase 10: Automatische Verarbeitung und To-do-Vorschläge

Status: umgesetzt (Entscheidungen aus dem Grilling vom 2027-01-01).

## Ziel

Neue und geänderte Notizen (Text und Audio), Meditationen, Tagebuch-Einträge/-Antworten
und Vault-Dokumente werden auf Wunsch automatisch von der Wissens-KI verarbeitet. Aus
erkannten `action_item`-Einheiten entstehen persistente **To-do-Vorschläge**, die gegen
bestehende Aufgaben abgeglichen werden (Duplikate, bereits erledigt, Ergänzen,
Kommentieren). Aufgaben werden weiterhin **nie** ohne ausdrückliche Bestätigung angelegt
oder geändert.

Zwei Automatik-Schalter unter „Wissen & Mitschnitte“:

1. **Neue Quellen automatisch auswerten (inkl. To-do-Vorschläge)** – Destillate für alle
   Quellentypen, danach automatischer Aufgaben-Abgleich. Beim ersten Einschalten wird der
   Bestand nachgeholt (fehlende/stale Destillate; für frische Destillate einmalig
   Vorschläge).
2. **KI-Wiki automatisch pflegen** – betroffene KI-Wissensseiten werden erzeugt/aktualisiert,
   die Entitäts-KI läuft auf allen Quellen mit (Schwellen 80/40 bleiben), das
   deterministische Wiki wird gebündelt nach dem Lauf kompiliert.

Beide Schalter zusammen ergeben die Vollautomatik. Fehlt Anbieter/Schlüssel, pausiert die
Automatik sichtbar und läuft automatisch nach, sobald die Voraussetzungen da sind.
Auslöser: Notizen/Meditationen/Tagebuch sofort beim Speichern; Vault-Dokumente und
Bestandsabgleich über einen periodischen Abgleich.

## Entscheidungen (Runden 1–4)

- Quellen: Notizen (Text + Audio inkl. Mitschnitte), Meditationen (Notiz + Kommentare),
  Tagebuch-Einträge, Tagebuchantworten, Vault-Dokumente. Tagebuch/Vault sind damit auch
  für Vorschläge und Wiki dabei.
- Vorschläge dauerhaft bis zur Entscheidung (keine TTL), getrennt von Task-Agent-Vorschlägen.
  Neuauswertung ersetzt offene Vorschläge der Quelle; Löschen der Quelle entfernt offene
  Vorschläge; verworfene Vorschläge werden für denselben unveränderten Inhalt nicht erneut
  vorgeschlagen; keine Historie in der UI.
- Abgleich gegen eigene/zugewiesene, nicht-Habit-Aufgaben: alle offenen + erledigte
  (Kandidatensuche, kein starres Zeitfenster). Keine fremden öffentlichen Aufgaben.
- Aktionen: `create_task`, `update_task` (Beschreibung ergänzen + Frist), `comment_task`,
  `no_action` (Info: bereits erledigt/vorhanden). Bestehende Aufgaben: nur Beschreibung +
  Frist; Titel/Status/Priorität bleiben unangetastet; kein Abschließen/Wiederöffnen/Löschen.
- Neue Aufgaben: Titel, Beschreibung, Frist, Wichtigkeit, Planungsdatum, GTD-Status,
  Kategorie/Kontexte (nur vorhandene), Pomodoros/Pomodorodauer – nur wenn aus dem Kontext
  erkennbar; vor dem Anlegen editierbar. Verantwortlich-Angaben bleiben Hinweis; Aufgabe
  wird dem Nutzer zugewiesen, Privatsphäre nach Standard.
- Bestätigung: einzeln; „Neu anlegen“ öffnet den vorhandenen Aufgaben-Dialog vorbefüllt;
  Ergänzen/Kommentieren über kompakten Dialog mit Diff/editierbarem Text; kein
  Sammel-Übernehmen. Zwischenzeitlich geänderte/erledigte/gelöschte Zielaufgabe ⇒ Konflikt.
- Quellenverweis in der Beschreibung als klickbarer Markdown-Link; Links in Beschreibungen
  werden automatisch klickbar gemacht. Deep-Links: `/notes?note=<id>`,
  `/meditation?session=<id>`, `/daily?date=YYYY-MM-DD#tagebuch`,
  `/source?key=<sourceKey>` (schreibgeschützte Vault-Quellenansicht).
- Einstieg: Info auf der Aufgaben-Hauptseite `/` im Statusfilter „Offen“, Klick auf
  `/task-suggestions` (keine Sidebar, nicht auf `/gtd`). Zusätzlich einmaliger Toast mit
  Link nach Abschluss + Link im Quell-Dialog.
- Bisheriger Button „Als Aufgabe anlegen“ im Mitschnitt-Dossier entfällt; das Dossier zeigt
  Status/Link zur Vorschlagsseite.
- Fehler beim Abgleich: Destillat bleibt nutzbar, Queue wiederholt automatisch, bei
  endgültigem Fehler sichtbarer Hinweis + „Erneut versuchen“.

## Datenmodell (Migration 0031)

- `knowledge_task_suggestions`: id, userId, sourceKey/sourceType/sourceKind/sourceTitle/
  sourceDate, inputSha256 (Quellhash + Action-Items), unitId/unitText/unitQuote/unitAnchorJson,
  action, status (`pending`/`accepted`/`rejected`/`conflict`/`info`), infoReason,
  targetTaskId/targetTaskTitle/targetTaskFingerprint, payloadJson, rationale, resultJson,
  error, createdAt/resolvedAt.
- `user_knowledge_settings.auto_maintain_wiki` (Default 0). Das bisherige
  `auto_evaluate_mitschnitte` wird zum allgemeinen Verarbeitungs-Schalter (Wert bleibt
  erhalten).
- `knowledge_jobs.kind` zusätzlich `task_suggestions` (Ziel = sourceKey).
- `SCHEMA_VERSION = 29`.

## Ablauf

1. Quellen-Hook (sofort) oder periodischer Abgleich reiht `distillate` ein.
2. Destillat-Job: speichert Destillat; danach
   - `task_suggestions`-Job, wenn `action_item`s vorhanden (sonst offene Vorschläge der
     Quelle entfernen),
   - bei aktiver Wiki-Automatik: betroffene KI-Seiten (auch fehlende) einreihen und
     Wiki-Kompilierung gebündelt anstoßen; Entitäts-KI läuft mit.
3. Vorschlags-Job: lädt Destillat + Aufgabenkandidaten, ruft die KI (`purpose: synthesis`),
   validiert streng, schreibt Vorschläge. Unveränderte Grundlage (gleicher `inputSha256`)
   wird nicht erneut erzeugt.
4. Übernehmen setzt die Aktion in einer Transaktion um und prüft Zielaufgabe/Fingerprint
   erneut; Konflikt wird am Vorschlag gespeichert.

## API (owner-only, unter `/api/knowledge`)

- `GET /task-suggestions` → `{ pendingCount, infoCount, items: TaskSuggestionDto[], failed }`
- `GET /task-suggestions/count?sourceKey=` → `{ pending, info }`
- `POST /task-suggestions/:id/accept` → Body je Aktion:
  - `create_task`: `{ fields }` (CreateTask-Eingabe des Aufgaben-Dialogs)
  - `update_task`: `{ descriptionAppend?, dueAt? }`
  - `comment_task`: `{ comment }`
- `POST /task-suggestions/:id/reject`
- `POST /task-suggestions/retry` (`{ sourceKey? }`)

DTO enthält zusätzlich `sourcePath` (Deep-Link) sowie `payload` mit den Vorschlagsdaten.

## UI

- `SettingsPage` → Wissen & Mitschnitte: zwei Schalter, Bestands-Hinweis beim Einschalten,
  Fortschritt (ausstehende/laufende Quellen), Pause-Hinweis ohne Schlüssel.
- Neue Seite `/task-suggestions`: nach Quelle gruppiert, Karten je Vorschlag, Info-Hinweise
  für `no_action`, Fehlerhinweise mit Retry.
- `TaskListPane` (nur Hauptseite `/`, Filter „Offen“): Info-Banner mit Anzahl + Link.
- Toast in `AppShell` bei steigender Zahl offener Vorschläge; Link in `NoteDialog` und
  Meditation-Session-Dialog.
- `MitschnittPanel`: Dossier-To-dos ohne direkten Anlegen-Button, mit Status + Link.
