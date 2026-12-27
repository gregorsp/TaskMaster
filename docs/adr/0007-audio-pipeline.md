# Audio-Pipeline: Backends, „Nur lokal“-Deckel, Rohrevisionen und Client-Upload

**Datum:** 2026-12-27

**Status:** angenommen (Phase 4)

**Kontext:** [Phase-0-Bericht](../plans/phase-0-audit-und-entscheidungen.md),
[ADR 0002](0002-audio-wird-nie-veraendert.md), [ADR 0003](0003-server-transkription-nachts.md),
[ADR 0006](0006-vault-fundament.md), [Phase-4-Umsetzungsstand](../plans/phase-4-audio-pipeline.md)

## Kontext

Der Bestand transkribiert lokal mit Parakeet (onnxruntime im Browser bzw. nachts auf dem
Server) und unterstützt nur Ogg/WebM-Opus. Phase 4 ergänzt GWDG SAIA Whisper (Cloud,
eigener Nutzer-Key) und einen lokalen OpenAI-kompatiblen Sidecar, eine serverseitige Queue,
ffmpeg-Vorverarbeitung, unveränderliche Rohtranskripte sowie einen formatflexiblen
Client-Recorder mit Offline-Pufferung.

Die Leitplanken aus Phase 0: Audio wird nie verändert; Transkripte werden vom bearbeiteten
Text getrennt; „Nur lokal“ muss serverseitig hart durchgesetzt werden; Audiodaten dürfen nur
mit ausdrücklicher Nutzerwahl an einen Cloud-Anbieter gehen; der Vault bleibt owner-only;
Offline-Aufnahme gilt nur für eine bereits geöffnete, angemeldete Sitzung.

## Entscheidung

### Backends und Defaults

- Drei Backends: `saia` (GWDG Whisper, Cloud), `local` (OpenAI-kompatibler Sidecar im
  lokalen Netz, kein Auth-Header, kein Cloud-Fallback) und `parakeet` (bestehender lokaler
  Weg, nur Ogg/WebM).
- Default pro Nutzer: `saia`, wenn ein eigener GWDG-Key hinterlegt ist; sonst der bisherige
  Parakeet-Weg (Bestandskompatibilität). `local` nur mit konfiguriertem Endpunkt. Parakeet
  ist als explizite Wahl nur nach Aktivierung erlaubt; als automatischer Fallback für
  Bestandsnutzer ohne GWDG-Key/Endpunkt bleibt es verfügbar.
- Neue Aufnahmen erhalten Backend/Privacy aus den Nutzereinstellungen (optionale Overrides
  in `POST /api/recordings`). Ein inkompatibles Format (z. B. M4A mit Parakeet, ohne
  Alternative) liefert `400 AUDIO_BACKEND_INCOMPATIBLE` mit Hinweis auf die Einstellungen.
- Der Sidecar-Endpunkt wird validiert: nur `http`/`https`, keine Zugangsdaten/Query/Fragment,
  nur localhost, private Netze, kurze Docker-Namen und lokale Suffixe; öffentliche Hosts und
  `169.254.0.0/16` werden abgelehnt.

### Local-only als harter Deckel

- `privacy = "local_only"` verbietet SAIA dauerhaft. `local_only → cloud` liefert
  `409 AUDIO_PRIVACY_LOCKED`; `cloud → local_only` ist erlaubt und setzt das Backend auf
  ein lokales um. `saia + local_only` wird bei Anlage und Wechsel abgelehnt.
- Durchgesetzt wird das an drei Stellen: bei der Aufnahme-Anlage, beim Backend-/Privacy-
  Wechsel und in der Audio-Queue vor dem Cloud-Aufruf (inkl. Prüfung von Epoch, Backend und
  Privacy nach jedem `await`). Ein laufender Worker, dessen Aufnahme umgestellt wurde,
  verwirft sein Ergebnis; die Revisionsnummer (`epoch`) wird beim Wechsel erhöht.
- Ein Backend-Wechsel setzt den Job auf `pending`, `attempts=0`, `epoch+1` zurück und plant
  ihn für das neue Backend neu ein.

### SAIA- und Sidecar-Adapter, Queue, Budget

- SAIA: `POST https://saia.gwdg.de/v1/audio/transcriptions`, `whisper-large-v3`, Fallback
  `whisper-large-v2` nur bei nachweislich fehlendem Modell (400/404/409/422 mit
  Modell-Hinweis, nicht bei Auth-/Rate-Limit-/Serverfehlern), `verbose_json`, `diarize`,
  Vokabular-`prompt`, `language`, Speaker-Mapping. Der Nutzer-Key wird nie geloggt oder an
  Clients zurückgegeben; Fehlermeldungen werden redigiert.
- SAIA und Chat teilen sich Token-Bucket und Tagesbudget (`provider = gwdg`), damit Audio
  nicht an der Drosselung vorbei läuft.
- Die Queue verarbeitet ausschließlich `saia`/`local`-Jobs, sequenziell, mit Recovery
  hängender Jobs beim Start. Retry nur bei retryable Fehlern bis `AUDIO_MAX_ATTEMPTS`;
  `Retry-After` wird beachtet (über `AI_MAX_RETRY_AFTER_SEC` hinaus → sofort failed);
  Tagesbudget- und Auth-Fehler sind nicht retryable. Parakeet-Jobs bleiben beim bisherigen
  Geräte-/Nachtpfad (`claimJob`, `listServerQueue`, Retry-Filter auf `backend='parakeet'`).

### ffmpeg-Vorverarbeitung

