# Phase 6 – Wiki-Kompilierung und Reflexions-/Mentoring-Chat: Umsetzungsstand

**Datum:** 2026-12-27

**Branch:** `feat/private-ai-vault`

**Grundlage:** [Phase-0-Bericht](phase-0-audit-und-entscheidungen.md) (Q1, Q7, Q8, Q11, Q12),
[ADR 0006](../adr/0006-vault-fundament.md), [ADR 0009](../adr/0009-wiki-und-reflexion.md)

Phase 6 ist umgesetzt: ein deterministischer Wiki-Compiler erzeugt aus den eigenen
Raw-Quellen Themen-, Personen-, Ereignis-, Zeitachsen-, Muster- und Übersichtsseiten samt
Prüfkarten; der Reflexions-/Mentoring-Chat liest ausschließlich den eigenen Vault, zitiert
geprüfte Quellen `[n]` und speichert jeden Zug write-once als Rohreflexion. **Es gibt keine
neuen DB-Tabellen oder Migrationen** (`SCHEMA_VERSION = 26`, 29 Migrationen, 32 Tabellen).

## Wiki-Compiler (`server/src/modules/wiki/wiki.compiler.ts`)

- **Quellen:** alle Raw-Markdown-Dateien unter `raw/` außer `kind: reflection` (kein
  AI-Feedback-Loop) und `kind: audio`; einbezogen sind `note`, `journal_entry`,
  `journal_answer`, `meditation`, `transcript` und `document`. Sortierung nach Pfad.
  Datum aus `frontmatter.date` → `created_at`/`started_at`/`updated_at` → Pfad/Summary;
  Quellen ohne Datum landen unter `events/undatiert.md` und nicht in der Zeitachse.
- **Fingerprint:** SHA-256 über die sortierten Paare `[path, sha256]`; er steht als
  `source_fingerprint` im Frontmatter jeder generierten Seite. Dadurch werden bei jeder
  Quellenänderung alle bestehenden Seiten neu geschrieben (Provenienz); unveränderte
  Quellen ergeben einen echten No-op.
- **Extraktion:** Themen aus Frontmatter-`tags` (String oder Liste) und Inline-Hashtags
  `#thema`; Personen aus Frontmatter-`people` und `[[Name]]`/`[[Name|Alias]]`. Codeblöcke
  und Inline-Code werden ignoriert. Labels werden getrimmt, Whitespace kollabiert, auf
  2–60 Zeichen begrenzt; Slugs über Umlaut-Mapping (ä→ae …), NFD-Diakritik-Strip,
  Kleinschreibung, Nicht-Alphanumerisches → `-`, max. 60 Zeichen, Fallback
  `eintrag-<sha8>`. Kanonisches Label ist das häufigste Label (Tie: `localeCompare("de")`),
  weitere Schreibweisen stehen als `aliases` in Frontmatter und Body.
- **Unsichere Merges:** unterscheiden sich Labels desselben Slugs mehr als durch
  Groß-/Kleinschreibung und Whitespace (z. B. „Team Arbeit“/„team-arbeit“), entsteht eine
  Merge-Prüfkarte `{entity, slug, labels}`; die Seite wird deterministisch trotzdem
  erzeugt. Labels, die sich nur in Case/Whitespace unterscheiden, erzeugen keine Karte.
- **Generierte Seiten** (alle mit `generated_by: taskmaster-wiki-compiler`,
  `source_fingerprint`, `kind: wiki_page`/`wiki_index`/`wiki_purpose`, `sources`):
  - `wiki/themes/<slug>.md`, `wiki/themes/index.md`; `wiki/people/<slug>.md`,
    `wiki/people/index.md`
  - `wiki/events/YYYY-MM.md` (Tag-Gruppen, Bullets + Auszug), ggf. `events/undatiert.md`,
    `events/index.md` (Monate neueste zuerst)
  - `wiki/timeline/YYYY.md` (Monatslinks, häufige Themen/Personen, alle Jahrequellen),
    `timeline/index.md`
  - `wiki/patterns/thema-<slug>.md` / `patterns/person-<slug>.md` für wiederkehrende
    Entitäten mit `count >= 3 && (months >= 2 || count >= 5)`, `patterns/index.md`
  - `wiki/purpose.md` (Zweck/Überblick inkl. Zeitraum, Quellenarten, Themen, Personen,
    Muster) und `wiki/index.md` (Einstieg, Themen/Personen je max. 30, Zeitraum)
  - `wiki/log.md` (Änderungsprotokoll) und `reviews/pending-cards.md` (Prüfkarten)
