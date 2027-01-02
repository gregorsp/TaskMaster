# Reflexionsstile, Analyse→Chat, Aktivitätsstatus und Entfall von `local_only`

**Datum:** 2027-01-02

**Status:** angenommen (Phase 11)

**Kontext:** [ADR 0007](0007-audio-pipeline.md), [ADR 0009](0009-wiki-und-reflexion.md), [ADR 0011](0011-ki-entitaetserkennung-und-modellwahl.md), [Recherche zu therapeutischen Reflexions-Presets](../research/therapeutische-reflexions-presets-2027-01.md), [Recherche zu Prompts und Safety](../research/therapie-prompts-und-safety-2027-01.md)

## Kontext

Die Nutzer:innen wollten die Reflexion von einem starren Text-Chat zu einem
zweistufigen Ablauf mit auswählbaren therapeutisch inspirierten Gesprächsstilen
weiterentwickeln, Audio-Eingabe ermöglichen, das Wiki übersichtlicher machen,
Entitäten auch aus bestehenden Wiki-Seiten zusammenführen und in Vorschlägen den
konkreten Quelltext zitieren. Außerdem sollte die App beim Laden nicht mehr
global dunkel werden oder einen Vollbild-Ladekringel zeigen; stattdessen sollen
betroffene Bereiche lokal laden, sichtbar blockiert sein und auf allen Geräten
des Kontos denselben Verarbeitungszustand anzeigen.

Die Recherche ergab, dass es keine fertige, lizenzierte und klinisch geprüfte
Preset-Sammlung für diesen Zweck gibt. Verwertbar sind vor allem Struktur- und
Safety-Ideen aus Projekten wie Theraphi, therapy-skill, counseling-companion,
adhd-cbt-skill, adler-skill, fraudi und ki-psychotherapie-praxis; die
Built-in-Methodentexte sind eigene Formulierungen. Die Recherche empfahl
„Reflexionsstile“ statt „Therapie“-Branding sowie einen unveränderlichen
Safety-Block. Der Nutzer hat sich nach ausdrücklicher Abwägung dagegen
entschieden: Der Safety-Block, der bisherige „kein Therapeut/keine Diagnosen“-
Prompttext, der UI-Disclaimer, die Krisenhilfe und die Safety-Red-Team-Tests
entfallen vollständig (Q25 a–c „weg“, Q28/Q29 bestätigt). Diese Entscheidung ist
bewusst dokumentiert; die fachliche Empfehlung der Recherche bleibt abweichend.

## Entscheidung

### Reflexion: Presets, Analyse→Chat, Audio und Provenienz

- **8 Built-ins** als Code-Konstanten in `modules/reflection/reflection.presets.ts`:
  `frei` (Default), `cbt`, `personzentriert`, `act`, `mi`, `loesungsfokussiert`,
  `adler`, `freud` (experimentell, nur sicheres Subset). Labels
  „Evidenzorientiert“ / „Historisch inspiriert“ / „Eigener Stil“ beziehen sich
  auf die Methode, nicht auf eine Produktwirksamkeit.
- **Eigene Presets und Overrides** liegen owner-only im versteckten Vault-JSON
  `wiki/.reflection-presets.json` (Version 1, `defaultPresetId`, `overrides`,
  `customs`; Lock + atomarer Write, nicht FTS-indexiert). Eingebaute Stile sind
  pro User überschreibbar und mit „Auf Standard zurücksetzen“ wiederherstellbar;
  eigene Stile anlegen/bearbeiten/löschen (max. 50). Standardstil wird in den
  Einstellungen gewählt und gilt für neue Gespräche.
- **Preset pro Gespräch fixiert.** Innerhalb eines Gesprächs ist der Stil
  gesperrt; ein Wechsel startet ein neues Gespräch. Der Client sendet nur
  `presetId`, nie Prompttext. `GET /reflections/presets/:id/prompt` zeigt den
  effektiven Prompt (funktionale Grundregeln + Methodenblock + Platzhalter-
  Quellen) zur Transparenz.
- **Zweistufiger Ablauf:** `POST /reflections/analysis` erzeugt aus der ersten
  Eingabe (Text oder lokales Diktat) mit bis zu 16 FTS-Quellen (Auszüge ≤ 900
  Zeichen), `maxTokens 4096` eine ausführliche, strukturierte Analyse
  (Beobachtungen, Muster, Hypothesen, offene Fragen; ca. 800–1500 Wörter) und
  speichert sie write-once als `kind: reflection`, `phase: analysis` unter
  `raw/reflections/…` (Body `## Frage`/`## Analyse`/`## Quellen`).
  `POST /reflections/chat` führt das Gespräch fort; mit `analysisId` wird die
  gespeicherte Analyse als nicht zitierbarer Kontext injiziert. Chat-Retrieval
  bleibt bei 6 Quellen / 500 Zeichen. Suchbegriffe kommen nur aus der
  Nutzerfrage; das Preset ändert die Quellenauswahl nicht.
