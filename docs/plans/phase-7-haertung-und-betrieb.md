# Phase 7 – Härtung, Cutover und Betrieb: Umsetzungsstand

**Datum:** 2026-12-27

**Branch:** `feat/private-ai-vault`

**Grundlage:** [Phase-0-Bericht](phase-0-audit-und-entscheidungen.md) (§6 Phase 7),
[ADR 0004](../adr/0004-sicherheitsgrenze-und-admin-ausschluss.md),
[ADR 0010](../adr/0010-betrieb-loeschen-und-verifikation.md)

Phase 7 ist umgesetzt: vollständige, transaktionale Kontolöschung, dokumentiertes
Backup-/Restore-/Purge-Konzept mit verifiziertem Restore-Smoke, Compose-/Env-Abgleich,
Multi-Arch-Build + Container-Smoke in CI, Performance-/Speichercheck und
Dokumentationsbereinigung. MCP bleibt bewusst außerhalb von v1 (Scoped-Token-Konzept
offen). **Keine Schemaänderung** – weiterhin `SCHEMA_VERSION = 26`, 29 Migrationen,
32 Tabellen.

## 1. Härtung der Kontolöschung (größter Fund)

**Befund:** `PRAGMA foreign_keys = ON`, aber die meisten nutzerbezogenen FKs sind
`NO ACTION`; `deleteUser` löschte nur `task_assignees` und `users`. Konten mit
Aufgaben/Notizen/Journal/Aufnahmen hätten die Löschung mit FK-Fehler abgebrochen
(Route: 400 `DELETE_FAILED`) bzw. Daten verwaist.

**Umsetzung (`server/src/modules/users/users.service.ts`):**

- Innerhalb einer synchronen `db.transaction` werden vor der `users`-Zeile alle
  nutzerbezogenen Zeilen in Kind→Eltern-Reihenfolge entfernt:
  - **Aufgaben:** eigene Aufgaben + Assignees/Kategorien/Kontexte/Events/
    Occurrences/Links. Fremde Aufgaben bleiben: Assignees/Events des Kontos weg,
    `completedById` → NULL; fremde Unteraufgaben eines gelöschten Projekts erhalten
    `parentId = NULL`; Kategorien/Kontexte des Kontos werden auch aus fremden
    Aufgaben entfernt.
  - **Weitere Daten:** Notizen; Aufnahmen inkl. Jobs/Segmente/Revisionen; Journal
    (Antworten, Fragen, Einträge); Meditation (Kommentare, Sessions); Mindmaps;
    Agent-Vorschläge/-Aktionen; AI-Jobs/Tagesbudget/Keys; Vault-Migrationsmetadaten;
    Audio-Einstellungen/-Blobs.
  - Cascade-Tabellen werden zusätzlich explizit gelöscht (unabhängig vom FK-Pragma).
- **Dateien erst nach erfolgreichem Commit:** Profilbild, Vault-Verzeichnis,
  Audio-Staging (`AUDIO_DIR/<filename>`); Fehler werden geloggt, die DB-Löschung
  bleibt bestehen.
- **Schutzregeln unverändert:** Admin-only, letzter Admin `403 LAST_ADMIN`,
  unbekannte ID 404; fremde Vaults/Daten unberührt.
- **Tests:** neu `server/test/account-deletion.test.ts` (2 Tests): vollständiges
  Konto mit Aufgaben (inkl. fremder Assignees, Unteraufgaben, Links, Events,
  Occurrences, Kategorien/Kontexten), Alt-Notizen, Journal, Meditation, Mindmaps,
  Aufnahmen (Staging-Datei, Job, Segmente, Revision), Agent-Vorschlag, Audio-Settings,
  KI-Key, Vault inkl. kompiliertem Wiki. Geprüft wird jede Tabelle, die
  Fremddaten-Erhaltung, gelöschte Dateien, Login-Fehlschlag und Admin-Schutz; zweiter
  Test: Nicht-Admin 403, unbekannte ID 404, letzter Admin 403, reines Altdatenkonto
  (ohne Vault/Aufnahme).

## 2. Backup / Restore / Purge

