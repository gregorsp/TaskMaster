# Phase 4 – Audio-Pipeline: Umsetzungsstand

**Datum:** 2026-12-27

**Branch:** `feat/private-ai-vault`

**Grundlage:** [Phase-0-Bericht](phase-0-audit-und-entscheidungen.md), [ADR 0006](../adr/0006-vault-fundament.md), [SAIA-Smoke-Tests](saia-smoke-test-results.md)

Phase 4 wird in mehreren, jeweils getesteten Schnitten umgesetzt. Dieses Dokument
beschreibt den aktuellen Stand und die noch offenen Punkte.

## Teil 1 – Vault-Ablage für Audio, Dedupe/GC und Alt-Audio-Migration (umgesetzt)

### Datenmodell (Migration 0026, `SCHEMA_VERSION = 24`)

- `recordings` erweitert um:
  - `raw_path` – Vault-relativer Pfad des unveränderlichen Originals (`raw/audio/YYYY/YYYY-MM-DD_HHmmss_<recordingId>.<ext>`)
  - `sha256` – SHA-256 des Originals
  - `backend` – `parakeet` (Default für Bestand) | `saia` | `local` (Backend-Wahl folgt in Teil 2)
  - `privacy` – `local_only` (Default) | `cloud` („Nur lokal“-Deckel folgt in Teil 2)
  - `backend_model`, `provider_request_id` – für spätere Backend-Läufe
  - `transcript_raw_path` – Vault-Pfad des unveränderlichen Rohtranskripts
- `vault_audio_blobs`: `(user_id, sha256)` → `raw_path`, `byte_size`, `mime_type`, `ref_count`, `created_at`. Dedupe ausschließlich innerhalb eines Nutzers; Refcount 0 → GC.
- `vault_migration_runs` um `audio_migrated` / `audio_failed` ergänzt.

### Ablage und Lebenszyklus (`vault.audio.ts`)

- **Upload-Abschluss:** `completeRecording` liest die Staging-Datei aus `AUDIO_DIR`, ruft
  `attachRecordingBlob` auf und entfernt danach die Staging-Datei. `attachRecordingBlob`
  legt identische Blobs nur einmal an (Dedupe über SHA-256), verknüpft die Aufnahme und
  erhöht den Referenzzähler in einer DB-Transaktion; Wiederholungsaufrufe sind idempotent.
- **Write-once/SHA-256:** Die Originaldatei wird ausschließlich über `writeRaw` angelegt
  (`kind: "audio"`, `sourceId: recordingId`) und steht mit SHA-256 im Manifest.
- **Dedupe/GC:** Mehrere Aufnahmen desselben Nutzers mit identischem Inhalt zeigen auf
  dieselbe Rohdatei. `releaseRecordingStorage` dekrementiert den Refcount; bei 0 werden
  Blob-Zeile, Rohdatei und Manifest-Eintrag entfernt (`deleteRawFile`). Nutzer sind strikt
  getrennt; identische Bytes zweier Nutzer ergeben zwei Dateien.
- **Löschpfade:** `deleteRecordingsForOwner` (Tagebuch, Meditation), `notes.service.deleteNote`
  (Notizen) und `deleteUser` (gesamtes Vault-Verzeichnis) berücksichtigen die neue Ablage.
- **Wiedergabe:** `recordings.audio.routes.ts` löst den Pfad über `resolveRecordingFilePath`
  auf (Vault bevorzugt, Legacy-Fallback). Signiertes Playback-Token, Range und `no-store`
  bleiben unverändert. Der nächtliche Parakeet-Lauf (`runner.ts`) liest ebenfalls den
  Vault-Pfad.
- **MIME/Endungen:** `extensionForAudioMimeType` unterstützt `webm`, `ogg`, `m4a`, `mp3`,
  `wav`, `flac`; unsupported → `400 UNSUPPORTED_AUDIO_TYPE`. Die Chunk-Upload-API bleibt
  für die Staging-Phase bestehen.
- **Backend-Trennung vorbereitet:** `claimJob`, `listServerQueue` und der Retry-Pfad
  beanspruchen nur Jobs mit `recordings.backend = 'parakeet'`. Bestandsaufnahmen erhalten
  `backend = 'parakeet'`, `privacy = 'local_only'`; neue Aufnahmen verwenden bis zur
  Backend-Wahl ebenfalls diese Defaults.

