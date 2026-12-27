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

## Teil 2 – Server-Backends, Queue und Rohtranskripte (umgesetzt)

### Datenmodell (Migration 0027, `SCHEMA_VERSION = 25`)

- `user_audio_settings`: `backend` (`saia` | `local` | `parakeet`), `local_endpoint`,
  `local_model` (Default `whisper-1`), `diarize` (Default true), `parakeet_enabled`
  (Default false), `prompt` (max. 500 Zeichen), `updated_at`.
- `transcript_revisions`: append-only Verweise auf unveränderliche Rohtranskripte
  (`recording_id`, `revision`, `raw_path`, `backend`, `model`, `provider_request_id`).
- `recordings.backend`/`privacy` sind jetzt aktiv; Bestandsaufnahmen bleiben
  `parakeet`/`local_only`. Neue Aufnahmen ohne eigenen GWDG-Key bleiben aus
  Kompatibilitätsgründen beim lokalen Parakeet-Weg; mit GWDG-Key ist SAIA der Default.
  Ohne Key/Endpunkt und mit inkompatiblem Format (z. B. M4A) liefert die Anlage einen
  klaren Fehler (`AUDIO_BACKEND_INCOMPATIBLE`).

### Audio-Einstellungen (`audioSettings.service.ts`)

- Default-Auflösung, Endpunkt-Validierung (nur http/https, keine Zugangsdaten/Query,
  localhost/private Netze/kurze Docker-Namen; öffentliche Hosts und `169.254.0.0/16`
  werden abgelehnt), Backend-Verfügbarkeit (SAIA → GWDG-Key; lokal → Endpunkt; Parakeet →
  explizit aktiviert und nur Ogg/WebM).
- `GET/PUT /api/transcription/audio-settings`; `PUT /api/recordings/:id/transcription-settings`
  für Backend-/Privacy-Wechsel pro Aufnahme. Ein Wechsel setzt den Job zurück (pending,
  `attempts=0`, `epoch+1`), sodass ein laufender Worker sein Ergebnis verwirft.
- **Local-only-Deckel:** `privacy=local_only` verbietet SAIA dauerhaft; `local_only→cloud`
  liefert `409 AUDIO_PRIVACY_LOCKED`. Cloud→local ist erlaubt; `saia + local_only` wird
  abgelehnt. Der Server prüft zusätzlich in der Queue vor jedem Cloud-Aufruf.
- Neuanlage (`POST /api/recordings`, Notiz-Route) akzeptiert optionale `backend`/`privacy`-
  Overrides und gibt `backend`/`privacy` in der Antwort zurück.

### ffmpeg-Vorverarbeitung (`audioPreprocess.ts`)

- `ffmpeg` als Systemwerkzeug (`FFMPEG_PATH`, Default `ffmpeg`; im Docker-Runtime-Image
  installiert), Aufruf ausschließlich per `execFile` (keine Shell).
- Normalisierung auf 16 kHz Mono WAV, `silencedetect=noise=-35dB:d=0.8`, Zusammenbau der
  nicht-stillen Abschnitte zu einer abgeleiteten FLAC-ASR-Datei. Bei fehlender Dauer oder
  wenn Kürzen fast alles entfernen würde, wird das vollständige normalisierte Audio genutzt.
- `TrimInterval[]` mappt ASR-Zeitstempel auf Original-Zeit (`mapTrimmedToOriginalMs`);
  Originaldatei bleibt unverändert für Playback/Archiv. Temporäres Arbeitsverzeichnis wird
  immer aufgeräumt; fehlendes ffmpeg → klarer `AUDIO_FFMPEG_MISSING`-Fehler.

### SAIA-/Sidecar-Adapter (`audioAdapters.ts`)

- **SAIA:** `POST https://saia.gwdg.de/v1/audio/transcriptions`, multipart, eigener GWDG-Key
  (nie geloggt), `whisper-large-v3`, Fallback `whisper-large-v2` nur bei 400/404/409/422 mit
  Modell-Hinweis (nicht bei 401/429/5xx), `verbose_json`, `segments[].{start,end,text,speaker}`,
  `diarize`, `prompt`, `language`. Speaker-Prefixe im Text werden bei vorhandenem
  `speaker`-Feld entfernt. Jeder HTTP-Aufruf (inkl. Fallback) läuft über das globale
  Token-Bucket/Tagesbudget aus Modul A (`acquireAiProviderRequest(userId,"gwdg")`).
- **Lokaler Sidecar:** `POST <endpoint>/audio/transcriptions`, kein Authorization-Header,
  Modell aus den Einstellungen, kein Cloud-Fallback. Reine `text`-Antworten werden zu
  einem Segment (0–Dauer) ergänzt.
- Fehler: 401/403 → `AUDIO_AUTH_FAILED` (nicht retryable, ohne Key-Leak), 429 →
  `AUDIO_RATE_LIMITED` mit `Retry-After`/`x-should-retry`, 5xx/Netz/Timeout → retryable,
  sonstige 4xx → `AUDIO_UPSTREAM_REJECTED`. Nachrichten werden redigiert und gekürzt.

### Audio-Queue (`audioQueue.ts`)

- Verarbeitet ausschließlich `transcription_jobs` mit `recordings.backend IN ('saia','local')`
  und `recordings.status='ready'`; Browser (`claimJob`) und Parakeet-Nachtlauf
  (`listServerQueue`, Retry-Pfad) beanspruchen nur `backend='parakeet'`. `startAudioQueue`/
  `stopAudioQueue` sind in `index.ts` verdrahtet; `recoverInterruptedAudioJobs` reiht hängende
  Remote-Jobs beim Start wieder ein.
