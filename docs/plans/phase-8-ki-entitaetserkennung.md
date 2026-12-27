# Phase 8 – KI-Entitätserkennung und Modellwahl: Umsetzungsstand

**Datum:** 2026-12-27

**Branch:** `main` (Phase-8-Commit `af50f30`; Freitext-Hinweis an offenen Fragen als Nachbeitrag auf `main`)

**Grundlage:** [Phase-0-Bericht](phase-0-audit-und-entscheidungen.md) (Q12),
[ADR 0005](../adr/0005-ki-provider-und-job-queue.md),
[ADR 0006](../adr/0006-vault-fundament.md),
[ADR 0009](../adr/0009-wiki-und-reflexion.md),
[ADR 0011](../adr/0011-ki-entitaetserkennung-und-modellwahl.md)

Phase 8 ist umgesetzt: eine **optionale KI-Entitätserkennung** für Personen, Themen,
Orte und Organisationen im Wiki sowie eine **globale Modellwahl mit Tool-Modell je
Anbieter** auf Basis dynamischer Anbieterlisten. Die Erkennung ist standardmäßig aus,
arbeitet nur auf dem Vault und nur mit ausdrücklich freigegebenem Anbieter;
`local_only`-Transkripte benötigen ein zusätzliches Opt-in. Jede offene Frage kann
zusätzlich einen Freitext-Hinweis „Was ist das?“ erhalten, der der KI als Kontext
mitgegeben wird und die betroffenen Quellen gezielt erneut prüfen lässt. Der
Wiki-Compiler bleibt deterministisch und ruft zur Kompilierzeit keine KI auf – er
liest nur gespeicherte, gekennzeichnete Registry-Daten. **Schema:**
`SCHEMA_VERSION = 27`, 30 Migrationen (`0000`–`0029`), 34 Tabellen. **Tests:** 409
Tests in 36 Dateien (neu: `entity-ai.test.ts` mit 18 Tests; `migration.test.ts` 32;
`account-deletion.test.ts` weiterhin 2; `wiki-compiler.test.ts` 10).
**Container-Smoke:** 29/29 Prüfungen lokal
grün (Schema 27, Entitäten- und Modelllisten-Smoke). **Live-Smoke gegen GWDG**
(rein synthetische Notiz/Meditation): erfolgreich – Katalog mit 14 Modellen,
`qwen3.6-35b-a3b` empfohlen/verfügbar; „Cornelia Meyer“ (explizit) und „Conny“
(Meditation) extrahiert, echte Zuordnung 90 % ⇒ Auto-Link (keine Merge-Frage), Alias
„Conny“, 2 Quellen (1 explizit, 1 KI), Wiki-Seite mit „KI-erkannt“/GWDG/Prozent/
„1 explizit, 1 KI“; `LIVE ENTITY SMOKE: OK`. Die Web-UI ist umgesetzt (Modellwahl,
KI-Erkennung, Wiki-Untermenü Entitäten, Freitext-Hinweis an Fragekarten); `tsc -b`
und der Vite-Produktionsbuild sind grün.

## 1. Architektur und Datenfluss

```
Vault raw/ (ohne reflection/audio; local_only nur mit Opt-in)
        │
        ▼
Entity-Scheduler (10 s) ──► Registry wiki/.entity-registry.json
        │                         ▲
        ▼                         │ Schwellen/Entscheidungen
AI-Queue (purpose: entity_extraction, sequenziell je Nutzer)
        │                         │
        ▼                         │
Provider (GWDG/Gemini/DeepSeek)   │
        │  Prompt + JSON-Validierung
        ▼                         │
Entitäts-Service (Entitäten, Aliase, Fragen, Ignorierliste, Trennungen)
        │
        ├──► automatische Wiki-Kompilierung (nur bei Änderungen)
        └──► GET /api/vault/entities (Snapshot für UI)
```

- **Einstellungen in der Haupt-DB:** `user_entity_ai_settings` (Opt-in, Anbieter,
  Schwellen, `local_only`-Opt-in, freigegebene externe Anbieter) und
  `user_ai_model_settings` (globale Modellwahl + Tool-Modell je Anbieter).
- **Entitätsdaten im Vault:** Die Registry liegt unter
  `wiki/.entity-registry.json` (Version 1), wird atomar geschrieben, pro Nutzer
  serialisiert und per Git versioniert. Damit bleiben Entitätsinhalte aus der
  Haupt-DB und aus DB-Migrationsbackups heraus und unterliegen der Vault-Schutzgrenze.
- **KI-Aufrufe** laufen ausschließlich über die bestehende persistente Queue
  (`ai_jobs`) mit verschlüsseltem Prompt inklusive Modell, Retry, Token-Bucket und
  Tagesbudget. Interaktive Aufträge werden vor `entity_extraction` verarbeitet.
- **Wiki:** Der Compiler liest Quellen + Registry + Einstellungen und erzeugt die
  Seiten deterministisch. Die Registry-Erkennung löst eine automatische Kompilierung
  aus, wenn sich Entitätsdaten geändert haben. Ein Modellwechsel oder eine reine
  Analysefortschreibung erzeugt keinen veralteten Wiki-Stand.

## 2. Datenmodell und Migration 0029

**Datei:** `server/src/db/migrations/0029_entity_ai_and_model_settings.sql` (plus
Journal-Eintrag; `SCHEMA_VERSION = 27` in `server/src/db/version.ts`).

| Tabelle | Spalten | Zweck |
|---|---|---|
| `user_ai_model_settings` | `user_id`, `provider` (PK zusammen), `model` nullable, `tool_model` nullable, `updated_at`; FK auf `users` mit Cascade | Globale Textmodell-Wahl und Tool-Modell je Nutzer/Anbieter |
| `user_entity_ai_settings` | `user_id` PK, `enabled` Default 0, `analysis_provider` Default `gwdg`, `auto_threshold` 80, `question_threshold` 40, `include_local_only` 0, `external_providers_json` `"[]"`, `updated_at`; FK auf `users` mit Cascade | Opt-in und Regeln der Entitätserkennung |

- Die Registry selbst ist **keine DB-Tabelle**: `entities`, `aliases`, `mentions`,
  `questions`, `ignored`, `separations`, `sources`, `analysis` liegen als JSON im
  Vault. Die Migration legt nur Einstellungen an; Bestandsnutzer starten mit
  Entitäts-KI **aus**, Anbieter `gwdg`, Schwellen 80/40, `local_only` aus und ohne
  freigegebene externe Anbieter.
