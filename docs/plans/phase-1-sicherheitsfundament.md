# Phase 1 – Sicherheitsfundament: Umsetzung und Verifikation

**Datum:** 2026-12-27

**Branch:** `feat/private-ai-vault` (ausgehend von `origin/main` @ `9d4a9ee`)

**Grundlage:** [Phase-0-Bericht](phase-0-audit-und-entscheidungen.md), [ADR 0004](../adr/0004-sicherheitsgrenze-und-admin-ausschluss.md)

## Ziel

Vor dem ersten Vault-Inhalt wurden die in Phase 0 identifizierten Admin-Übernahmen,
Metadatenlecks und offensichtlichen Sicherheitslücken geschlossen. Es wurden noch keine
Vault-Daten, Provider oder Audio-Pipeline-Funktionen eingebaut.

## Umgesetzte Änderungen

### Secrets und Startschutz

- `server/src/lib/startupGuards.ts`: zentrale Regeln für starke Secrets.
- Produktion startet nicht mit fehlendem, zu kurzem (< 32 Zeichen), wiederholtem oder als
  Platzhalter bekanntem `JWT_SECRET` (`change-me…`, `example…`, `development` usw.).
- Ein optionales `PLAYBACK_TOKEN_SECRET` muss ebenfalls mindestens 32 zufällige Zeichen haben.
  Fehlt es, wird ein domänengetrennter Schlüssel aus `JWT_SECRET` abgeleitet.
- Beim ersten Admin-Seed in Produktion wird `ADMIN_PASSWORD` auf mindestens 12 Zeichen und
  Nicht-Default geprüft – **bevor** eine frische DB migriert wird, damit kein leerer
  migrierter Zustand zurückbleibt.
- `.env.example`, Compose, Dockerfile und README dokumentieren die Pflichtwerte; Compose
  verlangt `JWT_SECRET` bereits bei der Interpolation. Das bekannte `JWT_SECRET=changeme`
  wurde aus dem Runtime-Image entfernt.

### Auth, Rollen und Sitzungen

- `authGuard` übernimmt `isAdmin` nicht mehr blind aus dem JWT, sondern lädt Nutzer und
  Rolle bei jedem Request aus der DB. Demotion und Löschung greifen sofort; gelöschte
  Nutzer werden abgewiesen. Refresh-Tokens werden als Access-Tokens abgelehnt.
- Migration `0023_user_token_version.sql` ergänzt `users.token_version` (Default 0,
  `SCHEMA_VERSION = 21`). Access- und Refresh-Tokens tragen die Revision.
- Passwortwechsel und Logout erhöhen die Revision; alte Access- und Refresh-Tokens sind
  sofort ungültig. Der Refresh-Endpunkt löscht bei widerrufenen Tokens das Cookie.
- Login-Rate-Limit (`server/src/lib/loginThrottle.ts`): 5 Fehlversuche pro E-Mail und 30 pro IP
  in einem 15-Minuten-Fenster; Antwort `429` mit `Retry-After`. Erfolgreicher Login leert
  den E-Mail-Zähler, der IP-Zähler bleibt bestehen.

### Admin-Ausschluss

- `PUT /api/users/:id` akzeptiert kein `password` mehr (strict Zod-Schema -> `400`). Admins
  können Stammdaten, Rolle und Kapazität weiter ändern; das eigene Passwort ändert man über
  `/api/auth/me/password`.
- `scope=all` ist bei `/api/stats/tasks`, `/api/stats/meditation`, `/api/stats/audio`,
  `/api/transcription/overview` und `/api/transcription/requeue` für **alle** Aufrufer
  deaktiviert (`403 FORBIDDEN`). Admins sehen dort nur eigene Daten.
- `POST /api/transcription/jobs/:id/retry` ist eigentümergebunden; fremde IDs liefern 404.
  Die Admin-Bypässe `resetJobById` und globales Requeue wurden entfernt.
- `GET /api/transcription/server` bleibt Admin-Betriebsstatus mit aggregierten Zählern,
  Zeitplan, Modellstatus und Lauf-Historie. Die Liste einzelner Jobs (Recording-ID,
  Fehlertext, Dauer, MIME) wurde entfernt.
- Die eigene Audio-Übersicht redigiert fremde laufende Aufnahmen (`run.current = null`),
  selbst wenn deren Wartezeit in die ETA einfließt.
- `AudioPage` und `StatsPage` haben keine „Alle Nutzer“-Umschaltung mehr; die UI zeigt nur
  eigene Daten. `ServerTranscriptionPanel` bleibt ohne Jobliste funktionsfähig.

