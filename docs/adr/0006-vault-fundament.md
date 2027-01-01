# Vault-Fundament: Write-once-Rohdaten, Git, lokaler Index und Migrationszentrum

## Kontext

Die Entscheidungen Q1, Q2, Q9, Q10 und Q14 aus Phase 0 legen den Rahmen für den
privaten Vault fest:

- Kein separater Vault-Lock: Der Zugriff hängt am normalen Login; die Nutzer-ID kommt
  ausschließlich aus der Sitzung. Admins und andere Nutzer sehen keine Vault-Inhalte,
  -Metadaten, -Statistiken oder -Suchindizes.
- Pro Nutzer ein eigener Namespace unter `VAULT_DIR` mit eigenem Git-Repository.
- `raw/` ist Write-once mit serverseitig vergebenen IDs, atomarem Schreiben und
  SHA-256-Manifest; `raw/` wird nicht von Git versioniert. `wiki/` und `reviews/` werden
  versioniert.
- Bestandsdaten (Notizen, Tagebuch, Meditationen) werden **nicht automatisch** migriert.
  Das Migrationszentrum in den Einstellungen zeigt Statistiken je Domäne und bietet
  „nur auf Klick“ (Default) bzw. „automatisch im Hintergrund“. Nach verifizierter Migration
  werden die Alt-Daten ausgeblendet; die endgültige Löschung der Alt-Kopie ist ein bewusster
  zweiter Schritt.
- Der Suchindex liegt getrennt von der Haupt-DB, ist owner-skopiert, aus den Dateien
  reproduzierbar und nutzt FTS5 sowie optional `sqlite-vec` mit lokalen Embeddings.
  Für Index, Wiki-Compiler und Embeddings gilt weiterhin: Vault-Inhalte verlassen das
  Homelab nicht. Seit Phase 8 gibt es eine bewusste, ausdrückliche Ausnahme: die
  optionale KI-Entitätserkennung sendet ausgewählte Vault-Auszüge erst nach Opt-in an
  den gewählten Anbieter (GWDG, Gemini oder DeepSeek); Details in
  [ADR 0011](0011-ki-entitaetserkennung-und-modellwahl.md) und im Abschnitt
  „Opt-in-Freigabe für die KI-Entitätserkennung (Phase 8)“.

Vor Phase 3 existierten weder Vault, Raw-Store, Markdown/Frontmatter, Git-Client noch ein
Suchindex. `sql.js` kann weder FTS5 noch SQLite-Erweiterungen laden; Node 24 bringt
`node:sqlite` mit, das beides beherrscht.

## Entscheidung

### Namespace, Pfade und Sicherheitsgrenze

- Pro Nutzer: `<VAULT_DIR>/users/<userId>/` mit
  - `raw/notes/YYYY/…`, `raw/journal/YYYY/…`, `raw/journal/answers/YYYY/…`,
    `raw/meditation/YYYY/…`, reserviert `raw/reflections/` (Phase 6), `raw/audio/`
    (Phase 4), `raw/documents/` (Phase 6)
  - `wiki/` (`index.md`, `purpose.md`, `log.md`, `people/`, `places/`,
    `organizations/`, `events/`, `themes/`, `patterns/`, `timeline/`, dazu
    `wiki/.entity-registry.json` der Entitäts-KI) und `reviews/pending-cards.md` als
    Git-versioniertes Gerüst
  - `index/vault-index.sqlite` (gitignored) und `.manifest.jsonl` (gitignored)
- Nutzer-IDs müssen `^[A-Za-z0-9_-]{1,64}$` erfüllen; vault-relative Pfade werden strikt
  validiert (keine `..`, keine absoluten Pfade, keine Backslashes, nur sichere Segmente)
  und gegen das Nutzerverzeichnis geprüft. Dateinamen entstehen ausschließlich serverseitig
  aus ID + Datum; der Client liefert nie Pfade.
- API-Endpunkte unter `/api/vault` verwenden ausschließlich `request.user.id`. Es gibt
  weder `userId`-Parameter noch `scope=all` noch Admin-Varianten. Ein `userId`-Query-Parameter
  wird ignoriert. Tests decken Cross-User- und Admin-Zugriffe auf Liste, Detail, Suche,
  Verify, Status, Git-Log und Migration ab.
