# Phase 2 – KI-Provider, per-Nutzer-Keys und persistente Job-Queue: Umsetzung und Verifikation

**Datum:** 2026-12-27

**Branch:** `feat/private-ai-vault` (ausgehend von `origin/main` @ `9d4a9ee`)

**Grundlage:** [Phase-0-Bericht](phase-0-audit-und-entscheidungen.md), [Phase 1](phase-1-sicherheitsfundament.md), [ADR 0005](../adr/0005-ki-provider-und-job-queue.md)

## Ziel

Phase 2 ersetzt die alte Ein-Schlüssel-Verwaltung (Gemini ODER DeepSeek, Server-Fallback-Keys)
durch eine Provider-Abstraktion mit freier Anbieterwahl für alle KI-Funktionen, per Nutzer
verschlüsselten Schlüsseln für alle drei Anbieter und einer persistenten, gedrosselten
Job-Queue. Die bestehenden KI-Endpunkte (`/api/tasks/ai-describe`, `/api/tasks/ai-mindmap`)
laufen bereits über den neuen Pfad; Vault-, Wiki- und Reflexionsfunktionen folgen in den
Phasen 3–6 und nutzen denselben Einstiegspunkt.

## Umgesetzte Änderungen

### Provider-Abstraktion (`server/src/modules/ai/`)

- **`types.ts`** – Provider (`gwdg`/`gemini`/`deepseek`), Zwecke (`task_ai`, `tool_calling`,
  `synthesis`, `reflection`, `audio_test`), Nachrichten-/Tool-Typen sowie `AiFailure` mit
  `code`, `statusCode`, `retryable`, `retryAfterSec`, `requestId`, `scope`.
- **`keyStore.ts`** – `user_ai_keys`-CRUD (verschlüsselt, AES-256-GCM), Statusflags,
  Standardanbieter, Key-Auflösung. Kein Schlüssel verlässt den Server; Fehlertexte nennen
  nie Schlüsselwerte. `isAiKeyStoreAvailable()` hält den Maintenance-Modus auf alten Schemata
  funktionsfähig.
- **`policy.ts`** – harte statische GWDG-Allowlist (`GWDG_ALLOWED_MODELS`), Default-Deny für
  alles andere; blockiert `(External)`/`external`, `bridge/`, `saia-fs`/`saia-agent`,
  nicht-`ready`-Zeilen und Duplikate. Zweckabhängige Modellreihenfolge; EuroLLM und
  DeepSeek V4 Flash sind für Synthese/Reflexion gesperrt. Feste Default-Modelle für
  Gemini (`gemini-2.5-flash`) und DeepSeek (`deepseek-chat`), Modell-Payload-/Reasoning-Helfer.
  **Kein Arcana/`saia-rag`.**
- **`gateway.ts`** – HTTP-Adapter für GWDG (OpenAI-kompatibel), Gemini (inkl. Tool-Übersetzung
  in `functionDeclarations`/`functionCall`) und DeepSeek. GWDG-Modellkatalog mit 5-Minuten-Cache
  pro Key-Hash. Einheitliches Parsen von `error`/`detail`/`message`, `request_id`, 429-Headern
  (`Retry-After`, `x-should-retry`, `x-ratelimit-scope`), Timeouts und Netzwerkfehlern.
- **`tokenBucket.ts`** – injizierbare Uhr, Default 1 Anfrage/s, Kapazität 1 (kein Burst).
- **`queue.ts`** – persistente `ai_jobs`-Queue: prozessinterner sequenzieller Worker,
  verschlüsselte Prompts/Ergebnisse, Retry/Backoff, 429-Behandlung, lokales Tagesbudget
  (`ai_daily_usage` pro Nutzer+Anbieter+Tag), Startup-Recovery hängender `running`-Jobs,
  Aufräumen (Prompt nach Abschluss gelöscht, Ergebnisse/Jobs nach 24 h), Test-Seam
  `configureAiQueueForTests`/`resetAiQueueForTests`. `startAiQueue()`/`stopAiQueue()` werden
  in `index.ts` gesteuert.
- **`service.ts`** – `completeForUser(userId, request)` validiert Request, löst Anbieter/Key
  auf und schiebt den Auftrag durch die Queue.
