# Betrieb: Backup, Restore und Löschgrenzen (Purge)

**Stand:** 2026-12-27 (Phase 7) · **Gültig für:** TaskMaster v1, Schema 26

Dieses Runbook beschreibt, welche Daten wo liegen, wie ein konsistentes Backup
erstellt und wiederhergestellt wird und welche Löschgrenzen gelten. Es ist die
verbindliche Betriebsreferenz; die Kurzfassung steht in der [README](../../README.md#backup).

> **Schutzgrenze:** DB, Vault, Audio, Avatare, Backups und Migrationsbackups liegen
> **im Klartext** auf dem Host bzw. im Docker-Volume. Die App schützt sie über Login,
> Owner-Only-APIs und Admin-Ausschluss, nicht durch Verschlüsselung at rest. Gesicherte
> Kopien müssen wie die Produktivdaten geschützt (z. B. verschlüsseltes Backup-Ziel,
> restriktive Dateirechte) und nach Aufbewahrungsbedarf gelöscht werden.

## 1. Wo liegen welche Daten?

| Datum | Ort (Container / Default) | Hinweise |
|---|---|---|
| Hauptdatenbank | `DB_PATH` → `/app/data/taskmaster.db` | sql.js hält die DB im Speicher; Auto-Save alle **5 s** und beim Graceful Shutdown. Enthält Nutzer, Aufgaben, Alt-Notizen/-Tagebuch/-Meditation, Aufnahme-Metadaten, KI-Keys (AES-256-GCM), AI-Queue, Task-Agent-Vorschläge, Migrationsstatus. |
| Privater Vault | `VAULT_DIR` → `/app/data/vault/users/<userId>/` | `raw/` (Notizen, Tagebuch, Meditation, Audio, Transkripte, Reflexionen, Dokumente; write-once + `.manifest.jsonl`), `wiki/` + `reviews/` (abgeleitet, Git-versioniert, inkl. `wiki/.compiler-state.json`, `wiki/.entity-registry.json` und `wiki/.knowledge/{distillates,wiki-pages,corrections}.json`), `index/vault-index.sqlite` (FTS5, **rebuildbar**), `.git/`. Pro Nutzer getrennt. |
| Audio-Staging / Alt-Audio | `AUDIO_DIR` → `/app/data/audio/` | Chunk-Uploads vor Abschluss sowie noch nicht in den Vault migrierte Alt-Aufnahmen (`<recordingId>.<ext>`). Nach Vault-Umzug wird die Staging-Datei entfernt. |
| Avatare | `<DB_PATH-Verzeichnis>/avatars/` | Profilbilder (`*_original.*`, `*_thumb.*`). |
| Modell | `MODEL_DIR` → `/app/data/models/` | Optionales Parakeet-Modell (~670 MB), **wiederherstellbar** (erneuter Download), muss nicht zwingend ins Backup. |
| Migrationsbackups | `BACKUP_DIR` → `/app/data/backups/` | Nur die **DB** vor einer Migration (`taskmaster-backup-<ISO>.db`, Aufbewahrung `BACKUP_KEEP`, Default 5). Kein vollständiges Backup; kann bereits gelöschte Inhalte enthalten. |
| KI-Metadaten | in der DB | API-Keys verschlüsselt; der Schlüssel wird aus `JWT_SECRET` abgeleitet (`sha256("<JWT_SECRET>:taskmaster-ai-key-v1")`). Ein anderes `JWT_SECRET` macht gespeicherte KI-Keys unlesbar (Neueingabe nötig) und invalidiert bestehende Tokens/Playback-URLs. |
| AI-Queue | `ai_jobs` / `ai_daily_usage` in der DB | Verschlüsselte Prompts werden nach Abschluss/endgültigem Fehler gelöscht; Ergebnisse und abgeschlossene Jobs nach 24 h bereinigt. Tagesbudget-Zähler bleiben. |

Nicht von der App verwaltet: `prodbackup/` im Repo-Stamm (gitignoriert) oder andere
manuelle Kopien. Solche Altbestände sind Klartextkopien und müssen separat geschützt,
auf Aktualität geprüft und nach Bedarf gelöscht werden.

## 2. Backup

### Empfohlen: vollständiges Daten-Volume im Ruhezustand

Ein konsistentes Backup umfasst **das gesamte Datenverzeichnis** (`/app/data`: DB,
Vault, Audio, Avatare, optional Modell) – nicht nur die DB. Der Vault wird direkt
geschrieben, die DB aber erst beim nächsten Auto-Save (≤ 5 s) oder beim Graceful
Shutdown. Für einen sauberen Schnitt den Container kurz stoppen:

```bash
# 1) Container stoppen (Graceful Shutdown schreibt die DB; Container bleibt gestoppt)
docker compose stop taskmaster

# 2) Daten-Volume sichern (Beispiel: Archiv im aktuellen Verzeichnis)
docker run --rm \
  -v taskmaster_data:/app/data \
  -v "$(pwd):/backup" \
  alpine tar czf /backup/taskmaster-backup-$(date +%F).tgz -C /app/data .

# 3) Container wieder starten
docker compose start taskmaster
```

Bei Bind-Mount statt Named Volume entsprechend das Host-Verzeichnis kopieren.
Alternativ `restic`/`borg`/`rsync --delete` auf ein verschlüsseltes Ziel verwenden.
Ohne Stopp-Container ist ein Backup **nicht** transaktional: DB und Dateien können
bis zu 5 s auseinanderliegen (z. B. DB kennt eine Aufnahme noch nicht, Datei ist
schon da – oder umgekehrt). Der Index ist rebuildbar; im Zweifel nach dem Restore
neu aufbauen.

### Bare Metal / Entwicklungsbetrieb

Prozess mit `SIGINT`/`SIGTERM` beenden (Graceful Shutdown schreibt die DB), dann
das Verzeichnis um `DB_PATH` herum kopieren (`taskmaster.db`, `vault/`, `audio/`,
`avatars/`, `backups/`). `:memory:`-Instanzen (Tests) haben keine persistente DB.

### Aufbewahrung und Schutz

- Backups enthalten **alles im Klartext**, einschließlich gelöschter Inhalte, die zum
  Backup-Zeitpunkt noch existierten. Aufbewahrung bewusst festlegen (z. B. 7 täglich,
  4 wöchentlich, 3 monatlich) und alte Stände löschen.
- Auf verschlüsselte Ziele schreiben (z. B. `restic`/`age`/`gpg`) oder Dateirechte
  restriktiv setzen; Backups nicht ins Repo legen.
- `BACKUP_KEEP` steuert nur die automatischen **Migrationsbackups** der DB.
- Ein Restore-Test sollte regelmäßig in einer Wegwerf-Umgebung erfolgen (siehe unten).

## 3. Restore

### Vollständiger Restore (Disaster Recovery)

```bash
# 1) Container stoppen und aktuelle Daten als Sicherheitskopie beiseitelegen
docker compose stop taskmaster
docker run --rm -v taskmaster_data:/app/data -v "$(pwd):/backup" \
  alpine sh -c 'cd /app/data && tar czf /backup/pre-restore-$(date +%Y%m%d-%H%M%S).tgz .'

# 2) Ziel-Volume leeren und Archiv einspielen
docker run --rm -v taskmaster_data:/app/data -v "$(pwd):/backup" \
  alpine sh -c 'rm -rf /app/data/* /app/data/.[!.]* /app/data/..?* 2>/dev/null || true; tar xzf /backup/taskmaster-backup-JJJJ-MM-TT.tgz -C /app/data'

# 3) Starten (gleiches JWT_SECRET wie beim Backup; AUTO_MIGRATE ggf. false lassen)
docker compose start taskmaster
```

- **Gleiches `JWT_SECRET`** (und `PLAYBACK_TOKEN_SECRET`, falls gesetzt) verwenden:
  sonst sind gespeicherte KI-Keys unlesbar, alte Sessions/Playback-URLs ungültig und
  ein Restore auf einem neuen Host erscheint wie ein Secret-Wechsel. Die Daten selbst
  sind nicht an das Secret gebunden.
- Wurde das Backup mit älterem Schema erstellt, startet der Server bei
  `AUTO_MIGRATE=false` im Wartungsmodus: als Admin anmelden und die Migration über
  die `MigrationPage` auslösen (erstellt vorher ein DB-Migrationsbackup). Bei
  `AUTO_MIGRATE=true` passiert dies automatisch.
- Der **Suchindex** ist nicht kritisch: fehlt er oder ist er beschädigt, wird er beim
  nächsten Rebuild/Write neu erzeugt (`POST /api/vault/index/rebuild`). Der Git-Ordner
  unter `vault/users/<id>/.git` sollte mitgesichert werden, ist aber nicht für den
  Betrieb erforderlich.
- **Nur DB-Migrationsbackup** (`BACKUP_DIR/taskmaster-backup-*.db`): eignet sich nur zur
  Fehlerbehebung einer fehlgeschlagenen Migration (DB zurückdrehen). Es ist kein
  vollständiges Backup: Vault-/Audio-Dateien, die nach dem Backup entstanden, bleiben
  liegen und passen dann nicht zur DB. Dateien und DB immer gemeinsam wiederherstellen.

### Prüfcheckliste nach dem Restore

1. `GET /api/health` → `status: "ok"`, `schemaVersion: 26`, `migrationRequired: false`
   (bzw. Maintenance-UI, falls Migration nötig).
2. Als Admin einloggen; Nutzer und Aufgaben sichtbar.
3. `POST /api/vault/verify` (Einstellungen → Vault-Migrationszentrum oder API) →
   `ok: true` (nur `raw/`-Manifest; Dateien vorhanden, Größen/Hashes korrekt).
4. `GET /api/vault/wiki/status` → `compiled: true`, `stale: false`; eine Wiki-Seite
   öffnen. Bei Bedarf neu kompilieren.
5. `GET /api/vault/search?q=…` oder `POST /api/vault/index/rebuild` → Suche liefert
   Treffer; Reflexionen in `/reflection` sichtbar.
6. Stichprobe Audio: Aufnahme abspielbar; bei Alt-Aufnahmen Status im
   Migrationszentrum prüfen; ggf. Migration erneut anstoßen (idempotent).
7. KI-Key: KI-Einstellungen prüfen; bei geändertem `JWT_SECRET` Schlüssel neu hinterlegen.
8. `docker compose logs taskmaster` auf Fehler prüfen.

### Verifizierter Restore-Smoke (Phase 7)

In temporärer Umgebung mit dem gebauten Server (`dist/index.js`, `NODE_ENV=production`,
Schema 26) durchgeführt:

1. Server auf leerem Datenverzeichnis gestartet, Admin-Login, Altdaten-Notiz über die
   API, Vault-Notiz mit `#Teamarbeit`, Wiki kompiliert (12 Seiten inkl. Theme-Seite).
2. DB-Auto-Save abgewartet, Server beendet; Datenverzeichnis komplett in ein
   Backup-Verzeichnis kopiert; Original-Datenverzeichnis gelöscht; Backup zurückkopiert.
3. Server auf den wiederhergestellten Daten gestartet: `/api/health` Schema 26 ohne
   Migrationsbedarf; Admin-Login erfolgreich; Altdaten-Liste (1 Notiz) und
   Vault-Notizen (1) vorhanden; Wiki `compiled: true, stale: false`, 12 Seiten,
   Theme-Seite lesbar (200); `POST /api/vault/verify` → `ok: true`.

## 4. Löschen und Löschgrenzen (Purge)

### Kontolöschung (`DELETE /api/users/:id`, nur Admin, letzter Admin geschützt)

Seit Phase 7 werden **alle** nutzerbezogenen Daten in einer DB-Transaktion entfernt
und danach die Dateien gelöscht:

- Eigene Aufgaben samt Assignees, Kategorien-/Kontext-Zuordnungen, Events,
  Occurrences und Links; Aufgaben **anderer** Nutzer bleiben bestehen: die
  Mitgliedschaft und Kommentare des gelöschten Kontos werden entfernt,
  `completedById` auf `NULL` gesetzt und fremde Unteraufgaben eines gelöschten
  Projekts zu eigenständigen Aufgaben (`parentId = NULL`) gemacht. Kategorien und
  Kontexte des Kontos werden auch aus fremden Aufgaben gelöst.
- Notizen, Aufnahmen (inkl. Jobs, Segmente, Transkript-Revisionen), Tagebuch
  (Antworten, Fragen, Einträge), Meditation (Sessions, Kommentare), Mindmaps,
  Vorschläge, KI-Keys/-Jobs/-Budget, Audio-Einstellungen, Vault-Metadaten.
- Danach: Profilbild, **Vault-Verzeichnis** des Kontos und die **Audio-Staging-Dateien**
  in `AUDIO_DIR`. Das Löschen erfolgt erst nach erfolgreicher DB-Transaktion.
- **Nicht** gelöscht: fremde Vaults/Daten; Backups, Migrationsbackups und andere
  Kopien, die vor der Löschung entstanden sind; Log-Ausgaben (die App loggt keine
  Inhalte, aber Fehlertexte mit Pfaden möglich).
- Der letzte Admin kann nicht gelöscht werden (`403 LAST_ADMIN`); Nicht-Admins
  erhalten `403`, unbekannte IDs `404`.

### Weitere Löschpfade

- **Tagebucheintrag/-antwort löschen:** entfernt zugehörige Aufnahmen, Jobs, Segmente
  und Dateien (Vault-Roh-Audio oder Staging) – Fehler beim Dateilöschen werden
  gemeldet, nicht verschluckt.
- **Migrations-Cleanup („Altbestand endgültig löschen“):** entfernt nach erneuter
  Hash-Prüfung die verifizierten Alt-Zeilen in Notizen/Tagebuch/Meditation; die
  Vault-Dateien bleiben als Vault-Quellen erhalten. Voraussetzung: keine noch nicht
  migrierten Aufnahmen.
- **Aufnahme-Dedupe/GC:** Beim Löschen einer Aufnahme entfernt die letzte Referenz
  eines Vault-Audio-Blobs die Rohdatei samt Manifest-Eintrag (innerhalb des Nutzers).
  Geteilte Blobs bleiben, solange eine Referenz besteht.
- **Raw-Dateien (Notizen, Tagebuch, Meditation, Reflexionen, Transkripte):** sind
  write-once und werden von der App nicht einzeln gelöscht (Ausnahme: zugehörige
  Audio-/Transkript-Dateien bei Aufnahme-/Eintragslöschung bzw. Account-Löschung).
  Für eine vollständige Bereinigung ist die Kontolöschung der vorgesehene Weg.
  Manuelle Eingriffe ins Dateisystem liegen außerhalb des App-Schutzmodells; danach
  Index neu aufbauen und `verify` prüfen (fehlende Manifest-Dateien melden Fehler).
- **KI-Queue:** Prompts werden nach Abschluss/endgültigem Fehler gelöscht; Ergebnisse
  und abgeschlossene Jobs nach 24 h. Fehlgeschlagene/abgelaufene Task-Agent-Vorschläge
  bleiben bis zur manuellen/automatischen Bereinigung in der DB (Status `expired`).
- **Backups:** enthalten gelöschte Daten weiterhin. Wer eine Löschung auch in Backups
  durchsetzen muss, löscht die betroffenen Sicherungen bzw. nutzt verschlüsselte
  Backups mit Schlüsselvernichtung (Crypto-Shredding). Das ist eine Betriebsaufgabe,
  keine App-Funktion.
- **SSD/CoW/Dateisysteme:** Ein Datei-Löschen ist kein garantiertes sicheres
  Überschreiben; bei strengen Anforderungen Datenträger verschlüsseln und Schlüssel
  verwalten.

### Aufbewahrung (Vorschlag)

| Artefakt | Empfehlung |
|---|---|
| Tägliches Volume-Backup | 7–14 Tage, verschlüsselt, außerhalb des Hosts |
| Wöchentliches Backup | 4–8 Wochen |
| Monatliches Backup | nach Bedarf (z. B. 3–12 Monate) |
| Migrationsbackups (`BACKUP_DIR`) | `BACKUP_KEEP=5` (Default); nach erfolgreicher Migration nicht als Langzeitbackup nutzen |
| `MODEL_DIR` | nicht sichern (Download genügt) |
| `vault/index` | optional; rebuildbar |

## 5. Kurzreferenz Störfälle

| Symptom | Vorgehen |
|---|---|
| Container startet im Wartungsmodus | Normal nach Update: Admin-Login → Migration auslösen (Backup wird erstellt). Nach Restore mit älterem Schema ebenso. |
| Vault-Dateien fehlen nach Restore | Nur DB/Teilbackup eingespielt → vollständiges Datenverzeichnis wiederherstellen; Index neu bauen; `verify` prüfen. |
| Suche liefert nichts | `POST /api/vault/index/rebuild` (oder Indexdatei löschen) – Index ist rebuildbar. |
| KI-Key plötzlich ungültig | `JWT_SECRET` geändert/abweichend → Key in den Einstellungen neu hinterlegen. |
| Wiki-Seite „Konflikt“ | Seite wurde manuell geändert; in `reviews/pending-cards.md` steht das Vorgehen (Änderung in Raw-Quelle oder Seite entfernen + neu kompilieren). |
| Speicher voll | Alte Backups/Migrationsbackups prüfen; `MODEL_DIR` nur bei Server-Transkription nötig; `vault/index` rebuildbar; Audio-Dedupe greift pro Nutzer. |
