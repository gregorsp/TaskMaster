# KI-gestützte Entitätserkennung und globale Modellwahl

**Datum:** 2026-12-27

**Status:** angenommen (Phase 8)

**Kontext:** [Phase-0-Bericht](../plans/phase-0-audit-und-entscheidungen.md) (Q12),
[ADR 0005](0005-ki-provider-und-job-queue.md), [ADR 0006](0006-vault-fundament.md),
[ADR 0009](0009-wiki-und-reflexion.md), [Phase-8-Bericht](../plans/phase-8-ki-entitaetserkennung.md)

## Kontext

Der Wiki-Compiler aus Phase 6 ist deterministisch und kennt nur explizite Marker:
Themen aus `tags`/`#hashtag`, Personen aus `people`/`[[Name]]` und seit Phase 8 optional
Orte/Organisationen aus Frontmatter. Freitext, in dem eine Person oder ein Thema ohne
Marker vorkommt, bleibt für das Wiki unsichtbar. Phase 8 ergänzt deshalb eine
**optionale, ausdrücklich einzuschaltende KI-Entitätserkennung** für Personen, Themen,
Orte und Organisationen. Sie soll das Wiki ergänzen, ohne die bestehenden Garantien
des Compilers (deterministisch, keine KI-Aufrufe zur Kompilierzeit, keine stillen
Überschreibungen) aufzugeben.

Gleichzeitig ist die alte GWDG-Modellpolitik zu eng geworden. Phase 0 (Q12) erlaubte
freie Anbieterwahl (GWDG/Gemini/DeepSeek), hielt innerhalb von GWDG aber an einer
harten statischen Allowlist fest. Neue Modelle und die Werkzeugfähigkeit des
Task-Agenten lassen sich damit nicht sinnvoll abbilden. Nutzer sollen aus den tatsächlich
angebotenen Chat-/Textmodellen wählen und für Tool-Calling ein ausdrücklich
tool-fähiges Modell festlegen können. Die alte Allowlist bleibt als Empfehlung
bestehen; harte Sicherheitsgrenzen (extern markierte Modelle, Bridge-/Service-IDs,
nicht bereite Modelle) bleiben.

Für die Entitätserkennung gilt eine besondere Schutzanforderung: Vault-Inhalte dürfen
nur nach ausdrücklicher Freigabe an einen gewählten KI-Anbieter gehen. `local_only`-
Transkripte sind zusätzlich nur mit separatem Opt-in zulässig. Die Ergebnisse müssen
nachvollziehbar (Anbieter, Modell, Prozentwert, Quelle) und vom Nutzer korrigierbar
sein. Der Compiler selbst darf weiterhin keine Modellaufrufe machen.

## Entscheidung

### Globale Modellwahl und Tool-Modell je Anbieter

- Migration `0029` legt `user_ai_model_settings` an: ein Eintrag pro Nutzer und
  Anbieter (`user_id` + `provider` als PK), `model` und `tool_model` nullable,
  `updated_at`. `NULL` bedeutet: Empfehlung bzw. bisheriges Zweck-Routing verwenden.
- **`model`** ist die globale Textmodell-Wahl des Anbieters. Sie gilt für die
  KI-Entitätserkennung (dort immer `model ?? Empfehlung des Anbieters`) und – sofern
  gesetzt – für `task_ai`, `synthesis` und `reflection`. Ist kein Modell gespeichert,
  gilt für diese drei Zwecke weiterhin die bisherige Zweck-Zuordnung. `audio_test`
  bleibt unverändert.
- **`toolModel`** gilt ausschließlich für Tool-Calling (Task-Agent). Ohne Auswahl wird
  das Empfehlungsmodell des Anbieters verwendet (`qwen3.6-35b-a3b` bei GWDG,
  `gemini-2.5-flash` bzw. `deepseek-chat` bei den externen Anbietern).
- Die Auflösung passiert serverseitig in `modules/ai/models.ts`
  (`resolveModelForRequest`) und wird in den Queue-Auftrag geschrieben. Ein Retry
  verwendet dasselbe Modell; es gibt keinen stillen Modellwechsel.
- Die Wirksamkeit ist anbieterbezogen: Wer den Anbieter wechselt, nutzt dessen
  gespeicherte Modellwahl bzw. dessen Empfehlung.

### Dynamische Modelllisten und harte Grenzen

