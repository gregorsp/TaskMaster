# Betrieb: vollständige Kontolöschung, Backup/Restore/Runbook und CI-Container-Smoke

**Datum:** 2026-12-27

**Status:** angenommen (Phase 7)

**Kontext:** [Phase-0-Bericht](../plans/phase-0-audit-und-entscheidungen.md) (§6 Phase 7, Q1/Q9/Q11),
[ADR 0004](0004-sicherheitsgrenze-und-admin-ausschluss.md),
[ADR 0006](0006-vault-fundament.md), [ADR 0009](0009-wiki-und-reflexion.md),
[Phase-7-Bericht](../plans/phase-7-haertung-und-betrieb.md)

## Kontext

Phase 7 verlangt Härtung, Cutover und Betrieb: ARM64-/Docker-Smoke, ein
Backup-/Restore-/Löschkonzept, den Abgleich von ADRs/README/`.env.example`,
Altlasten-Entfernung, einen Performance-/Speichercheck sowie ggf. MCP.

Beim Lösch-Audit fiel eine Lücke auf: `PRAGMA foreign_keys = ON` ist aktiv, aber
viele nutzerbezogene Tabellen (`tasks`, `notes`, `recordings`, `journal_*`,
`meditation_*`, `mindmap_boards`, `categories`, `contexts`, `task_events`, …) haben
bewusst **kein** `ON DELETE CASCADE`. `deleteUser` löschte bis dahin nur
`task_assignees` und die `users`-Zeile. Damit scheiterte die Kontolöschung bei
echten Konten an einer FK-Verletzung (die Route lieferte 400), oder es wären
Klartextdaten verwaist zurückgeblieben. Bestehende Tests deckten nur ein frisches
Konto mit Vault-Rohnotiz ab.

Weitere Befunde:

- `docker-compose.yml` reichte mehrere in `.env.example` dokumentierte Variablen
  nicht in den Container durch (`TRANSCRIBE_*`, `BACKUP_*`, `AUDIO_DIR`,
  `MODEL_DIR`, `FFMPEG_PATH`, `AUTO_MIGRATE`), sodass z. B. `TRANSCRIBE_SERVER=true`
  in `.env` wirkungslos blieb.
- Es gab kein Restore-Runbook und keine dokumentierten Löschgrenzen (Backups,
  Migrationsbackups, Raw-Write-once, Indexkopien).
- Der lokale Docker-Daemon dieser Entwicklungsmaschine ist nicht startbar
  (Docker Desktop bricht beim Initialisieren mit fehlendem Registry-Key/
  `linuxkit iso path` ab); ein Container-Smoke ist hier nicht ausführbar.
- `AGENTS.md` war auf ~76 KB gewachsen und lag über dem 65.536-Byte-Budget der
  Agenten-Injektion (Tail wurde abgeschnitten).

## Entscheidung

### 1. Kontolöschung purgt explizit und transaktional

`users.service.ts#deleteUser` löscht vor der `users`-Zeile in **einer** synchronen
`db.transaction` alle nutzerbezogenen Daten in FK-sicherer Reihenfolge (Kind→Eltern):

- Aufgaben: eigene Aufgaben samt Assignees, Kategorien-/Kontext-Zuordnungen, Events,
  Occurrences und Links. Aufgaben **anderer** Nutzer bleiben: Assignees/Events des
  Kontos werden entfernt, `completedById` → NULL, fremde Unteraufgaben eines
  gelöschten Projekts werden zu eigenständigen Aufgaben (`parentId = NULL`), und
  Kategorien/Kontexte des Kontos werden auch aus fremden Aufgaben gelöst.
- Notizen; Aufnahmen samt `transcription_jobs`, `transcript_segments`,
  `transcript_revisions`; Journal (Antworten vor Fragen/Einträgen); Meditation
  (Kommentare vor Sessions); Mindmaps; Agent-Vorschläge samt Aktionen; AI-Jobs,
  Tagesbudget, verschlüsselte Keys; Vault-Migrations- und Audio-Metadaten.
- Cascade-Tabellen werden zusätzlich explizit geräumt, damit die Löschung nicht von
  der FK-Pragma-Einstellung abhängt.
- Dateien werden **erst nach erfolgreichem Commit** entfernt: Profilbild,
  Vault-Verzeichnis (`rmSync`), Audio-Staging-Dateien (`AUDIO_DIR/<filename>`).
  Schlägt Dateilöschen fehl, bleibt die DB-Löschung bestehen; Fehler werden geloggt.
- Schutzregeln bleiben: Admin-only, letzter Admin `403 LAST_ADMIN`, unbekannte ID 404.
- Test `test/account-deletion.test.ts` (2 Tests) deckt die vollständige Bereinigung
  inklusive Fremddaten-Erhalt, Datei-Löschung, reine Altdatenkonten und die
  Schutzregeln ab.