- Wird ein Konto gelöscht, entfernt `deleteUser` nach erfolgreicher DB-Löschung auch das
  Vault-Verzeichnis des Kontos (einschließlich der Entitäts-Registry). Fremde Vaults
  bleiben unberührt.
- **Schutzgrenze:** Der Vault ist nicht at-rest-verschlüsselt. Host-Root, Docker-Volume,
  Dateisystem-Backups und der Index sind außerhalb des App-Schutzmodells. DB-Migrationsbackups
  enthalten den Vault nicht (er liegt außerhalb der SQLite-Datei); ein Backup des gesamten
  Daten-Volumes enthält ihn im Klartext; das gilt auch für die Entitäts-Registry.
  Details: [ADR 0004](0004-sicherheitsgrenze-und-admin-ausschluss.md).

### Opt-in-Freigabe für die KI-Entitätserkennung (Phase 8)

- Die Entitätserkennung ist standardmäßig **aus**. Sie wird pro Konto in den
  Einstellungen eingeschaltet (`user_entity_ai_settings`) und nutzt ausschließlich
  Vault-Quellen (Raw-Markdown ohne `reflection`/`audio`). Der Analyse-Anbieter ist
  standardmäßig GWDG; Gemini oder DeepSeek sind nur nach ausdrücklicher Freischaltung
  in `externalProviders` wählbar (UI-Warnung). Ohne Key lässt sich die Erkennung nicht
  einschalten.
- `local_only`-Transkripte werden nur mit einem **zusätzlichen** Opt-in
  (`includeLocalOnly`) an die KI gegeben; die Erkennung liest die Privacy-Markierung
  über `recordings.privacy` + `recording_id`. Reflexionen und Audio sind als Quellen
  ausgeschlossen. Nicht in den Vault migrierte Alt-Daten werden nicht analysiert; der
  Snapshot weist auf offene Migrationsreste hin.
- Die Freigabe gilt nur für die Entitätsanalyse und nur für den gewählten Anbieter.
  Sie ist widerrufbar: Beim Ausschalten werden KI-Entitäten und KI-Aliase ausgeblendet,
  die Registry bleibt erhalten; explizite Marker und manuell angelegte Entitäten
  bleiben sichtbar. Ein Modellwechsel löst keine automatische Neu-Analyse aus.
- Die Registry (`wiki/.entity-registry.json`, Version 1) liegt im Vault und wird von
  Git versioniert. Sie ist **Klartext innerhalb des Vaults** und damit derselben
  Schutzgrenze unterworfen wie der übrige Vault (Host-Root, Volume, Backups). Sie ist
  owner-only, wird nie über Admin-/`scope=all`-Wege ausgeliefert und bei der
  Kontolöschung mit dem Vault-Verzeichnis entfernt.
- Die historische Aussage aus Phase 3 („Vault-Inhalte verlassen niemals das Homelab“)
  bleibt für Index, Wiki-Compiler und Embeddings richtig. Für die Entitätsanalyse
  gilt sie nicht pauschal: Nach Opt-in plus Anbieterfreigabe gehen die ausgewählten
  Vault-Auszüge an GWDG bzw. an den ausdrücklich freigegebenen externen Anbieter.
  Details: [ADR 0011](0011-ki-entitaetserkennung-und-modellwahl.md).

### Write-once-Rohdaten und Manifest

- `writeRaw` schreibt zuerst eine Temp-Datei und legt sie dann exklusiv an das Ziel
  (Hardlink, Fallback exklusives Kopieren). Existiert die Zieldatei bereits:
  - identischer SHA-256 → idempotenter Erfolg (`created: false`), kein neuer Manifest-Eintrag;
  - abweichender SHA-256 → `409 VAULT_RAW_CONFLICT`, die bestehende Datei bleibt unverändert.
- Jede neu angelegte Rohdatei wird mit `path`, `sha256`, `bytes`, `kind`, `sourceId`,
  `source`, `createdAt` und `recordedAt` an `.manifest.jsonl` angehängt.