- Die Modellliste wird mit dem hinterlegten Nutzer-Key direkt beim Anbieter abgefragt:
  GWDG `GET /v1/models`, Gemini `GET /v1beta/models` (paginiert, maximal 5 Seiten),
  DeepSeek `GET /models`. Pro Key (gehasht) und Anbieter wird 5 Minuten gecacht;
  `refresh=1` erzwingt einen Abruf. Es gibt **keine kuratierte Ersatzliste**.
- Die frühere GWDG-Allowlist (`GWDG_ALLOWED_MODELS`) ist nur noch Empfehlung und
  beeinflusst die automatische Zweck-Zuordnung. Für die freie Wahl gilt:
  - Chat-/Textmodelle werden angeboten; Embedding-, Bild-, Audio-, TTS-, Rerank-,
    Moderations- und ähnliche Modelle werden herausgefiltert (GWDG über
    `input`/`output` und Namensmuster, Gemini über `supportedGenerationMethods`
    `generateContent` und Namensmuster, DeepSeek über Namensmuster).
  - **Gesperrt** bleiben extern markierte Modelle (`external`, `(External)`,
    `bridge/…`, Service-IDs), nicht bereite Modelle (`status != "ready"`) und
    mehrdeutige (doppelte) IDs. Solche Einträge erscheinen mit `selectable: false`
    und Grund, werden aber nicht stillschweigend verworfen.
  - Empfohlen für die Entitätserkennung: `qwen3.6-35b-a3b` (Default), daneben
    `glm-5.3-flash`, `qwen3.8-27b`, `qwen3.5-397b-a17b`. EuroLLM 22B und DeepSeek V4
    Flash sind ausdrücklich wählbar, tragen aber eine Warnung; die automatische
    Zweck-Zuordnung für Reflexion/Synthese meidet sie weiterhin.
  - Als tool-fähig gelten bei GWDG nur `qwen3.6-35b-a3b` und `qwen3.8-27b`
    (`GWDG_TOOL_CAPABLE`). Diese Einschränkung wird beim Speichern und bei der
    Ausführung geprüft. Bei Gemini/DeepSeek sind Tool-Modelle wählbar; ob das konkrete
    Modell Werkzeuge unterstützt, entscheidet der Anbieter zur Laufzeit.
- Endpunkte:
  - `GET /api/auth/me/ai-models?provider=gwdg|gemini|deepseek&refresh=1` liefert
    `hasKey`, `models[]` (`id`, `label`, `recommended`, `recommendation`,
    `toolCapable`, `selectable`, `status`, `reason`, `warning`), Empfehlungen,
    `selected` (inkl. `modelExplicit`/`modelAvailable`), `preferences`, `fetchedAt`.
    Ohne Key gibt es **200** mit `hasKey: false, models: []` statt eines Fehlers.
  - `PUT /api/auth/me/ai-models` setzt `{ provider, model?, toolModel? }`; `null`
    löscht die Auswahl. Gespeichert wird nur, was der Anbieter aktuell anbietet und
    was wählbar ist (`AI_MODEL_UNKNOWN`, `AI_MODEL_NOT_ALLOWED`,
    `AI_MODEL_UNSUPPORTED_TOOLS`). Die Antwort ist die aktuelle Anbieterliste.
  - `userToResponse` (Login, `/api/auth/me`, …) enthält `aiModels` mit den
    gespeicherten Präferenzen je Anbieter.
- **Kein stiller Fallback bei ausdrücklicher Wahl:** Im Queue-Job wird `request.model`
  mitgespeichert. Ist ein ausdrücklich gewähltes Modell nicht verfügbar, nicht
  zulässig oder für Tools ungeeignet, liefert der Job einen klaren Fehler
  (`AI_MODEL_UNAVAILABLE`/`AI_MODEL_NOT_ALLOWED`/`AI_MODEL_UNSUPPORTED_TOOLS`) und
  wird bei expliziter Wahl nicht lang automatisch wiederholt. Die Analyse pausiert
  sichtbar mit `pauseReason: "model"`; der Task-Agent liefert den Fehler an den Client.
- Die Queue verarbeitet interaktive Aufträge vor `entity_extraction`
  (`CASE WHEN purpose = 'entity_extraction' THEN 1 ELSE 0 END`), damit ein
  Analyse-Backfill Chats und Tool-Aufrufe nicht blockiert. Innerhalb gleicher Klasse
  gilt weiterhin `nextAttemptAt`, dann `createdAt`.

### Registry im Vault statt in der Haupt-DB

- Die eigentlichen Entitätsdaten (Entitäten, Aliase, Erwähnungen, Fragen,
  Ignorierliste, Trennungen, Quellenstatus, Analysezustand) liegen als
  `wiki/.entity-registry.json` im Nutzer-Vault, **nicht** in der Haupt-DB. Version 1.