- **`modules/tasks/ai.service.ts`** – enthält nur noch die fachlichen GTD-/Mindmap-Prompts
  und nutzt `completeForUser`; die alten Key-Parameter und `GEMINI_API_KEY`/`DEEPSEEK_API_KEY`
  sind aus `config.ts` entfernt.

### API und Auth

- `PUT /api/auth/me/ai-key` `{ provider, key }` speichert/ersetzt den Schlüssel eines
  Anbieters und setzt ihn als Standard; Antwort `{ user }` mit `aiKeys`-Flags.
- `DELETE /api/auth/me/ai-key?provider=…` löscht den Schlüssel; ohne `provider` den des
  aktuellen Standards. War es der Standard, wird bewusst **kein** anderer Anbieter automatisch
  aktiv.
- `PUT /api/auth/me/ai-provider` `{ provider }` setzt den Standard (400 `AI_KEY_MISSING`,
  wenn kein Schlüssel hinterlegt ist).
- `GET /api/auth/me` liefert `aiProvider`, `aiKeys: { gwdg, gemini, deepseek }` und das
  Legacy-Aggregat `hasAiKey`; niemals Schlüsselwerte.
- Bestehende Aufgaben-Endpunkte behalten ihre Rate-Limitierung (10/min, `Retry-After: 60`)
  und geben KI-Fehler über den globalen Error-Handler aus. `AI_*`-Fehler werden nicht als
  Stacktrace geloggt.
- **Maintenance-Modus:** Auth bleibt auf Schemata vor 0023/0024 funktionsfähig
  (`userToResponse`-Fallback auf Legacy-Flags, `authGuard`/`getUserAuthState` überspringen
  den Token-Versionsvergleich, wenn `token_version` fehlt). Regressionstest vorhanden.

### Datenbank

- Migration **`0024_ai_provider_keys_and_queue.sql`** legt `user_ai_keys`, `ai_jobs` und
  `ai_daily_usage` an (mit Fremdschlüsseln auf `users`, Kaskade), verschiebt vorhandene
  `users.ai_key_encrypted`-Werte nach `user_ai_keys` und leert die Altspalte.
  `SCHEMA_VERSION = 22`, 25 Migrationen (`0000`–`0024`).
- Drizzle-Schema entsprechend erweitert (`userAiKeys`, `aiJobs`, `aiDailyUsage`).

### Konfiguration und Betrieb

- Neue Umgebungsvariablen: `AI_MAX_REQUESTS_PER_SECOND` (1), `AI_MAX_ATTEMPTS` (3),
  `AI_DAILY_REQUEST_LIMIT` (800), `AI_MAX_RETRY_AFTER_SEC` (60),
  `AI_REQUEST_TIMEOUT_MS` (120000). `.env.example`, `docker-compose.yml`, `README.md`
  dokumentieren sie; API-Keys stehen ausdrücklich **nicht** in der Umgebung.
- Settings-UI (`web/src/pages/SettingsPage.tsx`, `web/src/api/authApi.ts`): drei
  Anbieterkarten mit Status, Passwortfeld, Speichern/Ersetzen/Entfernen, Standard-Radio,
  Warnung vor externen Anbietern, Hinweis auf GWDG-interne Modelle. Keine Speicherung von
  Schlüsseln im Browser; die alte localStorage-Migration ist entfernt.

## Verifikation

| Prüfung | Ergebnis |
|---|---|
| `cd server && npm run build` | erfolgreich |
| `cd server && npm test` | **303/303 Tests in 25 Dateien grün** |
| `cd web && npm run build` | `tsc -b` + Vite + PWA erfolgreich |
| `git diff --check` | sauber (nur CRLF-Hinweise) |
| Migrationstests | 0024-Backfill + Rollback + Token-Version + Gesamtmigration grün |
| Live-GWDG-Probe (2026-12-27) | siehe unten |

### Live-GWDG-Smoke-Test (neuer Client, synthetische Prompts)

Mit dem lokal hinterlegten DSH-GWDG-Key (nur zur Laufzeit gelesen, nicht geloggt/gespeichert)
und synthetischen Inhalten in einer temporären Test-DB:

- `purpose: "tool_calling"` → Modell `qwen3.6-35b-a3b`, Tool `echo_test` korrekt aufgerufen,
  `finishReason: "tool_calls"`, `reasoningTokens: 0`, `enable_thinking: false` beachtet.
- `purpose: "task_ai"` → Modell `qwen3.6-35b-a3b`, Antwort `OK`, `finishReason: "stop"`.
- Beide Jobs: `status: done`, `attempts: 1`, `request_encrypted` nach Abschluss geleert,
  Ergebnis verschlüsselt vorhanden, kein Klartext-Prompt in der DB.

Der Test bestätigt Tool-Calling, Provider-Key-Nutzung und Queue-Lebenszyklus gegen den
echten GWDG-Endpunkt. Keine Nutzerdaten, keine produktiven Inhalte.

### Neue Tests

- `test/ai-policy.test.ts` (10): Allowlist, External/bridge/Service/Duplikat/Status-Blocking,
  Zweck-Routing, Reflexions-Ausschlüsse, Reasoning-Payloads, Token-Bucket-Semantik.
- `test/ai-gateway.test.ts` (5): Tool-Definitionen/Tool-Calls GWDG + Gemini-Übersetzung,
  Fehlerformate (`error`/`detail`/`message`), 429-Header, abgelehnter Key ohne Leak.
- `test/ai-providers.test.ts` (12): Key-Verwaltung pro Anbieter, Standardwahl, Nutzer-Key-
  Isolation, GWDG/Gemini/DeepSeek über bestehende Aufgaben-Endpunkte, Modell-Fallback/
  Blockierung, 429-Retry-After, kein Retry bei 4xx, 5xx-Retries, Tagesbudget.
- `test/maintenance-auth.test.ts` (1): Admin-Login und Migrationsstatus im Maintenance-Modus
  auf einem Schema ohne `token_version`/`user_ai_keys`.
- `test/migration.test.ts` jetzt 27 (0024-Backfill ergänzt); `organization.test.ts` deckt die
  neue Key-Antwort weiter ab.

## Bekannte Grenzen / bewusst nicht in Phase 2

- **Feste Modell-IDs für Gemini/DeepSeek** (`gemini-2.5-flash`, `deepseek-chat`); GWDG wählt
  aus der Allowlist nach Zweck. Keine nutzerseitige Modellwahl in der UI.
- **Single-Process-Worker:** Queue, Token-Bucket und Tagesbudget sind prozesslokal gedacht;
  der Betrieb ist auf einen Container ausgelegt. Mehrere Instanzen würden Budget und
  Drosselung nicht teilen.
- **Tagesbudget zählt alle Provider-HTTP-Aufrufe**, inklusive GWDG-Modellkatalog; es ist eine
  lokale Schutzgrenze, kein Ersatz für die echten Anbieter-Limits.
- **Key-Verschlüsselung hängt vom `JWT_SECRET` ab** (domänengetrennt abgeleitet). Eine
  Rotation macht gespeicherte Schlüssel unlesbar und erfordert Neuhinterlegung.
- **Keine Provider-Wahl pro Anfrage in der UI**; der Standard gilt für alle Funktionen.
  Ein expliziter `provider`-Override ist im Service vorgesehen, aber nicht als UI-Feature
  ausgerollt.
- **Keine Modell-Katalog-Anzeige für Nutzer**, keine Kostenübersicht; Token-Usage wird
  erfasst, aber nicht aggregiert dargestellt.
- **Kein Vault-/Wiki-/Reflexions-Content** – das folgt in den Phasen 3–6 und nutzt
  `completeForUser` mit denselben Regeln (GWDG-Allowlist, Reflexions-Ausschlüsse).

## Nächste Phase

Phase 3 gemäß Plan: Vault-Fundament (pro Nutzer getrennte Namespaces unter `VAULT_DIR`,
Write-once-Rohdaten mit SHA-256, per-Nutzer-Git für Wiki/Reviews, rebuildbarer FTS5-Index,
Owner-only-APIs, Migrationszentrum mit Statistiken und manueller Migration von Notizen/
Tagebuch/Meditation/Audio). Kein separater Vault-Lock – Zugriff über den normalen Login.