- `POST /api/vault/verify` prüft alle Manifest-Einträge gegen Existenz, Größe und SHA-256.
  Der Cleanup löscht nur Alt-Kopien, deren Rohdatei verifiziert ist; manipulierte oder
  fehlende Rohdateien führen zum Überspringen und werden gemeldet.
- Schlägt ein Git- oder Index-Schritt fehl, bleiben die Raw-Dateien bestehen; Index und
  Git-Commit sind idempotent nachholbar (Rebuild bzw. Statusmatrix-basierter Commit).

### Markdown/Frontmatter und Bestandsdaten

- Gemeinsames Format ist Markdown mit YAML-Frontmatter (`yaml`-Paket, permissive ISC-Lizenz).
  Frontmatter trägt u. a. `kind`, `title`, `source` (`legacy`/`vault`), `source_id`,
  `date`, `created_at`/`updated_at`; Meditationen zusätzlich Dauer, Konzentration und
  Kommentare im Body; Journal-Antworten den Fragetext als Snapshot.
- Migration (Phase 3, textuelle Domänen):
  - `notes` → `raw/notes/YYYY/YYYY-MM-DD_<id>.md`
  - `journal_entries` → `raw/journal/YYYY/YYYY-MM-DD_<id>.md`
  - `journal_answers` → `raw/journal/answers/YYYY/YYYY-MM-DD_<id>.md`
  - `meditation_sessions` (+ `meditation_comments`) → `raw/meditation/YYYY/YYYY-MM-DD_<id>.md`
- **Audio/Aufnahmen und Transkripte** werden bewusst erst in Phase 4 zusammen mit der
  Audio-Pipeline migriert. Einträge mit Aufnahmen werden nicht textuell „halb“ migriert,
  sondern in der Statistik als `deferred` ausgewiesen und bleiben bis dahin im Altbestand.
  `recordings.migrated` ist in Phase 3 daher immer 0.
- Journal-Fragen (`journal_questions`) bleiben als Struktur/Konfiguration in der Alt-DB;
  der Antworttext samt Fragetext-Snapshot liegt im Vault. Nach der Migration ausgeblendete
  Antworten blockieren ein Neuschreiben derselben Frage/Datei mit `409 VAULT_MIGRATED`,
  bis der Altbestand bereinigt wurde.

### Migration, Ausblendung und Cleanup

- Tabellen (Migration `0025`, `SCHEMA_VERSION = 23`): `vault_migration_settings`
  (Modus pro Nutzer), `vault_migration_items` (Domäne + Quell-ID → Rohpfad/SHA-256,
  Status `done`/`error`, `legacy_cleaned_at`), `vault_migration_runs` (Fortschritt,
  Zähler, Abbruch/Fehler).
- Ein Lauf schreibt je Eintrag write-once, verifiziert den Hash, legt den Index neu auf und
  committet (Raw bleibt gitignored). Fehler werden pro Eintrag gespeichert und blockieren
  andere Einträge nicht; ein erneuter Lauf setzt nur nicht erledigte Einträge fort.
- Fortschritt (`processed`, `migrated`, `skipped`, `failed`) wird pro Eintrag persistiert.
  Der Abbruch wird zwischen zwei Einträgen wirksam; bereits migrierte Einträge bleiben.
  Hängende `running`-Läufe werden beim Start als `failed` (unterbrochen) markiert.
- `mode = "auto"` startet die Migration nach dem Umschalten sowie über einen
  Hintergrund-Scheduler (Default 60 s) für offene Alt-Daten; `manual` ist Default.
- Nach `status = "done"` blendet ein Helfer die Quell-IDs aus den alten Ansichten und
  Statistiken aus (`notes`, `journal`, `meditation`, `stats/meditation`). Die Alt-Zeilen
  bleiben in der DB, bis der Nutzer den zweiten Schritt auslöst.
- `POST /api/vault/migration/cleanup` prüft Manifest/Dateien erneut und löscht dann
  ausschließlich die Alt-Kopien verifizierter, aufnahmefreier Einträge (inklusive
  Meditationskommentare). Die Vault-Dateien und Git-Historie bleiben unverändert. Der
  Vorgang ist transaktional; scheitert er, bleibt der Altbestand erhalten.

### Git (isomorphic-git)