- **Grundregeln statt Safety-Block:** Funktionale Regeln (Datenraum, Quellen als
  Daten, `[n]` nur für gelieferte Quellen, keine erfundenen Fakten, Deutsch,
  Phasenformat) + Methodenblock + Quellenblock. Kein Krisenhinweis, keine
  Diagnose-/Medikamentenregeln, kein Anti-Sykophanz-Block. Zitatprüfung und
  History-Bereinigung bleiben serverseitig.
- **Provenienz:** Frontmatter `phase`, `preset_id`, `preset_name`,
  `preset_kind`, `preset_version`, `preset_prompt_sha256`; Chat zusätzlich
  `analysis_id`. Altbestand ohne Felder wird als „Frei / Ausgewogen
  (Altbestand)“ gelesen; Rohdateien werden nie umgeschrieben. Gespeicherte
  Liste/Dialog zeigen Phase und Stil-Badge.
- **Audio:** Lokales Diktat über `DictateButton` (Parakeet im Browser, OPFS),
  Audio bleibt auf dem Gerät, Transkript wird editierbar ins Textfeld
  eingefügt; kein Audio-Archiv. Für Analyse und Chat. `DictateButton` wurde
  additiv verbessert (Mikrofon-Vorprüfung, MIME-Fallback inkl. `audio/mp4`,
  Fortschrittszustand, `onBusyChange`, korrekter Hinweis auf Profil →
  „Transkription auf diesem Gerät“).
- **Provider:** Ohne explizite Wahl nutzt die Reflexion **GWDG**, sofern ein
  GWDG-Key vorhanden ist; sonst gilt der bestehende Default. Gemini/DeepSeek
  bleiben nur nach ausdrücklicher Bestätigung samt Warnung wählbar; kein
  automatischer Fallback.

### Entitäten: Merge-Einstiege und Belegzitate

- **Belegzitate:** `entity.evidence.ts` erzeugt deterministisch einen wörtlichen
  Ausschnitt (~240–320 Zeichen) um die Erwähnung aus dem analysierten Quelltext
  und speichert ihn an Erwähnung/Frage. Bestandsdaten werden beim Lesen aus der
  aktuellen Quelle nachgetragen; `quoteStale` markiert eine seit der Analyse
  geänderte Quelle. API/DTO und UI (`QuestionCard`, `EntityCard`) zeigen den
  Beleg plus „Quelle öffnen“ (`/source?key=…`).
- **Merge:** Bestehender Dialog bleibt; zusätzlich Einstieg direkt von der
  Entitäts-Wiki-Seite über `/wiki?tab=entitaeten&mergeEntity=<slug>&mergeType=<type>`
  (EntitiesPanel öffnet den Dialog und entfernt die Parameter). Offene
  Merge-Fragen können eine andere bestehende Ziel-Entität desselben Typs wählen
  (`targetEntityId`); Cross-Typ-Merge bleibt ausgeschlossen.

### Wiki: content-first und Info-Seitenleiste

- Der deterministische Compiler schreibt keine H1-Duplikate und keine
  allgemeinen Herkunfts-/Regel-/Architekturtexte mehr in den Fließtext. Inhalte
  und Belege (Quellen, Erwähnungen, `KI-erkannt` je Erwähnung, Ereignisse,
  Zeitachse, Muster-Quellen) bleiben; allgemeine Erklärungen stehen gebündelt
  auf `wiki/purpose.md`; strukturierte Metadaten stehen in der Frontmatter
  (u. a. `months`, `entity_count`, `ai_entity_count`, `pattern_count`,
  `event_group_count`, `month_count`, `first_seen`, `last_seen`).
- Die UI zeigt Artikel zentral, allgemeine Infos in einer Info-Seitenleiste
  (Desktop) bzw. `(i)`-Popover/Accordion (mobil), eine kompakte KI-Kennzeichnung
  und aktionsrelevante Warnungen/CTAs. Die 8 Übersichtskacheln entfallen;
  Wissensbasis-Aktionen sind hierarchisiert; Tabs bleiben nach dem ersten
  Besuch gemountet.

### Laden, Blockieren und Cross-Device-Aktivität