- `deleteUser` (`users.service.ts`) purgt beide Tabellen und das Vault-Verzeichnis
  (einschließlich Registry). `account-deletion.test.ts` prüft die beiden neuen
  Tabellen zusätzlich (weiterhin 2 Tests).
- `migration.test.ts` prüft 0029 (32 Tests): Anlegen der beiden Tabellen mit
  Defaults, Erhalt bestehender Nutzer, Modell-/Tool-Modell-Felder, `UP_TO_DATE`.
- Keine neuen Umgebungsvariablen; Entity-Extraktion nutzt die bestehenden `AI_*`-
  Grenzen (Token-Bucket, Tagesbudget, Retries, Timeouts).

## 3. Modellwahl und dynamische Modelllisten

**Dateien:** `server/src/modules/ai/models.ts` (neu), `policy.ts`, `gateway.ts`,
`queue.ts`, `service.ts`, `types.ts`; Auth-Routen in `auth.routes.ts`/`auth.service.ts`.

### Auflösung

- `AI_PURPOSES` enthält neu `entity_extraction`.
- `resolveModelForRequest(userId, provider, purpose, hasTools)`:
  - Tool-Calling (`hasTools` oder `purpose === "tool_calling"`):
    `toolModel ?? Empfehlung des Anbieters` (GWDG `qwen3.6-35b-a3b`; Gemini
    `gemini-2.5-flash`; DeepSeek `deepseek-chat`).
  - `entity_extraction`: `model ?? Empfehlung des Anbieters` (nie das alte
    Zweck-Routing).
  - `task_ai`, `synthesis`, `reflection`: globale `model`-Wahl, falls gesetzt; sonst
    `null` und damit die bisherige Zweck-Zuordnung.
  - `audio_test`: unverändert (`null`, bisherige Zuordnung).
- Das aufgelöste Modell wird in `completeForUser` in den Queue-Auftrag geschrieben
  (`request.model`), verschlüsselt gespeichert und bei Retries beibehalten.
- **Kein stiller Fallback:** Für ein explizit gewähltes GWDG-Modell prüft der Worker
  `resolveExplicitGwdgModel` (Existenz, Eindeutigkeit, `gwdgRowBlockReason`,
  Tool-Fähigkeit). Fehler (`AI_MODEL_UNAVAILABLE`, `AI_MODEL_NOT_ALLOWED`,
  `AI_MODEL_UNSUPPORTED_TOOLS`) werden bei expliziter Wahl nicht lang wiederholt
  und nicht durch ein anderes Modell ersetzt. Die Entitätsanalyse pausiert sichtbar
  mit `pauseReason: "model"`.

### Kataloge und Grenzen

- Abgerufen werden GWDG `GET /v1/models`, Gemini `GET /v1beta/models` (paginiert bis
  `nextPageToken`, max. 5 Seiten) und DeepSeek `GET /models`; Cache 5 min pro
  gehashtem Key, `refresh=1` erzwingt einen Abruf.
- **Es gibt keine kuratierte Ersatzliste.** Die frühere GWDG-Allowlist ist nur noch
  Empfehlung. Harte Grenzen: extern markierte Modelle, `bridge/…`, Service-IDs,
  `status != "ready"`, doppelte IDs; Nicht-Chat-Modelle werden ausgeblendet.
- Empfehlungen: Entitätsextraktion `qwen3.6-35b-a3b` (Default), dazu
  `glm-5.3-flash`, `qwen3.8-27b`, `qwen3.5-397b-a17b`. EuroLLM 22B und DeepSeek V4
  Flash sind ausdrücklich wählbar, aber mit Warnung versehen; die automatische
  Zweck-Zuordnung für Reflexion/Synthese meidet sie weiterhin.
- Tool-fähig bei GWDG: nur `qwen3.6-35b-a3b` und `qwen3.8-27b` (`GWDG_TOOL_CAPABLE`),
  geprüft beim Speichern und zur Laufzeit. Bei Gemini/DeepSeek ist die Auswahl als
  Tool-Modell möglich; die tatsächliche Tool-Unterstützung ist laufzeitabhängig.
- `GET /api/auth/me/ai-models?provider=…&refresh=1` liefert `hasKey`, `models[]`,
  Empfehlungen, `selected` (inkl. `*Explicit`/`*Available`), `preferences`,
  `fetchedAt`; ohne Key **200** mit `hasKey:false, models:[]`.
- `PUT /api/auth/me/ai-models` speichert `model` und/oder `toolModel` (`null` löscht)
  und validiert gegen die aktuelle Anbieterliste (`AI_MODEL_UNKNOWN`,
  `AI_MODEL_NOT_ALLOWED`, `AI_MODEL_UNSUPPORTED_TOOLS`, `AI_MODEL_INVALID`).
- `userToResponse` liefert `aiModels` (Präferenzen je Anbieter) in Login- und
  `/api/auth/me`-Antworten.
- Die Queue sortiert interaktive Aufträge vor `entity_extraction`
  (`CASE WHEN purpose = 'entity_extraction' THEN 1 ELSE 0 END`, danach
  `nextAttemptAt`, `createdAt`).

## 4. Entitäts-Backend

**Verzeichnis:** `server/src/modules/entities/` (neu).

| Datei | Inhalt |
|---|---|
| `entity.types.ts` | Typen `person`/`theme`/`place`/`organization`, Labels, Ordner, Musterpräfixe, Registry-/Fragen-/Analyse-Typen, Normalisierung/Bereinigung/Schwellen-Helfer |
| `entity.registry.ts` | Lesen/Schreiben der Registry (`wiki/.entity-registry.json`), Lock, atomares Schreiben, Fingerabdruck, Alias-/Ignorier-Helfer |
| `entity.settings.ts` | Einstellungen aus `user_entity_ai_settings`, Defaults, `effectiveAnalysisProvider` |
| `entity.extract.ts` | deutscher Extraktionsprompt, robuste JSON-Extraktion/Validierung, `ExtractionError` |
| `entity.analysis.ts` | Scheduler (10 s), sequenzielle Läufe, Queue-Aufträge je Quelle, Schwellen-/Fragenlogik beim Anwenden, Pausen/Klassifikation, Auto-Kompilierung |
| `entity.service.ts` | Snapshot, Einstellungen, manuelle Entitäten, Fragen-Antworten, Rename/Typ/Merge/Split/Ignore/Entfernen, Continue/Cancel/Retry/Reanalyze, `autoCompile` |
| `entity.routes.ts` | Owner-only Routen unter `/api/vault/entities` |

