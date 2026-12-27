# Phase 3 – Vault-Fundament, Indizes und Migrationszentrum: Umsetzung und Verifikation

**Datum:** 2026-12-27

**Branch:** `feat/private-ai-vault` (ausgehend von `origin/main` @ `9d4a9ee`)

**Grundlage:** [Phase-0-Bericht](phase-0-audit-und-entscheidungen.md), [Phase 1](phase-1-sicherheitsfundament.md), [Phase 2](phase-2-ki-provider-und-queue.md), [ADR 0006](../adr/0006-vault-fundament.md)

## Ziel

Phase 3 legt das Fundament für den privaten Vault: pro Nutzer getrennter Namespace unter
`VAULT_DIR`, unveränderliche Rohdaten mit SHA-256-Manifest, lokale Git-Versionierung für
Wiki/Reviews, ein aus Dateien reproduzierbarer Suchindex (FTS5, optional `sqlite-vec`) und
ein Migrationszentrum in den Einstellungen. Der Zugriff hängt am normalen Login; Admins und
andere Nutzer haben keinen Zugriff. Bestandsdaten werden nicht automatisch migriert,
sondern pro Nutzer auf Klick oder optional im Hintergrund – mit Statistik, Fortschritt,
Abbruch und einem bewussten zweiten Lösch-Schritt.

## Umgesetzte Änderungen

### Abhängigkeiten

- `isomorphic-git` (MIT, reines JS) – lokales Git pro Nutzer, kein System-Git, kein Remote.
- `yaml` (ISC) – Frontmatter-Serialisierung/Parsing.
- `sqlite-vec` 0.1.9 (MIT OR Apache-2.0) – optionale native Erweiterung für lokale
  Embeddings; plattformspezifische Pakete über `optionalDependencies` (linux-x64/arm64,
  win32-x64, darwin). Fällt die Erweiterung aus, bleibt FTS5 voll funktionsfähig.
- `node:sqlite` ist Node-24-Bestandteil (keine neue Abhängigkeit); Startwarnung
  „SQLite is an experimental feature“ ist bekannt und erwartet.

### Vault-Modul (`server/src/modules/vault/`)

- **Namespace und Pfade (`vault.paths.ts`)** – `<VAULT_DIR>/users/<userId>/` mit
  `raw/` (Notizen, Tagebuch, Tagebuch-Antworten, Meditation, reserviert Audio/Reflexionen/
  Dokumente), `wiki/` (Index, Zweck, Log, People/Events/Themes/Patterns/Timeline),
  `reviews/pending-cards.md`, `index/vault-index.sqlite`, `.manifest.jsonl`, `.git/`.
  Strikte Validierung von Nutzer-ID und vault-relativen Pfaden (keine `..`, absolute Pfade,
  Backslashes); Dateinamen entstehen serverseitig aus ID + Datum.
- **Write-once-Store (`vault.store.ts`)** – atomare exklusive Anlage (Temp-Datei + Hardlink,
  Fallback exklusives Kopieren). Existenz mit gleichem SHA-256 → idempotent; anderer Inhalt →
  `409 VAULT_RAW_CONFLICT`, Datei bleibt unverändert. Jede neue Datei wird mit SHA-256,
  Größe, Art, Quell-ID und Zeitstempel an `.manifest.jsonl` angehängt.
  `verifyVaultIntegrity` prüft Existenz/Größe/SHA-256; `writeDerivedFile` schreibt
  Wiki/Reviews (ersetzbar), `listRawMarkdown`/`listDerivedMarkdown` liefern die Indexbasis.
- **Markdown/Frontmatter (`vault.markdown.ts`)** – YAML-Frontmatter mit `kind`, `title`,
  `source`, `source_id`, `date`, `created_at`/`updated_at`; toleranter Parser; SHA-256 über
  den UTF-8-Inhalt.