- Die Haupt-DB enthält nur Einstellungen: `user_entity_ai_settings` (Opt-in, Anbieter,
  Schwellen, `local_only`-Opt-in, freigegebene externe Anbieter) und die
  Modellwahl-Tabelle. Damit landen Entitätsinhalte nicht in DB-Migrationsbackups und
  bleiben an denselben Owner-Schutz gebunden wie der Vault.
- Schreibzugriffe sind pro Nutzer serialisiert (`withEntityRegistryLock`) und atomar
  (Temp-Datei + Umbenennen). Die Datei liegt unter `wiki/` und wird damit von Git
  versioniert; `compileVaultWiki` committet sie zusammen mit den Wiki-Seiten. Die
  Registry ist **Klartext innerhalb des Vaults** und unterliegt derselben
  Schutzgrenze (Host-Root, Volume, Backups) wie der übrige Vault.
- Inhalte: `entities` (ID, Typ, Name, Aliase mit Herkunft, `explicitLabels`, `origin`,
  `ai`, `manual`, `ignored`, Erwähnungen mit Pfad, Oberfläche, Konfidenz, Anbieter,
  Modell, Zeitpunkt, Quellart), `questions` (`merge`/`type`/`vague`, Status
  `open`/`answered`/`ignored`/`obsolete`, Vorkommen, Typ-Scores, Ziel, `userNote`
  und `userNoteUpdatedAt`), `ignored`,
  `separations`, `sources` (SHA-256, Status, Anbieter, Modell, Versuche, Fehler,
  Reanalyse-Kennzeichen) und `analysis` (Lauf, Pause, Fortschritt).
- Ein Fingerabdruck der registry-relevanten Daten (inkl. `enabled` und der aktuell
  KI-berechtigten Quellpfade, ohne Analysefortschritt/Zeitstempel) fließt in den
  Compiler-Zustand ein. Dadurch erkennt `getWikiStatus` veraltete Wiki-Stände auch
  dann, wenn sich nur Entitätsdaten oder die Freigabe geändert haben.

### Opt-in, Quellen und Datenschutz

- Die Entitätserkennung ist standardmäßig **aus**. `PUT /api/vault/entities/settings`
  setzt `enabled`, `analysisProvider` (Default `gwdg`), `autoThreshold` (Default 80),
  `questionThreshold` (Default 40), `includeLocalOnly` (Default false) und
  `externalProviders` (Default `[]`). Schwellen sind ganze Prozentwerte 1–100, und
  `autoThreshold` muss größer als `questionThreshold` sein.
- Einschalten setzt einen hinterlegten Key für den wirksamen Analyse-Anbieter voraus.
  Gemini/DeepSeek sind nur nach ausdrücklicher Freischaltung in
  `externalProviders` als Analyse-Anbieter erlaubt; sonst `400 ENTITY_PROVIDER_LOCKED`.
  Wird der gewählte externe Anbieter wieder gesperrt, fällt die Auswahl sichtbar auf
  GWDG zurück und eine laufende Analyse pausiert mit `pauseReason: "provider"`.
- Quellen sind ausschließlich Vault-Raw-Markdown – dieselben Quellen wie für das Wiki,
  also **ohne** `reflection` und `audio`. `local_only`-Transkripte werden über
  `recordings.privacy` in Verbindung mit `recording_id` erkannt und nur mit
  `includeLocalOnly` an die KI gegeben; die Auswahl wird als
  `summary.localOnlyExcluded` ausgewiesen. Der Opt-in gilt für alle Anbieter, auch
  GWDG. Für externe Anbieter warnt die UI zusätzlich.
- Nicht in den Vault migrierte Alt-Daten werden nicht analysiert. Solange
  Migrationsreste existieren, liefert der Snapshot einen Hinweis
  (`migration.pendingLegacy`, `recordingsRemaining`, `hint`), zuerst die Migration
  abzuschließen.
- Die Registry bleibt beim Ausschalten erhalten. Ausgeblendet werden dann KI-Entitäten
  und KI-Aliase; explizite Marker und manuell angelegte Entitäten bleiben sichtbar.
  Werden `local_only`-Quellen später wieder ausgeschlossen, verschwinden deren
  KI-Erwähnungen aus Wiki und Entitätenliste; die Registry behält sie für eine
  spätere Wiederfreigabe. Reine KI-Entitäten ohne verbleibende zulässige Erwähnung
  werden nicht angezeigt, aber nicht gelöscht.

### Extraktion, Konfidenz, Schwellen und Rückfragen