### Migration der Alt-Audios und -Transkripte (`vault.migration.ts`)

- Ein Migrationslauf beginnt mit `migrateLegacyAudio(userId)`: Für jede Altaufnahme ohne
  Vault-Original wird die Datei aus `AUDIO_DIR` gelesen, dedupliziert/write-once in den
  Vault überführt und die Altdatei entfernt. Fehlt die Altdatei, wird der Eintrag als
  `audioFailed` gezählt; die Textmigration läuft weiter.
- Bestehende `transcript_segments` werden als unveränderliches Rohtranskript
  `raw/transcripts/YYYY/YYYY-MM-DD_HHmmss_<recordingId>.md` abgelegt (`kind: transcript`,
  `recording_id`, `backend`, `model`, `language`, Zeitstempel-Zeilen). Das bearbeitbare
  Transkript bleibt in `transcript_segments`; `recordings.transcript_raw_path` verweist auf
  die Rohdatei. Das Rohtranskript wird vom FTS5-Index erfasst und ist durchsuchbar.
- Nach dem Audio-Schritt wird die Kandidatenliste neu geplant: Einträge mit Aufnahmen sind
  nicht mehr `deferred`, sondern werden im selben Lauf migriert (Frontmatter `recordings`
  mit den Aufnahme-IDs). Einträge, deren Aufnahmen fehlen, bleiben sichtbar und werden
  nicht migriert.
- **Cleanup:** löst nur noch die alten Inhaltstabellen (Notiz/Tagebuch/Meditation inkl.
  Kommentare). `recordings`-Zeilen, `transcription_jobs`, `transcript_segments` sowie
  Vault-Originale und Rohtranskripte bleiben als Metadaten/Transkripte erhalten; Aufnahmen
  bleiben nach dem Cleanup abspielbar. Einträge mit noch nicht migrierten Aufnahmen werden
  übersprungen.
- **Status:** `recordings` liefert `{ total, migrated, remaining, deferred: false }`;
  `deferred` in den Textdomänen zählt nur Einträge mit noch nicht migrierten Aufnahmen.
  `run.audioMigrated` / `run.audioFailed` zeigen das Audio-Ergebnis.
- **UI:** Das Migrationszentrum erklärt, dass Einträge mit Aufnahmen beim nächsten Lauf
  samt Original und Transkript überführt werden; „Jetzt in den Vault migrieren“ ist auch
  aktiv, wenn nur Aufnahmen ausstehen; das Ergebnis nennt migrierte/fehlgeschlagene
  Aufnahmen.

### Verifikation Teil 1

| Prüfung | Ergebnis |
|---|---|
| `cd server && npm run build` | erfolgreich |
| `cd server && npm test` | **330/330 Tests in 28 Dateien grün** (20 s Testtimeout in `vitest.config.ts`) |
| `cd web && npm run build` | `tsc -b` + Vite + PWA erfolgreich |
| `test/vault-audio.test.ts` (6) | Vault-Ablage, Manifest/SHA-256, Playback, Dedupe/Refcount/GC, Nutzertrennung, MIME-Endungen, Alt-Audio-/Transkript-Migration inkl. Cleanup + Abspielbarkeit, fehlende Dateien, unberührte Vault-Aufnahmen |
| `test/migration.test.ts` (29) | 0026-Schema/Defaults + Rückbau in Bestandstests |
| Angepasste Tests | `security.test.ts` prüft Ablage im Vault statt `AUDIO_DIR`; `transcription-server.test.ts` nutzt unterschiedliche Bytes für den Fehlerfall (Dedupe) |
| `test/transcription-server.test.ts` (20), `audio-overview.test.ts` (30) | weiterhin grün; `claimJob`/Server-Queue/Retry nur für Parakeet |

Bekannter Hinweis: Die Test-Suite enthält nun mehr dateisystem- und git-lastige Vault-Tests;
der Standard-Timeout von 5 s war unter 4 parallelen Workern zu knapp (`vitest.config.ts`:
`testTimeout`/`hookTimeout` 20 s).