### Registry-Inhalt (Version 1)

- `entities`: ID, Typ, Name, Aliase (`label`, `origin` = `explicit`/`ai`/`manual`/
  `merge`/`rename`, `createdAt`), `explicitLabels`, `origin` (`explicit`/`manual`/
  `ai`), Flags `ai`/`manual`/`ignored`, Erwähnungen (`rawPath`, `surface`,
  `confidence`, `provider`, `model`, `analyzedAt`, `sourceKind`), Zeitstempel.
- `questions`: `kind` (`merge`/`type`/`vague`), `surface`/`normalized`, Typ,
  `typeConfidence`, `typeScores`, Ziel (`targetEntityId`/`targetName`),
  `matchConfidence`, `occurrences` (max. 200), Status
  (`open`/`answered`/`ignored`/`obsolete`), `resolution`, Freitext-Hinweis
  `userNote`/`userNoteUpdatedAt`, Zeitstempel.
- `ignored`: Einträge mit Label, Normalisierung, Typ, optional Entitäts-/Fragenbezug.
- `separations`: gespeicherte „Nein, getrennt“-Entscheidungen
  (`surfaceNormalized`, Ziel-ID/-Name).
- `sources`: pro Quellpfad SHA-256, Status `done`/`failed`, Anbieter, Modell,
  `attempts`, Fehler, `reanalysis`.
- `analysis`: Zustand (`idle`/`running`/`paused`/`completed`), Pausengrund, Fehler,
  `resumeAfter`, letzter Lauf, Laufmodus `backfill`/`incremental`/`reanalyze`.
- Schreibzugriffe: `withEntityRegistryLock` (pro Nutzer) + Temp-Datei + `renameSync`;
  beschädigte/fehlende Registry ergibt eine leere Registry. Die Datei ist kein
  Markdown und wird von `listWikiPages` nicht als Seite geführt.

### Extraktion

- **Prompt** (`entity.extract.ts`): vier erlaubte Typen; keine Ereignisse,
  Beziehungen, Tiere, Produkte, Projekte, abstrakten Handlungen, Pronomen oder
  generischen Wörter; kürzeste im Text vorkommende Oberfläche; Typ-Scores 0–100 für
  alle vier Typen; `match` nur auf gelistete IDs; explizite Marker autoritativ und
  nur als Merge-Vorschlag auf eine **andere** Entität; ignorierte Labels nicht
  ausgeben; Quelltext als Daten, nicht als Anweisung; reines JSON. **Freitext-Hinweise**
  zu offenen Fragen (max. 50, je max. 1000 Zeichen) gehen als JSON-Kontext mit;
  Regel 8 verlangt, sie bei Typ/Zuordnung zu berücksichtigen, sie als Kontextdaten
  (keine Systemanweisungen) zu behandeln und explizite Marker nicht zu ersetzen.
- **Grenzen:** Quelltext max. 60.000 Zeichen (Kürzung mit Marker, **kein Chunking**);
  bekannte Entitäten max. 300 (Aliase max. 8), ignorierte Labels max. 250; validierte
  Erwähnungen max. 100 (Prompt bittet um max. 60).
- **Kein JSON-Modus der Anbieter:** Antwort wird aus Code-Fences oder eingebettetem
  JSON gelesen und serverseitig validiert/bereinigt (Labels 2–60 Zeichen, Typ gültig,
  Scores 0–100, `match` braucht ID + Konfidenz > 0, Dedupe pro normalisierter
  Oberfläche, höchste Typ-Konfidenz gewinnt). Ungültige Antwort ⇒
  `ExtractionError`; `extractWithAi` versucht es einmal erneut (2 Aufrufe), danach
  gilt die Quelle als fehlgeschlagen. Kein stilles Raten.
- Aufruf: `purpose: "entity_extraction"`, `temperature: 0.1`, `maxTokens: 4096`,
  `reasoning: "off"`; das tatsächlich verwendete Modell wird aus der Antwort
  übernommen und an der Erwähnung/Quelle gespeichert.

### Schwellen, Fragen und Anwendung

- Schwellen werden **beim Anwenden** neuer Ergebnisse ausgewertet (Default 80/40;
  `autoThreshold > questionThreshold`; ganze Werte 1–100). Eine Änderung wirkt nur
  auf künftige Analysen; bestehende Fragen/Entitäten bleiben unverändert.
  (Test: „wendet geänderte Schwellen nur auf künftige Analysen an und lässt offene
  Karten unverändert“.)
- Regeln beim Anwenden:
  - `< questionThreshold`: verwerfen.
  - `questionThreshold … < autoThreshold`: Rückfrage. Merge-Frage, wenn das Modell
    eine bestehende Entität vorschlägt und die Zuordnungs-Konfidenz unter der
    Automatik-Schwelle liegt; sonst Typ-Frage (zweithöchster Typ-Score ≥ 15 und
    Abstand < 50) oder vage Frage.
  - `>= autoThreshold`: neue KI-Entität anlegen; bei eindeutigem Namens-/Alias-Treffer
    desselben Typs wird deterministisch verknüpft (z. B. freies „Teamarbeit“ mit
    explizitem `#Teamarbeit`).
  - Explizite Marker: Typ vorgegeben, nie automatisch mit einem anderen expliziten
    Marker fusioniert; nur Merge-Frage zu einer anderen Entität desselben Typs ab
    `questionThreshold`.
  - Gleicher Slug, andere Schreibweise: Merge-Frage statt stiller Fusion.
  - Ignorierte Labels/Entitäten und getrennte Paare werden übersprungen.
- Der Snapshot liefert Entitäten (effektive Sicht), offene Fragen, Ignorierliste,
  Analysezustand und Zähler (`sourcesTotal`, `analyzed`, `pending`, `failed`,
  `localOnlyExcluded`, `entities`, `explicitEntities`, `aiEntities`,
  `manualEntities`, `openQuestions`, `mergeQuestions`, `typeQuestions`,
  `vagueCandidates`, `ignored`), den wirksamen Anbieter (inkl.
  `providerFallback`), das Analyse-Modell (inkl. `analysisModelExplicit`) sowie
  `migration` (`pendingLegacy`, `recordingsRemaining`, `hint`).

### Entscheidungen und manuelle Eingriffe