### 2. Backup, Restore und Löschgrenzen als Runbook + Restore-Smoke

- Neues Runbook `docs/operations/backup-restore-purge.md`: Datenorte, konsistentes
  Volume-Backup (Container kurz stoppen; DB-Auto-Save 5 s), Restore-Schritte,
  Prüfcheckliste, Löschgrenzen, Aufbewahrungsvorschlag, Störfall-Kurzreferenz.
- **Gemeinsam sichern:** DB + Vault + Audio + Avatare nur als Ganzes; der Index ist
  rebuildbar, das ASR-Modell erneut herunterladbar. Migrationsbackups (`BACKUP_DIR`)
  enthalten **nur** die DB und sind kein vollständiges Backup.
- **Restore braucht dasselbe `JWT_SECRET`** (bzw. `PLAYBACK_TOKEN_SECRET`), sonst sind
  KI-Keys unlesbar und Tokens ungültig; die übrigen Daten sind nicht ans Secret gebunden.
- **Schutzgrenze bleibt:** Backups sind Klartext und außerhalb des App-Schutzmodells;
  Löschungen erfassen keine bereits erstellten Backups. Empfehlung: verschlüsselte
  Backup-Ziele/Aufbewahrung; bei strengen Anforderungen Crypto-Shredding.
- Kein neuer App-Lösch-Endpunkt für Raw-Einzeldateien: Raw bleibt write-once;
  vollständige Bereinigung erfolgt über die Kontolöschung. Manuelle Dateieingriffe
  bleiben außerhalb des Modells (danach Index-Rebuild + `verify`).
- Verifikation: lokaler **Restore-Smoke** mit dem gebauten Server in temporärer
  Umgebung (Backup → Datenverzeichnis gelöscht → Restore → Login, Altdaten,
  Vault-Notiz, Wiki-Status/Seiten, `verify.ok=true`).

### 3. Compose/Env-Abgleich

- `docker-compose.yml` reicht nun alle dokumentierten Laufzeitvariablen durch:
  `AUTO_MIGRATE` (Default false), `BACKUP_DIR`, `BACKUP_KEEP`, `AUDIO_DIR`,
  `MODEL_DIR`, `FFMPEG_PATH`, `TRANSCRIBE_SERVER`, `TRANSCRIBE_AT`,
  `TRANSCRIPTION_TZ`, `TRANSCRIBE_BUDGET_MINUTES`, `TRANSCRIBE_JOB_MINUTES`.
  Pfade bleiben innerhalb `/app/data` (persistiert im Volume).
- `.env.example` ergänzt `HOST`/`NODE_ENV`-Hinweise, Reflexions-/Wiki-Ablage und
  verweist auf das Runbook. `docker compose config` validiert mit Dummy-Secret grün.

### 4. CI: Multi-Arch-Build und Container-Smoke

- `.github/workflows/ci.yml` erhält einen dritten Job `docker`:
  1. Buildx/QEMU, Multi-Arch-Build `linux/amd64,linux/arm64` ohne Push (validiert
     beide Architekturen inkl. `npm ci`, Web-Build, Server-Build, Dockerfile),
  2. `linux/amd64`-Image laden,
  3. Container starten (`AUTO_MIGRATE=true`, starke Test-Secrets) und
     `scripts/docker-smoke.mjs` ausführen.
- `scripts/docker-smoke.mjs` prüft: Health/Schema 26, SPA `/`, `/wiki`, `/reflection`,
  401-Schutz der Wiki-/Reflexionsrouten, Registrierung/Login, Vault-Notiz,
  Wiki-Kompilierung (erster Lauf ändert, zweiter No-op), Seitenliste/Theme-Seite,
  404/400-Pfadfälle, Reflexion ohne Key (`AI_PROVIDER_NOT_SET`), System-History
  abgelehnt, keine Reflexion gespeichert. Das Skript ist eigenständig (nur Node 24)
  und wurde **lokal gegen `dist`** vollständig grün ausgeführt.
- `docker-publish.yml` bleibt unverändert für den Push nach GHCR.
- **Ehrliche Grenze:** Auf der Entwicklungsmaschine ist kein Docker-Daemon verfügbar
  (Docker Desktop defekt). Der Container-Smoke ist daher CI-verifiziert, nicht lokal;
  lokal wurden YAML, `docker compose config` und das Smoke-Skript gegen den
  Produktions-Build (`node dist/index.js`) geprüft.

### 5. Performance-/Speichercheck, dokumentierte Grenzen

