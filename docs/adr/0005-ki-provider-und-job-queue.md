# KI-Provider, per-Nutzer-Keys und persistente Job-Queue

## Kontext

Die Phase-0-Entscheidungen Q5, Q12 und Q13 legen fest:

- Jeder Nutzer wählt frei zwischen GWDG SAIA, Google Gemini und DeepSeek; die Wahl gilt
  auch für Vault-, Wiki- und Reflexionsfunktionen.
- Jeder Nutzer hinterlegt eigene API-Schlüssel für alle drei Anbieter, auch für GWDG SAIA.
  Schlüssel liegen verschlüsselt auf dem Server und werden nie an den Client zurückgegeben.
- Innerhalb des GWDG-Providers gilt eine harte Allowlist interner Modelle; `(External)` ist
  gesperrt. Arcana/`saia-rag` wird für Vault-Daten nicht verwendet. EuroLLM und DeepSeek V4
  Flash sind für Reflexion/Mentoring gesperrt.
- Batch-Importe müssen durch eine persistente lokale Queue und ein Token-Bucket (Default
  1 Anfrage/s) geschützt werden; 429/Retry-After und Anbieterfehler sind sauber zu behandeln.
- Die bestehende Key-Verwaltung speicherte genau einen Schlüssel (Gemini oder DeepSeek);
  serverseitige Fallback-Keys aus der Umgebung widersprechen der Per-Nutzer-Entscheidung.

## Entscheidung

### Provider-Abstraktion

- `server/src/modules/ai/` enthält Typen, Key-Store, Modell-Policy, HTTP-Gateway, Token-Bucket,
  Queue und einen hochrangigen Service. `modules/tasks/ai.service.ts` enthält nur noch die
  fachlichen GTD-/Mindmap-Prompts und ruft `completeForUser(userId, request)`.
- **GWDG:** `GET /v1/models` wird pro Nutzer-Key kurz gecacht (5 min). Die Auswahl erfolgt
  ausschließlich aus einer statischen Allowlist; Kandidaten werden nach Zweck geordnet
  (`task_ai`/`tool_calling`: Qwen 3.6 → Qwen 3.8; `synthesis`/`reflection`: GLM 5.3 Flash →
  Qwen 3.5; `audio_test`: Qwen 3 Omni). Eine Zeile wird verworfen, wenn Status nicht exakt
  `ready` ist, `external` gesetzt ist, `id`/`name` `external` enthält, der Name auf
  `(External)` endet, die ID mit `bridge/` beginnt, eine Service-ID ist, ein Duplikat
  vorliegt oder das Modell nicht tool-fähig ist, obwohl Tools angefordert wurden.
- **Gemini/DeepSeek:** eigene Adapter mit den bisherigen Modellen (`gemini-2.5-flash`,
  `deepseek-chat`). Tool-Definitionen und Tool-Calls werden für Gemini in
  `functionDeclarations`/`functionCall` übersetzt; DeepSeek ist OpenAI-kompatibel.
- **Kein Provider-Fallback:** Schlägt der gewählte Anbieter fehl oder fehlt sein Key, wird
  kein anderer Anbieter automatisch verwendet.
- **Reasoning:** Für GWDG werden `chat_template_kwargs` genutzt (Qwen: `enable_thinking`,
  optional `reasoning_effort`; GLM: immer aktiv mit `low`/`high`; Omni/EuroLLM ohne
  Reasoning-Feld). Routine-Zwecke laufen standardmäßig mit `off`, Synthese/Reflexion mit
  `low`. Die endgültige Modell-/Reasoning-Qualität bleibt providerabhängig und wird nicht
  durch die Queue garantiert.

### Per-Nutzer-Keys

- Migration `0024` legt `user_ai_keys` (PK `user_id, provider`) an, kopiert vorhandene
  `users.ai_key_encrypted`-Werte für `gemini`/`deepseek` und leert die Legacy-Spalte danach.
  `users.ai_provider` bleibt der Standardanbieter und akzeptiert nun auch `gwdg`.
- Jeder Schlüssel wird einzeln mit AES-256-GCM verschlüsselt (bestehender `secrets.ts`-Helfer,
  Schlüssel aus `JWT_SECRET` abgeleitet). API-Antworten enthalten nur `aiKeys`-Booleans,
  niemals Schlüssel. Es gibt keinen serverseitigen Fallback-Key mehr (`GEMINI_API_KEY`/
  `DEEPSEEK_API_KEY` wurden entfernt).