### Löschung und Cache

- Das Löschen eines Tagebucheintrags entfernt jetzt auch zugehörige Aufnahmen, Jobs,
  Segmente und Audiodateien.
- `deleteAudioFile` verschluckt Fehler nicht mehr; nur `ENOENT` ist ein No-op. Andere
  Löschfehler brechen den Vorgang ab, bevor Metadaten gelöscht werden (Wiederholung möglich).
- API-Antworten erhalten standardmäßig `Cache-Control: no-store`; Avatare setzen ihr
  öffentliches Cache-Control selbst. Audio-Streams setzen `no-store` ausdrücklich.
- Playback-Tokens werden mit dem getrennten Playback-Schlüssel signiert; mit dem JWT-Secret
  gefälschte Tokens werden abgewiesen.

## Verifikation

| Prüfung | Ergebnis |
|---|---|
| `cd server && npm run build` | erfolgreich |
| `cd server && npm test` | **274/274 Tests in 21 Dateien grün** |
| `cd web && npm run build` | `tsc -b` + Vite + PWA erfolgreich |
| Config-Import `NODE_ENV=production` ohne/ schwach `JWT_SECRET` | Start verweigert mit klarer Meldung (Phasen-Startschutz) |
| Config-Import mit 64-Zeichen-Testsecret | lädt; Playback-Secret getrennt; `VAULT_DIR` gesetzt |
| `docker compose config --quiet` mit `JWT_SECRET` | OK; ohne `JWT_SECRET` klare Pflichtfeld-Meldung |
| Migrationstests | 0023-Spalte inkl. Default 0; bestehende Migrationstests angepasst |

Hinweis zur Teststabilität: Auf dem 24-Kern-Entwicklungsrechner führt die
Standardparallelität vieler sql.js-WASM-Worker sporadisch zu Speicherdruck und
Hook-Timeouts. `server/vitest.config.ts` begrenzt die Suite deshalb auf vier Worker;
der vollständige Lauf ist damit reproduzierbar grün.

Neue Tests:

- `security.test.ts` (10): Admin-Passwortreset abgelehnt, Live-Rollenprüfung, gelöschter
  Nutzer, Refresh-Token als Access-Token abgelehnt, Inhaltsisolation für Admin,
  `no-store`, Login-Sperre inkl. `Retry-After`, getrennte Playback-Signatur,
  Tagebuch-Audio-Cleanup, Token-Widerruf bei Passwortwechsel/Logout.
- `startup-guards.test.ts` (6): Secret-Qualität, Produktionsschutz, Admin-Passwort-Policy,
  domänengetrennte Ableitung.
- Erweiterte Tests: `audio-overview.test.ts` (30, u. a. fremde laufende Aufnahme redigiert),
  `stats.test.ts` (15), `migration.test.ts` (26), `notes.test.ts` (Cache-Header).

## Bewusst nicht in Phase 1

- **Keine Verschlüsselung ruhender Daten.** Host-Root, Docker-Volume, DB-Kopien und Backups
  bleiben außerhalb des App-Schutzmodells; Backups können gelöschte Inhalte noch enthalten.
- **Kein externer Passwort-Reset/Recovery-Flow.** Admins können fremde Passwörter nicht mehr
  setzen; Nutzer ändern ihr Passwort selbst.
- **Kein separater Vault-Lock** (Entscheidung Q1/Q9). Die spätere Vault-API wird am normalen
  Login hängen; die Kontosicherheit ist dafür die Grundlage.
- **Keine Multi-Instanz-/Cluster-Sperre.** Login-Throttle und Token-Version sind für den
  Single-Container-Betrieb ausgelegt.
- **Keine Vault-Inhalte, Provider, Audio-Pipeline oder Agent-Tools** – das folgt in Phasen 2–6.
- **Account-Löschung mit Inhalten** wurde nicht als vollständige Kaskade neu entworfen; der
  Fokus lag auf dem in Phase 0/1 beschlossenen Schutz- und Löschpfad für Audio/Tagebuch.

## Nächste Phase

Phase 2 gemäß Plan: Modul A – Provider-Abstraktion (GWDG SAIA, Gemini, DeepSeek), freie
Nutzerwahl, per-Nutzer verschlüsselte Keys, harte GWDG-Allowlist, Fehler-/429-Handling,
persistente Queue und Token-Bucket, Config/Compose und Mock-/Live-Smoke-Tests. Die
Smoke-Test-Ergebnisse aus Phase 0 (Modelle, Tool-Calling, Audio, Docling) sind die Grundlage.