- Pro Nutzer ein lokales Repository (`isomorphic-git`, MIT, reines JS; kein System-Git,
  kein Remote, kein Push). `ensureVaultInitialized` legt Gerüst und `.gitignore` an und
  erstellt einen Initial-Commit.
- `.gitignore` schließt `raw/`, `index/`, `.manifest.jsonl` und SQLite-Dateien aus.
  Versioniert werden nur `wiki/` und `reviews/`.
- Commits werden pro Nutzer serialisiert; die Statusmatrix erkennt Änderungen, neue und
  gelöschte Dateien. Ein Commit ohne Änderungen ist ein No-op. Schlägt ein Commit fehl,
  holt ihn der nächste Commit nach.
- `GET /api/vault/git/log` liefert die eigene Historie; fremde Historie ist nicht sichtbar.

### Suchindex (node:sqlite, FTS5, sqlite-vec)

- Separater Index pro Nutzer unter `<vault>/index/vault-index.sqlite`, geöffnet mit
  `node:sqlite` (`DatabaseSync`, `allowExtension: true`). Kein FTS5 in der Haupt-DB.
- FTS5-Tabelle über Titel + Body aller Markdown-Dateien unter `raw/`, `wiki/`, `reviews/`
  (Tokenisierung `unicode61 remove_diacritics 2`). Nutzereingaben werden in gequotete
  Prefix-Terme zerlegt und AND-verknüpft; FTS-Operatoren sind wirkungslos.
- `sqlite-vec` 0.1.9 (MIT/Apache-2.0) wird optional geladen. Fehlt die native Erweiterung,
  arbeitet der Index rein mit FTS5. Ist sie verfügbar, können lokale Embeddings
  (`chunk_meta` + `vec0`, Kosinus-Distanz) gespeichert und per KNN gesucht werden.
  Die Dimension wird im Index festgehalten; ein Wechsel erfordert einen Rebuild.
- Der Rebuild löscht die Indexdatei und erzeugt sie deterministisch aus den Dateien
  (FTS5). Vektoren sind aus Markdown nicht ableitbar und werden beim Rebuild verworfen;
  lokale Embeddings sind bis heute nicht umgesetzt (die `sqlite-vec`-Helfer bleiben
  ungenutzt). Es gibt keinen Embedding-Aufruf an GWDG oder andere Anbieter.
- Die Suche auf einem nie initialisierten Vault liefert `[]`, ohne ein Gerüst anzulegen.
- Der Index ist eine sensible Kopie: Er liegt im Nutzer-Namespace, wird nie über die
  statischen Dateien ausgeliefert und ist aus keinem Admin-/Global-Endpunkt erreichbar.

### Basis-APIs (Phase 3)

- `GET /api/vault/status` – eigener Vault-Status (Einträge, Bytes, Index, Git).
- `GET /api/vault/entries?kind=&limit=&offset=` – eigene Roh-Einträge (Metadaten).
- `GET /api/vault/entries/:kind/:id` – eigener Eintrag inklusive Frontmatter/Body.
- `POST /api/vault/entries` – neuer Write-once-Eintrag (`note`, `journal_entry`,
  `meditation`); serverseitige ID, unveränderlich (kein Update/Delete auf Raw).
- `GET /api/vault/search?q=&limit=` – FTS5-Suche im eigenen Index.
- `POST /api/vault/index/rebuild` – Index aus Dateien neu aufbauen.
- `POST /api/vault/verify` – Manifest-/SHA-256-Integritätsprüfung.
- `GET /api/vault/git/log?limit=` – eigene Git-Historie.
- `GET /api/vault/migration/status`, `PUT /api/vault/migration/settings`,
  `POST /api/vault/migration/run`, `POST /api/vault/migration/abort`,
  `POST /api/vault/migration/cleanup` – Migrationszentrum.
- Die bestehenden UI-Ansichten für Notizen/Tagebuch/Meditation schreiben in Phase 3 noch in
  die Alt-Tabellen; der Auto-Modus migriert neue Einträge im Hintergrund. Die vollständige
  UI-Umstellung auf vault-native Bearbeitung folgt mit Wiki/Reflexion (Phase 6).

## Konsequenzen