- Synthetischer Benchmark (temporär, nicht eingecheckt): 250 Notizen, 21 Themen,
  7 Personen, 24 Monate → 89 Wiki-Seiten, 91 Markdown-Dateien, 0,9 MB.
  - Kalt-Kompilierung 1,66 s, No-op 0,37 s
  - `getWikiStatus` ~0,22 s/Aufruf (liest alle Raw-Dateien für den Fingerprint)
  - `listWikiPages` 0,09 s, Seitenlesen 1 ms
  - FTS-Rebuild 0,40 s, FTS-Suche 5,5 ms, Reflexions-Retrieval 0,31 s (6 Quellen,
    ~5,1 KB Prompt)
  - Heap 33→43 MB (Peak 49 MB), RSS 162→242 MB (sql.js + isomorphic-git)
- Für den Homelab-Betrieb akzeptiert. Bewusst **keine** Status-Cache eingeführt
  (Korrektheit statt Stale-Risiko); `getWikiStatus` ist O(Raw-Dateien) und bei
  sehr großen Vaults der teuerste Leseaufruf. `getWikiPage` bleibt O(1).
- Keine Embedding-/Vektorsuche; keine automatische Wiki-Kompilierung.

### 6. MCP bleibt bewusst außerhalb von v1

Phase 0 stellt MCP als optionalen Adapter erst nach einem Scoped-Token-/Revocation-
Konzept in Aussicht. Ein solches Konzept (Token-Ausstellung, Scopes, Ablauf,
Widerruf, Audit, Rate-Limits, Transport) ist eine eigene Sicherheitsfläche; es wird
in Phase 7 nicht nebenbei eingeführt. Task-Agent-Bestätigung und Reflexion bleiben
Web-only; die Tool-Schicht bleibt so gebaut, dass ein späterer Transport-Adapter
anschließen kann. Diese Entscheidung wird hier bewusst dokumentiert.

### 7. Dokumentations- und Altlastenpflege

- `AGENTS.md` von ~75,8 KB auf ~64,9 KB komprimiert (unter dem 65.536-Byte-Budget),
  ohne aktive Invarianten zu verlieren: detaillierte Phasen-Implementierungen wurden
  auf die bereits vorhandenen `docs/plans/phase-*` und ADRs verwiesen, veraltete
  Aussagen (z. B. „Phase 6 erzeugt Embeddings“) korrigiert, Phase-7-Betrieb ergänzt.
- README um Kontolöschung, Backup-/Restore-Verweis, Compose-Variablen und Testzahlen
  aktualisiert; ADR 0010 und Phase-7-Bericht ergänzt.
- `README.en.md` ist ein historischer Stand (102 Tests/9 Dateien, vor Phase 2) und
  wird mit einem deutlichen Hinweis auf die maßgebliche deutsche README markiert,
  statt einen weiteren unvollständigen Parallelstand zu pflegen.
- Temp-Verzeichnisse der Smokes/Benchmarks wurden entfernt; `.gitignore` deckt
  `prodbackup/`, `server/public/` und `*.db` ab.

## Konsequenzen

- Kontolöschung hinterlässt keine nutzerbezogenen Klartextdaten in der App-DB oder
  den App-Dateien und erhält fremde Aufgaben/Vaults; die Transaktion schützt vor
  Teilzuständen. Neue nutzerbezogene Tabellen müssen im Purge ergänzt werden
  (Common-Pitfalls-Hinweis + Test).
- Ein Restore ist als Prozess dokumentiert und mindestens einmal Ende-zu-Ende
  verifiziert; Backup-Konsistenz, Secret-Kopplung und Klartextgrenzen sind explizit.
- Multi-Arch-/Container-Builds werden künftig in CI geprüft; ein lokaler Docker-
  Smoke bleibt auf Maschinen mit funktionierendem Daemon möglich.
- Performance ist für typische Homelab-Größen belegt; sehr große Vaults (>1.000
  Notizen) sollten `getWikiStatus`/Voll-Kompilierung bewusst auslösen und ggf.
  später optimiert werden (z. B. gecachter Fingerprint).
- MCP bleibt offen und benötigt ein eigenes Scoped-Token-/Revocation-ADR.

## Offene Punkte (nicht Blocker für v1)

- Lokaler Docker-/ARM64-Smoke auf einer Maschine mit funktionierendem Daemon
  (CI-Job deckt Build + amd64-Smoke ab; ARM64 wird gebaut, nicht ausgeführt).
- Optional: verschlüsselte Backup-Integration (restic/age) als Betriebsempfehlung.
- Optional: automatische Bereinigung alter `agent_proposals`/`ai_jobs`.
- Optional: Status-/Fingerprint-Cache für sehr große Vaults; Embedding-Retrieval.
- Optional: MCP mit Scoped-Token-Konzept.