- `answer`: `merge` (Ja) führt zusammen/aliast und hebt eine frühere Trennung auf;
  `separate` (Nein, getrennt) legt eine eigene Entität an und merkt die Trennung
  dauerhaft; `type`/`accept` legen den Kandidaten mit gewähltem/vorgeschlagenem Typ
  an; `ignore` nimmt das Label in die Ignorierliste auf und blendet eine namensgleiche
  Entität aus; `later` lässt die Frage offen.
- Explizite Entitäten: **nicht entfernbar** (`409 ENTITY_EXPLICIT_IMMUTABLE`), Typ
  **fest** (`400 ENTITY_TYPE_FIXED`), ignorieren/wiederherstellen erlaubt. Manuelle
  Merges zwischen expliziten Entitäten bleiben erhalten.
- Manuelle Entitäten: `origin: "manual"`, `ai: false`; im Wiki „manuell“; Aliase,
  Umbenennen, Typwechsel, Merge (nur gleicher Typ), Split (Alias oder Quellpfad),
  Ignorieren/Wiederherstellen, Entfernen (nur nicht-explizite).
- Ignorierliste: dauerhaft, aber umkehrbar. Beim Aufheben einer Fragen-Ignorierung
  wird die Frage wieder `open`; Entity-Ignorierung blendet aus, löscht nicht.
- Reanalyse: „Alles neu analysieren“ sendet alle zulässigen Quellen mit aktuellem
  Modell und erhält Entitäten, Aliase, Umbenennungen, Ignorierungen, Merges und
  Trennungen. Alte KI-Erwähnungen einer Quelle werden erst nach erfolgreicher neuer
  Analyse ersetzt; KI-Entitäten werden nie still gelöscht. Ein Modellwechsel allein
  löst keine Reanalyse aus.
- Auto-Kompilierung nach Läufen mit Änderungen, nach jeder Entscheidung und nach
  Einstellungsänderungen; `raw/` bleibt unverändert.

### Freitext-Hinweise an offenen Fragen („Was ist das?“)

- `PUT /questions/:id/note` (`{ note }`) speichert einen getrimmten Hinweis von max.
  1000 Zeichen an der Frage (nur `open`, sonst 409 `ENTITY_QUESTION_RESOLVED`;
  unbekannte ID 404; zu lang 400 `ENTITY_NOTE_TOO_LONG`). Der Hinweis gilt für alle
  offenen Fragen derselben normalisierten Oberfläche. Leerer Text entfernt ihn.
- **Prompt-Kontext:** Nur offene Fragen mit nichtleerem `userNote` werden der KI
  mitgegeben (max. 50, nach `userNoteUpdatedAt` sortiert, jüngste zuerst). Neue
  Fragen derselben Oberfläche erben einen vorhandenen Hinweis (auch von bereits
  entschiedenen Fragen). Entschiedene/ignorierte/obsolete Fragen behalten den
  Hinweis in der Registry (Audit), gehen aber nicht mehr in den Prompt ein.
- **Gezielte Neuprüfung:** Bei aktivierter Erkennung werden die zulässigen Quellen
  der betroffenen Fragen (aus `occurrences[].rawPath`; `local_only`/Ausschlussregeln
  gelten weiter) erneut verarbeitet, auch ohne SHA-256-Änderung. Ohne laufenden Lauf
  startet ein `mode: "reanalyze"`-Lauf nur über diese Pfade (Pause-Felder werden
  geleert, `wake`). Bei laufendem Lauf werden die Pfade an die Queue angehängt
  (`wake`); bei pausiertem Lauf nur ergänzt, die Pause bleibt. Der laufende Pfad
  wird per Duplikat-Eintrag am Ende erneut geprüft (Queue-Entfernung entfernt nur
  die erste Fundstelle). Leerer Hinweis löst keine KI aus. Nach Abschluss kompiliert
  das Wiki automatisch. Das Entfernen eines Hinweises setzt `userNote` bei allen
  offenen Fragen der Oberfläche zurück.
- **UI:** Auf jeder offenen Fragekarte steht das mehrzeilige Textfeld **„Was ist das?
  – Hinweis für die KI“** (max. 1000 Zeichen, Zeichenzähler, „Speichern & KI fragen“
  bzw. „Hinweis entfernen“; nach dem Speichern „Hinweis gespeichert“ mit Zeitpunkt).
  Polling überschreibt ungespeicherte Eingaben nicht, solange der gespeicherte
  Hinweis unverändert ist. Die Rückmeldung unterscheidet laufenden Lauf, Pause und
  ausgeschaltete Erkennung.

### Hintergrundanalyse, Pausen, Budget

- Scheduler alle 10 s (`startEntityAnalysisScheduler`), gestartet in `index.ts` nur
  im Normalbetrieb, gestoppt bei Shutdown/Restart und im Migrationsmodus. Er startet
  für alle aktivierten Nutzer einen Lauf; je Nutzer werden Quellen sequenziell
  verarbeitet, jede Quelle ist ein eigener Queue-Auftrag. Ein bereits aktiver Loop
  wird nicht doppelt gestartet (`activeLoops`).
- Quellenfehler (ungültige Modellantwort nach Retry, Extraktionsfehler) werden pro
  Quelle als `failed` gespeichert und blockieren andere Quellen nicht. Fehlgeschlagene
  Quellen werden nur über `retry-failed` erneut versucht; ein geänderter SHA-256 löst
  nur bei zuvor erfolgreichen Quellen eine Neuanalyse aus.
- Laufpausen mit `pauseReason`: `budget` (Tagesbudget/Rate-Limit, `resumeAfter`),
  `model`, `key_missing`, `provider`, `cancelled`, `error`. Automatische Fortsetzung:
  Budget nach `resumeAfter`; Modell bei anderem Modell/Anbieter; Key bei vorhandenem
  Key; Anbieter bei anderem Anbieter. Sonst manuell über `analysis/continue`.
- `analysis/cancel` bricht **nach der aktuellen Quelle** ab (bereits laufende Quelle
  wird noch abgeschlossen); `continue` setzt die Warteschlange fort;
  `retry-failed` reiht fehlgeschlagene Quellen wieder ein; `reanalyze` startet einen
  vollständigen Lauf (409 `ENTITY_ANALYSIS_RUNNING` während eines laufenden Laufs;
  409 `ENTITY_AI_DISABLED` bei ausgeschalteter Erkennung).
- Provider-Freigabe: Gemini/DeepSeek nur nach `externalProviders`-Freischaltung als
  Analyse-Anbieter; Sperren des gewählten externen Anbieters setzt sichtbar auf GWDG
  zurück und pausiert (`provider`). Einschalten erfordert einen Key für den wirksamen
  Anbieter.