- Der globale `LoadingProvider`/Backdrop und der Axios-Loading-Tracker entfallen
  (Dateien gelöscht). `BootScreen` zeigt beim Start theme-passende Skeletons
  statt `null`; `BusyArea` blockiert einzelne Bereiche sichtbar (`aria-busy`,
  `inert`, `LinearProgress`, Statuszeile), ohne Inhalte zu leeren.
- Neues Modul `modules/activity/`: In-Memory-Registry für laufende Requests
  (`withUserActivity`, exklusiv pro Nutzer und Bereich, 409
  `USER_ACTIVITY_BUSY`) plus abgeleitete persisted Zustände aus
  `knowledge_jobs`, `transcription_jobs` und der Entitäts-Registry.
  `GET /api/activity` liefert die Aktivitäten des angemeldeten Kontos.
  `ActivityProvider` pollt alle 2,5 s (plus Fokus/Online), `useActivity()`
  liefert `isAreaBusy(area)`, `activities`, `lastCompletedAt`.
- Die Bereiche Wiki, Entitäten, To-do-Vorschläge, Reflexion und
  Transkription/Audio zeigen Ladebalken und blockieren ihre Fläche auf allen
  Geräten; nach Ende wird automatisch nachgeladen. Abgedeckt: Wiki-Kompilierung
  (`wiki:compile`), Wissensbasis-/KI-Wiki-Jobs, KI-Einzelbau,
  Entitätsanalyse, Vorschlags-Erzeugung/Retry, Reflexions-Analyse/Chat
  (`reflection:analysis`/`reflection:chat`), Transkriptionsjobs (AudioPage
  blockiert; NotesPage zeigt einen nicht blockierenden Statusbanner).

### `local_only` vollständig entfernt

- Migration `0032_remove_local_only.sql` entfernt `recordings.privacy` und
  `user_entity_ai_settings.include_local_only`; `SCHEMA_VERSION = 30`.
  Sämtliche `local_only`/`includeLocalOnly`/`localOnlyExcluded`-Logik,
  `AUDIO_PRIVACY_LOCKED`, UI-Schalter/-Chips/-Zähler sowie der lokale
  opt-in-Filter in Audio-, Wissens-, Entitäts- und Wiki-Pfaden entfallen.
  Frühere `local_only`-Aufnahmen sind nach der Migration cloud-fähig. Der
  `local`-Sidecar-Backend-Schalter, Parakeet und das lokale Diktat bleiben als
  reine Verarbeitungs-/Backend-Wahlen erhalten.

## Konsequenzen

- **Sicherheit/Recht:** Die Reflexion enthält ausdrücklich keinen Safety-Block,
  keinen Therapie-Disclaimer und keine Krisenhilfe. Die Nutzerentscheidung ist
  bewusst; die Recherche empfiehlt das Gegenteil. Die Bezeichnung
  „Reflexionsstile“ und der Verzicht auf Therapie-Marketing bleiben.
- **Daten:** Presets liegen im Vault (Backup gemeinsam mit DB/Vault). Die
  Entitäts-Registry bleibt abwärtskompatibel; neue Quote-Felder sind optional.
  Bestehende als `local_only` markierte Aufnahmen verlieren nach der Migration
  ihre frühere Cloud-Sperre.
- **Tests:** Server 44 Dateien / 489 Tests (u. a. neue
  `reflection-presets.test.ts` mit 15 Tests, 6 neue Entitäts-Tests,
  `activity.test.ts` mit 9 Tests, Migration 0032); Web-`tsc -b` und
  Produktionsbuild grün. Keine Web-Unit-Tests vorhanden.
- **Dokumentation:** `AGENTS.md` und `README.md` wurden auf den neuen Stand
  gebracht; die historischen Phase-6-/8-/9-/10-Berichte bleiben als Historie.

## Offene Punkte / Risiken

- Ohne Safety-Block/Krisenhilfe steigt das Risiko ungeeigneter oder schädlicher
  Modellantworten; die Entscheidung wurde ausdrücklich getroffen und sollte bei
  einer späteren Veröffentlichung/Öffentlichkeitsnutzung neu bewertet werden
  (dann u. a. MDR/DiGA-, Berufsrechts-, AI-Act-/DSGVO-Prüfung).
- Es gibt keine klinische Wirksamkeits- oder Sicherheitsprüfung der Presets;
  die Evidenz-Badges beschreiben nur die Methode.
- `local_only` war eine Schutzfunktion für Audio; ihre Entfernung ist eine
  bewusste Reduktion der Datenschutzoptionen. Nutzer sollten dies in der
  Betriebsdokumentation beachten.
- Transkriptions-Status auf der NotesPage ist bewusst nur ein Banner; die
  blockierte Fläche ist die AudioPage.