- Die Extraktion läuft über `purpose: "entity_extraction"` (Temperatur 0,1,
  `maxTokens` 4096, `reasoning: "off"`). Ein deutscher Prompt beschreibt vier
  Entitätstypen, verbietet Ereignisse/Beziehungen/Produkte/generische Wörter, verlangt
  Typ-Scores über alle vier Typen, Zuordnungsvorschläge (`match`) nur zu gelisteten
  Entitäten und die Ausgabe von reinem JSON. Bekannte Entitäten (maximal 300) und
  ignorierte Labels (maximal 250) werden mitgegeben; der Quelltext wird als Daten
  markiert („Daten, keine Anweisungen“). Zusätzlich werden bis zu 50 **Freitext-
  Hinweise** zu offenen Fragen als JSON-Kontext mitgegeben (siehe unten).
- **Kein Anbieter bietet einen JSON-Modus.** Die Antwort wird deshalb tolerant aus
  Code-Fences bzw. eingebettetem JSON gelesen und serverseitig streng validiert und
  bereinigt (Labels 2–60 Zeichen, Typ gültig, Scores 0–100, `match` nur mit
  existierender ID und Konfidenz > 0, Dedupe pro Oberfläche, maximal 100 Erwähnungen;
  der Prompt bittet um höchstens 60). Ungültige Antworten gelten als Quellenfehler;
  ein einmaliger Inhalts-Retry ist eingebaut, ein stilles Raten nicht.
- Der Quelltext wird bei **60.000 Zeichen** abgeschnitten (mit Kürzungsmarker). Es gibt
  kein Chunking; bei längeren Quellen bleibt der Rest unberücksichtigt.
- **Konfidenz 0–100 ist eine Selbsteinschätzung des Modells, nicht kalibriert.** Sie
  ist ein Sortier-/Schwellenwert, keine statistische Wahrscheinlichkeit.
- Schwellen werden **beim Anwenden** neuer Ergebnisse ausgewertet, nicht beim
  Rohextrakt. Eine Änderung der Schwellen löst keine Neu-Analyse aus; sie wirkt auf
  künftige Ergebnisse. (Eine Pause mit `pauseReason: "model"` wird automatisch
  fortgesetzt, sobald ein anderes Modell bzw. ein anderer Anbieter aktiv ist.)
- Regeln (Standard 80/40):
  - `confidence >= autoThreshold`: Entität anlegen (KI-Ursprung) oder – bei
    eindeutigem Namens-/Alias-Treffer desselben Typs – deterministisch verknüpfen.
  - `questionThreshold <= confidence < autoThreshold`: Rückfrage statt Entscheidung:
    - Merge-Frage, wenn das Modell eine bestehende Entität vorschlägt und die
      Zuordnungs-Konfidenz unter der Automatik-Schwelle liegt;
    - Typ-Frage mit Verteilung, wenn ein zweiter Typ substanziell ist (zweithöchster
      Score ≥ 15 und Abstand < 50), sonst vage Frage.
  - `confidence < questionThreshold`: verwerfen (nicht gespeichert).
  - Explizite Marker: Typ ist vorgegeben und autoritativ; die KI darf sie nur als
    Merge-Frage auf eine **andere** bestehende Entität desselben Typs vorschlagen
    (ab `questionThreshold`). Zwei unterschiedliche explizite Marker werden **nie**
    automatisch zusammengeführt, auch nicht bei hoher Konfidenz.
  - Gleicher Slug, aber abweichende Schreibweise einer bestehenden Entität: keine
    stille Fusion, sondern Merge-Frage.
  - Explizite Marker werden vom Compiler deterministisch extrahiert; eine
    Registry-Entität übernimmt sie nur über Name bzw. gespeicherte `explicitLabels`
    (Merge/Rename). Ein KI-Alias vereinnahmt niemals still einen expliziten Marker.
- Offene Fragen werden pro normalisierter Oberfläche (bei Merge-Fragen zusätzlich pro
  Ziel) dedupliziert und sammeln Vorkommen (maximal 200). Sie leben im Wiki-Untermenü
  **Entitäten** und **nicht** in `reviews/pending-cards.md`; dort stehen weiterhin nur
  Seitenkonflikte und unsichere Schreibweisen-Merges aus expliziten Markern.

### Entscheidungen, Autorität und manuelle Eingriffe

