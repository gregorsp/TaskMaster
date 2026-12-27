# Phase 0 – Audit, Zielarchitektur, Smoke-Test-Plan und Entscheidungen

**Stand:** 2026-12-27

**Basis:** Branch `feat/private-ai-vault` von `origin/main` @ `9d4a9ee` (PR #31 gemergt; Arbeitsbaum sauber)

**Status:** Phase 0 abgeschlossen; alle Entscheidungen festgehalten. **Wartet auf ausdrückliche Freigabe. Kein Produktivcode geschrieben.**

> Dieses Dokument ist die Arbeitsgrundlage für die Umsetzung. Erst nach ausdrücklicher Freigabe
> durch die Projektleitung beginnt Produktivcode.

## 1. Kurzfazit

TaskMaster ist eine solide Fastify-/React-/sql.js-PWA mit geteilten Aufgaben und bereits
nutzerbezogenen Notizen, Tagebuch-, Meditations- und Mindmap-Daten. Für die geforderte
KI-Architektur ist der Bestand nur begrenzt tragfähig:

1. **Vault-Isolation ist heute nicht ausreichend.** Zwar sind die Inhalts-APIs von Notizen,
   Tagebuch, Meditation und Mindmaps weitgehend korrekt auf den Besitzer begrenzt (kein
   gefundener direkter Inhalts-IDOR), aber ein Admin kann über die bestehende API jedem Nutzer
   ein neues Login-Passwort setzen und sich damit anmelden. Admin-Übersichten und -Statistiken
   zeigen private Titel, Tagebuchfragen, Termine und Verhaltensmetriken. Audio liegt in einem
   gemeinsamen Verzeichnis; Backups enthalten die komplette DB im Klartext. Eine Vault-Sperre
   unabhängig vom Login existiert nicht.
2. **Der bestehende Audio-Stack ist das Gegenteil eines offline-fähigen Recorders.** Chunks werden
   während der Aufnahme direkt hochgeladen (kein IndexedDB), MIME-Typen sind nur Ogg/WebM-Opus
   (kein `audio/mp4` für iOS), Aufnahmen brauchen vor dem Start Netz und Login. Die bestehende
   Parakeet-Pipeline ist schwer (ca. 670 MB Modell, 1,5–2 GB RAM zur Laufzeit), Opus-only und
   überschreibt Transkripte bei erneuter Transkription.
3. **FTS5 und `sqlite-vec` sind im bestehenden `sql.js`-DB-Treiber nicht verfügbar.**
   `sql.js` 1.14.1 hat nur FTS3/FTS4 und kein `load_extension`. Ein lokaler Probe mit Node 24.11.1
   zeigt: `node:sqlite` kann FTS5 und – mit `allowExtension: true` – die native Erweiterung
   `sqlite-vec` 0.1.9 (MIT/Apache-2.0) laden. Das ist der pragmatische Weg für einen getrennten,
   jederzeit neu aufbaubaren Suchindex; die Haupt-DB bleibt `sql.js`.
4. **Der Agenten-Schreibpfad braucht ein neues Sicherheitsmodell.** Es gibt keine Transaktionen,
   keine Task-Versionen, keinen vollständigen Änderungslog und kein Proposal-/Bestätigungsmodell.
   Bestehende Task-Routen dürfen nicht einfach vom Modell aufgerufen werden.
5. **Die GWDG-API ist erreichbar, aber ohne Key nicht authentifiziert prüfbar.** Die öffentlichen
   Endpunkte antworten erwartungsgemäß mit drei verschiedenen Fehlerformaten. Die offiziellen
   Dokumente bestätigen die meisten Vertragsdetails, lassen aber Audio-Antwortform, Diarization-
   Schema, Entitlements und Reasoning-Parameter offen; dafür ist der Smoke-Test mit echtem Key nötig.
6. **Lizenzkonflikt:** Das bestehende Repository steht unter GPLv3. Die Forderung „nur permissive
   Pakete, kein GPL-/AGPL-/Commons-Clause-Fremdcode“ ist mit dem Bestand nur vereinbar, wenn sie
   für neue Drittabhängigkeiten und übernommenen Fremdcode gilt. Zusätzlich ist `ffmpeg` laut
   Aufgabe Pflicht, aber selbst LGPL/GPL-lizenziert. Empfohlen wird die Nutzung als separates
   Systemwerkzeug per Subprozess, nicht als eingebundene Bibliothek.

## 2. Baseline und Umgebung

| Prüfung | Ergebnis |
|---|---|
| Git | `origin/main` @ `9d4a9ee` (Merge von PR #31, Stand nach Fetch am 2026-12-27). Neuer Arbeitsbranch `feat/private-ai-vault` von dort. Die zwei QuickCapture-Folgecommits des Forks (`33c20a2`, `71ec423`) sind nicht in `main` und wurden nicht übernommen. |
| Server-Build | `npm run build` erfolgreich. |
| Server-Tests | **249/249 Tests in 19 Dateien grün** (Vitest, In-Memory-DB; erneut auf `main` ausgeführt). |
| Web-Build | `tsc -b && vite build` inkl. PWA erfolgreich, **wenn** `TEMP`/`TMP` auf ein Workspace-Temp-Verzeichnis zeigen. Mit dem Standard-Temp-Pfad dieses Rechners scheitert der Build beim Aufräumen einer Esbuild-Tempdatei (`Access is denied`) – ein Host-/Sandbox-Umgebungsproblem, kein Quellcodefehler. |
| Laufzeit | Node `v24.11.1`; `ffmpeg`/`ffprobe` auf dem Entwicklungsrechner vorhanden, **im Container nicht installiert**. |
| Secrets | Keine `.env`, kein GWDG-/SAIA-Key in der Umgebung. Keine Secrets wurden geloggt oder gelesen. |
| Schema | `SCHEMA_VERSION = 20`, Migrationen `0000`–`0022`; nächste Migration wäre `0023`, Zielversion 21. |
| Git-Remotes | `origin` = `gregorsp/TaskMaster`, zusätzlich Fork `mamar20177`. |

## 3. Befunde aus dem Codebase-Audit

### 3.1 Datenbesitz und Admin-Zugriff

**Positiv:** Notizen, Tagebuchfragen/-einträge/-antworten, Meditationssessions/-kommentare und
Mindmaps prüfen die Zugehörigkeit zum aufrufenden Nutzer. Private Aufgaben und Habits sind
serverseitig über `visibilityFilter` geschützt; es gibt keinen Admin-Bypass für private Aufgaben.
Die Playback-Tokens sind signiert, laufen nach 5 Minuten ab und werden gegen die Aufnahme-
Zugehörigkeit geprüft.

**Kritisch für einen Vault:**

- **Admin-Passwortreset = Kontoübernahme:** `PUT /api/users/:id` erlaubt Admins ein neues Passwort
  ohne Bestätigung des alten (`server/src/modules/users/users.routes.ts`, `users.service.ts`).
  Ein Vault, der nur am Login hängt, ist damit für Admins zugänglich. Mit der Entscheidung Q1
  (kein separater Lock) muss deshalb der Admin-Passwortreset für fremde Konten entfallen (Q9);
  alternativ wäre ein getrennter Vault-Unlock nötig.
- **Schwache Default-Secrets:** `docker-compose.yml` hat bekannte Fallbacks für `JWT_SECRET` und
  `ADMIN_PASSWORD`; `config.ts` akzeptiert den Compose-Fallback. JWT-Claims werden ohne DB-
  Gegenprüfung vertraut. Playback-Tokens nutzen dasselbe `JWT_SECRET` wie Login-Tokens.
- **Admin-Metadaten:** `GET /api/transcription/overview?scope=all` liefert Admins Notiztitel,
  Tagebuchfragen, Termine und Jobdaten. Admin-Statistiken zeigen Meditations-/Audio-Metriken
  und beziehen private Aufgaben/Habits in globale Summen ein. Admin-Retry/Requeue kann fremde
  Jobs verändern.
- **Löschung/Backups:** Beim Löschen eines Tagebucheintrags werden dessen Aufnahmen,
  Transkriptsegmente und Jobs nicht mitgelöscht. Datei-Löschfehler werden verschluckt. Migration-
  Backups und das dokumentierte Volume-Backup enthalten alles im Klartext; `sql.js` läuft mit
  `secure_delete = 0`.
- **Keine Vault-Sperre:** Kein Auto-Lock, keine separate Unlock-Session, keine Token-Widerrufung
  bei Passwortwechsel/Logout/Admin-Reset, keine Rate-Limits für Login/Unlock. Audio-Playback-URLs
  sind 5 Minuten als Bearer gültig, die HTTP-Cache-Direktive erlaubt aber 1 Stunde.
- **Keine Verschlüsselung ruhender Daten:** Inhalte liegen im Klartext in DB und Dateisystem.
  Das ist mit einem app-isolierten Vault vereinbar, schützt aber nicht vor Host-Root, Volume-
  Snapshots oder Backups.

### 3.2 Audio und Transkription

- **Aufnahme:** `AudioRecorder` (`web/src/audio/recorder.ts`) streamt 10-s-Chunks direkt an den
  Server. Kandidaten: `audio/ogg;codecs=opus`, `audio/webm;codecs=opus`, `audio/webm` – **kein
  `audio/mp4`**. Die Aufnahme benötigt Netz für Anlage des Owners/Recordings. Bei Fehlern werden
  bis zu 6 Upload-Versuche unternommen; danach gehen Chunks verloren. Es gibt kein IndexedDB.
- **Dateiablage:** Ein gemeinsames flaches `AUDIO_DIR` mit `<recordingId>.<ext>`. Kein SHA-256,
  keine Deduplizierung, kein atomares Veröffentlichen, kein Fsync. Raw-Bytes sind unverändert
  (ADR 0002), aber ohne ffmpeg-Normalisierung.
- **Transkription:** Zwei Wege: Parakeet im Browser (lädt Audio trotzdem vom Server) und nächtlicher
  Server-Lauf über `onnxruntime-node` im Worker. Nur Ogg/WebM-Opus, kein M4A/AAC. Modelle werden
  nachts geladen und danach freigegeben. Fehlgeschlagene Server-Jobs werden unbegrenzt erneut
  versucht – für einen bezahlten Cloud-Backend gefährlich. Bei erneuter Transkription werden
  vorhandene Segmente gelöscht/überschrieben; kein Roh-Transkript als getrennte Version.
- **Jobs:** Ein Job pro Aufnahme mit Lease/Epoch; Geräte-Claims können einen Job übernehmen, aber
  die Architektur kennt nur `device|server`, nicht SAIA/lokal. Backend-Auswahl, Privacy-Policy und
  Provider-Metadaten fehlen. Admin-Trigger und Nachtlauf umgehen eine künftige Vault-Sperre.
- **Container:** `ffmpeg` fehlt im Dockerfile; `.env.example` dokumentiert Transkriptionsvariablen,
  `docker-compose.yml` reicht sie aber nicht durch. Das Web-Image enthält ca. 131 MB
  `onnxruntime-web`; Server-seitig liegen ca. 293 MB `onnxruntime-node` plus Modelle im Volume.

### 3.3 TaskMaster-Agent und Tools

- Die vier Lesetools haben nur teilweise passende Bausteine: `tasks_list` und
  `recurrences_inspect` können auf bestehende, sichtbarkeitsgefilterte Funktionen aufsetzen;
  `calendar_get_slots` hat **kein** Slot-/Verfügbarkeitsmodell (der Kalender liefert Tageslisten),
  und `workload_summary` hat keinen eigenen Endpunkt. Planung rechnet Tageslast in Pomodoros
  gegen Wochenbudget, zählt alle sichtbaren Aufgaben (auch öffentliche fremde) und ignoriert
  `pomodoroMinutes` bei der Last.
- Es gibt **keine** Chat-UI, keine Tool-Orchestrierung, keine Proposals, keine MCP-Schicht und
  keine Embeddings. Die einzigen KI-Routen sind GTD-Beschreibung und Mindmap-Ideen mit Gemini/
  DeepSeek (per Nutzer-Key oder Server-Fallback).
- **Schreibpfad-Risiken:** Keine Transaktionen, keine `updatedAt`-/Versionsfelder auf Aufgaben,
  kein vollständiger Änderungslog. `PUT /api/tasks/:id` kann je nach Rolle Privacy, Assignees,
  Elternbeziehung, Serien und `plannedDate` ändern; `complete` kennt `force`/`cascade` und
  Sonderfälle für Habits/`on_completion`. Die bestehende Planung „Draft/Confirm“ prüft nicht,
  ob der bestätigte Entwurf noch dem aktuellen Serverzustand entspricht, und ist kein sicheres
  Proposal-Modell.
- `visibilityFilter` ist Pflicht, aber einige exportierte Services prüfen sie nicht selbst; ein
  Tool-Layer muss permission-gebundene Wrapper verwenden und darf nicht rohe Services exponieren.

### 3.4 Vault, Git, Markdown und Suchindex

- Es existiert kein Vault, kein Raw-Store, kein Markdown-Parser/Frontmatter im Server, kein
  Git-Client. Das Runtime-Image bringt kein `git` mit. Der Daten-Volume ist `/app/data`.
- `sql.js` (WASM) ist single-process, in-memory und schreibt die ganze DB periodisch direkt.
  Es unterstützt Transaktionen, aber die Anwendung nutzt sie nicht. FTS5 und `load_extension`
  fehlen; `node:sqlite` (in Node 24 experimentell/RC) kann beides. `sqlite-vec` 0.1.9 hat
  `linux-arm64`-Pakete; ein lokaler Windows-Probe mit `node:sqlite` + `sqlite-vec` war erfolgreich.
- Eine Index-DB darf nicht in den Drizzle/sql.js-Migrationen liegen. Sie muss getrennt,
  owner-skopiert und vollständig aus den Markdown-Dateien rekonstruierbar sein. Embeddings für
  den Vault müssen lokal entstehen; ein GWDG-Embedding-Aufruf würde Vault-Inhalte das Homelab
  verlassen lassen. (`/v1/models` listet keine Embedding-Modelle, `/embeddings` existiert laut
  GWDG-Doku separat – für den Vault bleibt beides tabu.)
- Der Index ist eine zusätzliche sensible Kopie. Er darf weder in Backups noch in globale Suche
  oder Admin-Aggregate gelangen und muss beim Lock/Delete behandelt werden.

### 3.5 GWDG-/SAIA-Fakten (Primärquellen, Stand 2026-12-27)

Quellen: [GWDG AI Docs](https://docs.ai.gwdg.de/en/index.html),
[API-Referenz](https://docs.ai.gwdg.de/en/services/saia/technical/api-reference/index.html),
[Rate Limits](https://docs.ai.gwdg.de/en/services/saia/administration/rate-limits/index.html),
[Speech to Text](https://docs.ai.gwdg.de/en/services/saia/technical/api/audio/index.html),
[Available Models](https://docs.ai.gwdg.de/en/services/chat-ai/usage/models/index.html).

- **Chat:** `POST https://chat-ai.academiccloud.de/v1/chat/completions`, Bearer-Key; Keys werden
  im SAIA-Dashboard erzeugt. `GET /v1/models` liefert `{object:"list", data:[...]}` mit `id`,
  `name`, `status`, `owned_by`, Modalitäten. Externe Modelle tragen `(External)` im `name`;
  `owned_by` bleibt `chat-ai` und ist **kein** sicherer Diskriminator. Die Doku nennt kein
  separates `external`-Feld; der Chat-AI-Quellcode kennt ein optionales Feld, aber die API-Doku
  widerspricht. Die Allowlist darf sich darauf nicht verlassen. `status` ist `ready` oder
  `unavailable` (Quellcode nennt zusätzlich `offline`); nur exakt `ready` akzeptieren.
- **Modelle:** Die sieben genannten IDs sind in der offiziellen Open-Weight-Liste als von GWDG in
  Göttingen gehostet aufgeführt, mit Ausnahme der exakten API-ID von
  `eurollm-22b-instruct-2512` (nur Anzeigename/sekundäre Quellen gefunden). Live-Status und
  tatsächliche Verfügbarkeit sind ohne Key ungeprüft. Externe Modelle werden von externen
  Anbietern verarbeitet; GWDG-Datenschutz warnt vor vertraulichen Daten in externen Chats.
- **Sicherer Allowlist-Algorithmus:** statische, geprüfte ID-Liste; `data` strikt validieren;
  exakte ID und `status === "ready"`; jede Zeile mit `(External)` oder `/external/i` in `name`
  oder `id`, `external === true`, `bridge/`-Präfix, Service-IDs (`saia-fs`, `saia-agent`) und
  alles nicht explizit Gelistete abbrechen. Kein Fallback auf ein anderes Modell; bei leerer/
  ungültiger Liste fail-closed.
- **Rate Limits:** Default neuer Accounts **1 Request/s, 400/h, 800/Tag**; institutionelle
  Limits können abweichen. 429 liefert `Retry-After`, `x-ratelimit-scope` (`token|user|organisation`)
  und `x-should-retry`; Zähler stehen in `x-ratelimit-*`. 429 kann auch ein Budgetlimit sein und
  muss dann dauerhaft stoppen. Der Audio-Quota ist laut Community-Messung separat (nicht offiziell
  bestätigt).
- **Fehler:** OpenAI-kompatibel `{error:{message,type,param,code}}`, Engine-Router `{detail:"..."}`,
  Gateway `{message:"...",request_id:"..."}`. Immer Status + `message` auswerten, nicht auf
  `type`/`code` verlassen; `request_id` für Support protokollieren, nicht rohe Bodyinhalte leaken.
- **Audio:** `POST https://saia.gwdg.de/v1/audio/transcriptions`, Bearer, multipart. Modelle
  `whisper-large-v2` und `whisper-large-v3`; dokumentierte Felder: `file`, `model`,
  `response_format` (`json|verbose_json|text|srt|vtt`), `diarize`, `prompt`. Doku nennt als
  Dateiformate `wav|mp4|mp3|flac` (UI unterstützt mehr); `language` und
  `timestamp_granularities` sind nicht dokumentiert und werden nicht vorausgesetzt. Die JSON-
  Struktur und Diarization-Ausgabe sind erst im Smoke-Test zu bestätigen.
- **Docling:** `POST https://chat-ai.academiccloud.de/v1/documents/convert/file`, multipart
  `files=@...`, Antwort enthält `document.md_content`, `json_content`, `status`, `errors` u. a.
  Optional; für Phase „Dokumentimport“ vorgesehen.
- **Reasoning:** Die GWDG-Doku beschreibt die Steuerung nicht abschließend. Der Chat-AI-Quellcode
  nutzt für interne Qwen/GLM-Modelle `chat_template_kwargs` (z. B. `enable_thinking:false` bzw.
  `reasoning_effort`), nicht das top-level `reasoning_effort` der OpenAI-kompatiblen Modelle.
  Das muss der Smoke-Test bestätigen. `qwen3-omni-30b-a3b-instruct` ist multimodal, aber
  `tools: false`; nur als Audio-Testpfad, nicht fürs Tool-Calling.
- **Arcana/SAIA-RAG:** GWDG verbietet nicht pauschal jede Nutzung, aber die Terms schränken
  geschützte/vertrauliche Daten ein, Collections sind serverseitig persistent und teilbar, und
  externe Modelle können abgerufene Inhalte erhalten. Für TaskMaster gilt daher die Projektregel:
  **keine Vault-Daten in Arcana/`saia-rag`**.

### 3.6 Lizenzen

- Alle direkten Laufzeitabhängigkeiten von Server und Web sind permissiv (MIT, Apache-2.0,
  BSD-3-Clause; Metadaten aus `node_modules` geprüft).
- Das Repository selbst ist **GPLv3**. Neuer Code im Repository ist damit GPLv3; „nur permissive“
  kann sich daher nur auf neue Drittpakete und nicht kopierten Fremdcode beziehen.
- `ffmpeg` ist Pflicht der Aufgabe, aber LGPL/GPL. Es ist als externes CLI-Werkzeug (Subprozess)
  nutzbar; ein Linken oder Kopieren von FFmpeg-Code in TaskMaster ist damit nicht verbunden.
- Kandidaten für neue Abhängigkeiten: `node:sqlite` (Node-Bestandteil), `sqlite-vec` 0.1.9
  (MIT/Apache-2.0, optionales `linux-arm64`-Paket), `isomorphic-git` (MIT, reines JS, kein
  System-Git nötig), `yaml` (ISC), ggf. `@modelcontextprotocol/sdk` (MIT) erst für die optionale
  MCP-Schicht. `whisper.cpp` ist MIT und arm64-fähig; `sherpa-onnx` ist Apache-2.0, bietet aber
  keinen offiziellen OpenAI-kompatiblen HTTP-Server.

## 4. Empfohlene Zielarchitektur

### 4.1 Schutzgrenze und Vault-Zugang (Q1, Q9)

- **V1-Schutzmodell:** Anwendungsisolation gegen andere Familienmitglieder sowie gegen
  App-Admins. Kein Admin kann Vault-Daten listen, lesen, durchsuchen, exportieren, per Statistik
  auswerten. Host-Root, Docker-Volume, Backups und DB-Kopien liegen außerhalb dieses Modells,
  solange keine at-rest-Verschlüsselung gewählt wird.
- **Zugang über das normale Nutzerpasswort (Antwort Q1):** Kein separater Vault-PIN, keine
  eigene Vault-Session und kein zusätzlicher Auto-Lock. Die Vault-APIs verlangen eine gültige
  angemeldete Sitzung; die Nutzer-ID kommt ausschließlich aus der Session. Damit wird
  Kontosicherheit zur Vault-Sicherheit: Rate-Limit/Lockout für den Login, sichere Passwort-Hashes
  und keine Admin-Übernahme fremder Konten. Der bisherige Admin-Passwortreset für fremde Konten
  entfällt (Q9).
- **Zusätzliche Sofortmaßnahmen vor dem ersten Vault-Inhalt:** produktiver Start nur mit
  starkem, nicht-default `JWT_SECRET`; getrenntes Playback-Signing; Admin-Metadaten aus
  Transkriptionsübersicht/Statistiken für Vault-Domänen entfernen; Admin-Passwortreset für
  fremde Konten entfernen; Login-Rate-Limit; Lösch-/Backup-Semantik dokumentieren und reparieren;
  `Cache-Control: no-store` für sensible Antworten/Audio.
- **Datenort:** `VAULT_DIR` (z. B. `/app/data/vault`) liegt im Daten-Volume, niemals im
  Repository-Checkout oder `server/public`. Pro Nutzer ein eigener Namespace mit eigenem Git-
  Repository; der Index liegt gitignoriert daneben.
- **Raw:** ausschließlich schreibgeschützt für KI und normale Lese-APIs; Anlage nur über
  Ingestion mit servergenerierten IDs, atomarem Write-once und SHA-256-Manifest. `raw/` wird
  nicht von Git versioniert (besonders Audio nicht); `wiki/` und `reviews/` werden versioniert.
  GitHub-/Remote-Push des Vault-Repos ist nicht vorgesehen.
- **Git:** pro Nutzer ein lokales Repository, gepflegt mit `isomorphic-git` (kein System-Git im
  Container). Commits werden serialisiert; ein fehlgeschlagener Git-/Index-Schritt macht den
  DB-/Dateischritt nicht rückgängig, sondern wird idempotent nachgeholt (Rebuild-Fähigkeit).
- **Reflexions-Chats:** Da die vorgegebene Baumstruktur kein Chat-Verzeichnis nennt, wird
  `raw/reflections/YYYY/<timestamp>_<id>.md` als Erweiterung vorgeschlagen; die Bestätigung
  erfolgt in einer Detailrunde. Der Chatverlauf selbst bleibt Vault-Inhalt, nicht Teil des
  geteilten Task-DBs.

### 4.2 Modul A – KI-Provider, Keys und Multi-Modell-Routing

- **Freie Providerwahl pro Nutzer (Q5, Q12, Q13):** In den Einstellungen wählt jeder Nutzer
  seinen KI-Anbieter: GWDG SAIA, Google Gemini oder DeepSeek. Die Wahl gilt für alle
  KI-Funktionen einschließlich Aufgaben-KI, Task-Agent, Wiki-Kompilierung und
  Reflexions-/Mentoring-Chat; die tatsächlich verwendete Provider-/Modellkombination wird pro
  Vorgang gespeichert. Wo eine Funktion eine Anbieterwahl pro Aktion anbietet (z. B. Chat), kann
  der Nutzer sie dort überschreiben. Es gibt keinen automatischen Provider-Fallback.
- **Eigene Keys pro Nutzer (Q13):** Jeder Nutzer gibt seine eigenen API-Keys für alle drei
  Anbieter ein – auch für GWDG SAIA. Die Keys werden ausschließlich serverseitig verschlüsselt
  und getrennt nach Nutzer und Anbieter gespeichert, niemals in `localStorage`/IndexedDB/
  JS-Bundle abgelegt, nie an den Client zurückgegeben und nie geloggt. Die Eingabe im
  Einstellungsformular ist transient. Für die neuen Pfade gibt es keinen serverseitigen
  Fallback-Key; GWDG-SAIA-Audiojobs nutzen den SAIA-Key des jeweiligen Nutzers.
- **Provider-Adapter:** Ein serverseitiger `SaiaClient` (Chat, Audio, optional Docling) sowie
  serverseitige Adapter für Gemini und DeepSeek. Jeder Adapter nutzt die eigenen Fehler-/
  Timeout-/Retry-Regeln; alle laufen über dieselbe persistente Job-Queue und Kostenkontrolle.
- **Dynamische Modellprüfung + statische Allowlist** wie in 3.5. Zusätzlich werden die
  ausgewählten Modelle pro Aufgabenzweck geprüft: `ready`, Modalitäten, Tool-Fähigkeit.
  Vorgeschlagene Zwecke: `tool_calling` (schnell, Reasoning deaktivierbar), `synthesis`
  (Wiki/Mentoring), `reflection` (nur sensible, dafür zugelassene interne Modelle),
  `audio_test` (optional multimodal). `eurollm-22b-instruct-2512` und
  `deepseek-v4-flash-0731` werden für `reflection`/`mentoring` hart abgelehnt; ein
  Default-Deny-Router verhindert jede andere Zuordnung. Diese Allowlist gilt für den
  GWDG-Provider; Arcana/`saia-rag` wird für Vault-Daten nicht verwendet.
- **Gemini/DeepSeek sind bewusst externe Anbieter (Q12):** Wählt ein Nutzer diese Anbieter,
  können auch Vault-/Reflexionsinhalte an Google bzw. DeepSeek übertragen werden. Das ist eine
  freie Nutzerentscheidung; die Oberfläche muss den Datenempfänger vor der ersten Nutzung
  deutlich anzeigen und die Wahl sichtbar kennzeichnen. Rohdaten, Markdown-Dateien,
  Git-Historien und Suchindizes bleiben lokal; es gibt keine automatische Weitergabe an einen
  Anbieter, der nicht gewählt wurde.
- **Fehler/Resilienz:** Parser für alle drei Fehlerformate; `429` mit `Retry-After`,
  `x-ratelimit-scope`, `x-should-retry`; Scope-/Budget-Erschöpfung stoppt statt zu retryen;
  persistente Job-Queue mit Token-Bucket (Default 1 Req/s) und Tagesbudget; begrenzte Retries
  für Audio/bezahlte Jobs (anders als die bisher unbegrenzten Parakeet-Retries).
- **Kosten:** kurze strukturierte JSON-Ausgaben, Diff-/Patch-basierte Wiki-Updates statt
  Komplett-Neuschreiben, Reasoning bei Routine-Tool-Calls deaktivieren, Ausgabelängen begrenzen,
  Zähler/Request-IDs ohne Inhalte protokollieren. Die illustrativen Preise der GWDG sind nicht
  verbindlich; harte Budgets bleiben konfigurierbar.
- **Bestehende KI (Antwort Q5):** Die bestehenden GTD-/Mindmap-Funktionen werden auf die
  Provider-Abstraktion und die per Nutzer gewählte API umgestellt.

### 4.3 Modul B – Audio-Pipeline

- **Client:** Aufnahme mit `MediaRecorder`, Kaskade
  `audio/webm;codecs=opus` → `audio/webm` → `audio/mp4`; Dateiendung exakt passend zum MIME-Typ
  (`.webm`/`.m4a`). HTTPS-/Secure-Context-Prüfung mit klarer Meldung; `AudioContext.resume()` im
  User-Click-Handler. Aufnahme wird zuerst vollständig als Blob in IndexedDB abgelegt und dann
  idempotent synchronisiert; Upload-Fortschritt/Resume und Retry ohne Datenverlust. Zusätzlich
  Datei-Upload für `.m4a`, `.mp3`, `.wav`, `.ogg`, `.webm`, `.flac`. Offline-Aufnahme gilt für
  eine bereits geöffnete, angemeldete Sitzung; Kaltstart offline ist nicht Teil von v1.
- **Server-Ingestion:** Original unverändert unter
  `<vault>/raw/audio/YYYY/YYYY-MM-DD_HHmmss_<id>.<ext>`; SHA-256 serverberechnet; Dedupe
  innerhalb des Nutzer-Vaults (nicht global, um Existenz-/Timing-Leaks zu vermeiden);
  Referenzzählung/GC für gleiche Blobs. Bestehende Originaldateien werden migriert.
- **Vorverarbeitung:** `ffmpeg` als Systemwerkzeug: 16 kHz Mono, Stille-Entfernung (VAD bzw.
  `silencedetect`), daraus eine abgeleitete ASR-Datei (z. B. FLAC/WAV). Das Original bleibt für
  Playback erhalten; Zeitstempel werden über eine Trim-Mapping-Tabelle auf das Original
  zurückgeführt, soweit die Whisper-Antwort das erlaubt.
- **Backends (Q3, Q11):** In den Einstellungen pro Nutzer wählbar: (1) SAIA Whisper als
  Default, (2) lokaler OpenAI-kompatibler Sidecar und (3) das bestehende Parakeet-Verfahren als
  optionale dritte Auswahl (standardmäßig inaktiv, nur für kompatible Ogg/WebM-Aufnahmen).
  SAIA: `whisper-large-v3`, Fallback
  `whisper-large-v2` nur bei nachweislich nicht verfügbarem/geeignetem Modell, mit `diarize`,
  Vokabular-`prompt` aus freigegebenen Namen/Begriffen; `response_format` und Output-Mapping nach
  Smoke-Test. Lokaler Endpunkt über konfigurierbare URL, kein Cloud-Fallback bei „Nur lokal“.
  Backend und Privacy-Policy werden serverseitig pro Aufnahme gespeichert; pro Aufnahme kann
  zwischen den freigeschalteten Backends gewechselt werden. „Nur lokal“ ist ein harter Deckel,
  den der Server bei Queue, Claim und Upload durchsetzt.
- **Datenmodell:** Rohtranskript unveränderlich vom benutzereditierten Transkript trennen;
  Backend/Modell/Versuche/Provider-IDs speichern; Re-Transkription überschreibt keine Edits.
  Bestehende Notiz-/Tagebuch-/Meditations-Audios werden in die neuen Vault-Pfade migriert.
- **Job-Engine:** bestehende Lease-/Epoch-Idee für Geräte kann für lokale Sidecars erhalten
  bleiben; Remote-Jobs werden nicht vom Browser geclaimt. Queue-Filter berücksichtigt Backend,
  Policy und Berechtigung. Bestehende Parakeet-Transkripte bleiben lesbar; Parakeet bleibt als
  optionaler dritter Weg erhalten (Q11).

### 4.4 Modul C – TaskMaster-Agent

- **Lesetools:** `tasks_list`, `calendar_get_slots`, `recurrences_inspect`, `workload_summary`
  als schmale, begrenzte DTOs mit explizitem Nutzerprinzip (aus der Session, nie aus
  Modellargumenten), Zeitzone, Limits und klarer Semantik (Q6).
- **Einziger Schreibweg:** `tasks_propose_changes(actions[])` darf ausschließlich einen
  persistenten Vorschlag anlegen. Aktionen in v1: `create_task`, `update_task` (sichere Felder),
  `schedule_task`, `complete_task` ohne `force`/`cascade`. Kein permanentes Löschen, keine
  Privacy-/Assignee-/Eltern-/Serien-/Habit-Änderungen, keine Occurrence-Edits. Nur Aufgaben, die
  der Aufrufer erstellt hat oder denen er zugewiesen ist; der Server berechnet den Diff.
- **Bestätigung:** Web-Bestätigung durch den authentifizierten Nutzer; Vorschlag mit Ablauf,
  Einmalverwendung, Basis-Fingerprint und stabilem Digest. Bei Bestätigung werden Berechtigung,
  Sichtbarkeit, Fingerprint und Preconditions erneut geprüft; alle Aktionen laufen in einer
  sql.js-Transaktion (All-or-nothing). Bei Konflikt wird abgelehnt und ein neuer Vorschlag
  verlangt. Die Bestätigung ist niemals ein Modell-Tool und nicht über MCP auslösbar.
- **UI:** interaktive Vorschlagskarte mit Vorher/Nachher-Diff, Auswahl einzelner Aktionen,
  Bestätigen/Ablehnen und Konflikt-/Warnzuständen; MUI-Dialogmuster wiederverwenden.
- **Trennung (Q14):** Der Task-Agent liest keine Vault-Daten. Der
  Reflexions-/Mentoring-Chat liest/schreibt nur Vault-Inhalte und besitzt keine
  Task-Schreibtools. Ein gemeinsamer Kontext wäre ein eigener, explizit zu bestätigender
  Übergabeschritt und ist nicht Teil von v1.
- **MCP:** optionaler Adapter erst nach separatem Scoped-Token-/Revocation-Konzept; v1 bleibt
  Web-only. Der interne Tool-Layer wird so gebaut, dass ein MCP-Adapter später nur Transport
  und Auth ergänzt.

### 4.5 Modul D – Konsolidierte Markdown-Wissensbibliothek

- **Struktur** gemäß Aufgabe; pro Nutzer ein eigener Vault und ein eigenes Git-Repository.
  `raw/` write-once, `wiki/`/`reviews/` Git-versioniert. `wiki/index.md`, `wiki/log.md`,
  `wiki/purpose.md`, `people/`, `events/`, `themes/`, `patterns/`, `timeline/` und
  `reviews/pending-cards.md` werden aus einem Compiler mit klaren Frontmatter-Regeln erzeugt.
  `raw/` ist für den Compiler strikt read-only; Konflikte/unsichere Merges landen in
  `pending-cards.md`, nicht in stillen Überschreibungen.
- **Index:** pro Nutzer eine getrennte, gitignorierte SQLite-Datei mit FTS5 und `sqlite-vec`
  (Node-24-`node:sqlite` + sqlite-vec). Kein FTS5 in der Haupt-DB. Rebuild aus Markdown ist
  deterministisch und jederzeit möglich; Indexinhalt ist genauso sensibel wie der Vault.
  Embeddings lokal (kein GWDG-/Arcana-Aufruf); Modell/Sidecar wird in einer Detailrunde
  festgelegt, FTS5 ist auch ohne Embedding-Modell nutzbar.
- **Admin-Ausschluss:** keine Vault-Daten in globaler Suche, Admin-Statistiken,
  Transkriptionsübersichten, Quoten oder Backups, die Admins über die App erreichen. Admin sieht
  höchstens anonyme Betriebsmetriken ohne Inhalte/Titel/Existenz.
- **Migrationspfad Bestand (Q2, Q10):** Keine automatische Migration. Pro Nutzer gibt es in den
  Einstellungen ein Migrationszentrum mit Statistik je Domäne (Gesamt, bereits im Vault, noch in
  Alt-DB, Fehler) und der Wahl „nur auf Klick“ (Default) oder „automatisch im Hintergrund“.
  Notizen, Tagebuch, Meditationen und deren Aufnahmen/Transkripte werden in die Vault-Struktur
  überführt. Nach verifiziertem Erfolg werden die alten Daten aus UI/Admin/Statistik
  ausgeblendet; die endgültige Löschung der alten Klartext-Kopie erfolgt als bewusster zweiter
  Schritt, damit ein Rollback möglich bleibt. Aufgaben/Kalender bleiben im geteilten DB.
  Mindmaps bleiben vorerst außerhalb des Vaults.
- **Dokumentimport:** Docling-Adapter optional; Rohdokument und konvertiertes Markdown werden
  write-once im Vault abgelegt, KI liest nur. Kein automatischer Upload privater Dokumente ohne
  ausdrückliche Nutzeraktion.

## 5. API-Smoke-Test-Plan (GWDG)

**Bereits ausgeführt (ohne Key, nur harmlose GETs, 2026-12-27):**

| Aufruf | Ergebnis |
|---|---|
| `GET https://chat-ai.academiccloud.de/v1/models` ohne Auth | HTTP 401, `{"error":{"message":"No authentication provided","type":"authentication_error",...}}` |
| `GET https://saia.gwdg.de/v1/audio/transcriptions` ohne Auth | HTTP 405, `{"detail":"Method Not Allowed"}`, `allow: POST` |
| `GET https://chat-ai.academiccloud.de/v1/documents/convert/file` ohne Auth | HTTP 405, `{"detail":"Method Not Allowed"}`, `allow: POST` |

Damit sind Erreichbarkeit und zwei Fehlerformate belegt; **kein** authentifizierter Test,
keine Aussage zu Entitlements, Modellstatus oder Audio-Ausgabe.

**Voraussetzung:** Ein SAIA-Key wird lokal in der Prozessumgebung oder einer ignorierten `.env`
als `SAIA_API_KEY` bereitgestellt. Der Key wird **nicht im Chat** geteilt und nie in Logs/
Ergebnisdateien geschrieben.

**Geplante Schritte (nach Freigabe, mit Key, langsam/genau protokolliert):**

1. **Modelle:** `GET /v1/models` mit Key; Schema, alle sieben Kandidaten, Status, Namen,
   Modalitäten, etwaige `external`-Felder und Duplikate erfassen. Allowlist nur aus exakt
   bestätigten IDs; `eurollm-22b-instruct-2512` fliegt raus, falls die ID nicht oder nicht
   `ready` ist. Kein Vertrauen auf reine Namenslisten.
2. **Limits:** Limit-Header über einen harmlosen autorisierten GET (z. B. `/v1/models` oder
   API-Basispfad) erfassen; tatsächliche Werte statt der dokumentierten Defaults notieren.
3. **Audio-Vertrag:** synthetisches, nicht-privates WAV (lokal erzeugter Ton bzw. Offline-TTS)
   an `/v1/audio/transcriptions` senden; `whisper-large-v3`, `response_format=verbose_json`,
   `diarize=false`, kurzer `prompt`; danach einmal `diarize=true` und ggf. `json`. Antwortfelder,
   Segment-/Speaker-Struktur, Fehlerfälle und Latenz dokumentieren. `language` und
   `timestamp_granularities` nur separat testen, nicht voraussetzen. `whisper-large-v2` nur bei
   Bedarf/Fallback. Keine echten Aufnahmen, kein Quota-Stresstest.
4. **Docling:** synthetische, unkritische kurze PDF-/Markdown-Datei an
   `/v1/documents/convert/file`; `document.md_content`, `status`, `errors`, Größe und Laufzeit
   erfassen.
5. **Reasoning/Tool-Calling:** minimale Chat-Aufrufe an die vorgesehenen Qwen-/GLM-Modelle;
   `chat_template_kwargs` (Thinking aus/ein) und Tool-Definitionen prüfen. Top-Level-
   `reasoning_effort` nicht als selbstverständlich annehmen.
6. **Fehler/429:** ausschließlich mit Mocks/Fixtures testen; 401, 404, 400, 429 (alle drei
   Fehlerformen, `Retry-After`, Scope, `x-should-retry`) und Timeout; keine absichtliche
   Quota-Ausschöpfung.
7. **Ergebnis:** sanitierte Erkenntnisse in `docs/plans/saia-smoke-test-results.md` festhalten
   (Status, Header, Struktur, keine Inhalte/Keys). Modell-Allowlist und Routing erst danach
   festschreiben.

**Ungelöste Punkte vor dem Live-Test:** Voice-AI-Entitlement (Free-Tarif schließt Voice AI
laut einer Doku-Seite aus, andere Seiten nennen es inklusive), direkte API-Unterstützung aller
UI-Audioformate und Größenlimits, `language`, JSON-/Diarization-Ausgabe, exakte EuroLLM-ID,
Doku `do_ocr`-Default. Alle werden im Smoke-Test geklärt oder bewusst nicht verwendet.

## 6. Phasenplan nach Freigabe

Jede Phase endet mit Build, Tests, Migrations-/Isolationstests, gezielter Verifikation und
einem sauberen Commit; Web-Änderungen werden zusätzlich mit PWA-Build und einem Neustart-Test
verifiziert. ARM64/Docker wird ab der ersten Container-Änderung mitgeprüft.

| Phase | Inhalt | Abschluss-Gate |
|---|---|---|
| **1 – Sicherheitsfundament** | Starke Secrets/Produktions-Guard, getrennte Playback-Keys, Admin-Passwortreset für fremde Konten entfernen (Q9), Admin-Metadaten/Statistiken entkoppeln, Lösch-/Cache-Härtung, Login-Rate-Limit, Auth-/Isolationstestmatrix, `no-store`, ggf. `VAULT_DIR`-Konfiguration. Noch keine Vault-Inhalte. | Bestehende + neue Isolationstests grün; Admin hat über die App keinen Zugriff auf fremde Konten oder private Metadaten; Produktionsstart mit Default-Secret verweigert. |
| **2 – Modul A: Provider + Queue** | Server-only Provider-Abstraktion (SAIA, Gemini, DeepSeek mit freier Nutzerwahl), per-Nutzer verschlüsselte Provider-Keys inkl. GWDG, Einstellungs-UI, Modellkatalog/Allowlist, Router/Purpose-Policy, Fehler-/429-Parser, persistente Queue + Token-Bucket, Reasoning-/Tokenbudgets, Config/Compose, Mocks und Live-Smoke-Tests; bestehende KI-Routen umstellen. | Allowlist- und Fehler-Fixtures grün; Mocks für alle Providerpfade; Live-Smoke-Test dokumentiert; kein Key im Web-Speicher, Bundle oder Log; Keys nur verschlüsselt auf dem Server. |
| **3 – Vault-Fundament (Modul D, Teil 1)** | Login-basierter Vault-Zugriff (Q1/Q9), `VAULT_DIR`, Raw-Write-once + SHA-256, Git/Reviews, Markdown-Schema, Index-Rebuild mit FTS5/sqlite-vec, Eigentümer-/Admin-Ausschluss; Basis-APIs für Notizen/Tagebuch/Meditation und Migrationszentrum in den Einstellungen (Statistik, Klick/Auto; Q2/Q10). | Cross-User-/Admin-/Session-Tests; Vault-Raw bleibt unverändert; Index aus Dateien reproduzierbar; Migrationstests und Fortschritts-/Abbruchtests. |
| **4 – Modul B: Audio-Pipeline** | IndexedDB-Recorder/Upload, Codec-/iOS-Fallbacks, MIME-korrekte Endungen, Upload-Session + Dedupe, ffmpeg/VAD, Backend-Auswahl in den Einstellungen, SAIA-/lokaler/(optional) Parakeet-Adapter, Job-/Privacy-Policy, Raw-/Edit-Transkripte, Migration der Alt-Audios. | Format-/Offline-/Retry-/Dedupe-/Privacy-Tests; Cloud-Job nicht durch „lokal“ umgehbar; synthetische Transkription; Alt-Audios abspielbar. |
| **5 – Modul C: Task-Agent** | Tool-DTOs/Read-Services, Proposal-Store, serverseitige Diffs, Fingerprint/Transaktion/Idempotenz, Web-Bestätigungskarte; Schreibumfang gemäß Q4; optionaler MCP-Adapter erst danach. | Berechtigungs-/Stale-/Rollback-/Double-Confirm-/Delete-Rejection-Tests; UI-Diff ohne bestätigten Schreibpfad; keine Vault-Daten im Task-Agent. |
| **6 – Wiki-Kompilierung + Reflexion** | Compiler aus Raw/verknüpften Quellen in die wiki-Struktur, `log.md`, `pending-cards.md`, People/Events/Themes/Patterns/Timeline; Reflexions-/Mentoring-Chat mit freier Providerwahl und Warnhinweis; Quellen-/Zitatbezüge; Reviews-UI. | Wiki-Rebuild deterministisch; Raw read-only; Provider-/Modellwahl sichtbar und gespeichert; Quellen nachvollziehbar; keine Arcana-Nutzung. |
| **7 – Härtung, Cutover, Betrieb** | ARM64-Docker-Smoke, Backup-/Restore-/Löschkonzept, ADRs/README/.env.example, ggf. MCP, Altlasten-Entfernung, Performance- und Speichercheck. | Multi-Arch-Build und Smoke; Backups dokumentiert; Phase-0-Entscheidungen vollständig umgesetzt. |

Mögliche Verschiebungen: Migration der Bestandsdaten kann hinter einem Feature-Flag in Phase 3
beginnen; der Audio-Cutover erfolgt erst, wenn neue Pipeline und Transkriptqualität verifiziert
sind. Reflexions-Chat und Wiki sind von Modul A/B abhängig, nicht umgekehrt.

## 7. Annahmen (sofern nicht widersprochen)

- Der Vault ist **kein** E2E-verschlüsselter Tresor gegen den Host-Betreiber. Gemäß Q1/Q9 gibt
  es keinen separaten Vault-Lock; der Zugang hängt am normalen Nutzer-Login. Admin-Passwortreset
  für fremde Konten entfällt. Sicherheitsversprechen werden in README/ADR exakt so begrenzt.
- `VAULT_DIR` liegt im Daten-Volume; ein Git-Remote-Push des Vaults findet nicht statt.
- `raw/` wird nicht von Git versioniert; `wiki/` und `reviews/` sind die versionierten
  Markdown-Artefakte. Raw-Änderungen entstehen nur als neue unveränderliche Revision.
- Reflexions-Chats kommen unter `raw/reflections/` (Erweiterung der vorgegebenen Struktur).
- Der bestehende Bestand wird nicht automatisch migriert. Nutzer starten die Migration in den
  Einstellungen (Q2/Q10). Nicht migrierte Alt-Daten bleiben funktionsfähig, aber Admins erhalten
  keine private Metadaten-Einsicht mehr. Nach verifizierter Migration wird die alte Klartext-
  Kopie erst in einem zweiten, bewussten Schritt gelöscht.
- Es gibt keine externen Embedding-Aufrufe; `sqlite-vec` wird nur mit lokalen Embeddings
  befüllt. Ohne Embedding-Modell bleibt FTS5 die Rückfallebene.
- Die KI-Anbieterwahl ist für alle KI-Funktionen einschließlich Vault/Reflexion/Wiki frei
  (Q12). Innerhalb von GWDG gilt die harte Allowlist; Gemini/DeepSeek sind ausdrücklich
  wählbare externe Anbieter mit Warnhinweis. Das Audio-Backend ist davon unabhängig (Q11).
- Jeder Nutzer speichert eigene Provider-Keys inklusive GWDG SAIA (Q13); es gibt keinen
  serverseitigen Fallback-Key für die neuen Pfade.
- MCP ist optional und kommt nicht vor Phase 5; die Web-Bestätigung bleibt der einzige
  Bestätigungsweg.
- Task-Agent und Reflexions-/Mentoring-Chat bleiben getrennte Datenräume (Q14).
- Zeitangaben werden in den neuen Tool- und Wiki-Pfaden explizit zeitzonenbewusst behandelt;
  Default ist `Europe/Berlin`, sofern der Aufruf keine Zone mitliefert.

## 8. Entscheidungen

### Runde 1 – beantwortet

| Nr. | Entscheidung |
|---|---|
| Q1 | **Kein separater Vault-Lock**; Zugang über das normale Nutzerpasswort/Login. Admin-Passwortreset für fremde Konten entfällt, Admin-Metadaten werden entfernt (Q9). |
| Q2 | **Keine automatische Migration.** Migration erfolgt in den Einstellungen mit Statistik/Fortschritt und der Wahl „automatisch“ oder „nur auf Klick“ (Q10). |
| Q3 | Transkriptions-Backend ist **in den Einstellungen auswählbar**: SAIA Whisper, lokaler OpenAI-kompatibler Sidecar und optional Parakeet (Q11). |
| Q4 | **Ja** – v1 nur `create_task`, `update_task`, `schedule_task`, `complete_task` auf eigenen/zugewiesenen Aufgaben; Web-Bestätigung, Server-Diff, Transaktion, kein Löschen; MCP später. |
| Q5 | **Gemini und DeepSeek bleiben zusätzlich nutzbar**; freie API-Auswahl in den Einstellungen für alle KI-Funktionen (Q12). Jeder Nutzer verwendet eigene Keys (Q13). |
| Q6 | **Ja** – Tageskapazität in Pomodoros, nur eigene/zugewiesene Aufgaben, explizite Zeitzone, Sonderfälle separat. |
| Q7 | **Ja** – Drittpakete/Fremdcode nur permissiv; Repo-Code bleibt GPLv3; `ffmpeg` als separates Systemwerkzeug; keine GPL-/AGPL-/Commons-Clause-Fremdquellen. |
| Q8 | **Von `main` ausgehend.** Umgesetzt: Branch `feat/private-ai-vault` von `origin/main` @ `9d4a9ee`. |

### Runde 2 – beantwortet

| Nr. | Entscheidung |
|---|---|
| Q9 | **Ja** – normales Login genügt für den eigenen Vault; Admin-Passwortreset für fremde Konten entfällt; Admin-Übersichten/Statistiken ohne private Inhalte oder Metadaten. |
| Q10 | **Ja** – Migrationszentrum pro Nutzer in den Einstellungen; Default „nur auf Klick“, optional „automatisch im Hintergrund“; Statistik je Domäne; Alt-Daten nach Prüfung ausblenden und in einem zweiten Schritt löschen. |
| Q11 | **Ja** – SAIA Whisper (Default), lokaler OpenAI-kompatibler Sidecar und Parakeet als optionale, standardmäßig inaktive dritte Auswahl; pro Aufnahme umschaltbar; „Nur lokal“ sperrt SAIA. |
| Q12 | **Freie Auswahl der KI/API für alle Funktionen**, einschließlich Vault, Reflexion und Wiki. Innerhalb des GWDG-Providers bleibt die interne Allowlist hart; Gemini/DeepSeek sind ausdrücklich wählbare externe Anbieter mit Warnhinweis. |
| Q13 | **Jeder Nutzer gibt seine eigenen API-Keys ein**, auch für GWDG SAIA; verschlüsselte Speicherung nur auf dem Server, keine Rückgabe an den Client, kein `localStorage`/IndexedDB/JS-Bundle. |
| Q14 | **Ja** – Task-Agent und Reflexions-/Mentoring-Chat bleiben getrennte Datenräume und Tool-Sessions; ein späterer ausdrücklich bestätigter Übergabeschritt bleibt möglich. |

**Externer Blocker für den authentifizierten Smoke-Test:** Für den Test wird ein SAIA-Key lokal
als `SAIA_API_KEY` bereitgestellt (nicht im Chat); das ist ausschließlich der Testschlüssel, kein
Produktions-Fallback. Ohne Key können die Live-Schritte nicht ausgeführt werden; die
Allowlist-/Fehlerlogik wird dann zunächst ausschließlich mit Fixtures getestet.

## 9. Quellen und Verifikation

- Interne Audits (read-only) zu Privacy/Vault, Audio, Agent/Wiki sowie externer GWDG-Recherche;
  alle Befunde mit Dateipfaden/Leitstellen im Repository nachvollziehbar.
- Eigene Proben: `sql.js` FTS5/`load_extension` (beides nicht verfügbar), `node:sqlite` FTS5
  (verfügbar), `node:sqlite` mit `allowExtension: true` + `sqlite-vec` 0.1.9 (erfolgreich),
  direkte unauthentifizierte GWDG-GETs (401/405 wie oben).
- Offizielle GWDG-Quellen siehe Abschnitt 3.5; sekundäre Community-Erkenntnisse sind dort
  ausdrücklich als unbestätigt markiert und werden nicht als Produktvoraussetzung verwendet.