- Neues Runbook **[docs/operations/backup-restore-purge.md](../operations/backup-restore-purge.md)**:
  Datenorte (DB, Vault, Audio-Staging, Avatare, Modell, Migrationsbackups, AI-Queue),
  empfohlenes konsistentes Volume-Backup im Ruhezustand (Container stoppen, Volume
  archivieren, starten), Bare-Metal-Variante, Aufbewahrung/Schutz, vollständiger
  Restore, Prüfcheckliste, Löschgrenzen und Störfall-Kurzreferenz.
- **Zentrale Aussagen:** DB + Vault + Audio + Avatare nur gemeinsam sichern;
  `vault/index` ist rebuildbar, `MODEL_DIR` erneut herunterladbar; Migrationsbackups
  (`BACKUP_DIR`) enthalten nur die DB und sind kein vollständiges Backup; Restore
  benötigt dasselbe `JWT_SECRET` (KI-Keys sind daraus abgeleitet, Tokens/Playback
  sonst ungültig); Backups sind Klartext und erfassen gelöschte Daten weiter.
- **Restore-Smoke (verifiziert, temporär):** gebaute `dist` mit
  `NODE_ENV=production`, frisches Datenverzeichnis → Admin-Login, Altdaten-Notiz,
  Vault-Notiz `#Teamarbeit`, Wiki kompiliert (12 Seiten, Theme-Seite); DB-Auto-Save
  abgewartet, Server beendet; Datenverzeichnis in Backup kopiert, Original gelöscht,
  Backup zurückkopiert; Server neu gestartet: Health Schema 26 ohne Migrationsbedarf,
  Login ok, Altdaten-Liste (1) und Vault-Notizen (1) vorhanden, Wiki
  `compiled:true, stale:false`, 12 Seiten, Theme-Seite 200, `POST /api/vault/verify`
  `ok:true`. Temp-Dateien danach entfernt.
- **Löschgrenzen dokumentiert:** Kontolöschung purgt DB + App-Dateien; Backups/
  Migrationsbackups/Indexkopien können gelöschte Inhalte noch enthalten (Betriebs-
  aufgabe: Aufbewahrung, verschlüsselte Backups/Crypto-Shredding); Raw bleibt
  write-once ohne Einzel-Löschung; SSD/CoW ist kein sicheres Überschreiben.

## 3. Compose / Env / CI

- **`docker-compose.yml`:** reicht jetzt alle dokumentierten Laufzeitvariablen durch:
  `AUTO_MIGRATE` (Default false), `BACKUP_DIR`, `BACKUP_KEEP`, `AUDIO_DIR`,
  `MODEL_DIR`, `FFMPEG_PATH`, `TRANSCRIBE_SERVER`, `TRANSCRIBE_AT`,
  `TRANSCRIPTION_TZ`, `TRANSCRIBE_BUDGET_MINUTES`, `TRANSCRIBE_JOB_MINUTES`
  (Pfade innerhalb `/app/data`, im Volume persistiert). `docker compose config`
  validiert grün; die erzeugte Config enthält alle Werte.
- **`.env.example`:** `HOST`/`NODE_ENV`-Hinweise, Beschreibung von Reflexionen/Wiki
  im Vault und Verweis auf das Backup-Runbook ergänzt.
- **`.github/workflows/ci.yml`:** neuer Job `docker`:
  1. QEMU + Buildx, Multi-Arch-Build `linux/amd64,linux/arm64` ohne Push;
  2. `linux/amd64`-Image laden (`load: true`);
  3. Container mit starken Test-Secrets starten und
     `scripts/docker-smoke.mjs http://127.0.0.1:18080` ausführen.
- **`scripts/docker-smoke.mjs`:** eigenständiger Smoke (nur Node 24, keine Deps):
  Health/Schema 26, SPA `/`, `/wiki`, `/reflection`, 401 auf Wiki-/Reflexionsrouten,
  Registrierung/Login, Vault-Notiz → `stale:true`, Kompilierung `changed:true` →
  No-op `changed:false`, Seitenliste, Theme-Seite, fehlende Seite 404, Traversal 400,
  Reflexion ohne Key 400 `AI_PROVIDER_NOT_SET`, System-History 400, keine Reflexion
  gespeichert. **Lokal gegen `dist/index.js` (Produktionsmodus) grün** (23 Prüfungen).