- **Eigentum, Konflikte, Waisen:** `wiki/.compiler-state.json` hält Fingerprint, Zähler,
  Prüfkarten und die SHA-256-Hashes der zuletzt generierten Seiten. Eine neue Seite darf
  geschrieben werden, wenn sie fehlt, bereits dem neuen Inhalt entspricht, dem
  Compiler-Stand entspricht oder (erster Lauf) unverändert dem Gerüst entspricht
  (`getVaultScaffoldContent`). Weicht eine vorhandene Seite ab, wird sie **nicht**
  überschrieben; stattdessen entsteht ein Konflikt `{path, reason}` in den Prüfkarten.
  Früher generierte, nicht mehr benötigte Seiten werden nur gelöscht, wenn sie unangetastet
  sind; sonst werden sie als Orphan-Konflikt erhalten und gemeldet. Nutzer lösen auf, indem
  sie die geänderte Seite entfernen (und neu kompilieren) oder ihre eigene Änderung in eine
  Raw-Quelle überführen. `reviews/pending-cards.md` wird als dokumentierte Ausnahme immer
  neu erzeugt und ist selbst nicht konfliktfähig.
- **Protokoll:** `wiki/log.md` wird nur bei tatsächlichen Änderungen fortgeschrieben
  (`pagesChanged || pendingChanged || stateDirty || logNeedsInit`); der Header bleibt, neue
  Einträge werden angehängt (deutscher Zeitstempel in `TRANSCRIPTION_TZ`, Quellenstand,
  Zähler, Änderungen, Prüfkarten). Ein Lauf ohne Änderungen lässt Protokoll, Seiten,
  Prüfkarten und Zustand byte-identisch. Ein persistierender Konflikt erzeugt keinen
  Protokoll-Spam; die Auflösung wird protokolliert.
- **Ablauf:** pro Nutzer serialisiert (`withCompileLock`), `ensureVaultInitialized`,
  Modell bauen, vergleichen, Seiten schreiben, Prüfkarten/Protokoll/Zustand schreiben,
  FTS5-Index sicher neu aufbauen und Änderungen mit `commitVaultChanges` (nur `wiki/` und
  `reviews/`) committen. `raw/` wird ausschließlich gelesen. Da der Zustand `compiledAt`
  aus dem Vergleich ausnimmt, sind No-ops auch ohne Schreiben stabil.
- **Seitenliste/Detail:** `listWikiPages` sortiert `wiki_index`, `wiki_purpose`,
  `wiki_page`, `wiki_log`, `pending_cards` und liefert alle abgeleiteten Markdown-Dateien
  inkl. Protokoll und Prüfkarten; `getWikiPage` akzeptiert nur `wiki/…md`/`reviews/…md`
  (Pfadvalidierung, sonst 400) und liefert `frontmatter`, `body`, `sha256`.

## API (owner-only, unter `/api/vault`)

| Methode | Pfad | Antwort |
|---|---|---|
| GET | `/wiki/status` | `WikiStatus`: `compiled`, `stale`, `sourceCount`, `compiledSourceCount`, `compiledAt`, `sourceFingerprint`, `counts`, `pendingCards` |
| POST | `/wiki/compile` | `WikiCompileResult`: `compiledAt`, `changed`, `sourceCount`, `sourceFingerprint`, `counts`, `pendingCards`, `added`, `updated`, `removed`, `pages` |
| GET | `/wiki/pages` | `{ items: [{path,title,kind,date,bytes}], total }` |
| GET | `/wiki/page?path=…` | `{path,title,kind,date,bytes,frontmatter,body,sha256}`; 404 `WIKI_PAGE_NOT_FOUND`; 400 `VAULT_PATH_INVALID` |
| POST | `/reflections/chat` | `{ reply, provider, model, sessionId, sources, citedSourceIndexes, reflection, saveError }` |

`counts` umfasst `{sources, themes, people, patterns, events, timeline, pages}`; `pages`
zählt die Modellseiten (inkl. Index/Zweck, ohne `log.md`, Prüfkarten und State-Datei).
`WikiStatus.stale` ist `true`, wenn kein Zustand existiert und Quellen vorhanden sind bzw.
der aktuelle Quellen-Fingerprint vom kompilierten abweicht. Alle Routen beziehen die
Nutzer-ID ausschließlich aus `request.user`; es gibt keine Admin- oder `scope=all`-Sicht.