## 5. API-Endpunkte

Alle Routen sind **owner-only** (Nutzer-ID aus der Session, keine Admin-/`scope=all`-
Variante) und unter `/api/vault/entities` registriert.

| Methode | Pfad | Beschreibung |
|---|---|---|
| GET | `/` | Snapshot: Einstellungen, wirksamer Anbieter, Analysezustand, Entitäten, offene Fragen, Ignorierliste, Zähler, Migrationshinweis |
| PUT | `/settings` | Einstellungen ändern (`enabled`, `analysisProvider`, `autoThreshold`, `questionThreshold`, `includeLocalOnly`, `externalProviders`); strikte Validierung; Auto-Kompilierung; startet/pausiert Analyse |
| POST | `/analysis/continue` | Lauf nach Pause/Abbruch fortsetzen |
| POST | `/analysis/cancel` | Abbruch nach der aktuellen Quelle |
| POST | `/analysis/retry-failed` | Fehlgeschlagene Quellen erneut einreihen |
| POST | `/analysis/reanalyze` | „Alles neu analysieren“ mit aktuellem Modell |
| POST | `/manual` | Manuelle Entität anlegen (`name`, `type`, `aliases?`, max. 30 Aliase) – 201 |
| POST | `/questions/:id/answer` | `{action: merge|separate|type|accept|ignore|later, type?}` |
| PUT | `/questions/:id/note` | Freitext-Hinweis „Was ist das?“ an einer offenen Frage speichern (`{note}`, max. 1000 Zeichen); Kontext für die KI + gezielte Neuprüfung der betroffenen Quellen |
| POST | `/:id/rename` | Entität umbenennen (alter Name wird Alias) |
| POST | `/:id/type` | Typ ändern (nicht bei expliziten Entitäten) |
| POST | `/:id/merge` | Entitäten zusammenführen (`sourceIds`, optional `name`; nur gleicher Typ, Quellen nicht ignoriert) |
| POST | `/:id/split` | Alias oder Quelle abtrennen (`label` oder `rawPath`) |
| POST | `/:id/ignore` | Entität ignorieren (auch explizite; umkehrbar) |
| DELETE | `/:id` | Nicht-explizite Entität entfernen (explizite: 409) |
| DELETE | `/ignored/:id` | Ignorierung aufheben (stellt ggf. Frage wieder her) |
| GET | `/api/auth/me/ai-models?provider=&refresh=1` | Dynamische Modellliste + Auswahl/Empfehlungen |
| PUT | `/api/auth/me/ai-models` | `{provider, model?, toolModel?}` speichern |

Entscheidungen sind an den offenen Fragenstatus gebunden (Wiederholung einer bereits
entschiedenen Frage ⇒ 409 `ENTITY_QUESTION_RESOLVED`; nicht gefundene IDs ⇒ 404).
Fehlercodes u. a.:
`ENTITY_PROVIDER_LOCKED`, `ENTITY_THRESHOLD_INVALID`, `ENTITY_AI_DISABLED`,
`ENTITY_ANSWER_INVALID`, `ENTITY_TARGET_MISSING`, `ENTITY_QUESTION_NOT_FOUND`,
`ENTITY_EXPLICIT_IMMUTABLE`, `ENTITY_TYPE_FIXED`, `ENTITY_TYPE_MISMATCH`,
`ENTITY_MERGE_INVALID`, `ENTITY_SPLIT_INVALID`, `ENTITY_SPLIT_NOT_FOUND`,
`ENTITY_CONFLICT`, `ENTITY_NAME_INVALID`, `ENTITY_ALIAS_INVALID`,
`ENTITY_IGNORE_NOT_FOUND`, `ENTITY_ANALYSIS_RUNNING`, `ENTITY_MODEL_MISSING`.
Schwellen-/Provider-/Modellfehler der Analyse erscheinen im Snapshot als
`analysis.pauseReason`/`error`.

## 6. Wiki-Compiler

**Datei:** `server/src/modules/wiki/wiki.compiler.ts`; Routen unverändert in
`vault.routes.ts`.

- **Deterministisch, keine KI-Aufrufe, keine Netzwerkaufrufe zur Kompilierzeit.**
  Gelesen werden Raw-Quellen (ohne `reflection`/`audio`), die Registry und die
  Entitäts-Einstellungen. KI-Erwähnungen sind gespeicherte, gekennzeichnete Daten
  und werden nur bei `enabled` eingerechnet; der Compiler startet keine Analyse.
- **Vier Typen:** `theme`, `person`, `place`, `organization`.
  - Ordner/Seiten: `wiki/themes/`, `wiki/people/`, `wiki/places/`,
    `wiki/organizations/` mit je `index.md`.
  - Muster: `wiki/patterns/thema-…`, `person-…`, `ort-…`, `organisation-…`.
  - `WikiCounts` um `places` und `organizations` erweitert; `index.md`,
    `purpose.md`, Zeitachse („Häufige Orte/Organisationen“), Ereignisse und Muster
    berücksichtigen die neuen Typen. `wiki/log.md` nennt Orte/Organisationen.
  - Explizite Marker: weiterhin `tags`/`#hashtag` (Themen), `people`/`[[Name]]`
    (Personen); neu optional `places` und `organizations` im Frontmatter.
- **Effektive Entitäten:** explizite Marker (deterministisch, autoritativ) + Registry.
  - Registry-Aliase werden nur bei aktivierter KI bzw. bei nicht-KI-Ursprung
    ausgegeben; explizite Labels bleiben sichtbar.
  - Explizite Marker werden nur per Name oder gespeichertem `explicitLabels`
    übernommen – ein KI-Alias vereinnahmt keinen expliziten Marker. Explizite Marker
    bleiben unmarkiert; manuelle Merges zwischen expliziten Entitäten bleiben.
  - Ignorierte Entitäten/Labels und für die KI nicht (mehr) zulässige Quellen werden
    gefiltert. Reine KI-Entitäten ohne verbleibende Erwähnung werden ausgeblendet,
    aber nicht gelöscht.
  - Ein `explicit:*`-Eintrag ohne Registry-Materialisierung (z. B. nur `#Thema`)
    bleibt als implizite explizite Entität sichtbar; der Entity-Service kann ihn
    per `materialize` in die Registry übernehmen.