- `PUT /api/auth/me/ai-key` speichert und setzt den Anbieter als Standard;
  `PUT /api/auth/me/ai-provider` wechselt nur zu einem Anbieter mit hinterlegtem Key;
  `DELETE /api/auth/me/ai-key?provider=…` löscht gezielt. Wird der aktive Key gelöscht, bleibt
  der Standard bewusst leer, statt still einen anderen Anbieter zu aktivieren.
- Die Einstellungsseite zeigt drei Anbieterkarten mit eigenem Key-Feld, Status, Entfernen und
  Standardauswahl sowie einen Warnhinweis für externe Anbieter. Alt-Keys aus dem
  `localStorage` werden einmalig auf den Server migriert und danach aus dem Browser entfernt.

### Persistente Queue und Kostenkontrolle

- Migration `0024` legt außerdem `ai_jobs` und `ai_daily_usage` an. Jeder Provider-Aufruf –
  auch der GWDG-Modellkatalog – läuft sequenziell durch einen prozessinternen Worker.
- `ai_jobs` persistiert Status, Versuche, nächste Ausführungszeit und Fehler; Prompt und
  Ergebnis sind verschlüsselt. Nach Erfolg/endgültigem Fehlschlag wird der Prompt gelöscht;
  abgeschlossene/fehlgeschlagene Jobs werden nach 24 h entfernt. Beim Start werden
  unterbrochene `running`-Jobs wieder auf `pending` gesetzt.
- Token-Bucket: global standardmäßig 1 Anfrage/s, Kapazität 1 (kein Burst). Zusätzlich gilt
  ein lokales Tagesbudget pro Nutzer und Anbieter (Default 800 HTTP-Aufrufe inkl.
  Modellkatalog). Das Limit ist eine konservative Obergrenze, keine exakte Nachbildung der
  anbieterspezifischen Quotas; die echten Header (`x-ratelimit-*`) werden nicht als
  persistenter Zustand gespiegelt.
- Fehlerbehandlung:
  - 429: `Retry-After`, `x-ratelimit-scope`, `x-should-retry` werden gelesen. Retry nur, wenn
    `x-should-retry` nicht `false` ist und die Wartezeit `AI_MAX_RETRY_AFTER_SEC` nicht
    überschreitet; sonst endet der Job mit 429 und `Retry-After` für den Client.
  - 5xx/Netzwerk/Timeout: begrenzte Wiederholung mit exponentiellem Backoff
    (`AI_MAX_ATTEMPTS`); 400/401/403/404 werden nicht wiederholt (GWDG-404 invalidiert den
    Katalog-Cache und darf innerhalb der Allowlist erneut auflösen).
  - Fehlermeldungen an den Client sind sicher/knapp; rohe Provider-Bodies oder Stacktraces
    werden nicht durchgereicht. `request_id` wird intern am Fehler gehalten, nicht geloggt.
  - Die bestehenden 429-Fehler im globalen Error-Handler übernehmen Code/Meldung und
    `Retry-After`, statt alles auf „Too many requests“ zu reduzieren.

## Folgen und Grenzen

- Der Standardanbieter gilt für alle KI-Funktionen. Eine per-Aufruf-Übersteuerung ist im
  Service vorgesehen (`provider`-Feld), aber noch nicht in jeder UI exponiert; eine
  Modellauswahl durch Nutzer gibt es bewusst nicht (Routing pro Zweck).
- Gemini/DeepSeek-Modelle sind fest verdrahtet; Änderungen erfolgen im Code und werden nicht
  dynamisch geprüft.
- Die Queue ist single-process/single-worker. Sie ist für den Single-Container-Betrieb
  ausgelegt; mehrere Replicas auf derselben DB sind weiterhin nicht unterstützt.
- Der lokale Tageszähler zählt alle Provider-HTTP-Aufrufe eines Nutzers/Anbieters, auch
  fehlgeschlagene; die echten Anbieter-Limits bleiben maßgeblich.
- Prompt-Inhalte werden an den gewählten Anbieter übertragen. Bei GWDG sind das
  ausschließlich freigegebene interne Modelle; bei Gemini/DeepSeek ist es eine bewusste,
  sichtbar gewarnte Nutzerentscheidung. Arcana/`saia-rag` bleibt ausgeschlossen.
- Die Provider-Keys hängen weiterhin vom `JWT_SECRET` als Verschlüsselungsbasis ab; eine
  Rotation macht gespeicherte Keys unlesbar und erfordert eine Neuhinterlegung.