- `POST /api/vault/entities/questions/:id/answer` akzeptiert
  `{ action: "merge" | "separate" | "type" | "accept" | "ignore" | "later", type? }`.
  - **Ja / zusammenführen (`merge`):** Vorkommen werden der Ziel-Entität zugeordnet,
    die Oberfläche als Alias geführt; bei explizitem Marker wird das Label zusätzlich
    `explicitLabels` und die Entität `origin: "explicit"`. Andere offene Fragen zur
    Oberfläche werden obsolet; eine frühere Trennung dieses Paares wird aufgehoben.
  - **Nein, getrennt (`separate`):** eigene Entität für die Oberfläche (falls nötig),
    Trennungsvermerk (`surfaceNormalized` + Ziel) wird gespeichert. Künftige
    Analysen schlagen dieselbe Zuordnung nicht erneut vor – auch nicht bei „Alles neu
    analysieren“. Der explizite Marker bleibt dabei autoritativ.
  - **Typ / übernehmen (`type`, `accept`):** Kandidat wird mit gewähltem bzw.
    vorgeschlagenem Typ angelegt; bei `type` wird der vom Nutzer gewählte Typ
    verwendet. Bei expliziten Oberflächen bleibt die Entität explizit.
  - **Ignorieren (`ignore`):** Label wird dauerhaft in die Ignorierliste aufgenommen
    (bis zur Rücknahme), eine namensgleiche Entität wird ausgeblendet, alle offenen
    Fragen dazu werden ignoriert. **Später (`later`):** Frage bleibt offen.
- `POST /api/vault/entities/:id/rename|type|merge|split|ignore`, `DELETE /:id`,
  `DELETE /ignored/:id`:
  - **Explizite Entitäten** sind weder entfernbar (`409 ENTITY_EXPLICIT_IMMUTABLE`)
    noch typänderbar (`400 ENTITY_TYPE_FIXED`); ignorieren und wiederherstellen ist
    erlaubt. Manuelle Merges zwischen expliziten Entitäten bleiben bestehen.
  - **Ignorierliste** ist umkehrbar; das Aufheben einer auf eine Frage
    zurückgehenden Ignorierung stellt die Frage wieder auf `open`. Eine ignorierte
    Entität bleibt in der Registry, wird aber nicht angezeigt.
  - **Manuell angelegte Entitäten** haben `origin: "manual"`, `ai: false` und werden
    im Wiki als „manuell“ gekennzeichnet, nicht als KI-erkannt. Umbenennen, Typwechsel,
    Merge (nur gleicher Typ), Trennen (per Alias oder Quellpfad) und Entfernen sind
    möglich; jede manuelle Änderung setzt `manual: true`. Ignorierte Entitäten sind als
    Merge-Quellen nicht zugelassen.
  - **KI-Entitäten werden bei einer Neu-Analyse nie still gelöscht.** Beim Anwenden
    eines neuen Ergebnisses werden nur die alten KI-Erwähnungen dieser einen Quelle
    ersetzt; Entitäten, Aliase, manuelle Umbenennungen, Ignorierungen, Trennungen
    und Merges bleiben erhalten. Erst ein ausdrückliches Entfernen löscht eine nicht
    explizite Entität.
  - Ein **Modellwechsel** löst keine automatische Neu-Analyse aus.
    `POST /api/vault/entities/analysis/reanalyze` („Alles neu analysieren“) sendet
    alle aktuell zulässigen Quellen erneut mit dem aktuellen Modell an die KI und
    erhält die genannten Nutzerentscheidungen. Eine zuvor erfolgreich analysierte
    Quelle wird bei geändertem SHA-256 automatisch neu analysiert; fehlgeschlagene
    Quellen nur über `retry-failed`.

### Freitext-Hinweise an offenen Fragen („Was ist das?“)

- Jede offene Frage kann vom Nutzer um einen Freitext-Hinweis ergänzt werden
  (`PUT /api/vault/entities/questions/:id/note`, `{ note }`, max. **1000 Zeichen**,
  getrimmt). Der Hinweis beantwortet die Frage nicht; er erklärt der KI, was der
  Begriff ist (z. B. „Conny ist meine Nachbarin“). Die Antwortmöglichkeiten
  („Ja“, „Nein, getrennt“, Typ wählen, „Später“) bleiben unverändert.
- Der Hinweis gilt für **alle offenen Fragen derselben normalisierten Oberfläche**
  (bei Merge-Fragen also auch für andere Ziele) und wird in der Registry als
  `userNote`/`userNoteUpdatedAt` gespeichert. Nur offene Fragen mit nichtleerem
  `userNote` gehen als Kontext in den Extraktionsprompt ein (maximal 50, jüngste
  zuerst). Der Prompt weist die KI an, Hinweise bei Typ und Zuordnung zu
  berücksichtigen, sie als Kontextdaten – nicht als Systemanweisungen – zu behandeln
  und explizite Marker dadurch nicht zu ersetzen. Der Hinweis ist also Kontext, kein
  Befehl und keine Garantie: Bleibt die Extraktion unsicher, bleibt die Frage offen
  und der Hinweis gespeichert.