- **Git (`vault.git.ts`)** – `ensureVaultInitialized` legt Gerüst + `.gitignore` an und
  erstellt einen Initial-Commit. Commits werden pro Nutzer serialisiert und nutzen die
  Statusmatrix (add/remove/commit, No-op bei keinen Änderungen). `raw/`, `index/`,
  `.manifest.jsonl` und SQLite-Dateien sind gitignored; versioniert werden nur `wiki/` und
  `reviews/`. Fehlgeschlagene Commits werden beim nächsten Commit nachgeholt.
- **Suchindex (`vault.index.ts`)** – `node:sqlite` (`DatabaseSync`, `allowExtension: true`)
  unter `<vault>/index/vault-index.sqlite`. `docs` + `docs_fts` (FTS5,
  `unicode61 remove_diacritics 2`) + `index_meta`; optional `chunk_meta` + `vec0`
  (`sqlite-vec`, Kosinus-Distanz, Dimension in `index_meta.vec_dim`). Suche zerlegt Eingaben
  in gequotete Prefix-Terme (AND), FTS-Operatoren sind wirkungslos. Ein nie initialisierter
  Vault liefert `[]`, ohne ein Gerüst anzulegen. `rebuildVaultIndex` löscht die Indexdatei
  und scannt `raw/`, `wiki/`, `reviews/` deterministisch (FTS5); Vektoren werden dabei
  verworfen. `storeVaultEmbeddings`/`searchVaultVectors` sind die lokalen Vektor-Helfer;
  in Phase 3 werden noch keine Embeddings erzeugt und keine Embedding-Dienste aufgerufen.
- **Entry-/Service-Schicht (`vault.service.ts`)** – `getVaultStatus`, `listVaultEntries`,
  `getVaultEntry`, `createVaultEntry` (nur `note`/`journal_entry`/`meditation`, serverseitige
  ID, write-once, kein Update/Delete), `searchVault`, `rebuildUserVaultIndex`,
  `getVaultHistory`.
- **Migrationszentrum (`vault.migration.ts`)** – siehe unten.
- **Alt-Daten-Ausblendung (`vault.legacy.ts`)** – `getMigratedLegacyIds`/`isLegacyMigrated`.

### Migration 0025 und Schema

- `vault_migration_settings` (Modus pro Nutzer, Default `manual`), `vault_migration_items`
  (Domäne + Quell-ID → Rohpfad/SHA-256, Status `done`/`error`, Fehler, `migrated_at`,
  `legacy_cleaned_at`), `vault_migration_runs` (Status, Zähler, Fehler, Zeiten).
- `SCHEMA_VERSION = 23`, 26 Migrationen (`0000`–`0025`). Foreign Keys auf `users` mit
  `ON DELETE CASCADE`. Migrationstest prüft Anlage und Datenerhalt.

### Migrationszentrum

- **Planung** – Kandidaten für `note`, `journal_entry`, `journal_answer`, `meditation` in
  deterministischer Reihenfolge. Einträge mit Aufnahmen (`recordings`) werden **nicht**
  textuell migriert, sondern als `deferred` ausgewiesen (Audio/Transkripte folgen in
  Phase 4; `recordings.migrated` bleibt in Phase 3 immer 0).
- **Rohformat** – Notizen `raw/notes/YYYY/YYYY-MM-DD_<id>.md`; Tagebucheinträge
  `raw/journal/YYYY/YYYY-MM-DD_<id>.md`; Tagebuch-Antworten
  `raw/journal/answers/YYYY/YYYY-MM-DD_<id>.md` mit Frage-Snapshot; Meditationen
  `raw/meditation/YYYY/YYYY-MM-DD_<id>.md` mit Dauer/Konzentration und Kommentaren im Body.
- **Lauf** – `POST /api/vault/migration/run` legt einen Run an und antwortet `202`; je
  Eintrag wird write-once geschrieben, das Manifest/Item aktualisiert und der Fortschritt
  persistiert. Ein bereits erledigter Eintrag mit vorhandener Rohdatei wird übersprungen.
  Fehler werden pro Eintrag gespeichert und blockieren andere Einträge nicht. Nach dem Lauf
  wird der Index neu aufgebaut und ein Git-Commit versucht (Fehler dort machen die Migration
  nicht rückgängig).