## Teil 2 – noch offen

1. **Per-User-Audio-Einstellungen und Backend-Wahl:** `user_audio_settings` (Backend `saia`
   Default | `local` | `parakeet` inaktiv per Default), lokalem Endpoint/Modell, Diarize-Option,
   API + Settings-UI. Neue Aufnahmen erhalten Backend/Privacy aus der Nutzerwahl;
   `privacy = local_only` ist ein harter serverseitiger Deckel (Queue/Claim/Upload lehnen
   Cloud-Backends ab). Pro Aufnahme kann zwischen freigeschalteten Backends gewechselt werden.
2. **SAIA-Whisper-Adapter:** `POST https://saia.gwdg.de/v1/audio/transcriptions`, multipart,
   per-Nutzer-GWDG-Key, `whisper-large-v3`, Fallback `whisper-large-v2` nur bei nachweislich
   nicht verfügbarem Modell, `verbose_json`, `segments[].{start,end,text,speaker}`,
   `diarize`, Vokabular-`prompt`, `language`; Fehler-/429-Handling aus Modul A; Key nie loggen.
3. **Lokaler OpenAI-kompatibler Sidecar-Adapter:** konfigurierbarer Endpoint/Modell,
   multipart, kein Cloud-Fallback, Server-Queue.
4. **ffmpeg/VAD:** 16 kHz Mono, Stille-Entfernung (`silencedetect`/VAD), abgeleitete ASR-Datei
   (WAV/FLAC), Trim-Mapping zurück auf Original-Zeitstempel; Original bleibt für Playback.
   `ffmpeg` als Systemwerkzeug (Dockerfile/Compose/Doku); fehlendes ffmpeg mit klarer
   Fehlermeldung.
5. **Server-Queue für Remote-Backends:** persistente Verarbeitung von `transcription_jobs`
   mit `backend IN ('saia','local')`, Token-Bucket/Tagesbudget aus Modul A, Retries/Backoff,
   harte „Nur lokal“-Prüfung bei Claim/Queue, keine Browser-Claims; Ergebnis schreibt
   Rohtranskript (write-once, neue Revision) und bearbeitbare Segmente nur, wenn keine
   Nutzer-Edits vorliegen; `backend_model`, `provider_request_id`, `transcript_raw_path`
   setzen; bestehende Parakeet-Pfade bleiben erhalten.
6. **Rohtranskript vs. Edit bei Re-Transkription:** Edits nicht überschreiben; Raw-Revisionen
   append-only; API/UI zur Anzeige/Übernahme.
7. **Client:** MIME-Kaskade `audio/webm;codecs=opus` → `audio/webm` → `audio/mp4`,
   Dateiendung passend, Secure-Context-Prüfung, `AudioContext.resume()` im User-Click,
   IndexedDB-first (Blob vollständig vor Upload), idempotenter Upload mit Fortschritt/Resume/
   Retry, Datei-Upload für `.m4a/.mp3/.wav/.ogg/.webm/.flac`, Offline nur bei bereits
   geöffneter Sitzung.
8. **UI:** Audio-Backend-Einstellungen (SAIA/lokal/Parakeet, Warnhinweise, lokale URL),
   Aufnahme-/Upload-Flows mit Fortschritt/Retry, Anzeige von Backend/Privacy pro Aufnahme,
   Wechsel pro Aufnahme, Rohtranskript-/Edit-Unterscheidung.
9. **Tests/Doku:** Adapter-Mocks für SAIA/lokal, Privacy-Hard-Ceiling-Tests, Queue-/Retry-/
   Budget-Tests, ffmpeg-Mock/Temp-WAV-Tests, Rohtranskript-Revisionstests, clientseitige
   Format-/Retry-Tests; ADR 0007, README/AGENTS/.env/Dockerfile; ggf. Live-Smoke mit
   synthetischem Audio (nur lokaler DSH-Key, nie ausgeben).

## Nächster Schritt

Teil 2 mit per-User-Audio-Settings, ffmpeg-Vorverarbeitung und den SAIA-/Sidecar-Adaptern
sowie der persistenten Server-Queue fortsetzen; danach Client/UI und Tests/Doku.
