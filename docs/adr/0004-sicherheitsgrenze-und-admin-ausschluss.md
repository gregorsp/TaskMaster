# Sicherheitsgrenze: kein Admin-Zugriff auf private Daten

## Kontext

Phase 0 hat den bestehenden Admin-Zugriff auf private Daten als Hindernis für einen
geschützten Private Vault identifiziert. Insbesondere konnte ein Admin fremden Konten
über `PUT /api/users/:id` ein neues Passwort setzen und sich damit anmelden. Außerdem
zeigten Audio-Übersicht und Statistik-Endpunkte per `scope=all` Titel, Tagebuchfragen,
Termine und Verhaltensmetriken anderer Nutzer.

Die Projektleitung hat entschieden:

- Der Private Vault bekommt **keinen separaten PIN/Lock**; der Zugang erfolgt über das
  normale Nutzerpasswort/Login.
- Admins können **keine fremden Passwörter** setzen.
- Admins sehen in Übersichten und Statistiken **keine privaten Inhalte oder Metadaten**
  anderer Nutzer.
- Geteilte Aufgaben und der Kalender bleiben familiengeteilt.

## Entscheidung

1. **Kontosicherheit ist Vault-Sicherheit.** Weil der Vault später am Login hängt, darf
   kein Admin fremde Konten übernehmen. `PUT /api/users/:id` akzeptiert kein `password`
   (strict schema); das eigene Passwort ändert man über `/api/auth/me/password`.
2. **Rollen werden bei jedem Request gegen die DB geprüft.** `authGuard` akzeptiert keine
   Refresh-Tokens als Access-Tokens, prüft die Nutzer-ID und setzt `isAdmin` aus der DB.
   Eine Demotion oder Löschung greift sofort, nicht erst nach Ablauf des Access-Tokens.
   Access- und Refresh-Tokens tragen zusätzlich `users.token_version`; Passwortwechsel und
   Logout erhöhen die Revision und machen ältere Tokens sofort ungültig. Der Refresh-Endpunkt
   löscht bei widerrufenen Tokens das Cookie.
3. **Admin-Scopes werden abgeschaltet.** `scope=all` ist bei Aufgaben-, Meditations- und
   Audio-Statistik sowie bei Audio-Übersicht und Requeue für alle Aufrufer `403`.
   Admins sehen dort nur ihre eigenen Daten. `/api/transcription/server` bleibt als
   Betriebsstatus für Admins verfügbar, liefert aber nur aggregierte Zähler, Zeitplan,
   Modellstatus und Lauf-Historie, keine Job-/Aufnahme-IDs oder Fehlertexte.
   Fremde Aufnahmen können nicht per Admin-Retry wieder eingereiht werden.
4. **Abspiel-Tokens sind getrennt.** Audio-URLs werden mit einem eigenen, domänengetrennten
   Schlüssel signiert (`PLAYBACK_TOKEN_SECRET` oder Ableitung aus `JWT_SECRET`), nicht mit
   dem JWT-Signaturschlüssel. Ein Login-Token kann keine Abspiel-URLs erzeugen; ein
   Abspiel-Token ist kein API-Zugriffstoken.
5. **Secrets und Startschutz.** In Produktion verweigert der Server den Start mit fehlendem,
   zu kurzem oder als Platzhalter bekanntem `JWT_SECRET` (mindestens 32 zufällige Zeichen).
   Ein explizit gesetztes `PLAYBACK_TOKEN_SECRET` muss mindestens 32 Zeichen haben. Beim
   ersten Admin-Seed in Produktion muss `ADMIN_PASSWORD` mindestens 12 Zeichen haben;
   `admin123`/Platzhalter werden abgelehnt.
6. **Brute-Force-Schutz.** Login zählt Fehlversuche pro E-Mail und IP in einem
   15-Minuten-Fenster (5 pro E-Mail, 30 pro IP) und antwortet bei Sperre mit `429` und
   `Retry-After`. Der Zähler ist prozesslokal; das ist für den Single-Container-Betrieb
   ausreichend.
7. **Cache und Löschung.** Alle `/api/*`-Antworten tragen standardmäßig
   `Cache-Control: no-store` (Avatare behalten ihr öffentliches Cache-Control); Audio-Streams
   setzen es ausdrücklich. Das Löschen eines Tagebucheintrags entfernt jetzt auch Aufnahmen,
   Jobs, Segmente und Dateien. Fehler beim Löschen einer Audiodatei werden nicht mehr
   verschluckt, sodass Metadaten nicht unbemerkt ohne Datei zurückbleiben.

## Schutzgrenze und Folgen

- **Geschützt:** Andere Familienmitglieder und App-Admins greifen über die Anwendung nicht
  auf private Notizen, Tagebücher, Meditationen, Aufnahmen oder daraus abgeleitete
  Übersichten/Statistiken zu. Geteilte Aufgaben und Kalender bleiben sichtbar.
- **Nicht geschützt:** Host-Root, Docker-Volume, Kopien der SQLite-Datei, Backups und
  Speicherabbilder. Die Daten liegen weiterhin im Klartext. Migration-Backups können bereits
  gelöschte Inhalte enthalten. Das ist in Phase 0 ausdrücklich als außerhalb des
  Schutzmodells dokumentiert; at-rest-Verschlüsselung ist nicht Teil von Phase 1.
- **Betrieb:** `JWT_SECRET` muss beim Upgrade gesetzt werden. Nach einer Rotation des
  JWT-Secrets werden bestehende Sessions ungültig; das bisherige, aus `JWT_SECRET`
  abgeleitete KI-Schlüssel-Secret bräuchte anschließend eine Neuhinterlegung.
- **Vault-Umzug:** Bis zur Migration in Phase 3 liegen private Inhalte noch im bestehenden
  DB-/Audio-Schema, sind aber über die Anwendung bereits von Admin-Scopes entkoppelt.