- **Positiv:** Der Vault ist owner-isoliert, Rohdaten sind unveränderlich und
  hash-verifizierbar, Wiki/Reviews sind versioniert, der Index ist jederzeit aus Dateien
  reproduzierbar und ohne Cloud-Embeddings nutzbar. Bestandsdaten können kontrolliert,
  abbrechbar und idempotent übernommen werden; Fehler und Manipulationen bleiben sichtbar.
  Die optionale Entitäts-KI (Phase 8) hält ihre Registry im selben owner-isolierten
  Vault; eine Datenfreigabe an Anbieter erfolgt nur nach ausdrücklichem Opt-in.
- **Kosten/Risiken:** `node:sqlite` ist in Node 24 noch als experimentell markiert
  (Startwarnung); die Laufzeit ist auf Node 24 festgelegt. Der Index ist eine zusätzliche
  sensible Kopie im Daten-Volume. Vektoren müssen nach einem Rebuild neu erzeugt werden.
  Einmal geschriebene Rohdateien werden nie überschrieben; Konflikte erfordern eine
  bewusste Entscheidung (Datei entfernen/reparieren) statt stiller Änderung.
- **Nicht at-rest-verschlüsselt:** Der Vault schützt gegen andere App-Nutzer und Admins,
  nicht gegen Host-Root, Volume-Zugriff oder Dateisystem-Backups. Backups des gesamten
  Daten-Volumes enthalten Vault, Index und Entitäts-Registry im Klartext. Die Registry
  kann Anbieter-/Modellnamen und Entitätslabels enthalten.
- **Offene Punkte:** lokale Embeddings (Phase 6 nicht umgesetzt, `sqlite-vec` bleibt
  ungenutzt), UI-Cutover der Bestandsansichten auf vault-native Bearbeitung. Umgesetzt
  sind Audio-/Transkript-Pipeline (Phase 4), Task-Agent ohne Vault-Zugriff (Phase 5),
  Wiki-Kompilierung und Reflexions-Chat (Phase 6), Backup-/Restore-/Purge (Phase 7) sowie
  die opt-in Entitätserkennung mit Modellwahl (Phase 8).

### Nachtrag 2026-12-31: sichtbare Archiv-Meditationen und laufende Aufnahmen

Die Ausblendung migrierter Meditationen aus der bisherigen Ansicht hatte in der Praxis
zur Folge, dass der gesamte Bestand nach der Auto-Migration nicht mehr auffindbar war
(es gab keine allgemeine Vault-Oberfläche). Außerdem konnte die Auto-Migration eine
**laufende** Meditationssitzung migrieren, bevor die Aufnahme beim Beenden hochgeladen
wurde; das abschließende `PATCH` lief dann ins Leer und die Aufnahme wurde verworfen.

- `/api/meditation/sessions` mischt die migrierten Vault-Sitzungen (`archived: true`,
  inklusive Notiz, Kommentaren, Aufnahmen und `rawPath`) schreibgeschützt unter die
  Legacy-Sitzungen (`archived: false`). Limit/Sortierung gelten für die gemischte Liste.
  `/api/meditation/stats` und `/api/stats/meditation` zählen Archivsitzungen und
  -kommentare mit (owner-only; `scope=all` bleibt unverändert ausgeschlossen).
  Schreibzugriffe auf archivierte Sitzungen bleiben `404`; nach dem Cleanup bleiben
  Archiv und Aufnahmen lesbar.
- Laufende Sitzungen (`meditation_sessions.ended_at IS NULL`) sind **keine**
  Migrationskandidaten – weder im Auto- noch im manuellen Lauf. Der Client beendet beim
  Abschluss zuerst die Aufnahme (inklusive Upload der `recordings`-Zeile) und aktualisiert
  erst danach die Sitzung; ein Fehler beim Sitzungs-PATCH verhindert den
  Aufnahmeabschluss nicht mehr.
- Vor dem Start einer Meditation mit Aufnahme prüft der Client das Mikrofon mit einer
  kurzen Testaufnahme (~0,6 s) und meldet fehlende Berechtigung/Format-/Gerätefehler
  vor dem Start. Ein fehlgeschlagener Test verhindert den Start mit Aufnahme; die
  Meditation kann ohne Aufnahme gestartet werden.