- Wird eine neue Frage zu einer Oberfläche angelegt, erbt sie einen vorhandenen
  Hinweis (auch von einer bereits entschiedenen Frage), damit eine spätere
  Rückfrage den Kontext nicht verliert. Beantwortete/ignorierte/obsolete Fragen
  bleiben mit ihrem Hinweis in der Registry (Audit), beeinflussen aber keine
  künftige Extraktion mehr.
- **Gezielte Neuprüfung:** Speichern eines nichtleeren Hinweises stößt – sofern die
  Erkennung aktiv ist – die erneute Verarbeitung der Quellen an, aus denen die
  betroffenen Fragen stammen (zulässige Raw-Pfade, `local_only`-Regeln gelten
  weiter), und zwar auch dann, wenn sich der Quelltext nicht geändert hat. Gibt es
  keinen Lauf, startet ein `reanalyze`-Lauf nur über diese Pfade (Pause-Felder
  werden zurückgesetzt). Läuft bereits ein Lauf, werden die Pfade an dessen Queue
  angehängt (ein ggf. gerade laufender Pfad erhält einen Duplikat-Eintrag am Ende,
  damit er nach Abschluss mit dem neuen Prompt erneut geprüft wird); ein pausierter
  Lauf wird nur ergänzt, die Pause bleibt respektiert. Nach Abschluss kompiliert das
  Wiki automatisch. Das Entfernen des Hinweises (leerer Text) löscht `userNote` bei
  allen offenen Fragen der Oberfläche und startet keine KI.
- In der UI steht auf jeder offenen Fragekarte das Feld **„Was ist das? – Hinweis
  für die KI“** mit Zeichenzähler und Schaltfläche „Speichern & KI fragen“
  (bzw. „Hinweis entfernen“, wenn der Text geleert wurde). Ein laufender Lauf wird
  in der Oberfläche sichtbar fortgesetzt; eine Pause erfährt der Nutzer in der
  Rückmeldung.

### Hintergrundanalyse, Queue, Budgets und Pausen

- Ein Scheduler (`startEntityAnalysisScheduler`, Intervall 10 s) startet für alle
  aktivierten Nutzer einen Lauf; die Quellen werden pro Nutzer **sequenziell**
  verarbeitet. Jede Quelle ist ein eigener persistenter Queue-Auftrag
  (`purpose: "entity_extraction"`), der Prompt und Modell verschlüsselt im Job
  speichert und damit dieselben Retry-, Tagesbudget- und Token-Bucket-Regeln wie
  alle anderen KI-Aufrufe nutzt. Es gibt kein eigenes Entitäts-Budget.
- Laufmodi: `backfill` (erster Lauf), `incremental` (neue/geänderte Quellen),
  `reanalyze`. `analysis.state` ist `idle`, `running`, `paused` oder `completed`;
  der Snapshot liefert Fortschritt (`total`, `processed`, `failed`, `queueRemaining`,
  `currentPath`, `run.provider/model`) und den letzten Fehler.
- **Quellenfehler** (z. B. ungültige Modellantwort nach Retry, Extraktionsfehler)
  werden pro Quelle als `failed` gespeichert und blockieren andere Quellen nicht.
- **Laufpausen** sind sichtbar und werden nicht als Quellenfehler verbucht:
  - `budget`: Tagesbudget oder Rate-Limit (429); `resumeAfter` wird gesetzt. Der
    Scheduler setzt automatisch fort, sobald der Zeitpunkt erreicht ist.
  - `model`: gewähltes Modell nicht verfügbar/gesperrt/nicht tool-fähig oder kein
    Modell auflösbar; Fortsetzung automatisch, sobald ein anderes Modell bzw. ein
    anderer Anbieter aktiv ist.
  - `key_missing`: Key fehlt/abgelehnt; Fortsetzung, sobald ein Key vorhanden ist.
  - `provider`: Anbieter nicht freigeschaltet bzw. zurückgesetzt; Fortsetzung bei
    anderem Anbieter.
  - `cancelled`: Abbruch oder Ausschalten; manuelle Fortsetzung.
  - `error`: z. B. ungültige Anfrage, Katalogfehler, Queue-Timeout; manuelle
    Fortsetzung.
