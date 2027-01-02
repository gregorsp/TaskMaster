# TaskMaster

> Gemeinsame Aufgabenverwaltung für Homelab-Familien – mit Kalender, Eisenhower-Matrix, Wiederholungen und PWA. Läuft auf dem Raspberry Pi (ARM64) in einem einzigen Docker-Container.

![Lizenz](https://img.shields.io/github/license/gregorsp/TaskMaster)
![CI](https://img.shields.io/github/actions/workflow/status/gregorsp/TaskMaster/ci.yml?label=CI)
![Image](https://img.shields.io/badge/Image-ghcr.io%2Fgregorsp%2Ftaskmaster-informational)

[English version](README.en.md)

---

## Inhaltsverzeichnis

- [Funktionen (implementiert)](#funktionen-implementiert)
- [Roadmap (geplant)](#roadmap-geplant)
- [Tech-Stack](#tech-stack)
- [Architektur](#architektur)
- [Schnellstart (Entwicklung)](#schnellstart-entwicklung)
- [Debugging](#debugging)
- [Tests](#tests)
- [Deployment (CasaOS / Raspberry Pi)](#deployment-casaos--raspberry-pi)
- [Konfiguration](#konfiguration)
- [API-Übersicht](#api-übersicht)
- [Projektstruktur](#projektstruktur)
- [Mitmachen](#mitmachen)
- [Hinweis zur KI-Unterstützung](#hinweis-zur-ki-unterstützung)
- [Lizenz](#lizenz)

---

## Funktionen (implementiert)

- **Nutzer & Rollen** – Registrierung, Login und Admin-Rollen; Admins verwalten Nutzer (Rolle, Kapazität, Stammdaten) und können **keine fremden Passwörter zurücksetzen**
- **KI-Anbieter & Modellwahl** – freie Wahl zwischen GWDG Academic Cloud (SAIA), Google Gemini und DeepSeek; eigene, serverseitig verschlüsselte Keys pro Nutzer; dynamische Modelllisten der Anbieter mit globaler Textmodell-Wahl und separatem Tool-Modell je Anbieter (Empfehlungen statt harter Allowlist); persistente Queue mit 1 Req/s, Tagesbudget und 429-/Retry-After-Handling
- **Task-Agent** – Chat mit Werkzeugen (Aufgabenliste, Tages-Slots/Arbeitslast in Pomodoros, Serienvorschau) auf eigenen/zugewiesenen Aufgaben; Änderungen nur als persistente Vorschläge mit serverseitigem Diff, Fingerprint, Ablauf und Bestätigungskarte; kein Vault-Zugriff, kein Löschen, kein `force`/`cascade`
- **KI-Entitätserkennung (opt-in)** – ergänzt das Wiki um Personen, Themen, Orte und Organisationen aus Freitext; standardmäßig aus, nur auf dem eigenen Vault und nur mit freigegebenem Anbieter (GWDG oder ausdrücklich Gemini/DeepSeek); Schwellen 80/40, Rückfragen (inkl. wählbarer alternativer Merge-Ziel-Entität), Ignorierliste und manuelle Korrekturen; KI-Erwähnungen sind mit Anbieter, Modell, Prozentwert, **wörtlichem Belegzitat** und Quelllink gekennzeichnet, explizite Marker bleiben autoritativ; bestehende Entitäten lassen sich direkt von ihrer Wiki-Seite aus zusammenführen.
- **Wiki & Reflexion** – deterministischer, content-first Wiki-Compiler (keine KI-Aufrufe zur Kompilierzeit) aus den eigenen Raw-Quellen (Themen, Personen, Orte, Organisationen, Ereignisse, Zeitachsen, Muster, Übersicht, Protokoll), optional ergänzt um gespeicherte, gekennzeichnete KI-Entitätsdaten; allgemeine Herkunfts-/Regelinfos stehen in Info-Seitenleiste/`(i)` bzw. auf der Zweck-Seite, Prüfkarten statt stillem Überschreiben. Reflexion ausschließlich aus dem eigenen Vault: 8 wählbare Gesprächsstile (Frei/Ausgewogen, CBT, personzentriert, ACT, MI, lösungsfokussiert, Adler-inspiriert, tiefenpsychologisch inspiriert; pro User editierbar/zurücksetzbar, eigene Stile), ausführliche Analyse → Chat, Text- oder lokales Audio-Diktat, FTS5-Quellen und geprüfte `[n]`-Zitate; Standardstil in den Einstellungen, Preset pro Gespräch fixiert, Provider/Modell/Stil im Vault dokumentiert. GWDG ist Default, externe Anbieter nur nach Bestätigung. Kein Safety-Block, kein Therapie-Disclaimer und keine Krisenhilfe (bewusste Betreiberentscheidung; siehe ADR 0012).
- **Mitschnitte & KI-Wissen** – Audio-Notizen können beim Erstellen oder später als Mitschnitt markiert werden (Anlass/Teilnehmende optional, KI-Vorschläge; Upload/Live bis 4 h, best-effort-Sprecher). Freigegebene Quellen werden in versionierte Destillate überführt (Belege mit Segment/Zeit); daraus entstehen Dossier mit Entscheidungen/offenen Punkten/To-do-Vorschlägen (Aufgaben nur nach Bestätigung), KI-Wissensseiten je Entität (Kurzfassung, belegter Fließtext, freier Steckbrief, Quellen) und ein belegter Entitäten-Graph im Wiki. Mausauswahl im KI-Text → Korrekturvorschlag → Bestätigung → dauerhafte Nutzerkorrektur mit Historie; „Fakt ergänzen“ gleichwertig. Standard ist manueller Start „KI auswerten“; Auto-Auswertung ist opt-in. Der frühere `local_only`-Privacy-Modus wurde vollständig entfernt. Manuelles Löschen räumt die gesamte Ableitungskette auf.
- **Automatische Verarbeitung & To-do-Vorschläge** – Zwei opt-in Automatik-Schalter: (1) neue/geänderte Notizen (Text + Audio), Meditationen, Tagebucheinträge/-antworten und Vault-Dokumente automatisch auswerten (inkl. Bestandsabgleich) und daraus To-do-Vorschläge erzeugen; (2) KI-Wiki automatisch pflegen (Entitäts-KI auf allen Quellen, KI-Wissensseiten auch neu erzeugen, deterministisches Wiki gebündelt kompilieren). Die KI gleicht erkannte To-dos gegen eigene/zugewiesene offene und erledigte Aufgaben ab und schlägt Anlegen, Ergänzen (Beschreibung/Frist) oder Kommentieren vor; Duplikate und bereits erledigte Aufgaben werden nur als Hinweis angezeigt. Vorschläge sind dauerhaft, nach Quelle gruppiert und unter `/task-suggestions` prüfbar (Information auf der Aufgaben-Hauptseite im Filter „Offen“); übernommen wird einzeln nach ausdrücklicher Bestätigung, Aufgaben werden nie automatisch angelegt oder geändert. Belege und klickbare Quellenlinks landen in Beschreibung/Kommentar; Deep-Links zu Notiz, Meditation, Tagebuch und Vault-Quelle.
- **Betrieb & Löschung** – Admin-Kontolöschung entfernt alle Daten des Kontos (Aufgaben, Notizen, Journal, Meditation, Aufnahmen, Vault inkl. Entitäts-Registry, Audio-Staging, Modellwahl- und Entitäts-Einstellungen) transaktional und erhält fremde Daten; Backup-/Restore-/Löschkonzept im Betriebs-Runbook; Multi-Arch-Build und Container-Smoke in CI
- **Privater Vault** – pro Nutzer getrennter, nur über das eigene Konto erreichbarer Bereich unter `VAULT_DIR`: unveränderliche Rohdaten (Write-once, SHA-256-Manifest), Git-versionierte Wiki-/Review-Gerüste, lokaler FTS5-Suchindex (optional `sqlite-vec`) und ein Migrationszentrum in den Einstellungen für Notizen, Tagebuch und Meditationen
- **Vault-Audio** – Aufnahmen werden beim Upload-Abschluss write-once unter `raw/audio/YYYY/…` abgelegt (SHA-256, Dedupe/Referenzzählung pro Nutzer), aus dem Vault abgespielt und samt Transkript migriert. Transkription wahlweise über **GWDG SAIA Whisper** (eigener Key, Default mit GWDG-Key), einen **lokalen OpenAI-kompatiblen Sidecar** oder **Parakeet** (lokal, Ogg/WebM); ffmpeg normalisiert auf 16 kHz Mono und entfernt Stille; Rohtranskripte bleiben als unveränderliche Vault-Revisionen erhalten. Der Browser nimmt mit MIME-Kaskade (WebM/Opus → WebM → MP4) auf, puffert Aufnahmen zuerst in IndexedDB und lädt sie fortsetzbar hoch; Audiodateien können in den Notizen hochgeladen werden. Der frühere „Nur lokal“-Privacy-Schalter existiert nicht mehr (Backend `local`, Parakeet und lokales Diktat bleiben).
- **Laden & Cross-Device-Status** – kein globaler dunkler Ladeoverlay/Ladekringel mehr; die früher „lazy“ geladenen Bereiche Wiki, Entitäten, Vorschläge, Reflexion und Audio/Transkription zeigen lokale Ladebalken und sind sichtbar blockiert, solange sie laden/verarbeiten – auf allen Geräten desselben Kontos (serverseitiger Aktivitätsstatus, auch nach Hard-Reload). Bereiche bleiben dabei sichtbar; stille Polls blockieren nie.
- **Aufgaben** – Titel, Beschreibung, Fälligkeit (Datum + optionale Uhrzeit), mehrere Verantwortliche, Kategorien (Tags)
- **Aufgaben-Hierarchie** – Subtasks (Parent/Child) mit Baumansicht und Blockierung des Abschlusses bei offenen Kind-Aufgaben
- **Aufgaben-Verknüpfungen** – bidirektionale Links zwischen Aufgaben mit interaktivem Graph (DAG, via @xyflow/react)
- **Wiederholungen** – drei Typen:
  - *Einmalig*: wird abgeschlossen und bleibt erledigt
  - *Regelmäßig* (RRULE / RFC 5545): z. B. „alle 2 Wochen mittwochs", „jeden 3. Mittwoch im Monat", „immer am 1. des Monats"
  - *Bei Erledigung*: Nach dem Abschließen gibst du an, wann die Aufgabe das nächste Mal ansteht
  - *Gewohnheiten (Habits)*: tägliche/wöchentliche Ziele mit Bestätigung bei Abschluss und Fortschrittsanzeige
- **Vorkommnisse (Task Occurrences)** – einzelne Wiederholungstermine können übersprungen oder manuell geplant werden
- **Sichtbarkeit** – Private Aufgaben sehen nur Ersteller und zugewiesene Nutzer (serverseitig gefiltert, kein Admin-Bypass)
- **Kalender** – Monats- und Wochenansicht inkl. berechneter Wiederholungstermine
- **Eisenhower-Matrix** – Aufgaben per Drag & Drop in 4 Quadranten sortieren (wichtig/dringend)
- **Überfällige Aufgaben** – roter Badge in der Kopfzeile (Polling), eigene Seite und Toast nach dem Login
- **Tagesansicht** – Heutige Aufgaben, Habits und anstehende Termine auf einer Seite
- **Planungsansicht** – wochenweise Aufgabenplanung mit Draft/Confirm-Workflow; Admins sehen Planung pro Nutzer
- **Kapazitätsplanung** – Benutzer können ihre Arbeitskapazität (Stunden/Tag) hinterlegen; Wochenplanung berücksichtigt diese
- **Task-Verlauf** – Chronologie, wer wann erledigt oder wieder geöffnet hat, plus Kommentare pro Aufgabe
- **Kategorien** – Farbpalette, eigener Farbwähler und automatische Farbe mit maximalem Abstand zu bestehenden
- **Dunkelmodus** – Light/Dark-Umschalter in der Kopfzeile (wird im Browser gespeichert)
- **Pomodoro-Zähler** – Aufgaben können eine Pomodoro-Anzahl speichern
- **Dringlichkeitsmodi** – „X Tage vor Fälligkeit" oder fester Termin; Aufgabe wird entsprechend früher als dringend markiert
- **Profilseite** – Nutzer können Anzeigename, E-Mail, Passwort, Kapazität und Profilbild verwalten
- **PWA** – Auf dem Handy als App installierbar, Offline-Caching via Service Worker
- **REST-API** – JWT-Auth (Access-Token 15 min, Refresh-Token 7 Tage als HttpOnly-Cookie)
- **Maintenance-Modus** – bei benötigter DB-Migration startet die App im Wartungsmodus; Admin führt Migration über Bootstrap-UI aus (mit Backup)

## Roadmap (geplant)

Nicht umgesetzt, aber angedacht:

- **Benachrichtigungen** (E-Mail/Push) bei Fälligkeit und Überfälligkeit
- **iCal-Import/-Export** (dank RRULE nahezu trivial)
- **Checklisten** innerhalb von Aufgaben
- **Internationalisierung (i18n)** – die UI ist aktuell nur auf Deutsch
- **Task-Attachments** – Dateien/Notizen an Aufgaben hängen

## Tech-Stack

| Bereich | Technologie |
|---|---|
| Backend | Node.js 24 + TypeScript + Fastify 5 |
| Datenbank | SQLite via sql.js (WASM, keine nativen Module) + Drizzle ORM |
| Migrationen | Drizzle Kit |
| Frontend | React 19 + Vite + MUI 7 + Tailwind 4 |
| Auth | JWT (fastify-jwt) + scrypt + HttpOnly-Cookies |
| Wiederholungen | rrule (RFC 5545) |
| Drag & Drop | dnd-kit |
| Task-Graph | @xyflow/react + dagre |
| Data Fetching | @tanstack/react-query |
| Bildverarbeitung | sharp (Profilbilder) |
| Date-Upload | @fastify/multipart |
| Suchindex (Vault) | `node:sqlite` (FTS5, optional `sqlite-vec`) – getrennt von der Haupt-DB |
| Vault-Versionierung | isomorphic-git (lokales Repository pro Nutzer, kein Remote) |
| Markdown/Frontmatter | Markdown + YAML (`yaml`) |
| Audio-Vorverarbeitung | `ffmpeg` als Systemwerkzeug (16 kHz Mono, Stille-Entfernung; im Docker-Image) |
| PWA | vite-plugin-pwa |
| Deployment | Docker (Multi-Arch: `linux/arm64` + `linux/amd64`), Image auf GHCR |

## Architektur

TaskMaster ist ein **Single-Container-Design**:

- Der Fastify-Server stellt die REST-API unter `/api/*` **und** die gebaute React-App (SPA, Fallback auf `index.html`) aus.
- Die Datenbank ist eine SQLite-**Datei** (kein separater DB-Prozess) im Docker-Volume `/app/data`.
- `sql.js` ist ein WebAssembly-Treiber ohne native Module – dadurch läuft das Image auf **ARM64 (Raspberry Pi)** und AMD64 völlig identisch, ohne Kompilier-Toolchain.
- Der Private Vault liegt als Dateibaum unter `VAULT_DIR` (pro Nutzer ein Namespace mit eigenem Git-Repository und eigenem, rebuildbarem Suchindex). Die Haupt-DB enthält nur Migrations-Metadaten; Vault-Inhalte und Index stehen nie in Admin-Auswertungen oder globalen Suchen.
- Die Wiederholungslogik basiert auf `rrule` (RFC 5545). Wiederkehrende Aufgaben speichern ihre Regel und ihr Startdatum; aktuelle/überfällige Termine werden zur Laufzeit berechnet.

## Schnellstart (Entwicklung)

Voraussetzungen: Node.js 24 + npm.

```bash
# 1. Backend starten
cd server
npm install
npm run db:migrate          # Datenbankschema anlegen
npm run db:seed             # Admin anlegen: admin@taskmaster.local / admin123
npm run dev                 # http://localhost:8080

# 2. Frontend starten (zweites Terminal)
cd web
npm install
npm run dev                 # http://localhost:5173 (proxied /api zu 8080)
```

## Debugging

- **Docker-Logs**: `docker compose logs -f taskmaster`
- **VSCode**: Das Repo enthält `.vscode/launch.json` mit zwei Konfigurationen – „Debug Server (tsx)" (Hot-Reload) und „Debug Server (gebaut)".
- **Server-Logs**: Fastify/Pino gibt strukturierte JSON-Logs aus; im Development-Modus ausführlicher.
- **Tests im Watch-Modus**: `cd server && npm run test:watch`
- **Frontend**: Vite bietet Hot Module Replacement; Browser-DevTools zum Prüfen von API-Calls (Bearer-Token) und Auth-Cookies.
  - **Wichtig bei der PWA**: Nach Änderungen ggf. hart neu laden (Ctrl/Cmd+Shift+R) oder den Service Worker in den DevTools deaktivieren, damit alter Cache nicht stört.
- **Healthcheck**: `curl http://localhost:8080/api/health` → `{"status":"ok"}`

## Tests

```bash
cd server
npm test        # Vitest mit In-Memory-Datenbank (409 Tests in 36 Test-Dateien)
```

Abgedeckt werden u. a. Auth-Flow (Login/Refresh), Aufgaben-CRUD, Sichtbarkeit privater Aufgaben, Wiederholungslogik, Kategorien, Habits, Planung, Kapazität, Profil-Updates, Migrationen, KI-Provider/-Queue, dynamische Modelllisten/Modellwahl, Vault-Isolation, Write-once, Index-Rebuild, Git, Migrationszentrum, Task-Agent, Wiki/Reflexion, KI-Entitätserkennung (`entity-ai.test.ts`, 27 Tests), Reflexions-Presets/-Analyse (15), Cross-Device-Aktivität (9) sowie die vollständige Kontolöschung; insgesamt 44 Dateien / 489 Tests.

## Deployment (CasaOS / Raspberry Pi)

Es gibt zwei Wege – für den Pi empfohlen ist **Variante A** (kein Build auf dem Gerät).

### Variante A: Fertiges Image von GHCR ziehen (empfohlen)

GitHub Actions baut nach jedem Push ein Multi-Arch-Image und veröffentlicht es als
`ghcr.io/gregorsp/taskmaster:latest`. Der Pi lädt nur noch das fertige Image. Die CI
prüft zusätzlich Multi-Arch-Build (`linux/amd64` + `linux/arm64`) und einen
Container-Smoke (Health/Schema, SPA, Auth-Schutz, Vault, Wiki, Reflexionsroute).

```bash
git clone https://github.com/gregorsp/TaskMaster.git
cd TaskMaster

# Konfiguration anlegen und JWT_SECRET setzen (siehe "Konfiguration")
cp .env.example .env
# JWT_SECRET in .env auf einen zufälligen Wert setzen, z. B.:
#   openssl rand -hex 32

docker compose up -d
# → http://<pi-ip>:8080
```

**Unter CasaOS**: Compose-Dateien lassen sich über „Meine Apps" importieren bzw. als
eigene App definieren (gleicher Inhalt wie `docker-compose.yml`). Host-Port,
Umgebungsvariablen und Volumes lassen sich dann über die CasaOS-Oberfläche anpassen.

**Update auf eine neue Version**:

```bash
git pull
docker compose pull && docker compose up -d
```

Wenn das Update eine Datenbank-Migration enthält (Schema-Änderung), startet der Server
im **Maintenance-Modus** und zeigt eine **Bootstrap-Seite** an. Dort meldet sich der
Admin an, es wird ein **Backup** erstellt und die Datenbank auf die neueste Version
migriert. Danach läuft die App normal weiter.

Wer Updates unbeaufsichtigt (z. B. CI/automatisch) durchführen will, setzt
`AUTO_MIGRATE=true` – dann laufen Migrationen beim Start automatisch ohne Bootstrap
(das Backup wird dennoch erstellt).

### Variante B: Aus dem Quellcode bauen

Ohne Registry bzw. vor dem ersten CI-Build – das Image wird lokal gebaut
(auf dem Pi dauert das je nach Modell einige Minuten):

```bash
git clone https://github.com/gregorsp/TaskMaster.git
cd TaskMaster
cp .env.example .env        # JWT_SECRET setzen!
docker compose up -d --build
```

### Erster Login

Beim allerersten Start legt der Server automatisch einen Admin an, sofern noch keine
Nutzer existieren:

- E-Mail: `ADMIN_EMAIL` (Default: `admin@taskmaster.local`)
- Passwort: `ADMIN_PASSWORD` (Default: `admin123` – **in Produktion ändern!**). In Produktion verweigert der Server den ersten Start mit `admin123` oder einem zu kurzen Passwort (mindestens 12 Zeichen nötig).

### Reverse Proxy / TLS (empfohlen)

CasaOS liefert gern Caddy oder Traefik als Reverse-Proxy mit. Damit erreichst du die
App über `https://taskmaster.<deine-domain>` und bekommst automatisch TLS:

```
taskmaster.<deine-domain> {
    reverse_proxy 127.0.0.1:8080
}
```

Bei `NODE_ENV=production` wird das Refresh-Cookie mit `Secure` gesetzt – über HTTPS
funktioniert der Login dann wie vorgesehen.

In Produktion muss `JWT_SECRET` mindestens 32 Zeichen lang und zufällig sein. Bekannte
Platzhalter wie `change-me-in-production` werden beim Start abgelehnt.

### Backup

**Vollständiges Runbook:** [Backup, Restore und Löschgrenzen](docs/operations/backup-restore-purge.md)
(Datenorte, konsistentes Backup, Restore-Checkliste, Aufbewahrung, Löschung).

Ein konsistentes Backup umfasst das **gesamte** Daten-Volume `taskmaster_data`:
SQLite-DB, Vault (Rohdaten inkl. Reflexionen, Wiki/Reviews, Index und
Entitäts-Registry), Audio, Avatare.
Die DB wird erst beim Auto-Save (alle 5 s) bzw. beim Graceful Shutdown geschrieben –
deshalb den Container für das Backup kurz stoppen:

```bash
docker compose stop taskmaster
docker run --rm \
  -v taskmaster_data:/app/data \
  -v "$(pwd):/backup" \
  alpine tar czf /backup/taskmaster-backup-$(date +%F).tgz -C /app/data .
docker compose start taskmaster
```

Zur Wiederherstellung den Container stoppen, das Daten-Verzeichnis aus dem Archiv
ersetzen und mit **demselben `JWT_SECRET`** starten (sonst sind gespeicherte KI-Keys
unlesbar und Tokens ungültig). Bei älterem Schema ggf. Migration über die
Wartungsoberfläche auslösen; danach `/api/health`, Login, Vault-`verify`, Wiki-Status
und Suche prüfen. Der Suchindex ist rebuildbar, das ASR-Modell wird bei Bedarf neu
geladen.

**Schutzgrenze:** DB, Vault, Audio, Avatare und Backups liegen **im Klartext** – die
Entitäts-Registry als Teil des Vaults eingeschlossen.
Backups müssen wie die Produktivdaten geschützt (am besten verschlüsselt) und nach
Aufbewahrungsbedarf gelöscht werden. Automatische Migrationsbackups (`BACKUP_DIR`,
`BACKUP_KEEP`) enthalten nur die SQLite-Datei, nicht den Vault, und sind kein
vollständiges Backup. Backups und Migrationsbackups können bereits gelöschte Inhalte
noch enthalten.

**Löschen:** Die Admin-Kontolöschung (`DELETE /api/users/:id`, letzter Admin
geschützt) entfernt alle Daten des Kontos transaktional aus der DB (eigene Aufgaben,
Notizen, Journal, Meditation, Aufnahmen, Vorschläge, KI-/Vault-Metadaten inklusive
Modellwahl und Entitäts-Einstellungen) und danach Profilbild, Vault-Verzeichnis (inkl.
Entitäts-Registry) und Audio-Staging. Fremde Aufgaben bleiben bestehen
(Assignees/Kommentare des Kontos entfernt, `completedById` → NULL, fremde
Unteraufgaben gelöster Projekte werden eigenständig). Backups werden dadurch nicht
bereinigt – Aufbewahrung/Verschlüsselung sind Betriebsaufgaben.

## Konfiguration

Alle Einstellungen laufen über **Umgebungsvariablen**. Die kommentierte Vorlage liegt
als [`.env.example`](.env.example) im Repo-Stamm – `cp .env.example .env` und anpassen.
Unter CasaOS setzt du dieselben Variablen in den App-Einstellungen des Containers.

| Variable | Default | Beschreibung |
|---|---|---|
| `JWT_SECRET` | `change-me-in-production-123456` | Signatur-Secret der Tokens. **Pflicht in Produktion**, mindestens 32 zufällige Zeichen; Platzhalter werden abgelehnt. Erzeugen: `openssl rand -hex 32` |
| `PLAYBACK_TOKEN_SECRET` | abgeleitet aus `JWT_SECRET` | Optionales eigenes Secret für Audio-Abspiel-URLs (mind. 32 Zeichen). Ohne Wert wird ein domänengetrennter Schlüssel abgeleitet. |
| `JWT_ACCESS_TTL` | `15m` | Lebensdauer des Access-Tokens (ms-Format, z. B. `15m`, `1h`) |
| `JWT_REFRESH_TTL` | `7d` | Lebensdauer des Refresh-Tokens (z. B. `7d`, `30d`) |
| `ADMIN_EMAIL` | `admin@taskmaster.local` | E-Mail des initialen Admin-Kontos (nur erster Start) |
| `ADMIN_PASSWORD` | `admin123` | Passwort des initialen Admin-Kontos. In Produktion beim ersten Start mindestens 12 Zeichen; `admin123`/Platzhalter werden abgelehnt. |
| `PORT` | `8080` | HTTP-Port (im Container) |
| `HOST` | `0.0.0.0` | Bind-Adresse (Container-intern) |
| `DB_PATH` | `./data/taskmaster.db` | Pfad zur SQLite-Datei; im Container: `/app/data/taskmaster.db` |
| `NODE_ENV` | `development` | `development` / `production` / `test` – steuert Logger, CORS und Cookie-Flags |
| `AUTO_MIGRATE` | `true` (dev) / `false` (prod) | Automatische DB-Migration beim Start. `false` → Admin muss Migration über Bootstrap-UI auslösen |
| `BACKUP_DIR` | `<DB_PATH>/backups` | Verzeichnis für automatische Backups vor Migrationen |
| `BACKUP_KEEP` | `5` | Maximale Anzahl aufzubewahrender Backups |
| `AUDIO_DIR` | `<DB_PATH>/audio` | Ablage der Audioaufnahmen |
| `VAULT_DIR` | `<DB_PATH>/vault` | Ablage des pro Nutzer isolierten Private Vault (Phase-3-Fundament; im Container `/app/data/vault`) |
| `TRANSCRIBE_SERVER` | `false` | Nächtliche Transkription auf dem Server ein/aus |
| `TRANSCRIBE_AT` | `03:00` | Uhrzeit des Laufs (`HH:MM` in `TRANSCRIPTION_TZ`) |
| `TRANSCRIPTION_TZ` | `Europe/Berlin` | Zeitzone für `TRANSCRIBE_AT` (Docker läuft sonst in UTC) |
| `TRANSCRIBE_BUDGET_MINUTES` | `240` | Zeitbudget eines Laufs |
| `TRANSCRIBE_JOB_MINUTES` | `120` | Rechenzeit-Obergrenze pro Aufnahme |
| `MODEL_DIR` | `<DB_PATH>/models` | Ablage des Sprachmodells (nur bei Server-Transkription) |
| `AI_MAX_REQUESTS_PER_SECOND` | `1` | Globales Token-Bucket für Provider-Anfragen (inkl. GWDG-Modellkatalog) |
| `AI_MAX_ATTEMPTS` | `3` | Maximale Versuche pro KI-Job inklusive erstem Versuch |
| `AI_DAILY_REQUEST_LIMIT` | `800` | Lokales Tagesbudget pro Nutzer und KI-Anbieter (zählt jeden Provider-HTTP-Aufruf) |
| `AI_MAX_RETRY_AFTER_SEC` | `60` | Längste automatische Wartezeit bei 429/Retry-After; längere Werte werden als Fehler mit Retry-After gemeldet |
| `AI_REQUEST_TIMEOUT_MS` | `120000` | Timeout eines einzelnen Provider-HTTP-Aufrufs |
| `AUDIO_MAX_ATTEMPTS` | `3` | Maximale Versuche pro Audio-Transkriptionsjob (SAIA/lokaler Sidecar) inklusive erstem Versuch |
| `FFMPEG_PATH` | `ffmpeg` | Pfad/Name des ffmpeg-Systemwerkzeugs für die ASR-Vorverarbeitung (im Docker-Image installiert) |
| `AGENT_PROPOSAL_TTL_MINUTES` | `30` | Gültigkeitsdauer eines Task-Agent-Vorschlags in Minuten (1–1440) |

Erläuterungen:

- **`JWT_SECRET`** ist die wichtigste Variable. Ein bekanntes Secret erlaubt das Fälschen
  von Tokens. Generieren mit `openssl rand -hex 32` und in `.env` eintragen.
- **`PLAYBACK_TOKEN_SECRET`** trennt die Signatur kurzlebiger Audio-Abspiel-URLs vom
  Login-Token. Ohne eigenen Wert wird ein domänengetrennter Schlüssel aus `JWT_SECRET`
  abgeleitet; eine eigene Rotation ist damit unabhängig möglich.
- **KI-Schlüssel** stehen bewusst **nicht** in Umgebungsvariablen. Jeder Nutzer hinterlegt
  seine eigenen Schlüssel für GWDG SAIA, Google Gemini und DeepSeek in den Einstellungen;
  sie werden AES-256-GCM-verschlüsselt auf dem Server gespeichert und nie zurückgegeben.
- **`VAULT_DIR`** enthält pro Nutzer einen eigenen Namespace mit Rohdaten, Wiki/Reviews,
  Git-Repository und Suchindex. Er liegt im Daten-Volume (Container: `/app/data/vault`)
  und wird nicht von automatischen DB-Migrationsbackups erfasst. Ein Backup des gesamten
  Volumes schließt ihn ein.
- **Admin-Grenze:** Admins können fremde Konten nicht per Passwortreset übernehmen und
  sehen in Übersichten/Statistiken nur ihre eigenen Notizen, Aufnahmen, Meditationen und
  Aufgabenstatistiken. Geteilte Aufgaben und Kalender bleiben wie beschrieben sichtbar.
- **Login-Schutz:** Nach fünf fehlgeschlagenen Anmeldeversuchen für dieselbe E-Mail-Adresse
  (oder 30 für dieselbe IP) ist der Login innerhalb eines 15-Minuten-Fensters gesperrt
  (`429`, `Retry-After`). Erfolgreiche Logins setzen den E-Mail-Zähler zurück.
- **Sitzungswiderruf:** Passwortwechsel und Logout erhöhen die Token-Revision des Kontos;
  zuvor ausgestellte Access- und Refresh-Tokens werden sofort ungültig.
- **Antwort-Cache:** API-Antworten und Audio-Streams tragen `Cache-Control: no-store`;
  öffentliche Avatare behalten ihr eigenes Cache-Control.

### KI-Anbieter, Modellwahl und Warteschlange

In den Einstellungen wählt jeder Nutzer seinen Standardanbieter, hinterlegt eigene
API-Schlüssel und legt je Anbieter ein globales Textmodell sowie optional ein
Tool-Modell fest:

- **Dynamische Modelllisten** – GWDG `GET /v1/models`, Gemini `GET /v1beta/models`
  (paginiert) und DeepSeek `GET /models` werden mit dem eigenen Key abgefragt und 5 min
  gecacht (`refresh=1` erzwingt einen Abruf). Es gibt keine kuratierte Ersatzliste.
- **GWDG Academic Cloud (SAIA)** – angeboten werden die Chat-/Textmodelle aus dem
  Live-Katalog. Extern markierte Modelle, `bridge/…`, Service-IDs, nicht bereite
  Modelle und doppelte IDs bleiben gesperrt; Arcana/`saia-rag` wird nicht verwendet.
  Empfohlen für die Entitätserkennung sind `qwen3.6-35b-a3b` (Default), `glm-5.3-flash`,
  `qwen3.8-27b` und `qwen3.5-397b-a17b`; EuroLLM 22B und DeepSeek V4 Flash sind nur
  ausdrücklich wählbar und mit einer Warnung versehen (die automatische
  Zweck-Zuordnung für Reflexion/Synthese meidet sie weiterhin). Tool-fähig sind bei
  GWDG nur `qwen3.6-35b-a3b` und `qwen3.8-27b`.
- **Google Gemini** und **DeepSeek** – ausdrücklich wählbare externe Anbieter mit
  dynamischer Chat-Modellliste. Prompt-Inhalte verlassen dann das Homelab; die
  Einstellungsseite weist darauf hin. Es gibt keinen automatischen Anbieter-Fallback.
  Tool-Modelle sind wählbar; ob das gewählte Modell Werkzeuge unterstützt, entscheidet
  der Anbieter zur Laufzeit.
- **Globale Modellwahl und Tool-Modell** – `GET/PUT /api/auth/me/ai-models` liefern
  bzw. speichern `{ provider, model?, toolModel? }`; ohne Key liefert der GET-Endpunkt
  `200` mit `hasKey: false`. Das globale Modell gilt für die Entitätserkennung und –
  sofern gesetzt – für Aufgaben-KI, Synthese und Reflexion; das Tool-Modell nur für
  den Task-Agenten. Ohne Auswahl gelten die bisherige Zweck-Zuordnung bzw. die
  Anbieter-Empfehlung. Ein ausdrücklich gewähltes, nicht verfügbares Modell wird nicht
  still durch ein anderes ersetzt.

Alle KI-Aufrufe laufen über eine persistente SQLite-Warteschlange (`ai_jobs`): Prompt und
Ergebnis sind verschlüsselt gespeichert (inkl. des aufgelösten Modells), der Prompt wird
nach Abschluss gelöscht, Ergebnisse werden nach 24 h aufgeräumt. Ein globales Token-Bucket
drosselt auf standardmäßig 1 Anfrage/s; zusätzlich gilt ein lokales Tagesbudget pro Nutzer
und Anbieter (Default 800). 429-Antworten mit `Retry-After`, `x-ratelimit-scope` und
`x-should-retry` werden ausgewertet; 5xx/Netzwerkfehler werden begrenzt wiederholt,
4xx-Fehler nicht. Interaktive Aufträge werden vor Entitätsanalyse-Aufträgen verarbeitet.
Die bestehenden Endpunkte `/api/tasks/ai-describe` und `/api/tasks/ai-mindmap` nutzen
diesen Pfad. Für die Entitätserkennung gibt es **keinen JSON-Modus** der Anbieter: Sie
nutzt einen strengen Prompt plus serverseitige Validierung. Details:
[ADR 0011](docs/adr/0011-ki-entitaetserkennung-und-modellwahl.md).
- **`docker-compose.yml`** ist vollständig kommentiert (Ports, Volume, Healthcheck,
  Neustart-Verhalten) und unterstützt beide Betriebsarten: Image-Pull und lokalen Build.
- **`server/src/config.ts`** validiert die Variablen beim Start (zod): ungültige Werte
  beenden den Prozess mit einer klaren Meldung statt mit obskuren Fehlern zur Laufzeit.

### Privater Vault und Migrationszentrum

- **Ablage:** `VAULT_DIR/users/<userId>/` mit `raw/`, `wiki/`, `reviews/`, `index/` und
  `.manifest.jsonl`; pro Nutzer ein eigenes lokales Git-Repository (kein Remote, kein Push).
- **Zugriff:** nur über die eigene angemeldete Sitzung (Nutzer-ID ausschließlich aus dem
  Token). Kein Admin-Zugriff, keine `scope=all`-Sicht. Es gibt bewusst keinen separaten
  Vault-PIN/Auto-Lock; die Kontosicherheit (starkes Passwort, Login-Schutz,
  Sitzungswiderruf) ist die Zugangsgrenze.
- **Write-once:** Rohdateien werden atomar und exklusiv angelegt und nie überschrieben.
  Identischer Inhalt ist idempotent; abweichender Inhalt liefert `409 VAULT_RAW_CONFLICT`.
  Jede Datei steht mit SHA-256 im Manifest; `POST /api/vault/verify` prüft die Integrität.
- **Git:** `wiki/` und `reviews/` werden mit `isomorphic-git` versioniert; `raw/`, `index/`
  und das Manifest sind per `.gitignore` ausgeschlossen. Commits werden pro Nutzer
  serialisiert; fehlgeschlagene Commits holt der nächste Commit nach.
- **Index:** getrennte SQLite-Datei unter `index/` (`node:sqlite`), FTS5 über alle eigenen
  Markdown-Dateien; optional `sqlite-vec` für lokale Embeddings. Der Index ist jederzeit
  aus den Dateien neu aufbaubar; ohne Embedding-Modell bleibt FTS5 nutzbar. Es gibt keine
  Embedding-Aufrufe an Dritt-Anbieter.
- **Migrationszentrum (Einstellungen):** Statistiken je Domäne (Gesamt, im Vault, noch in
  Alt-DB, Fehler), Modus „Nur auf Klick“ (Default) oder „Automatisch im Hintergrund“,
  Fortschritt/Abbruch, Index-Rebuild und Integritätsprüfung. Migrierte Einträge werden aus
  den alten Ansichten und Statistiken ausgeblendet; erst der zweite Schritt („Altbestand
  endgültig löschen“) entfernt die Alt-Kopien nach erneuter Hash-Prüfung.
- **Audio (Phase 4):** Originale werden beim Upload-Abschluss in `raw/audio/` abgelegt
  (Dedupe innerhalb des Nutzers, GC bei letzter Referenz); das Migrationszentrum überführt
  Alt-Aufnahmen und bestehende Transkripte (`raw/transcripts/`) in den Vault. In den
  Einstellungen wählt jeder Nutzer das Transkriptions-Backend (SAIA Whisper mit eigenem
  GWDG-Key, lokaler OpenAI-kompatibler Sidecar oder ausdrücklich aktiviertes Parakeet) sowie
  Vokabular-Prompt/Diarisierung; Backend und Privacy werden pro Aufnahme gespeichert und
  sind dort umstellbar. Die Server-Queue verarbeitet SAIA/lokale Jobs sequenziell mit
  Retry/Backoff und Tagesbudget; ffmpeg normalisiert auf 16 kHz Mono und entfernt Stille,
  Zeitstempel werden auf das Original zurückgeführt. Rohtranskripte sind unveränderliche
  Vault-Revisionen; Re-Transkription überschreibt keine bearbeiteten Segmente. „Nur lokal“
  kann nicht zu Cloud geöffnet werden. Der Browser nimmt mit MIME-Kaskade
  (WebM/Opus → WebM → MP4) auf, prüft den sicheren Kontext, speichert die vollständige
  Aufnahme zuerst in IndexedDB und lädt sie chunkweise fortsetzbar hoch; ausstehende
  Aufnahmen werden nach Login/Refresh/`online` dem Ursprungskonto zugeordnet
  nachgeholt. In den Notizen lassen sich Audiodateien (`.m4a/.mp3/.wav/.ogg/.webm/.flac`)
  hochladen. Die Aufnahme-Ansicht zeigt Backend und Privacy, erlaubt den Backend-Wechsel
  bzw. „Nur lokal erzwingen“ und stellt das unveränderliche Rohtranskript neben dem
  bearbeitbaren Transkript dar. Offline gilt nur für eine geöffnete Sitzung; Datei-Uploads
  sind nicht fortsetzbar und es gibt noch keine Pending-Verwaltungsansicht. Die bestehenden
  Notiz-/Tagebuch-/Meditationsansichten schreiben noch in die Alt-Tabellen; neue
  Vault-Einträge können über die API angelegt werden. Wiki-Kompilierung und Reflexions-Chat
  sind in Phase 6 hinzugekommen (siehe unten); lokale Embeddings bleiben offen.
- **Schutzgrenze:** keine Verschlüsselung at rest; Host-Root, Docker-Volume und Backups des
  Volumes liegen außerhalb des App-Schutzmodells. Der Index ist eine sensible Kopie.

### Task-Agent (Phase 5)

- **Datenraum:** Der Agent unter `/agent` (Navigation „Task-Agent“) liest und ändert nur
  Aufgaben, die der Nutzer erstellt hat oder denen er zugewiesen ist. Kein Zugriff auf
  Vault, Notizen, Tagebuch, Meditation oder Audios; Admins haben keine Sonderrechte.
- **Lesewerkzeuge:** Aufgabenliste, Tages-Slots/Arbeitslast in Pomodoros (nur eigene/
  zugewiesene Aufgaben, explizite Zeitzone, überfällig/ungeplant separat, max. 31 Tage)
  und Serienvorschau. Die Kapazität stammt aus der Kapazitätsplanung; Habits zählen
  nicht als Tageslast.
- **Nur Vorschläge:** Anlegen, Ändern sicherer Felder, Planen und Abschließen (ohne
  Löschen, `force`/`cascade`, Privacy-/Assignee-/Eltern-/Serien-/Habit-Änderungen)
  werden als persistente Vorschläge mit serverseitigem Vorher/Nachher-Diff, Fingerprint
  und Ablauf (Default 30 Minuten) gespeichert. Der Chat selbst kann nichts schreiben.
- **Bestätigung:** In der Vorschlagskarte lassen sich einzelne Aktionen auswählen und
  bestätigen oder ablehnen. Erst die Bestätigung durch den angemeldeten Nutzer wendet
  die Auswahl in einer Transaktion an; zwischenzeitliche Änderungen führen zu einem
  Konflikt (Rollback), Wiederholungen sind idempotent. Die Bestätigung ist kein
  Modellwerkzeug und nicht über MCP auslösbar.
- **KI-Anbieter:** Es gilt der in den Einstellungen gewählte Anbieter (GWDG, Gemini
  oder DeepSeek). Bei Gemini/DeepSeek warnt die Seite, dass Aufgabeninhalte an den
  externen Anbieter übertragen werden. Der Chatverlauf wird nur im Browser gehalten;
  Vorschläge bleiben gespeichert. Ein Grenzfall bleibt: Das Modell könnte einen
  Vorschlag ankündigen, ohne ihn anzulegen – angewendet wird ausschließlich, was als
  echter Vorschlag in der Datenbank liegt und bestätigt wurde. Details:
  [Phase-5-Bericht](docs/plans/phase-5-task-agent.md), [ADR 0008](docs/adr/0008-task-agent-vorschlaege.md).

### Wiki und Reflexions-Chat (Phase 6)

- **Wiki-Compiler:** `/wiki` (Navigation „Wiki“) kompiliert den eigenen Vault
  deterministisch und ruft selbst keine KI auf: Themen aus `tags`/`#hashtags`, Personen
  aus `people` und `[[Name]]`, Ereignisse nach Monat (plus `undatiert`), Zeitachse nach
  Jahr, Muster bei Wiederkehr (≥ 3 Quellen und ≥ 2 Monate oder ≥ 5 Quellen), dazu
  `purpose.md`, `index.md` und ein Änderungsprotokoll. Seit Phase 8 kommen optional Orte
  und Organisationen (Frontmatter `places`/`organizations`, manuelle Entitäten sowie
  gespeicherte, gekennzeichnete KI-Erwähnungen) hinzu. Gleiche Quellen + gleiche
  Registry ergeben byte-identische Seiten; ein Lauf ohne Änderungen ändert nichts.
  `raw/` wird nur gelesen; Reflexionen und Audio zählen nicht als Wiki-Quellen.
- **Prüfkarten statt Überschreiben:** Manuell geänderte oder nicht mehr benötigte
  generierte Seiten werden nicht still überschrieben bzw. gelöscht. Sie erscheinen in
  `reviews/pending-cards.md` als Konflikt; unsichere Zusammenführungen verschiedener
  Schreibweisen desselben Slugs (z. B. „Team Arbeit“/„team-arbeit“) als Merge-Karte.
  Auflösen: eigene Änderung in eine Raw-Quelle überführen oder die geänderte Wiki-Seite
  entfernen und neu kompilieren. `pending-cards.md` selbst wird immer neu erzeugt.
- **Reflexion:** `/reflection` (Navigation „Reflexion“) ist ein getrennter Datenraum ohne
  Werkzeuge und ohne Aufgaben-/Kalender-/Fremdzugriff. Passende Quellen kommen aus dem
  lokalen FTS5-Index des eigenen Vaults (bis zu 5 Suchtreffer, mit jüngsten Raw-Einträgen
  auf bis zu 6 aufgefüllt; ohne Treffer die 4 jüngsten) und werden nummeriert als reine
  Daten in den Prompt gegeben. Frühere Reflexionen sind nie Quelle (kein Feedback-Loop).
  Das Modell darf nur `[n]` der gelieferten Quellen zitieren; ungültige Nummern entfernt
  der Server, die Quellen werden mit `zitiert`-Markierung gespeichert.
- **Reflexionsstile & Analyse→Chat (Phase 11):** Acht eingebaute Gesprächsstile
  (`Frei / Ausgewogen` als Default, `Gedanken prüfen`/CBT, `Verstehen und begleiten`/
  personzentriert, `Werte und Handeln`/ACT, `Ambivalenz klären`/MI, `Lösungen und
  Ausnahmen`/lösungsfokussiert, `Ermutigung und Zugehörigkeit`/Adler-inspiriert,
  `Tiefenpsychologisch inspiriert`/Freud-orientiert experimentell) sind in den
  Einstellungen einsehbar, pro User überschreibbar/zurücksetzbar, duplizierbar; eigene
  Stile sind anlegbar/bearbeitbar/löschbar. Der Stil wird pro Gespräch fixiert; der
  Standardstil gilt für neue Gespräche. Jedes neue Gespräch beginnt mit einer
  ausführlichen, strukturierten Analyse (bis 16 FTS-Quellen, ca. 800–1500 Wörter, eigener
  Vault-Eintrag `phase: analysis`); danach folgt der Chat, der die Analyse als Kontext
  nutzt. Jede Eingabe ist per Text oder lokalem Diktat (Browser-Parakeet, kein
  Audio-Archiv) möglich. GWDG ist Default, sofern ein GWDG-Key vorliegt; Gemini/DeepSeek
  nur nach ausdrücklicher Bestätigung, kein Auto-Fallback. Der Stil-Prompt ist frei
  editierbar; es gibt **keinen unveränderlichen Safety-Block, keinen Therapie-Disclaimer
  und keine Krisenhilfe** (bewusste Betreiberentscheidung; Details und Risiken in
  [ADR 0012](docs/adr/0012-reflexion-presets-analyse-activity.md)).
- **Speicherung:** Jede Analyse und jede Chat-Antwort wird als unveränderliche Rohdatei
  `raw/reflections/YYYY/…` mit Frage, Antwort/Analyse, Quellen, Provider, Modell,
  `session_id`, `phase` und Preset-Provenienz (`preset_id`, `preset_name`, `preset_kind`,
  `preset_version`, `preset_prompt_sha256`; Chat ggf. `analysis_id`) abgelegt (write-once;
  mehrere Züge einer Session sind getrennte Dateien). Scheitert nur das Speichern, wird
  die Antwort mit `saveError` ausgeliefert. Die Historie bleibt im Browser; gespeicherte
  Analysen/Chats sind in der Seite und über die Entry-APIs lesbar.
- **KI und Grenzen:** Ohne explizite Wahl gilt **GWDG**, sofern ein GWDG-Key hinterlegt
  ist; Gemini/DeepSeek sind nur nach ausdrücklicher Bestätigung samt Warnhinweis wählbar.
  Ohne globale Modellwahl gelten bei GWDG die Reflexionsmodelle
  (`glm-5.3-flash`, `qwen3.5-397b-a17b`); EuroLLM und DeepSeek V4 Flash meidet die
  automatische Zuordnung und sind seit Phase 8 nur ausdrücklich (mit Warnung) wählbar.
  Keine automatische Provider-Fallback-Logik. Kein Streaming, keine Embedding-/Vektorsuche,
  keine automatische Hintergrund-Kompilierung, kein MCP. Die Wiki-UI ist seit Phase 11
  content-first mit Info-Seitenleiste/`(i)` und gemounteten Tabs; der frühere globale
  Ladeoverlay wurde durch `BusyArea`/Cross-Device-Activity ersetzt. Details:
  [Phase-6-Bericht](docs/plans/phase-6-wiki-und-reflexion.md),
  [ADR 0009](docs/adr/0009-wiki-und-reflexion.md),
  [ADR 0012](docs/adr/0012-reflexion-presets-analyse-activity.md).

### KI-Entitätserkennung und Modellwahl (Phase 8)

- **Opt-in und Datenraum:** Die Entitätserkennung ist standardmäßig aus und wird in den
  Einstellungen eingeschaltet. Sie arbeitet ausschließlich auf dem eigenen Vault
  (Raw-Markdown ohne Reflexionen/Audio) und nutzt den gewählten Analyse-Anbieter
  (Default GWDG; Gemini/DeepSeek nur nach ausdrücklicher Freischaltung mit Warnung).
  Der frühere `local_only`-Privacy-Modus wurde entfernt; nicht migrierte Alt-Daten
  werden erst nach der Migration einbezogen. Die Registry liegt unter
  `wiki/.entity-registry.json` im Vault (Git-versioniert, Klartext innerhalb der
  Vault-Schutzgrenze); nur die Einstellungen stehen in der Haupt-DB.
- **Erkennung und Entscheidung:** Personen, Themen, Orte und Organisationen; die
  Konfidenz ist Modell-Selbsteinschätzung (nicht kalibriert). Standard-Schwellen 80/40:
  ab 80 automatisch anlegen/verknüpfen, 40–<80 Rückfrage (Merge/Typ/vage), darunter
  verworfen. Zwei unterschiedliche explizite Marker werden nie automatisch
  zusammengeführt; explizite Marker bleiben typfest und autoritativ. „Ja“ führt
  zusammen, „Nein, getrennt“ merkt die Trennung dauerhaft, „Später“ lässt offen.
  Manuelles Anlegen, Umbenennen, Typwechsel, Trennen, Ignorieren (umkehrbar) und
  Entfernen sind möglich; KI-Entitäten werden bei einer Neu-Analyse nicht still
  gelöscht. Offene KI-Fragen stehen im Wiki-Untermenü **Entitäten**, nicht in den
  Prüfkarten. Jede offene Frage hat ein Freitextfeld **„Was ist das? – Hinweis für die KI“**
  (max. 1000 Zeichen): Der Hinweis wird gespeichert, bei künftigen Analysen als Kontext
  mitgegeben und löst eine gezielte erneute Prüfung der betroffenen Quellen aus; ein
  laufender Lauf wird ergänzt, Pausen werden respektiert.
- **Hintergrund, Budget, Pausen:** Der Scheduler prüft alle 10 s und verarbeitet je
  Nutzer sequenziell eine Quelle pro Queue-Job (`purpose: entity_extraction`). Es gelten
  Token-Bucket und Tagesbudget; bei Budget/Rate-Limit, fehlendem Key, nicht verfügbarem
  Modell oder gesperrtem Anbieter pausiert der Lauf sichtbar und setzt automatisch
  wieder an, sobald die Bedingung erfüllt ist. Abbrechen wirkt nach der aktuellen
  Quelle; „Weiter“, „Fehlgeschlagene erneut“ und „Alles neu analysieren“ sind explizit.
  Ein Modellwechsel löst keine automatische Neu-Analyse aus; „Alles neu analysieren“
  erhält Entitäten, Aliase, Ignorierungen, Merges und Trennungen.
- **Wiki und Modellwahl:** Vier Typen mit `wiki/{themes,people,places,organizations}/`
  und Mustern `thema-`/`person-`/`ort-`/`organisation-`; optional explizite
  Frontmatter-Felder `places`/`organizations`. Der Compiler bleibt deterministisch und
  ruft keine KI auf; er liest nur gespeicherte, gekennzeichnete Registry-Daten, wenn
  das Opt-in aktiv ist. KI-Erwähnungen tragen „KI-erkannt“, Prozentwert, Anbieter,
  Modell und Quelllink; explizite Marker bleiben unmarkiert. Die Modellwahl in den
  KI-Einstellungen (globales Textmodell + Tool-Modell je Anbieter) ist im Abschnitt
  „KI-Anbieter, Modellwahl und Warteschlange“ beschrieben.
- **Oberfläche:** Modellwahl (globales Textmodell + Tool-Modell je Anbieter) und
  Abschnitt **KI-Erkennung** in den Einstellungen; im Wiki-Untermenü **Entitäten**
  Filterchips, offene Fragen, Merge/Umbenennen/Typ/Trennen/Ignorieren/Entfernen,
  manuelles Anlegen und Ignorierliste. KI-Fragen erscheinen nicht in den Prüfkarten.
- **Grenzen:** kein Chunking (Quellen werden bei 60.000 Zeichen abgeschnitten), keine
  kalibrierten Konfidenzen, kein synthetischer Extraktions-Benchmark, kein JSON-Modus
  der Anbieter. Ein funktionaler Live-Smoke gegen GWDG mit rein synthetischen Daten
  war erfolgreich (Katalog mit 14 Modellen, Extraktion „Cornelia Meyer“/„Conny“, 90 %
  → Auto-Link, Alias, Wiki-Seite mit KI-Kennzeichnung); der Merge-Fragen-Pfad ist nur
  mit gemockten Provider-Antworten (74 %) getestet. GWDG-Tool-Fähigkeit nur für
  Qwen3.6-35B-A3B und Qwen3.8-27B verifiziert, externe Tool-Modelle sind
  laufzeitabhängig. Details:
  [Phase-8-Bericht](docs/plans/phase-8-ki-entitaetserkennung.md),
  [ADR 0011](docs/adr/0011-ki-entitaetserkennung-und-modellwahl.md).

### Mitschnitte, Wissensdestillate, KI-Wiki und Entitäten-Graph (Phase 9)

- **Mitschnitte sind Notizen:** Kein eigener Bereich. Audio-Notizen können beim Erstellen
  (Haken) oder nachträglich als Mitschnitt markiert werden; Filter „Mitschnitte“ und Badge
  in der Notizliste. Optionale Felder **Anlass** und **Teilnehmende**; die KI darf beides
  aus dem Transkript vorschlagen und leere Felder füllen, manuelle Eingaben bleiben.
  Upload eigener Audiodateien und Live-Aufnahme bis 4 Stunden / 512 MiB; automatische
  Sprechertrennung ist best effort und pro Segment manuell korrigierbar.
- **Kein Zwang, kein Auto-Löschen:** Kein Einwilligungs-Hinweis und keine automatische
  Löschung. Manuelles Löschen einer Notiz entfernt Audio, Rohtranskripte, kanonische
  Transkriptfassungen, Destillat, Dossier, zitierende KI-Wiki-Seiten/Korrekturen,
  wartende Jobs und Entitätserwähnungen; Wiki/Graph werden neu berechnet.
- **Kanonisches Transkript:** Pro Audio-Notiz existiert genau eine kanonische, versionierte
  Fassung aus den aktuellen (bearbeiteten) Segmenten; Rohtranskripte bleiben Audit.
  Transkription und Segmentbearbeitung erzeugen eine neue Fassung; Destillate werden
  dadurch veraltet. Lange Remote-Transkriptionen werden ab 45 Minuten in 20-Minuten-Blöcke
  geteilt und zeitlich korrekt zurückgemappt.
- **KI-Auswertung:** Standardmäßig startet „KI auswerten“ die Auswertung nur auf Klick;
  in den Einstellungen kann „Neue Mitschnitte automatisch auswerten & KI-Seiten aktualisieren“
  aktiviert werden (vorhandene KI-Wissensseiten betroffener Entitäten werden danach automatisch
  neu erzeugt; neue Seiten bleiben explizit).
  Es gibt keinen lokalen Text-LLM; der frühere Schalter „Lokal-only Quellen einbeziehen“
  und der `local_only`-Privacy-Modus wurden vollständig entfernt.
  Destillat, Dossier und Wiki nutzen den vorhandenen Cloud-Anbieter und das gewählte
  Modell; kein stiller Fallback.
- **Destillat und Dossier:** Jede auswertbare Quelle (Mitschnitte/Transkripte, Notizen,
  Tagebuch, Meditation, Dokumente) wird in Wissensbausteine destilliert: Kurzfassung,
  Fakten, Entscheidungen, offene Fragen, To-dos (Verantwortliche/Fristen) – jeweils mit
  wörtlichem Beleg und Anker (Segment/Zeit). Das Destillat ist in der Mitschnitt-Ansicht
  sichtbar und bearbeitbar. Das Dossier zeigt Kurzfassung, Entscheidungen, offene Punkte
  und To-do-Vorschläge; eine Aufgabe wird erst nach ausdrücklicher Bestätigung angelegt.
- **KI-Wiki:** Nur Entitätsseiten (Person, Organisation, Ort, Thema) erhalten eine
  versionierte KI-Schicht über dem unveränderten deterministischen Compiler:
  Kurzfassung, ausführlicher Fließtext (alle belegten Infos, Batch-für-Batch),
  freier Steckbrief (kein festes Schema, keine Web-Anreicherung), Widersprüche und
  Quellenabdeckung. Jeder Block trägt Inline-Belege; Quellen öffnen einen Dialog mit
  Hervorhebung (bei Transkripten mit Zeit/Sprecher und Sprung zur Notiz). Der
  deterministische Inhalt bleibt als Quellen-/Erwähnungsanhang erhalten.
- **Korrekturen:** Text im KI-Wiki mit der Maus innerhalb eines Blocks markieren →
  Feedback → KI-Vorschlag mit Alt/Neu und Erklärung → Übernehmen/Ablehnen. Übernommene
  Korrekturen sind dauerhafte Nutzerkorrekturen mit Audit-Historie, werden beim Lesen und
  bei Neugenerierungen angewendet und in den Prompt gegeben; Raw-Quellen bleiben
  unverändert. „Fakt ergänzen“ funktioniert gleichwertig mit optionalem Nutzerbeleg.
- **Graph:** Dritter Wiki-Tab „Graph“. Knoten sind Entitäten (Person, Organisation, Ort,
  Thema); Kanten sind ungerichtet und ungelabelt („verbunden“) und entstehen aus
  gemeinsamem Vorkommen in derselben destillierten Aussage – keine KI-Beziehungstypen.
  Filter nach Typ/Quelle/Zeit, Fokus 1–2 Schritte, Gesamtansicht; Klick auf Knoten öffnet
  die Wiki-Seite, Klick auf Kante zeigt die Belege.
- **Ablage/Sicherheit:** Destillate, KI-Seiten und Korrekturen liegen als verstecktes,
  Git-versioniertes Vault-JSON unter `wiki/.knowledge/` (nicht in Wiki-Liste/Index/Reflexion);
  alle Routen unter `/api/knowledge` sind strikt owner-only. Details:
  [Phase-9-Bericht](docs/plans/phase-9-mitschnitte-und-wissen.md),
  [Beispiel-Screenshots](docs/plans/phase-9-beispiele/README.md).

### Nächtliche Transkription auf dem Server

Standardmäßig **aus** – `TRANSCRIBE_SERVER=true` schaltet sie ein. Ist sie an, transkribiert der
Server selbst, jeden Tag um `TRANSCRIBE_AT` (in `Europe/Berlin`):

- alles, was noch offen ist,
- alles, was seit zehn Minuten keinen Fortschritt mehr meldet (ein abgestürzter Tab),
- und alles, was fehlgeschlagen ist.

Dafür lädt er beim ersten Lauf einmalig das Parakeet-Modell (ca. 670 MB, dieselben Dateien wie der
Browser) nach `MODEL_DIR` und hält es nur während des Laufs im Speicher (1,5–2 GB). Ein Lauf endet
nach `TRANSCRIBE_BUDGET_MINUTES` oder spätestens um 08:00; eine einzelne Aufnahme darf
`TRANSCRIBE_JOB_MINUTES` Rechenzeit kosten. War der Container um 3 Uhr aus, wird der Lauf beim
nächsten Start zwischen 3:00 und 6:00 nachgeholt.

Übernimmt der Server einen Job, den ein Gerät gerade rechnet, bekommt das Gerät beim nächsten
Schreibversuch `409 JOB_REVOKED` und verwirft sein Ergebnis – geschrieben wird nie doppelt.

Im Admin-Bereich der Einstellungen stehen Status, Warteschlange, Modellgröße, die letzten Läufe und
die fehlgeschlagenen Aufträge; von dort lässt sich ein Lauf auch sofort starten.

Grenzen: nur Opus (WebM/Ogg) – Safari-Aufnahmen (AAC/M4A) bleiben bei der Transkription im Browser.

## API-Übersicht

Alle Endpunkte außer `/api/auth/register`, `/api/auth/login`, `/api/auth/refresh` und
`/api/health` benötigen `Authorization: Bearer <access-token>`.
Fehlerantworten sind einheitlich: `{ "error": { "code", "message" } }`.

| Methode | Route | Beschreibung | Zugriff |
|---|---|---|---|
| POST | `/api/auth/register` | Registrierung | öffentlich |
| POST | `/api/auth/login` | Login → Access-Token + Refresh-Cookie | öffentlich |
| POST | `/api/auth/refresh` | Access-Token erneuern (Cookie) | öffentlich |
| POST | `/api/auth/logout` | Refresh-Cookie löschen | angemeldet |
| GET | `/api/auth/me` | Aktueller Nutzer | angemeldet |
| PUT | `/api/auth/me` | Eigenes Profil bearbeiten (Name, E-Mail) | angemeldet |
| PUT | `/api/auth/me/password` | Eigenes Passwort ändern | angemeldet |
| GET | `/api/auth/me/capacity` | Eigene Kapazität abrufen | angemeldet |
| PUT | `/api/auth/me/capacity` | Eigene Kapazität setzen | angemeldet |
| PUT | `/api/auth/me/habit-confirm` | Habit-Bestätigung ein/aus | angemeldet |
| POST | `/api/auth/me/profile-picture` | Profilbild hochladen | angemeldet |
| DELETE | `/api/auth/me/profile-picture` | Profilbild löschen | angemeldet |
| GET | `/api/auth/me/ai-models?provider=&refresh=1` | Dynamische Modellliste, Empfehlungen und aktuelle Auswahl je Anbieter | angemeldet |
| PUT | `/api/auth/me/ai-models` | Globale Modellwahl/Tool-Modell speichern (`provider`, `model?`, `toolModel?`) | angemeldet |
| GET | `/api/health` | Lebend-Check (Status, Version, Schema-Version) | öffentlich |
| GET | `/api/avatars/:filename` | Profilbild ausliefern | öffentlich |
| GET | `/api/tasks` | Aufgabenliste (Filter, Pagination, Suche) | angemeldet |
| GET | `/api/tasks/overdue` | Überfällige Aufgaben | angemeldet |
| POST | `/api/tasks` | Aufgabe erstellen | angemeldet |
| GET | `/api/tasks/:id` | Einzelne Aufgabe | sichtbar |
| PUT | `/api/tasks/:id` | Aufgabe bearbeiten | sichtbar |
| DELETE | `/api/tasks/:id` | Aufgabe löschen (blockiert bei offenen Subtasks) | sichtbar |
| POST | `/api/tasks/:id/complete` | Abschließen (Body: `nextDueAt?`, `comment?`, `force?`, `cascade?`, `occurrenceDate?`, `recurringCompletions?`) | sichtbar |
| POST | `/api/tasks/:id/reopen` | Wieder öffnen | sichtbar |
| GET | `/api/tasks/:id/events` | Verlauf (Erledigt/Wieder geöffnet/Kommentare) | sichtbar |
| POST | `/api/tasks/:id/comment` | Kommentar hinzufügen | sichtbar |
| GET | `/api/tasks/:id/subtasks` | Kinder-Aufgaben (Subtasks) | sichtbar |
| GET | `/api/tasks/:id/siblings` | Geschwister-Aufgaben | sichtbar |
| GET | `/api/tasks/:id/links` | Verknüpfte Aufgaben | sichtbar |
| POST | `/api/tasks/:id/links` | Aufgaben-Verknüpfung erstellen | sichtbar |
| DELETE | `/api/tasks/:id/links/:linkedTaskId` | Verknüpfung lösen | sichtbar |
| GET | `/api/tasks/:id/occurrences` | Alle Vorkommnisse einer Aufgabe | sichtbar |
| GET | `/api/tasks/:id/upcoming-occurrences` | Nächste Vorkommnisse (mit `?count=N&showPast=true`) | sichtbar |
| POST | `/api/tasks/:id/occurrences` | Vorkommnis anlegen (`occurrenceDate`, `plannedDate?`) | sichtbar |
| DELETE | `/api/tasks/:id/occurrences/:occurrenceId` | Vorkommnis löschen | sichtbar |
| POST | `/api/agent/chat` | Task-Agent-Dialog mit Werkzeug-Loop (nur eigene/zugewiesene Aufgaben) | angemeldet |
| GET | `/api/agent/proposals?limit=` | Eigene Änderungsvorschläge (offene zuerst, max. 20/50) | angemeldet |
| GET | `/api/agent/proposals/:id` | Eigener Vorschlag mit Diff, Digest und Ergebnis | angemeldet (eigener) |
| POST | `/api/agent/proposals/:id/confirm` | Vorschlag ganz/teilweise bestätigen (`digest`, `actionIndexes?`, `idempotencyKey?`) | angemeldet (eigener) |
| POST | `/api/agent/proposals/:id/reject` | Vorschlag ablehnen | angemeldet (eigener) |
| GET | `/api/calendar?from=&to=` | Kalendereinträge inkl. Wiederholungsterminen | angemeldet |
| GET | `/api/categories` | Kategorien | angemeldet |
| POST | `/api/categories` | Kategorie anlegen (Body: `{ name, color? }`) | angemeldet |
| PUT | `/api/categories/:id` | Kategorie bearbeiten | angemeldet |
| DELETE | `/api/categories/:id` | Kategorie löschen | angemeldet |
| GET | `/api/users` | Alle Nutzer | Admin |
| GET | `/api/users/picker` | Nutzerliste für Zuweisung | angemeldet |
| GET | `/api/users/:id` | Einzelner Nutzer | Admin |
| PUT | `/api/users/:id` | Nutzer bearbeiten (Rolle, Kapazität, Stammdaten; **kein Passwort**) | Admin |
| DELETE | `/api/users/:id` | Nutzer löschen | Admin |
| GET | `/api/planning?from=&to=&userId?` | Planungsdaten (Wochenansicht) | angemeldet |
| PUT | `/api/planning/draft` | Planungs-Entwurf speichern | angemeldet |
| DELETE | `/api/planning/draft` | Entwurf verwerfen | angemeldet |
| POST | `/api/planning/confirm` | Planung bestätigen | angemeldet |
| GET | `/api/daily?date=YYYY-MM-DD` | Tagesansicht (Aufgaben, Habits, Termine) | angemeldet |
| GET | `/api/migration/status` | Migrationsstatus (Maintenance-Modus) | Admin |
| POST | `/api/migration/run` | Migration ausführen (mit Backup) | Admin |
| GET | `/api/vault/status` | Eigener Vault-Status (Einträge, Bytes, Index, Git) | angemeldet (eigener Vault) |
| GET | `/api/vault/entries?kind=&limit=&offset=` | Eigene Vault-Einträge (Metadaten) | angemeldet (eigener Vault) |
| POST | `/api/vault/entries` | Neuen Write-once-Eintrag anlegen (`note`/`journal_entry`/`meditation`) | angemeldet (eigener Vault) |
| GET | `/api/vault/entries/:kind/:id` | Eigener Vault-Eintrag inkl. Frontmatter/Body | angemeldet (eigener Vault) |
| GET | `/api/vault/search?q=&limit=` | FTS5-Suche im eigenen Vault-Index | angemeldet (eigener Vault) |
| POST | `/api/vault/index/rebuild` | Suchindex aus Dateien neu aufbauen | angemeldet (eigener Vault) |
| POST | `/api/vault/verify` | SHA-256-Manifest/Dateien prüfen | angemeldet (eigener Vault) |
| GET | `/api/vault/git/log?limit=` | Eigene Git-Historie (Wiki/Reviews) | angemeldet (eigener Vault) |
| GET | `/api/vault/migration/status` | Migrationsstatistik, Modus, letzter Lauf | angemeldet (eigener Vault) |
| PUT | `/api/vault/migration/settings` | Migrationsmodus (`manual`/`auto`) | angemeldet (eigener Vault) |
| POST | `/api/vault/migration/run` | Migration starten (202) | angemeldet (eigener Vault) |
| POST | `/api/vault/migration/abort` | Laufende Migration abbrechen | angemeldet (eigener Vault) |
| POST | `/api/vault/migration/cleanup` | Migrierte Alt-Kopien endgültig löschen | angemeldet (eigener Vault) |
| GET | `/api/vault/wiki/status` | Wiki-Status (Quellen, Zähler, veraltet, Prüfkarten) | angemeldet (eigener Vault) |
| POST | `/api/vault/wiki/compile` | Wiki deterministisch kompilieren | angemeldet (eigener Vault) |
| GET | `/api/vault/wiki/pages` | Generierte Wiki-/Review-Seiten | angemeldet (eigener Vault) |
| GET | `/api/vault/wiki/page?path=` | Einzelne Wiki-/Review-Seite inkl. Frontmatter/Body | angemeldet (eigener Vault) |
| GET | `/api/activity` | User-weiter Cross-Device-Ladezustand (In-Memory + abgeleitete Jobs) | angemeldet |
| GET | `/api/vault/reflections/presets` | Gesprächsstile (8 Built-ins, Overrides, eigene, Standard) | angemeldet (eigener Vault) |
| PUT | `/api/vault/reflections/presets/default` | Standard-Gesprächsstil wählen | angemeldet (eigener Vault) |
| POST/PUT/DELETE | `/api/vault/reflections/presets[/:id]` | Eigene Stile anlegen/bearbeiten/löschen, Built-ins überschreiben | angemeldet (eigener Vault) |
| POST | `/api/vault/reflections/presets/:id/reset` | Überschriebenen Built-in-Stil zurücksetzen | angemeldet (eigener Vault) |
| GET | `/api/vault/reflections/presets/:id/prompt` | Effektiven Prompt ansehen (ohne Safety-Block) | angemeldet (eigener Vault) |
| POST | `/api/vault/reflections/analysis` | Ausführliche Analyse als erster Schritt (16 Quellen, Provenienz) | angemeldet (eigener Vault) |
| POST | `/api/vault/reflections/chat` | Reflexions-Chat (Quellen aus eigenem Vault, Zitate, `presetId`, `analysisId`) | angemeldet (eigener Vault) |
| GET | `/api/vault/entities` | Entitäts-Snapshot (Einstellungen, Analyse, Entitäten, Fragen, Ignorierliste) | angemeldet (eigener Vault) |
| PUT | `/api/vault/entities/settings` | KI-Entitätserkennung konfigurieren (Opt-in, Anbieter, Schwellen, externe Freigabe) | angemeldet (eigener Vault) |
| POST | `/api/vault/entities/analysis/continue` | Analyse nach Pause/Abbruch fortsetzen | angemeldet (eigener Vault) |
| POST | `/api/vault/entities/analysis/cancel` | Analyse nach der aktuellen Quelle abbrechen | angemeldet (eigener Vault) |
| POST | `/api/vault/entities/analysis/retry-failed` | Fehlgeschlagene Quellen erneut analysieren | angemeldet (eigener Vault) |
| POST | `/api/vault/entities/analysis/reanalyze` | „Alles neu analysieren“ mit aktuellem Modell (Nutzerentscheidungen bleiben) | angemeldet (eigener Vault) |
| POST | `/api/vault/entities/manual` | Manuelle Entität anlegen (`name`, `type`, `aliases?`) | angemeldet (eigener Vault) |
| POST | `/api/vault/entities/questions/:id/answer` | Frage beantworten (`merge`/`separate`/`type`/`accept`/`ignore`/`later`; bei `merge` optional `targetEntityId`) | angemeldet (eigener Vault) |
| POST | `/api/vault/entities/:id/rename` | Entität umbenennen | angemeldet (eigener Vault) |
| POST | `/api/vault/entities/:id/type` | Typ ändern (nicht bei expliziten Entitäten) | angemeldet (eigener Vault) |
| POST | `/api/vault/entities/:id/merge` | Entitäten zusammenführen (`sourceIds`, optional `name`) | angemeldet (eigener Vault) |
| POST | `/api/vault/entities/:id/split` | Alias oder Quelle abtrennen (`label` oder `rawPath`) | angemeldet (eigener Vault) |
| POST | `/api/vault/entities/:id/ignore` | Entität ignorieren (umkehrbar) | angemeldet (eigener Vault) |
| DELETE | `/api/vault/entities/:id` | Nicht-explizite Entität entfernen | angemeldet (eigener Vault) |
| DELETE | `/api/vault/entities/ignored/:id` | Ignorierung aufheben | angemeldet (eigener Vault) |

## Projektstruktur

```
TaskMaster/
├── .env.example           # Kommentierte Vorlage der Umgebungsvariablen
├── .github/workflows/     # CI (Build+Test+Multi-Arch+Container-Smoke) und Docker-Publish (GHCR)
├── Dockerfile             # Multi-Stage: Web-Build → Server-Build → Runtime
├── docker-compose.yml     # Kommentiertes Compose für Homelab/CasaOS
├── docs/operations/       # Betriebs-Runbook: Backup, Restore, Löschgrenzen
├── scripts/docker-smoke.mjs # Container-Smoke (Health, SPA, Auth, Vault, Wiki, Reflexion)
├── CONTRIBUTING.md
├── LICENSE                # GPL-3.0
├── server/                # Fastify + TypeScript Backend
│   ├── src/
│   │   ├── config.ts      # Env-Konfiguration (zod, kommentiert)
│   │   ├── db/            # Schema, Migrationen (33 Stück, SCHEMA_VERSION=30), Client, Seed
│   │   ├── modules/       # Auth, Tasks, Task-Agent, KI/Modellwahl, Entitätserkennung, Vault, Wiki, Reflexion, Notizen, Tagebuch, Meditation, Audio, Statistik, Migration …
│   │   └── middleware/    # JWT-Guards (auth.hooks.ts), Sichtbarkeitsfilter, Error-Handler
│   └── test/              # Vitest (409 Tests in 36 Dateien, In-Memory-DB)
└── web/                   # React 19 + Vite + MUI PWA
    └── src/
        ├── api/           # Axios-Clients (401-Refresh-Interceptor)
        ├── components/    # Layout, Auth, Tasks (inkl. TaskTree, TaskGraph, TaskForm, Modals), Agent-Vorschlagskarten, Wiki-/Reflexions-/Entitäten-Ansichten, Modellwahl, Vault-Migrationszentrum
        ├── context/       # Auth, Theme, Notify
        ├── hooks/         # u. a. useOverdueCount (Polling 60 s)
        └── pages/         # Dashboard, Kalender, Matrix, Tagesansicht, Planung, Kategorien, Task-Agent, Wiki (mit Entitäten-Untermenü), Reflexion, Admin, Profil, Migration
```

## Mitmachen

Beiträge sind willkommen! Ein kurzer Leitfaden (Fork, Branches, Qualitätschecks,
Conventional Commits) steht in [CONTRIBUTING.md](CONTRIBUTING.md). Für Bugs und
Feature-Wünsche nutze bitte die GitHub Issues.

## Hinweis zur KI-Unterstützung

Dieses Projekt wurde mit Unterstützung durch **opencode** und das Sprachmodell
**DeepSeek v4** (Variante **Flash** und **Pro**) entwickelt.

## Lizenz

[GPL-3.0](LICENSE) © 2026 Moritz (gregorsp).