- **Docker-Grenze dieser Maschine:** Docker Desktop startet nicht (Log:
  `getting linuxkit iso path: cannot find registry key "SOFTWARE\..."`, Exit 151;
  WSL-Distros gestoppt; Dienst `com.docker.service` nicht startbar). Daher kein
  lokaler Container-Lauf; YAML/Compose/Smoke-Skript wurden lokal, der Container-
  Smoke wird in CI ausgeführt. `docker-publish.yml` bleibt für Multi-Arch-Push.

## 4. Performance- und Speichercheck

Temporärer Benchmark (nicht eingecheckt), `NODE_ENV=test`, In-Memory-DB, Vault im
Temp-Verzeichnis, Windows-Entwicklungsmaschine, Node 24.11.1; 250 generierte Notizen
über 24 Monate, 21 Themen, 7 Personen, Tags/People/Wiki-Links in Frontmatter und Body:

| Messung | Ergebnis |
|---|---|
| Setup (250 × `writeRaw`) | 1.297 ms |
| FTS-Rebuild initial | 303 ms |
| Wiki kalt kompilieren | **1.657 ms** → 250 Quellen, 21 Themen, 7 Personen, 28 Muster, 24 Ereignisgruppen, 2 Zeitachsen, **89 Seiten** |
| Abgeleitete Dateien | 91 Markdown-Dateien, 0,9 MB |
| Wiki warm (No-op) | 373 ms, `changed:false` |
| `getWikiStatus` | 224 ms/Aufruf (liest alle Raw-Dateien für Fingerprint) |
| `listWikiPages` | 93 ms (91 Einträge) |
| `getWikiPage` | 1,1 ms (11,7 KB Seite) |
| FTS-Rebuild nach Kompilierung | 397 ms |
| FTS-Suche (`Teamarbeit Vertrauen`) | 5,5 ms/Aufruf |
| Reflexions-Retrieval | 314 ms, 6 Quellen, Prompt 5.070 Zeichen (~1.270 Tokens) |
| Speicher | Heap 33,5 → 43,3 MB (Peak 49,2 MB), RSS 162 → 242 MB (sql.js + isomorphic-git) |

**Bewertung:** Für typische Homelab-Größen gut geeignet. `getWikiStatus` skaliert
linear mit der Zahl der Raw-Dateien (bewusst kein Cache wegen Stale-Risiko); die
Voll-Kompilierung schreibt bei jeder Quellenänderung alle Seiten (globaler
Fingerprint) und committet sie. Bei >1.000 Notizen sollten Statusaufrufe/Compiles
bewusst ausgelöst und bei Bedarf später gecacht werden. Seitenlesen ist O(1).
Kein Embedding-Speicherverbrauch (FTS5-only).

## 5. Dokumentation und Altlasten

- **`AGENTS.md`:** von 75.847 auf **64.915 Bytes** komprimiert (unter dem
  65.536-Byte-Injektionsbudget). Die langen Phasen-Implementierungsblöcke (Vault/
  Audio, Task-Agent, Wiki) wurden auf die bestehenden `docs/plans/phase-*`/ADRs
  verdichtet; Frontend-Struktur, Testtabelle und Test-Patterns kompakter; veraltete
  Aussage „Phase 6 erzeugt Embeddings“ korrigiert; neue Abschnitte
  „Kontolöschung, Backup und Betrieb (Phase 7)“ sowie aktualisierte Zählwerte
  (390 Tests/35 Dateien, Compose-/CI-Stand, Container-Smoke). Vollständige
  Kopf-bis-Fuß-Injektion wieder möglich.
- **README:** Funktionen um „Wiki & Reflexion“ und vollständige Kontolöschung ergänzt
  (letztere in der Backup-/Betriebssektion verlinkt), Testzahlen 390/35,
  Projektstruktur, API-Tabelle (Phase 6 bereits ergänzt), Backup-Abschnitt verweist
  auf das Runbook, Test-/Build-Hinweise aktuell. Compose-/CI-Erweiterungen beschrieben.
- **`README.en.md`:** historischer Stand (102 Tests/9 Dateien); mit deutlichem Banner
  markiert, dass die deutsche README maßgeblich ist. Kein doppelt gepflegter
  Parallelstand.