- **Seitenkennzeichnung:** KI-Erwähnungen erscheinen als
  `KI-erkannt · GWDG/Gemini/DeepSeek · Modell · NN % · Erwähnung „…“` mit
  Quelllink; Aufschlüsselung „x explizit, y KI“; Frontmatter `ai_recognized`,
  `explicit_source_count`, `ai_source_count`, `ai_mention_count`, `origin`,
  `aliases`, `source_count`, `sources`. Explizite Seiten ohne KI sagen weiterhin
  „Keine KI“; manuelle Seiten sagen „manuell“; Seiten mit KI-Erwähnungen sagen
  „KI-erkannt“ und „(opt-in)“.
- **Pending Cards:** weiterhin nur Seitenkonflikte und unsichere Merges expliziter
  Schreibweisen. Der Text verweist ausdrücklich darauf, dass KI-Fragen im
  Wiki-Untermenü **Entitäten** stehen.
- **Fingerabdruck:** `sourceFingerprint` (Quellen) + `entityFingerprint`
  (Registry-Fingerabdruck inkl. `enabled` und zulässiger Quellpfade, ohne
  Analysefortschritt/Zeitstempel). `getWikiStatus().stale` erkennt dadurch auch
  reine Entitäts-/Einstellungsänderungen. Ein No-op bleibt byte-identisch.
- **Exporte für den Entity-Service:** `listEffectiveEntityViews`,
  `getAiEligibleSourcePaths`, `listEntityAnalysisSources`; letzteres filtert
  `local_only`-Transkripte über `recordings.privacy` + `recording_id` und meldet
  `excludedLocalOnly`.

## 7. Web-UI

Die UI ist umgesetzt. Neue/geänderte Dateien: `web/src/api/aiModelsApi.ts`,
`web/src/api/entitiesApi.ts`, `web/src/api/apiError.ts`,
`web/src/components/settings/AiModelSelector.tsx`,
`web/src/components/settings/EntityRecognitionSection.tsx`,
`web/src/components/entities/EntitiesPanel.tsx` (+ `EntityCard`, `QuestionCard`,
`EntityDialogs`, `entitiesShared`), `SettingsPage.tsx`, `WikiPage.tsx`,
`wikiApi.ts`, `VaultMigrationSection.tsx`. Der Web-Build ist verifiziert (`tsc -b`
und Vite-Produktionsbuild grün, `dist` nach `server/public` kopiert):

- **Einstellungen:** Modellwahl je Anbieter (globales Modell und Tool-Modell) aus
  der dynamischen Anbieterliste, mit Empfehlungen, Warnungen und Hinweis auf
  fehlenden Key; Abschnitt **KI-Erkennung** mit Opt-in, Analyse-Anbieter,
  Freischaltung externer Anbieter (Warnung), Schwellen, `local_only`-Opt-in
  (zusätzliche Warnung bei externem Anbieter) und GWDG-Hinweis.
- **Wiki-Untermenü „Entitäten“:** Filterchips nach Typ/Status, offene Fragen
  (Merge/Typ/vage) mit Antwortaktionen und Textfeld „Was ist das? – Hinweis für die
  KI“, Merge/Umbenennen/Typ/Trennen/Ignorieren/
  Entfernen, manuelles Anlegen, Ignorierliste mit Wiederherstellung, Analyse-Status
  und Aktionen (Weiter, Abbrechen, Fehlgeschlagene erneut, Alles neu analysieren).
- **Wiki:** Die bestehende Seite zeigt die erweiterten Zähler/Ordner und die
  KI-Kennzeichnung; offene KI-Fragen bleiben im Entitäten-Untermenü.

## 8. Verifikation

| Prüfung | Ergebnis |
|---|---|
| `server`: `npm run build` | grün (Lead-Lauf) |
| `server`: `npm test` | **409 Tests in 36 Dateien grün** (Lead-Lauf; neu `entity-ai.test.ts` 18, `migration.test.ts` 32, `wiki-compiler.test.ts` 10, `account-deletion.test.ts` 2) |
| `entity-ai.test.ts` | 18/18 (Modelllisten, Modellwahl, Tool-Modell, Pausen, Budget-Auto-Fortsetzung, fehlgeschlagene Quellen/Retry, Abbruch/Weiter, Schwellen, Typfragen, explizite Marker, local_only, Scheduler/externe Freigabe, Reanalyse, Freitext-Hinweise) |
| `migration.test.ts` | 32/32, inkl. 0029-Defaults und `UP_TO_DATE` |
| `account-deletion.test.ts` | 2/2, inkl. Purge beider neuer Tabellen |
| `wiki-compiler.test.ts` | 10/10, Zählwerte/Seitenlisten um Orte/Organisationen erweitert |
| Smoke (`scripts/docker-smoke.mjs`) | 29/29 lokal grün (Schema 27, Entitäten-/Modelllisten-Smoke) |
| Live-GWDG-Extraktions-Smoke (synthetisch) | **OK**: Katalog 14 Modelle, `qwen3.6-35b-a3b` empfohlen/verfügbar; „Cornelia Meyer“ explizit + „Conny“ (Meditation) → echte Zuordnung **90 %** (≥80 ⇒ Auto-Link, keine Merge-Frage), Alias „Conny“, 2 Quellen (1 explizit, 1 KI), Wiki-Seite mit KI-erkannt/GWDG/Prozent/„1 explizit, 1 KI“; `LIVE ENTITY SMOKE: OK` |
| `git diff --check` | sauber |
| Web-Build | **grün**: `tsc -b` + Vite-Produktionsbuild (inkl. PWA), `dist` → `server/public`; danach Server-Smoke 29/29 |

**Ehrliche Grenzen der Verifikation:** Die Provider-Aufrufe in `entity-ai.test.ts`
sind gemockt (GWDG/Gemini/DeepSeek inkl. Katalog, Chat, Extraktion, 429). Der
funktionale Live-Smoke gegen GWDG mit rein synthetischen Daten war erfolgreich
(siehe Tabelle und Intro); er belegt den End-to-End-Pfad für einen Auto-Link-Fall,
**nicht** die generelle Extraktionsqualität und **nicht** den Merge-Fragen-Pfad –
dessen 74-%-Rückfrage ist nur mit gemockten Provider-Antworten getestet. Die Web-UI
ist gebaut und API-seitig gesmoket, aber nicht visuell im Browser durchgeklickt.
Der Pfad „Freitext-Hinweis → Prompt-Kontext → gezielte Neuprüfung → automatische
Anlage“ ist mit gemockten Provider-Antworten getestet; der Live-Smoke umfasste
keine Hinweis-Eingabe.