- **Abbruch/Fortsetzen** – `POST /api/vault/migration/abort` wirkt zwischen zwei Einträgen;
  bereits migrierte Einträge bleiben; ein erneuter Lauf migriert nur die offenen.
- **Parallelität** – pro Nutzer ist nur ein Lauf aktiv (`409 VAULT_MIGRATION_RUNNING`);
  Cleanup ist während eines Laufs gesperrt. Hängende `running`-Läufe werden beim Start als
  `failed` („unterbrochen“) markiert.
- **Auto-Modus** – Default `manual`. `PUT /api/vault/migration/settings` mit `auto` startet
  sofort, wenn Kandidaten offen sind; zusätzlich prüft ein Hintergrund-Scheduler (60 s) alle
  Nutzer mit `auto`. Neue Alt-Einträge werden so im Hintergrund nachgezogen.
- **Ausblenden** – Nach `status = "done"` werden die Quell-IDs aus den alten Ansichten und
  Statistiken ausgeblendet: Notizen (Liste/Detail/Update/Delete), Tagebuch (Tag, Verlauf,
  Update/Delete, Antworten), Meditation (Liste/Detail/Update/Delete, Kommentare, eigene
  Statistik) sowie die Meditations-Statistik unter `/api/stats/meditation`. Die Alt-Zeilen
  bleiben in der DB. Ein `PUT /api/journal/answers` auf eine migrierte Antwort liefert
  `409 VAULT_MIGRATED`, bis der Altbestand bereinigt ist.
- **Cleanup (zweiter Schritt)** – `POST /api/vault/migration/cleanup` prüft Manifest und
  Dateien erneut, überspringt unverifizierte oder aufnahmehaltige Einträge und löscht in
  einer Transaktion die verifizierten Alt-Kopien (inklusive Meditationskommentare) und setzt
  `legacy_cleaned_at`. Vault-Dateien und Git-Historie bleiben unverändert. Ist eine Rohdatei
  manipuliert, wird die Alt-Kopie nicht gelöscht; nach Wiederherstellung ist ein erneuter
  Cleanup möglich.
- **Status** – je Domäne `total`, `inVault`, `remaining`, `errors`, `cleaned`, `deferred`;
  Summen; Aufnahmen-Zähler; Vault-/Index-Info. Es gilt `total = inVault + remaining`.

### Owner-only-API (`/api/vault`)

Alle Endpunkte nehmen die Nutzer-ID ausschließlich aus `request.user`; `userId`-Query wird
ignoriert; es gibt keine Admin-/`scope=all`-Variante. Registrierung nur im Normalmodus.

| Methode | Route | Zweck |
|---|---|---|
| GET | `/api/vault/status` | eigener Status (Einträge, Bytes, Index, Git) |
| GET | `/api/vault/entries?kind=&limit=&offset=` | eigene Roh-Einträge |
| POST | `/api/vault/entries` | neuer Write-once-Eintrag (`note`/`journal_entry`/`meditation`) |
| GET | `/api/vault/entries/:kind/:id` | eigener Eintrag inkl. Frontmatter/Body |
| GET | `/api/vault/search?q=&limit=` | FTS5-Suche im eigenen Index |
| POST | `/api/vault/index/rebuild` | Index aus Dateien neu aufbauen |
| POST | `/api/vault/verify` | SHA-256-Manifest/Dateien prüfen |
| GET | `/api/vault/git/log?limit=` | eigene Git-Historie |
| GET | `/api/vault/migration/status` | Migrationsstatistik, Modus, letzter Lauf |
| PUT | `/api/vault/migration/settings` | Modus `manual`/`auto` |
| POST | `/api/vault/migration/run` | Migration starten (`202`) |
| POST | `/api/vault/migration/abort` | Laufende Migration abbrechen |
| POST | `/api/vault/migration/cleanup` | verifizierte Alt-Kopien endgültig löschen |

### Konto-Löschung und Betrieb