- Ein Worker, sequenziell. Claim setzt `running`, `epoch+1`, `attempts+1`, `claimedBy=backend`.
  Nach jedem `await` wird geprüft, ob Job-Epoch/Backend/Privacy noch aktuell sind; sonst wird
  das Ergebnis verworfen.
- Retry nur bei retryable Fehlern bis `AUDIO_MAX_ATTEMPTS` (Default 3); `Retry-After` wird
  beachtet (über `AI_MAX_RETRY_AFTER_SEC` hinaus → sofort failed). Tagesbudget-/Auth-Fehler
  sind nicht retryable.
- Ergebnis: Rohtranskript-Revision `raw/transcripts/YYYY/…_<recordingId>_r<n>.md` (write-once,
  Frontmatter mit Backend/Modell/Provider-ID/Revision/Trim-Flag, Zeitzeilen mit Speaker),
  `transcript_revisions`-Eintrag, `recordings.transcript_raw_path/backend_model/
  provider_request_id`, Index-Rebuild (FTS findet Transkripte). Bearbeitbare Segmente werden
  nur eingefügt, wenn noch keine existieren; **Re-Transkription überschreibt keine Edits**.
  Die vorherige Rohrevision bleibt unverändert erhalten.
- Test-Seam: `configureAudioQueueForTests({preprocess, saia, local, acquire, maxAttempts,
  pollMs})`, `runAudioQueueOnce`, `resetAudioQueueForTests`.

### UI (Audio-Einstellungen)

- `web/src/api/audioSettingsApi.ts` und `web/src/components/settings/AudioSettingsSection.tsx`:
  Backend-Auswahl (SAIA/lokal/Parakeet), SAIA-Hinweis bei fehlendem GWDG-Key, Endpunkt-URL,
  Modell, „Parakeet aktivieren“, Diarisierung, Vokabular-Prompt, Speichern/Verwerfen,
  Fehler-/Erfolgsmeldungen; in `SettingsPage` zwischen KI und Vault eingebunden.

### Verifikation Teil 2

| Prüfung | Ergebnis |
|---|---|
| `cd server && npm run build` | erfolgreich |
| `cd server && npm test` | **342/342 Tests in 30 Dateien grün** |
| `cd web && npm run build` | `tsc -b` + Vite + PWA erfolgreich |
| `test/audio-settings.test.ts` (2) | Defaults/Fallback, GWDG-Key-Pflicht, Endpunkt-Validierung (öffentliche/metadata/credentials/query abgelehnt), Backend-/Prompt-Speicherung, Ableitung neuer Aufnahmen, Local-only-Deckel, Job-Reset mit Epoch, Fremdzugriff 404, Parakeet-Aktivierung/Format |
| `test/audio-pipeline.test.ts` (9) | SAIA-Request/Felder/Speaker-Mapping, v3→v2-Fallback nur bei Modellfehler, 401 ohne Key-Leak, 429 Retry-After, lokaler Sidecar ohne Auth, `silencedetect`-Parsing/Trim-Mapping, echter ffmpeg-Lauf mit synthetischem Audio, SAIA-Queue inkl. Rohtranskript/Trim-Rückabbildung/Editschutz/Revisionen, lokale Queue + Local-only-Deckel + Parakeet-Isolation, Retry-Bis-Limit/Nicht-Retryable/Recovery |
| `test/migration.test.ts` (30) | 0027-Schema + Rückbau in Bestandstests |
| ffmpeg | auf dem Entwicklungsrechner vorhanden; Integrationstest mit synthetischem WAV (1 s Stille, 1 s Sinus, 1 s Stille) grün |

## Teil 2b – noch offen

1. **Client-Recorder/Upload:** MIME-Kaskade `audio/webm;codecs=opus` → `audio/webm` →
   `audio/mp4`, Dateiendung passend, Secure-Context-Prüfung mit klarer Meldung,
   `AudioContext.resume()` im User-Click, IndexedDB-first (Blob vollständig vor Upload),
   idempotenter Upload mit Fortschritt/Resume/Retry ohne Datenverlust, Datei-Upload für
   `.m4a/.mp3/.wav/.ogg/.webm/.flac`, Offline nur bei bereits geöffneter Sitzung.
2. **Aufnahme-UI/Backend-Anzeige:** Backend/Privacy pro Aufnahme anzeigen und wechseln
   (`PUT /api/recordings/:id/transcription-settings`), Rohtranskript vs. bearbeitetes
   Transkript sichtbar machen; `AudioPage`/`RecordingView` an neue Queue/Backends anbinden.
3. **Parakeet-Rohtranskripte:** Geräte-Parakeet schreibt weiterhin nur bearbeitbare Segmente;
   optional später ebenfalls eine Rohrevision erzeugen.
4. **Tests/Doku:** clientseitige Format-/Retry-/IndexedDB-Tests, ggf. Browser-Smoke,
   Live-Smoke SAIA mit synthetischem Audio (nur lokaler DSH-Key, nie ausgeben),
   Docker-/ARM64-Smoke mit ffmpeg (Phase 7).

## Nächster Schritt

Teil 2b: Client-Recorder (MIME-Kaskade, Secure Context, IndexedDB-first, Resume/Retry,
Datei-Upload), Backend-/Privacy-Anzeige und -Wechsel in der Aufnahme-UI sowie
Rohtranskript-/Edit-Ansicht; danach Phase 4 final verifizieren und committen.