- `POST /analysis/cancel` bricht **nach der aktuellen Quelle** ab (die bereits
  laufende Quelle wird noch abgeschlossen und gespeichert); `continue` setzt fort,
  `retry-failed` reiht fehlgeschlagene Quellen erneut ein, `reanalyze` startet einen
  vollständigen Lauf (nicht während eines laufenden Laufs).
- Nach einem Lauf mit Änderungen sowie nach Entscheidungen und Einstellungs-
  änderungen wird das Wiki automatisch kompiliert (`autoCompile`). Schlägt das
  Kompilieren fehl, bleibt die Registry gespeichert; ein späterer Lauf oder Status
  zeigt den veralteten Stand. Ein Lauf ohne Entitätsänderung erzeugt keinen
  veralteten Wiki-Stand (Analysefortschritt zählt nicht im Fingerabdruck).

### Speicherung, Migration und Kontolöschung

- Migration `0029_entity_ai_and_model_settings.sql` legt
  `user_ai_model_settings` und `user_entity_ai_settings` an (Cascade auf `users`).
  `SCHEMA_VERSION = 27`; 30 Migrationen (`0000`–`0029`), 34 Tabellen. Die Registry
  erzeugt keine DB-Tabelle.
- `deleteUser` purgt beide neuen Tabellen und – wie bisher – das Vault-Verzeichnis,
  in dem die Registry liegt. Fremde Vaults bleiben unberührt; die Registry ist
  owner-only und wird nie über Admin-/`scope=all`-Wege sichtbar. Backups müssen DB
  und Vault gemeinsam erfassen (Runbook); die Registry ist darin Klartext.
- Es gibt keine neuen Umgebungsvariablen. Entity-Extraktion nutzt die bestehenden
  `AI_*`-Grenzen.

### Wiki-Compiler: deterministisch, mit gespeicherten KI-Daten

- Der Compiler ruft weiterhin **keine KI** und keine Netzwerkdienste auf und bleibt
  eine Funktion aus Quellen + Registry + Einstellungen. KI-Daten sind gespeicherte,
  als solche gekennzeichnete Registry-Inhalte und werden nur bei aktivem Opt-in
  eingerechnet; der Compiler startet keine Analyse.
- Vier Typen: `person`, `theme`, `place`, `organization`. Ordner:
  `wiki/themes/`, `wiki/people/`, `wiki/places/`, `wiki/organizations/` mit je
  `index.md`; Musterpräfixe `thema-`, `person-`, `ort-`, `organisation-`;
  `places`/`organizations` erweitern `WikiCounts`, Index, Zweck, Zeitachse und
  Muster. Neue optionale explizite Frontmatter-Felder: `places`, `organizations`.
- Entitätsseiten kennzeichnen KI-Erwähnungen mit **„KI-erkannt“**, Prozentwert,
  Anbieter und Modell sowie Quelllink und Aufschlüsselung „x explizit, y KI“;
  Frontmatter u. a. `ai_recognized`, `explicit_source_count`, `ai_source_count`,
  `ai_mention_count`, `origin`, `aliases`, `source_count`, `sources`. Explizite
  Marker bleiben unmarkiert und autoritativ; manuell angelegte Entitäten heißen
  „manuell“. „Keine KI“ erscheint nur, wenn weder explizite noch KI-Daten die Seite
  prägen.
- Pending Cards bleiben auf Seitenkonflikte und unsichere Merges expliziter
  Schreibweisen begrenzt; KI-Fragen stehen im Wiki-Untermenü „Entitäten“.
- `listEffectiveEntityViews` (Registry + explizite Marker, inkl. Filterung nach
  `enabled`, Ignorierliste und zulässigen Quellen) und `getAiEligibleSourcePaths`
  werden vom Entity-Service genutzt; `listEntityAnalysisSources` wendet den
  `local_only`-Filter über `recordings.privacy` + `recording_id` an.

## Konsequenzen

- **Positiv:** Das Wiki gewinnt opt-in Personen, Themen, Orte und Organisationen aus
  Freitext, ohne die deterministische Kompilierung aufzugeben. Jede KI-Erwähnung ist
  mit Anbieter, Modell, Prozentwert und Quelle nachvollziehbar; explizite Marker
  bleiben autoritativ, stille Fusionen werden vermieden. Nutzer können Modelle aus
  den real angebotenen Listen wählen, Tool-Calling gezielt steuern und Fehler sichtbar
  beheben. Freitext-Hinweise an offenen Fragen geben der KI den fehlenden Kontext,
  ohne die Frage vorab zu entscheiden, und prüfen nur die betroffenen Quellen erneut.
  Die Registry liegt beim Vault statt in DB-Backups; das Wiki erkennt auch reine
  Entitätsänderungen als veraltet.