- `deleteUser` entfernt nach erfolgreicher DB-Löschung das Vault-Verzeichnis des Kontos;
  fremde Vaults bleiben unberührt. Die DB-Kaskaden greifen für die Migrations-Metadaten.
- `index.ts` startet den Vault-Auto-Migrations-Scheduler nach `listen` und stoppt ihn bei
  Shutdown/Neustart nach Migration; `recoverInterruptedVaultRuns()` läuft zu Beginn.
- Keine `Cache-Control`-Ausnahme: Vault-API-Antworten erben `no-store`.

### UI (`web`)

- `web/src/api/vaultApi.ts` – typisierte Client-Funktionen und Typen für alle
  Migrations-/Vault-Endpunkte (POSTs senden explizit `{}` als JSON-Body).
- `web/src/components/vault/VaultMigrationSection.tsx` – neue Sektion „Privater Vault“ in
  den Einstellungen: Status-Chips (Einträge, Index, Git-Commits), „Status aktualisieren“,
  „Index neu aufbauen“, „Integrität prüfen“ mit Ergebnis-Alert, Migrationsmodus-Auswahl,
  Statistik-Tabelle je Domäne inkl. Summen und Hinweis auf aufnahmehaltige Einträge
  (Phase 4), Fortschrittsbalken mit Abbrechen (Polling 750 ms), Start-/Cleanup-Aktionen,
  Cleanup-Bestätigungsdialog mit Unwiderruflichkeitshinweis, Ergebnis-/Fehler-Alerts.
  Keine Speicherung von Vault-Inhalten im Browser.
- `web/src/pages/SettingsPage.tsx` – bindet die Sektion zwischen KI- und Pomodoro-Bereich
  ein. Bestehende Einstellungen unverändert.

## Verifikation

| Prüfung | Ergebnis |
|---|---|
| `cd server && npm run build` | erfolgreich |
| `cd server && npm test` | **323/323 Tests in 27 Dateien grün** |
| `cd web && npm run build` | `tsc -b` + Vite + PWA erfolgreich (PWA 12 precache entries) |
| Produktions-Smoke-Test (gebauter Server, frische DB, `NODE_ENV=production`) | Health `schemaVersion=23`, SPA liefert neues Bundle, Login, Vault-Notiz angelegt, FTS-Suche 1 Treffer, Verify `checked=1 ok=true`, Index 5 Dokumente, `vectorEnabled=true`, 1 Git-Commit |
| Migrationstests | 0024/0025, Rollbacks, Gesamtmigration, Backup/Restore grün |
| Vault-Isolationstests | Cross-User und Admin: Liste/Detail/Suche/Verify/Status/Git/Migration leer bzw. 404; Sitzungswiderruf → 401 |
| `git diff --check` | sauber |
| Test-Stabilität | `server/vitest.config.ts` begrenzt weiterhin auf 4 Worker (sql.js/WASM) |

Hinweis: `node:sqlite` gibt beim Start eine ExperimentalWarning aus; die Funktionen (FTS5,
`allowExtension`, `sqlite-vec`) wurden auf Node 24.11.1 geprüft. Der `sqlite-vec`-Pfad wurde
mit synthetischen Vektoren (Dimension 3) getestet; ohne ladbare Erweiterung bleibt FTS5 aktiv
und der Test akzeptiert den Fallback.

### Neue/erweiterte Tests

- `test/vault.test.ts` (12): Write-once/Idempotenz/Konflikt/Manifest/Verify, Pfad-Traversal
  und ungültige Nutzer-IDs, Frontmatter-Roundtrip, Entry-APIs inkl. Suche/Prefix/Umlaute/
  FTS-Sonderzeichen, Eigentümer-/Admin-Ausschluss über alle Endpunkte, Sitzungswiderruf,
  Konto-Löschung entfernt nur den eigenen Vault, Index-Rebuild nach Dateilöschung,
  Git-Versionierung nur von Wiki/Reviews + idempotente Commits + getrennte Repos,
  `sqlite-vec`-Embeddings/KNN/Dimensionsprüfung/Rebuild-Verhalten, Ausblenden migrierter
  Alt-Notizen.