- `ffmpeg` ist ein Systemwerkzeug (`FFMPEG_PATH`, Default `ffmpeg`; im Docker-Runtime-Image
  installiert), Aufruf nur per `execFile` ohne Shell.
- Normalisierung auf 16 kHz Mono WAV, Stille-Erkennung `silencedetect=noise=-35dB:d=0.8`,
  Zusammenbau der nicht-stillen Abschnitte zu einer abgeleiteten FLAC-Datei für ASR. Das
  Original bleibt für Playback/Archiv unverändert.
- `TrimInterval[]` bildet ASR-Zeitstempel auf die Originalzeit zurück
  (`mapTrimmedToOriginalMs`). Temporäre Verzeichnisse werden immer aufgeräumt; fehlendes
  ffmpeg liefert einen klaren `AUDIO_FFMPEG_MISSING`-Fehler.

### Rohtranskripte und bearbeitbare Segmente

- Jeder Lauf schreibt eine neue write-once Rohrevision
  `raw/transcripts/YYYY/YYYY-MM-DD_HHmmss_<recordingId>_r<n>.md` mit Frontmatter
  (Backend, Modell, Provider-Request-ID, Revision, Trim-Flag) und Zeitzeilen inkl. Speaker;
  dazu ein append-only Eintrag in `transcript_revisions`. `recordings.transcript_raw_path`,
  `backend_model` und `provider_request_id` zeigen auf die letzte Revision.
- Bearbeitbare `transcript_segments` werden nur befüllt, wenn noch keine existieren. Eine
  Re-Transkription überschreibt keine Nutzer-Edits; frühere Rohrevisionen bleiben erhalten.
- `GET /api/recordings/:id/raw-transcript` ist owner-only und liefert `rawPath`, `backend`,
  `model` (Frontmatter der Revision, Fallback auf die Aufnahme-Zeile), `text` und
  `frontmatter`; ohne Rohtranskript `404 RAW_TRANSCRIPT_NOT_FOUND`.
- Der Vault-Index wird nach erfolgreicher Transkription neu gebaut, sodass FTS5 die
  Rohtranskripte findet.

### Client: IndexedDB-first und fortsetzbarer Upload

- MIME-Kaskade `audio/webm;codecs=opus` → `audio/webm` → `audio/mp4`; Secure-Context- und
  `mediaDevices`-Prüfung; `AudioContext.resume()` im User-Click. Während der Aufnahme wird
  nichts an den Server gesendet.
- Beim Stoppen wird die vollständige Aufnahme zuerst in IndexedDB gespeichert
  (`taskmaster-audio` / `pendingRecordings`), erst danach hochgeladen. 1-MiB-Chunks,
  `uploadedSeq`-Fortschritt, idempotente Anlage (Server-ID wird sofort persistiert),
  `409 CHUNK_OUT_OF_ORDER`-Resync über `expectedSeq`; Pending-Eintrag wird erst nach
  erfolgreichem `complete` gelöscht.
- Pending-Einträge tragen die Konto-ID des Aufnehmenden. Synchronisiert wird nur für das
  aktuell angemeldete Konto (bei Login/Refresh und `online`); fremde Einträge bleiben
  liegen, bis das Ursprungskonto wieder angemeldet ist. Das verhindert Cross-Account-
  Upload-Versuche auf gemeinsam genutzten Browsern; serverseitig bleiben Owner-Prüfungen
  die eigentliche Grenze.
- Datei-Upload (`.m4a/.mp3/.wav/.ogg/.webm/.flac`) ist eine bewusste Online-Aktion ohne
  IndexedDB-Puffer.

## Konsequenzen

- **Positiv:** Formatflexibilität (inkl. Safari/MP4) mit lokalen und Cloud-Backends;
  nachvollziehbare Backend-/Privacy-Wahl pro Aufnahme; „Nur lokal“ ist nicht durch einen
  Client-Trick umgehbar; Roh- und Edit-Transkript sind sauber getrennt; Aufnahmen gehen
  beim Stoppen nicht durch einen Verbindungsabbruch verloren; die Queue ist persistent und
  respektiert das gemeinsame Tagesbudget.
- **Kosten/Risiken:** `ffmpeg` ist eine zusätzliche Systemabhängigkeit im Container;
  fehlt es, schlagen nur die Remote-Backends mit klarer Meldung fehl. Pending-Aufnahmen
  liegen unverschlüsselt in IndexedDB und sind geräte-/browsergebunden; ein Kaltstart ohne
  Netz, eine Pending-Verwaltungs-UI, Cross-Tab-Locks und fortsetzbare Datei-Uploads sind
  nicht Teil dieser Stufe. Ohne GWDG-Key und ohne Sidecar bleibt Parakeet auf Ogg/WebM
  beschränkt (Safari-MP4 schlägt dann mit Hinweis fehl). Der Geräte-Parakeet-Pfad erzeugt
  weiterhin keine Rohrevision.
- **Datenschutz:** Cloud-Transkription erfolgt nur bei `privacy = "cloud"` und Nutzer-Key;
  es gibt keinen Server-Fallback-Key und keinen stillen Provider-Wechsel. Der Sidecar wird
  nie als Cloud-Fallback verwendet und umgekehrt. Vault- und Transkriptdaten bleiben
  owner-only. Host-Root, Volume und Backups bleiben außerhalb des Schutzmodells.
- **Offen für Phase 7:** Docker-/ARM64-Smoke mit ffmpeg, Backup/Restore/Purge für
  Vault-Audio und Index, Performance-/Mengentests.