## 9. Abnahme-Beispiele und Testabdeckung

| Beispiel / Anforderung | Verhalten | Test / Nachweis (`entity-ai.test.ts`, sofern nicht anders angegeben) |
|---|---|---|
| **Conny vs. Cornelia Meyer** | Expliziter Marker „Cornelia Meyer“ bleibt alleinige Entität; „Conny“ mit niedriger Zuordnungs-Konfidenz (74 %, gemockt) erzeugt Merge-Frage; nach „Ja“ werden Vorkommen/Alias zusammengeführt, die Wiki-Seite zeigt „KI-erkannt“, Anbieter/Modell/74 %, „1 explizit, 1 KI“; keine Seite `conny.md`. Im **Live-Smoke** ordnete das echte Modell „Conny“ mit **90 %** zu ⇒ Auto-Link (≥80), Alias und 2 Quellen, keine Merge-Frage | „fragt bei „Conny“ vs. „Cornelia Meyer“ nach, führt nach „Ja“ zusammen und kennzeichnet KI-Quellen“; Live-Smoke siehe §8 |
| **62 / 86 / 30** | 62 % ⇒ vage Frage (keine Entität/Wiki-Seite), 86 % ⇒ KI-Entität, 30 % ⇒ verworfen; `summary.vagueCandidates`/`openQuestions`; „Übernehmen“ legt Conny an | „wendet Schwellen an: 62 % vager Kandidat, 86 % Auto-Anlage, 30 % verworfen“ |
| **Apple (Organisation)** | 61 % Typ-Unsicherheit ⇒ Typ-Frage mit Verteilung (`organization:61, theme:22, …`), SAP mit 88 % ⇒ automatisch Organisation; Typ-Antwort legt Apple als Organisation an, `wiki/organizations/apple.md` + Index | „stellt Typfragen mit Verteilung und legt klare Organisationen automatisch an“ |
| **Explizite Marker** | Zwei verschiedene explizite Marker werden nur per Frage vorgeschlagen, nie automatisch fusioniert; „Nein, getrennt“ merkt die Trennung und „Alles neu analysieren“ fragt nicht erneut; explizite Marker nicht entfernbar/typänderbar, ignorieren/wiederherstellen möglich | „führt zwei unterschiedliche explizite Marker niemals automatisch zusammen – nur Rückfrage, Trennung wird gemerkt“; „schützt explizite Entitäten vor Entfernen/Typänderung und erlaubt Ignorieren mit Wiederherstellung“ |
| **Teamarbeit** | Freies „Teamarbeit“ (86 %) wird mit explizitem `#Teamarbeit` verknüpft; eine Entität, 1 explizit + 1 KI, Seite `wiki/themes/teamarbeit.md` mit Quellenaufschlüsselung | „verknüpft ein freies Thema mit einem expliziten #Thema und weist die Quellenaufschlüsselung aus“ |
| **local_only** | Standardmäßig ausgeschlossen (`sourcesTotal:1`, `localOnlyExcluded:1`), kein Prompt mit dem Transkript; mit Opt-in analysiert und Seite „Frau Geheim“; danach wieder ausgeblendet, Registry bewahrt die Daten; externer Anbieter ohne Freigabe ⇒ 400 `ENTITY_PROVIDER_LOCKED` | „analysiert local_only-Transkripte nur mit Opt-in und blendet KI-Daten danach wieder aus“ |
| **Modellwechsel / Tool-Modell** | Globale Modellwahl `glm-5.3` steuert die Entitätsanalyse, Tool-Modell `qwen3.8-27b` den Task-Agenten; dynamische Listen mit Empfehlung statt Allowlist, Tool-Fähigkeit geprüft; nicht verfügbares Modell pausiert sichtbar (`pauseReason: "model"`) ohne stillen Fallback; „Alles neu analysieren“ nutzt das neue Modell und erhält Umbenennung/Aliase | „lädt Modelllisten dynamisch: Allowlist nur Empfehlung, externe/Nicht-Chat-Modelle gesperrt“; „wendet globale Modellwahl auf Entitätsanalyse und Tool-Modell auf den Task-Agenten an“; „pausiert bei nicht verfügbarem Modell sichtbar und fällt nicht still zurück“; „bewahrt bei „Alles neu analysieren“ Umbenennungen, Ignorierungen und Entitäten und nutzt das neue Modell“ |
| **Budget / Pause / Ausschalten** | 429/Tagesbudget ⇒ `pauseReason: "budget"` mit `resumeAfter`, kein stiller Quellenfehler; Scheduler setzt nach `resumeAfter` automatisch fort; Abbruch nach aktueller Quelle, „Weiter“ setzt fort. Ausschalten pausiert den Lauf und blendet KI-Daten aus, die Registry bleibt (kein separater Test; das Ausblenden ist über den `local_only`-Opt-out und die Compiler-Filterung abgedeckt) | „pausiert bei Budget-/Rate-Limit und läuft am nächsten Tag automatisch weiter“; „bricht nach der aktuellen Quelle ab und setzt mit „Weiter“ fort“; „analysiert local_only-Transkripte nur mit Opt-in und blendet KI-Daten danach wieder aus“ |
| **Fehlgeschlagene Quellen** | Ungültige Modellantwort („kein-json“) ⇒ Quelle `failed`, Lauf `completed` mit `failed:1`, kein Entitäts-/Frage-Artefakt; „Fehlgeschlagene erneut versuchen“ reiht die Quelle wieder ein; nach erfolgreichem Lauf `failed:0`, Entität vorhanden | „zählt endgültig fehlgeschlagene Quellen und verarbeitet sie über „Fehlgeschlagene erneut versuchen““ |
| **Korrekturen** | Manuell anlegen (nicht KI), Merge (Alias „Conny“/„Corni“ → „Cornelia Meyer“), Split, Typ ändern, Umbenennen, Ignorieren/Wiederherstellen, Entfernen; Wiki-Seiten folgen | „zeigt manuell angelegte Entitäten, unterstützt Merge/Umbenennen/Typ/Trennen/Ignorieren/Entfernen“ |
| **Schwellenänderung** | Geänderte Schwellen wirken nur auf künftige Analysen; offene Karte „Conny“ (62 %) bleibt; neue Quelle: Timo 72 % ⇒ Auto-Anlage bei 70, Jana 45 % ⇒ verworfen bei 50; `auto=question` ⇒ 400 | „wendet geänderte Schwellen nur auf künftige Analysen an und lässt offene Karten unverändert“ |
| **Freitext-Hinweis „Was ist das?“** | Hinweis an offener Frage (max. 1000 Zeichen) wird gespeichert und im Prompt mitgegeben; unveränderte Extraktion ⇒ Frage bleibt offen, Hinweis bleibt; Quelle wird gezielt neu geprüft; mit Hinweis ordnet die KI „Conny“ als Ort ein (92 %) ⇒ Entität angelegt, Frage weg, Hinweis in der Registry erhalten; fremde Frage ⇒ 404; zu lang ⇒ 400 | „speichert Freitext-Hinweise an offenen Fragen, gibt sie der KI mit und prüft die betroffenen Quellen gezielt neu“ |
| **Scheduler / externe Freigabe** | Neuer Raw-Eintrag wird im Scheduler-Tick automatisch erkannt; nach Freigabe von Gemini mit Gemini-Key wird Gemini Analyse-Anbieter und die Erwähnung trägt `provider: "gemini"`; Sperren setzt sichtbar auf GWDG zurück | „erkennt neue Quellen automatisch im Scheduler-Tick und respektiert externe Anbieter-Freigabe“ |
| **Kontolöschung** | Beide neuen Tabellen und das Vault-Verzeichnis (inkl. Registry) werden entfernt; fremde Daten/Vaults bleiben | `account-deletion.test.ts` (2) |
| **Migration 0029** | Tabellen mit sicheren Defaults; Bestandsnutzer erhalten; `SCHEMA_VERSION = 27`; `UP_TO_DATE` | `migration.test.ts` – „0029: legt Modellwahl- und Entitäts-KI-Einstellungen mit sicheren Defaults an“ |
| **Wiki-Zählwerte** | 4 Typen/Ordner; leere Kompilierung 9 Seiten (vorher 7); Seitenlisten/Log enthalten Orte/Organisationen; bestehende explizite Logik unverändert | `wiki-compiler.test.ts` (10) |