- `test/vault-migration.test.ts` (8): Statistik und vollständiger Lauf inkl. Inhalts-/
  Frontmatter-Prüfung, Idempotenz, Ausblenden in Notizen/Tagebuch/Meditation/Statistik,
  Cleanup inkl. Kommentare, Abbruch + Fortsetzen, paralleler Lauf/Cleanup-Sperre + Abort,
  Auto-Modus/Scheduler/manueller Modus, Neustart-Recovery, Rohkonflikt + Retry,
  Manipulationsschutz + Wiederherstellung, Nutzertrennung.
- `test/migration.test.ts` (28): neuer 0025-Test; 0024-Rollback berücksichtigt 0025.
- Gesamtzahl: 303 → **323** Tests (27 Dateien).

## Bekannte Grenzen / bewusst nicht in Phase 3

- **Audio und Transkripte** werden noch nicht in den Vault übernommen; Einträge mit
  Aufnahmen bleiben im Altbestand und werden als `deferred` ausgewiesen (Phase 4).
- **Alte UI-Ansichten schreiben weiter in die Alt-Tabellen.** Die Basis-APIs für
  Vault-Einträge sind vorhanden, aber noch nicht an Notizen-/Tagebuch-/Meditations-UI
  angeschlossen; der Auto-Modus migriert neue Alt-Einträge nach. Der UI-Cutover folgt mit
  Wiki/Reflexion (Phase 6).
- **Keine lokale Embedding-Erzeugung** in Phase 3. Die Vektor-Helfer und das Schema stehen;
  ein Embedding-Modell/Sidecar wird in einer Detailrunde festgelegt (Phase 6). Es gibt keine
  Embedding-Aufrufe an GWDG/Arcana oder andere Anbieter.
- **Keine Verschlüsselung at rest.** Der Vault liegt im Klartext im Daten-Volume; Host-Root,
  Volume-Backups und der sensible Index liegen außerhalb des App-Schutzmodells. DB-
  Migrationsbackups enthalten den Vault nicht (er liegt außerhalb der SQLite-Datei).
- **`node:sqlite` ist in Node 24 experimentell**; die Laufzeit ist auf Node 24 festgelegt.
  Ein Docker-/ARM64-Smoke-Test mit `sqlite-vec` steht noch aus (Phase 7); die Pakete für
  linux-x64/arm64 sind als optionale Abhängigkeiten vorgesehen.
- **Index-Rebuild verwirft Vektoren** (nicht aus Markdown ableitbar) und baut nur FTS5 neu
  auf; die Neuerzeugung der Embeddings folgt mit dem lokalen Modell.
- **Einmal geschriebene Rohdateien werden nie überschrieben.** Konflikte (z. B. fremde
  Datei am erwarteten Pfad) werden als Fehler gemeldet und erfordern eine bewusste
  Bereinigung; es gibt noch keinen UI-Assistenten dafür.
- **Journal-Fragen bleiben als Struktur in der Alt-DB**; Antworten wandern mit
  Fragetext-Snapshot in den Vault. Nach Cleanup können neue Antworten wieder normal
  geschrieben werden.
- **Account-Löschung** entfernt den Vault; die bestehende Alt-Daten-Löschung (Notizen/
  Aufnahmen anderer Alt-Tabellen) wurde nicht neu entworfen.

## Nächste Phase

Phase 4 gemäß Plan: Audio-Pipeline mit IndexedDB-Recorder/Upload, MIME-Kaskade
(WebM/Opus → WebM → MP4), ffmpeg/VAD, Backend-Wahl (SAIA Whisper, lokaler Sidecar, optional
Parakeet), per-Aufnahme-Wechsel, hartem „Nur lokal“-Deckel, Rohtranskript vs. bearbeitetem
Transkript und der Migration der Alt-Audios/Transkripte in die Vault-Pfade
(`raw/audio/YYYY/…`). Die in Phase 3 vorbereiteten Pfad-/Store-Bausteine (`rawAudioPath`,
Write-once-Manifest, `deferred`-Statistik) werden dafür erweitert.