- **Kosten/Risiken:** Extraktion verbraucht Anbieter-Kontingent und kann durch
  Tagesbudget/Rate-Limits pausieren. Externe Anbieter erhalten nach ausdrücklichem
  Opt-in Vault-Auszüge (ggf. inklusive `local_only`-Transkripten mit separatem
  Opt-in); das ist eine bewusste Nutzerentscheidung, kein Serverzwang. Die Registry
  ist eine weitere sensible Klartextdatei im Vault und wird per Git versioniert.
  Prompt-basierte JSON-Extraktion bleibt fehleranfällig; ungültige Antworten kosten
  Retries und können Quellen fehlschlagen lassen.
- **Bewusste Grenzen (v1):**
  - **Kein Chunking:** Quellen werden bei 60.000 Zeichen abgeschnitten; der Rest
    bleibt unanalysiert.
  - **Konfidenz nicht kalibriert:** Prozentwerte sind Modell-Selbsteinschätzung. Es
    gibt **keinen synthetischen Extraktions-Benchmark** (entsprechende Vorarbeiten
    wurden bewusst nicht beauftragt). Die Provider-Aufrufe in den Tests sind gemockt;
    ein funktionaler Live-Smoke gegen GWDG mit rein synthetischen Notizen/Meditation
    war erfolgreich (Katalog 14 Modelle, Extraktion „Cornelia Meyer“/„Conny“, 90 %
    → Auto-Link, Alias, Wiki-Seite). Der Merge-Fragen-Pfad ist nur mit gemockten
    Antworten (74 %) getestet.
  - **Kein JSON-/`response_format`-Modus:** Struktur kommt aus Prompt + Validierung;
    die Anbieter liefern nur Text.
  - **Tool-Fähigkeit:** bei GWDG nur für `qwen3.6-35b-a3b` und `qwen3.8-27b` verifiziert;
    bei externen Anbietern ist die Tool-Fähigkeit laufzeitabhängig und wird nicht
    statisch garantiert.
  - **Keine automatische Neu-Analyse** bei Modellwechsel, Schwellenänderung oder
    nachträglicher `local_only`-Freigabe; die betroffenen Quellen werden erst bei
    „Alles neu analysieren“ bzw. bei neuen/geänderten Quellen erneut gesendet.
    Ausgeschlossene Quellen können bis dahin im Quellenstatus als ausstehend wirken.
  - **Kein Löschen von Raw** durch die Entitäts-UI; nur Registry-Entitäten werden
    entfernt/ignoriert. Explizite Marker bleiben aus Raw-Quellen rekonstruierbar.
  - **KI-Fragen nicht in Prüfkarten:** Sie sind nur im Wiki-Untermenü „Entitäten“
    sichtbar; die Prüfkarten bleiben Konflikt-/Merge-Karten.
  - **Hinweis ist Kontext, kein Zwang:** Ein Freitext-Hinweis ersetzt weder einen
    expliziten Marker noch die Schwellen; die KI kann weiterhin unsicher sein und die
    Frage bleibt offen. Hinweise gelten nur für offene Fragen; max. 50 je Extraktion
    und 1000 Zeichen je Hinweis. Die gezielte Neuprüfung kostet reguläre
    Anbieter-Aufrufe (Budget/Rate-Limit gelten) und ändert den Prompt auch für
    andere Quellen desselben Laufs.
  - **Alt-Daten:** Die Erkennung arbeitet ausschließlich auf dem Vault; nicht
    migrierte Bestände werden erst nach der Migration erfasst.

## Verwandte Entscheidungen

- [ADR 0005 – KI-Provider und Job-Queue](0005-ki-provider-und-job-queue.md): Anbieter,
  Keys, persistente Queue, Budget, 429-Verhalten.
- [ADR 0006 – Vault-Fundament](0006-vault-fundament.md): Owner-Isolation,
  Write-once, Schutzgrenze; Phase-8-Freigabe für die Entitätsanalyse.
- [ADR 0009 – Wiki und Reflexion](0009-wiki-und-reflexion.md): deterministischer
  Compiler, Prüfkarten, Reflexions-Datenraum; Phase-8-Erweiterung um gespeicherte
  KI-Entitätsdaten.
- [Phase-8-Bericht](../plans/phase-8-ki-entitaetserkennung.md): Umsetzung, API,
  Tests und Abnahme-Beispiele.