- **Neue Dokumente:** `docs/operations/backup-restore-purge.md`,
  `docs/adr/0010-betrieb-loeschen-und-verifikation.md`, dieser Bericht.
- **Aufgeräumt:** temporäre Smoke-/Benchmark-Verzeichnisse (`.tmp-phase6-smoke`,
  `.tmp-dist-smoke`, `.tmp-restore-smoke`, `.tmp-perf`, `.tmp-agents`) entfernt;
  `.gitignore` deckt `prodbackup/`, `server/public/`, `*.db` ab. `prodbackup/` im
  Working Tree ist ein lokaler, gitignorierter Altbestand und wurde nicht angetastet.

## 6. Verifikation

| Prüfung | Ergebnis |
|---|---|
| `server`: `npm run build` | grün |
| `server`: `npm test` | **390 Tests in 35 Dateien grün** (neu: `account-deletion.test.ts` 2) |
| `web`: `tsc -b` + `npm run build` (PWA) | grün (Phase 6; in Phase 7 keine Web-Änderung) |
| `docker compose config -q` (Dummy-Secret) | grün; alle Env-Variablen in der Config |
| YAML-Parse `ci.yml`, `docker-publish.yml`, `docker-compose.yml` | grün |
| `scripts/docker-smoke.mjs` gegen `dist/index.js` | **23/23 Prüfungen ok** |
| Restore-Smoke (`dist`, `NODE_ENV=production`) | **OK** (Details §2) |
| Performance-Benchmark | durchgeführt, Zahlen §4 |
| `git diff --check` | sauber |
| Container-/ARM64-Smoke lokal | **nicht möglich** (Docker-Daemon defekt); in CI verdrahtet |

**Nicht lokal verifiziert (ehrliche Grenzen):** der tatsächliche Container-Lauf und
der ARM64-Build auf dieser Maschine. CI baut beide Plattformen und führt den
amd64-Container-Smoke aus; das Smoke-Skript selbst ist gegen den Production-Build
verifiziert. Ein Push auf `main`/PR triggert den neuen CI-Job.

## 7. Bewusste Entscheidungen / Grenzen

- **MCP nicht in v1:** optionales Scoped-Token-/Revocation-Konzept fehlt weiterhin;
  Task-Agent-Bestätigung und Reflexion bleiben Web-only. Kein „MCP light“ ohne
  Widerrufs-/Audit-Konzept.
- **Keine Schemaänderung:** Kontolöschung benötigt keine neue Tabelle/Spalte.
- **Keine Einzel-Löschung von Raw:** write-once bleibt; vollständige Bereinigung
  über Kontolöschung; Backups sind Betriebsaufgabe.
- **Backups im Klartext:** Empfehlung verschlüsselte Ziele/Aufbewahrung; keine
  eingebaute Verschlüsselung at rest (Phase-0-Schutzgrenze).
- **`getWikiStatus` ohne Cache:** Korrektheit vor Geschwindigkeit; Benchmark als
  Entscheidungsgrundlage dokumentiert.
- **Kein automatischer Docker-Smoke lokal:** CI-Job deckt Build+Smoke ab; lokal
  wurden Compose, YAML und das Smoke-Skript gegen `dist` geprüft.

## 8. Abschluss Phase 1–7

Alle sieben Phasen des freigegebenen Plans sind umgesetzt und einzeln committet:
Sicherheitsfundament (P1), KI-Provider/Queue (P2), Vault-Fundament (P3),
Audio-Pipeline (P4), Task-Agent (P5), Wiki/Reflexion (P6), Härtung/Betrieb (P7).
Der Branch `feat/private-ai-vault` enthält die vollständige Umsetzung; Schema 26 mit
32 Tabellen und 29 Migrationen; 390 Tests in 35 Dateien.

**Sinnvolle nächste Schritte (optional, nicht Teil des freigegebenen Plans):**
CI-Lauf mit Docker-Job und ARM64-Build beobachten; optional MCP mit Scoped-Token/
Revocation; optionale verschlüsselte Backup-Integration; Feinschliff der
Status-Performance bei sehr großen Vaults.