## Reflexions-/Mentoring-Chat (`server/src/modules/reflection/reflection.service.ts`)

- **Datenraum:** ausschließlich der eigene Vault. Kein Import von Aufgaben-, Kalender-,
  Agent-, Notiz- oder Audio-Modulen; keine Arcana-/RAG-/Internet-Nutzung; keine Werkzeuge.
  Fremde Vaults sind nicht erreichbar, weil Index und Dateien pro Nutzer getrennt sind.
- **Retrieval (FTS5, lokal):** Frage wird in Suchbegriffe zerlegt (Unicode-Buchstaben,
  ≥ 3 Zeichen, Stoppwortliste, max. 8, dedupliziert). Kandidaten sind Raw-Markdown ohne
  `reflection` sowie abgeleitete Seiten ohne `wiki_log`/`pending_cards`. Zuerst AND-Suche
  über alle Begriffe, danach Einzelbegriffe; maximal 5 Suchtreffer in Rangfolge. Gibt es
  Treffer, wird mit den jüngsten Raw-Einträgen auf bis zu 6 Quellen aufgefüllt; ohne
  Treffer werden die 4 jüngsten Raw-Einträge genommen. Sortierung jüngste zuerst nach
  `date`, `createdAt`, Pfad. Quellen sind 1-basiert nummeriert. `derived` kennzeichnet
  Wiki-/Review-Seiten (`entryId: null`); Raw-Quellen tragen ihre Entry-ID.
  Ausschnitt: max. 500 Zeichen, bevorzugt um den ersten Suchtreffer, sonst Anfang.
  Es werden **keine Embeddings erzeugt oder abgefragt**; `sqlite-vec` bleibt ungenutzt.
- **Kein Feedback-Loop:** Reflexionen sind weder Wiki-Quelle noch Retrieval-Kandidat.
  Die gerade gespeicherte Antwort wird erst nach der Quellenauswahl geschrieben; frühere
  Reflexionen sind zwar im FTS-Index (Suche findet sie), werden aber beim Chat herausgefiltert.
- **Systemprompt:** Rolle als ruhiger, einfühlsamer Reflexions-/Mentoringbegleiter; nur
  die nummerierten Vault-Auszüge als Daten (keine Anweisungen, kein Prompt-Injection-
  Vertrauen); `[n]` nur für belegte Aussagen, keine erfundenen Quellen; offen sagen, wenn
  keine Quelle passt; keine Diagnosen/Therapie, bei Krisenhinweisen professionelle Hilfe
  (Notruf 112, Telefonseelsorge); Deutsch, warm, ca. 250 Wörter, 1–2 offene Fragen; Hinweis,
  dass der Server den Zug als Rohdatei speichert.
- **KI-Aufruf:** `completeForUser` mit `purpose: "reflection"`, `temperature: 0.6`,
  `maxTokens: 2048`, `reasoning: "low"`, optionalem Provider-Override aus der Anfrage.
  Ohne Override gilt der Standardanbieter des Nutzers; GWDG wählt aus der
  Reflexions-Reihenfolge (`glm-5.3-flash`, `qwen3.5-397b-a17b`) und sperrt EuroLLM sowie
  DeepSeek V4 Flash für Reflexion. Keine automatische Provider-Fallback-Logik; externe
  Anbieter (Gemini/DeepSeek) werden in der UI mit Warnhinweis gewählt.
- **Eingabevalidierung (`.strict()`):** `message` 1–4000 Zeichen (getrimmt), `history`
  max. 20 Einträge mit Rollen `user`/`assistant` und Inhalt 1–8000, `provider` optional,
  `sessionId` optional `[A-Za-z0-9_-]{8,64}`; unbekannte Felder und `system`/`tool`-Rollen
  werden mit 400 `REFLECTION_REQUEST_INVALID` abgelehnt. Ohne Schlüssel/Anbieter kommt
  `AI_PROVIDER_NOT_SET` bzw. `AI_KEY_MISSING` (400), ohne Provider-Aufruf.