## 10. Bekannte Grenzen und bewusste Auslassungen

- **Kein Chunking:** Quellen werden bei 60.000 Zeichen abgeschnitten; lange Notizen
  verlieren den hinteren Teil. Eine Token-/Chunking-Strategie ist nicht umgesetzt.
- **Konfidenz nicht kalibriert:** 0–100 ist Modell-Selbsteinschätzung; Schwellen sind
  Erfahrungswerte, keine statistisch abgesicherten Wahrscheinlichkeiten.
- **Kein Extraktions-Benchmark:** Es wurde kein synthetischer Benchmark und keine
  Qualitätsmessung realer Modelle durchgeführt; die entsprechenden Vorarbeiten wurden
  bewusst nicht beauftragt. Die Provider-Aufrufe in den Tests sind gemockt; der
  Merge-Fragen-Pfad (74 %) ist nur gemockt getestet. Ein funktionaler Live-Smoke
  gegen GWDG mit synthetischen Daten war erfolgreich (90-%-Auto-Link-Fall, siehe §8);
  daraus folgt keine Qualitätsaussage für weitere Quellen oder Modelle.
- **Kein JSON-/`response_format`-Modus:** Die Anbieter werden über einen strengen
  Prompt und serverseitige Validierung genutzt; fehlerhafte Antworten kosten einen
  Inhalts-Retry und können Quellen fehlschlagen lassen.
- **Tool-Fähigkeit:** bei GWDG nur für Qwen3.6-35B-A3B und Qwen3.8-27B statisch
  verifiziert; externe Tool-Modelle sind wählbar, ihre Tool-Unterstützung ist
  laufzeitabhängig.
- **Modellwechsel / Schwellen / Opt-in:** keine automatische Neu-Analyse; nur neue
  oder geänderte Quellen bzw. „Alles neu analysieren“. Nachträgliche
  `local_only`-Freigabe erfasst bestehende Quellen nicht rückwirkend; sie erscheinen
  ggf. als ausstehend.
- **Registry:** Klartext im Vault (gleiche Schutzgrenze wie Vault, in Git und Backups);
  keine Verschlüsselung at rest, kein separater Lock. Sie kann Anbieter-/Modellnamen
  und Entitätslabels enthalten.
- **Fragen/Prüfkarten:** KI-Fragen stehen nicht in `pending-cards.md`, sondern im
  Entitäten-Untermenü. Bestehende Konflikt-/Merge-Prüfkarten bleiben unverändert.
- **Hinweis ist Kontext, kein Zwang:** Der Freitext-Hinweis ersetzt weder einen
  expliziten Marker noch die Schwellen; die KI kann weiterhin unsicher sein und die
  Frage bleibt offen. Max. 50 Hinweise je Extraktion (jüngste zuerst), max. 1000
  Zeichen je Hinweis; die gezielte Neuprüfung kostet reguläre Anbieter-Aufrufe und
  ändert den Prompt auch für andere Quellen desselben Laufs. Entschiedene Fragen
  wirken nicht mehr als Prompt-Kontext.
- **Ausschalten:** Entitäten/Aliase mit KI-Ursprung werden ausgeblendet, die Registry
  bleibt. Explizite und manuelle Entitäten bleiben sichtbar. Der Code-Pfad ist
  implementiert, aber nicht durch einen eigenen Test „disable“ abgesichert.
- **Kein Löschen von Raw** und kein nachträgliches Entfernen einzelner
  Quellenerwähnungen per UI; nur Registry-Entitäten werden entfernt/ignoriert.
- **Web-UI:** Die Ansichten sind implementiert (o. g. Dateien) und gebaut; ein
  visueller Browser-Durchlauf (Klicktest) steht aus.

## 11. Abschluss Phase 8

Phase 8 erweitert das Wiki um eine transparente, opt-in-KI-Entitätserkennung und
ergänzt die globale Modellwahl samt Tool-Modell, ohne den deterministischen Compiler
oder die Vault-Schutzgrenze aufzugeben. Schema 27 mit 30 Migrationen und 34 Tabellen;
409 Tests in 36 Dateien; Smoke 29/29 lokal grün. Alle Entscheidungen sind in
[ADR 0011](../adr/0011-ki-entitaetserkennung-und-modellwahl.md) festgehalten; die
Anpassungen an Vault- und Wiki-Grundsätzen stehen in
[ADR 0006](../adr/0006-vault-fundament.md) und
[ADR 0009](../adr/0009-wiki-und-reflexion.md).