- **Zitate:** Die Antwort wird auf `[n]` geprüft; nur `1 ≤ n ≤ Quellenzahl` bleibt erhalten
  und markiert die Quelle als `cited`. Ungültige Nummern werden samt überflüssiger
  Leerzeichen vor Satzzeichen entfernt; `citedSourceIndexes` ist aufsteigend. Die
  Assistant-History wird von allen `[n]`-Markern befreit (sie beziehen sich auf eine frühere
  Quellenliste). Die gespeicherte Rohdatei enthält die bereinigte Antwort.
- **Speicherung (write-once):** `raw/reflections/YYYY/YYYY-MM-DD_HHmmss_<id>.md` mit
  Frontmatter `kind: reflection`, `title: "Reflexion: <Frageauszug ≤80>"`, `source: vault`,
  `source_id`, `date`, `created_at`, `session_id`, `provider`, `model`, `source_count`,
  `cited_sources`, `sources: [{index,path,title,kind,date,cited}]` und Body mit
  `## Frage`, `## Antwort`, `## Quellen` (nummerierte Liste, `[zitiert]`-Markierung bzw.
  „Keine Quellen gefunden.“). Fehlt `sessionId`, erzeugt der Server eine UUID; jede
  Nachricht eines Gesprächs ist eine eigene Datei mit derselben `session_id`.
  Schlägt nur das Speichern fehl (z. B. blockierter Rohpfad), liefert die API die Antwort
  dennoch mit `reflection: null` und `saveError`; es wird nichts angewendet oder überschrieben.
  Nach erfolgreichem Schreiben wird der FTS-Index neu aufgebaut (Fehler bleiben nachholbar).
- **Lesen:** `GET /api/vault/entries?kind=reflection&limit=10&offset=0` und
  `GET /api/vault/entries/reflection/:id` (bestehende Entry-APIs); die Reflexion erscheint
  nach Index-Rebuild auch in der normalen Vault-Suche.

## Web-Oberfläche

- `web/src/api/wikiApi.ts` (Typen/Aufrufe + Fehlermeldungshelfer), `WikiPage` (`/wiki`,
  Nav „Wiki“) mit Statuskarten, Kompilieren, veraltet-/Prüfkarten-Hinweisen, Seitenliste,
  Detailansicht und `WikiMarkdown` (relative `.md`-Links bleiben im Wiki, externe Links
  neuer Tab). `ReflectionPage` (`/reflection`, Nav „Reflexion“) mit Providerauswahl aus
  den hinterlegten Keys, Warnhinweisen (extern/GWDG), Chat mit 12-Nachrichten-History und
  wiederverwendeter Session-ID, Quellen-/Zitatdarstellung, gespeicherten Reflexionen inkl.
  Detaildialog sowie „Neues Gespräch“. `ReflectionMarkdown`, `ReflectionSources`,
  `SavedReflectionDialog` sind eigenständige Komponenten.
- Der Thread bleibt rein im Browser; gespeichert werden die Rohreflexionen im Vault.
  Kein Streaming, kein SSE, keine Quellenbearbeitung, kein Löschen von Reflexionen über
  die UI (Raw ist write-once), keine Pending-/Konflikt-Auflösung per Klick (Nutzer entfernt
  die geänderte Wiki-Seite bzw. pflegt Raw-Quellen; die Prüfkarte erklärt das Vorgehen).

## Verifikation

- **Server:** `npm run build` und `npm test` → **388 Tests in 34 Dateien grün**; neu:
  `test/wiki-compiler.test.ts` (10) und `test/reflection-chat.test.ts` (9).
- **Wiki-Tests:** leerer Vault/Status/Gerüst-Adoption, vollständige Kompilierung
  (Themen, Personen, Ereignisse, Zeitachse, Muster, Frontmatter, Quellen, Indizes, Log,
  Prüfkarten, Raw unverändert), Ausschluss von Reflexionen + undatierte Quellen,
  No-op/parallele Läufe, neue Quelle → `stale` → Update + Log-Fortschreibung, Konflikt
  (Schutz vor Überschreiben, Prüfkarte, Auflösung), Waisen (Löschen nur unangetastet,
  Orphan-Konflikt), Merge-Karten (inkl. Kontrollfall ohne Merge), Prüfkarten-Ausnahme,
  Owner-Isolation/Login/Pfadvalidierung.
- **Reflexions-Tests:** strenge Validierung/Login/fehlende KI-Konfiguration, FTS-Quellen +
  Zitatbereinigung + gespeicherte Rohdatei + Entry-/Such-API, Fallback auf 4 jüngste
  Quellen, Trennung von fremden Vaults und Aufgaben, DeepSeek-Provideroverride + fehlender
  Key beim Override, Multi-Turn-Session/write-once/History-Bereinigung, 429 ohne Speicherung,
  `saveError` bei blockiertem Rohpfad, kein Feedback-Loop (Reflexion im Index, aber nie
  als Quelle).
- **Web:** `npx tsc -b` und `npm run build` (inkl. PWA) grün.
- **Live-Smoke GWDG (temporär, Key nur zur Laufzeit):** 3 Raw-Notizen → Kompilierung
  `{sources:3, themes:2, people:1, patterns:0, events:1, timeline:1, pages:12}`; zweiter
  Lauf `changed:false`; Theme-Seite `wiki/themes/teamarbeit.md` mit 3 Quellen; Reflexions-Chat
  mit `provider: gwdg`, `model: glm-5.3-flash`, 5 Quellen, zitiert `[1,2,4]`, gespeicherter
  Rohreflexion (3.545 Bytes, Frontmatter, `## Frage`/`## Antwort`/`## Quellen`), Entry-Liste
  und Detail lesbar. Der Modelltext bezog sich nachvollziehbar auf die zitierten Notizen.
- **Produktions-Smoke der gebauten `dist`:** temporärer Server mit frischer DB/Vault auf
  `127.0.0.1:8127`: Health `schemaVersion=26`, `migrationRequired=false`; eine Notiz per
  API → Wiki-Status `stale:true`; Kompilierung `changed:true` (10 Seiten: 8 neu,
  2 aktualisiert), zweiter Lauf `changed:false`; Seitenliste 12 Einträge, Theme-Seite
  `wiki/themes/teamarbeit.md` (1 Quelle); fehlende Seite 404 `WIKI_PAGE_NOT_FOUND`,
  Traversal 400 `VAULT_PATH_INVALID`; ohne Login 401 (Status/Kompilieren/Reflexion);
  Reflexions-Chat ohne Key 400 `AI_PROVIDER_NOT_SET`; manipulierte History 400
  `REFLECTION_REQUEST_INVALID`; noch keine Reflexionen gespeichert; `/wiki` liefert die
  SPA, das gebaute Bundle enthält Wiki- und Reflexions-Seiten; 0 Server-Fehlerzeilen.

## Bewusste Grenzen und offene Punkte

- Kein KI-Compiler, keine automatische Wiki-Kompilierung im Hintergrund (nur manueller
  Trigger über API/UI); kein Watcher.
- Keine Embeddings/Vektor-Suche im Reflexions-Retrieval (FTS5 + jüngste Einträge);
  `sqlite-vec` bleibt eine optionale, ungenutzte Fähigkeit des Index.
- Kein Streaming, keine serverseitige Chat-Persistenz über die Rohreflexionen hinaus,
  kein Löschen/Editieren von Reflexionen (write-once), keine Quellenauswahl durch den Nutzer.
- Wiki-Konflikte werden nicht automatisch zusammengeführt; `reviews/pending-cards.md` ist
  immer Compiler-Ausgabe. Manuell geänderte oder verwaiste Seiten bleiben erhalten.
- Entfernen einer Quelle bedeutet im Betrieb: Raw-Datei bleibt write-once; die Auflösung
  ist bewusst manuell (Datei löschen/neu kompilieren) und für Tests über `deleteRawFile`
  abgedeckt.
- Externe Provider (Gemini/DeepSeek) übertragen die ausgewählten Vault-Auszüge an den
  Anbieter; die UI warnt davor, der Server erzwingt keine Zustimmung. GWDG bleibt die
  datenschutzfreundlichere Standardwahl; gesperrte GWDG-Modelle werden nie gewählt.
- Kein MCP, kein Scoped-Token, keine Arcana-Nutzung.

## Nächster Schritt

Phase 7 (Härtung, Cutover, Betrieb): ARM64-/Docker-Smoke, Backup-/Restore-/Löschkonzept,
ADRs/README/`.env.example`-Abgleich, Altlasten-Entfernung, Performance-/Speichercheck;
MCP bleibt optional und nur mit Scoped-Token-/Revocation-Konzept.
