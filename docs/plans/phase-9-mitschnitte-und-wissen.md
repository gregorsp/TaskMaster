# Phase 9 – Mitschnitte, Wissensdestillate, KI-Wiki und Entitäten-Graph

Status: verbindliche Design-Basis für die Umsetzung (Runde 1–4 abgestimmt).

## Entscheidungen

- **Alles bleibt Notiz.** Es gibt keinen eigenen Mitschnitt-Bereich und keine neue Hauptnavigation. Audio-Notizen können beim Erstellen und nachträglich als Mitschnitt markiert werden (Schalter, Badge, Filter). Textnotizen sind keine Mitschnitte.
- **Mitschnitt-Metadaten** sind optional: Anlass und Teilnehmende. Die KI darf beides aus dem Transkript vorschlagen und leere Felder befüllen; manuelle Eingaben werden nicht überschrieben.
- **Aufnahme:** Web-Live-Aufnahme und Upload eigener Audiodateien; bis 4 Stunden, Formate wie bei Audio-Notizen. Automatische Sprechertrennung ist best effort (nur wo das Transkriptions-Backend sie liefert), manuell korrigierbar.
- **Kein Einwilligungs-Hinweis, keine automatische Löschung.** Manuelles Löschen ist möglich; es entfernt die komplette Ableitungskette (Audio, Rohtranskripte, kanonische Transkripte, Destillate, Dossier, Entitätserwähnungen, belegte Wiki-/Graph-Inhalte). Normale Notizen verhalten sich beim Löschen wie bisher, werden aber ebenfalls von Wissensartefakten befreit.
- **KI-Auswertung:** Standardmäßig manueller Start „KI auswerten“ je Mitschnitt-Notiz. In den Einstellungen kann „Neue Mitschnitte automatisch auswerten & KI-Seiten aktualisieren“ aktiviert werden (Default aus); im Automatikmodus werden vorhandene KI-Wissensseiten betroffener Entitäten nach dem Destillat automatisch neu generiert, neue Seiten bleiben explizit. Die bisherige automatische Transkription ist davon getrennt.
- **Lokal-only:** Es gibt keinen lokalen Text-LLM. Der bestehende Schalter „Lokal-only Quellen einbeziehen“ (Entitäts-KI) gilt auch für die Wissens-KI. Default aus; nur bei ausdrücklichem Opt-in gehen lokal-only-Transkripte an die Cloud-KI. Die Transkription bleibt unabhängig davon lokal möglich.
- **Kanonisches Transkript:** Pro Audio-Notiz existiert genau eine kanonische, versionierte Transkriptfassung (aktuelle bearbeitete Segmente). Rohtranskripte bleiben als Audit-/Versionsbeleg erhalten. Änderungen erzeugen eine neue Version; Destillate werden veraltet und können neu erzeugt werden.
- **Destillat:** Jede auswertbare Quelle (Mitschnitte/Transkripte, Notizen, Tagebuch, Meditation, Dokumente) wird in versionierte Wissensbausteine destilliert: Kurzfassung, atomare Fakten/Aussagen mit wörtlichem Beleg, Entscheidungen, offene Punkte, To-dos (Verantwortliche/Fristen, nur Vorschläge), Teilnehmende/Sprecher, Themen und Entitätsnennungen pro Baustein. Dossier, KI-Wiki und Graph bauen darauf auf; Belege verweisen auf die Quelle. Das Destillat ist in der Mitschnitt-Ansicht sichtbar und korrigierbar.
- **Dossier:** Kurzfassung, Entscheidungen, offene Punkte, To-dos. Aufgaben werden nie automatisch angelegt; „Als Aufgabe anlegen“ öffnet eine Bestätigung.
- **KI-Wiki:** Eigene, versionierte Schicht nur für Entitätsseiten (Person, Organisation, Ort, Thema) über dem unveränderten deterministischen Compiler. Aufbau: Kurzfassung, ausführlicher Fließtext mit allen belegten Infos, freier Steckbrief (kein festes Schema, nur aus Quellen, keine Web-Anreicherung), Widersprüche, Quellenhinweise. Jede Aussage/jedes Steckbrief-Item trägt Inline-Belege. Der Compiler bleibt ohne KI-/Netzaufrufe; seine Seite bleibt als deterministischer Quellen-/Erwähnungsanhang erhalten.
- **Korrekturen:** Mausauswahl innerhalb eines Aussage-Blocks → Feedback → KI-Vorschlag mit Diff → Übernehmen/Ablehnen. Übernommene Korrekturen sind dauerhafte „Nutzerkorrekturen“ mit Audit-Historie, werden bei künftigen Neugenerierungen berücksichtigt und ersetzen/ergänzen die Seite, ohne Raw-Quellen zu verändern. „Fakt ergänzen“ ist gleichwertig möglich (optional mit Nutzerbeleg).
- **Graph:** Dritter Tab „Graph“ unter Wiki. Knoten sind Entitäten (Person, Organisation, Ort, Thema). Kanten sind **ungerichtet und ungelabelt** („verbunden“) und entstehen ausschließlich aus gemeinsamem Vorkommen in derselben destillierten Aussage. Keine KI-Beziehungsextraktion, keine Typen, keine Pfeile. Klick auf Kante zeigt die Belege; Klick auf Knoten öffnet die Wiki-Seite. Filter: Entitätstyp, Quelle, Zeitraum; Fokus 1–2 Schritte; Gesamtansicht optional.
- **Umsetzung:** Alles zusammen, keine Phasenaufteilung, keine Vorab-Mockups. Beispiele entstehen am laufenden Ergebnis.

## Datenhaltung

### SQLite (Migration 0030, `SCHEMA_VERSION = 28`)

- `notes` + `is_mitschnitt` (boolean, default 0), `occasion` (text), `participants_json` (JSON-Array von Namen, default `[]`).
- `transcript_segments` + `speaker` (text, nullable).
- `note_transcript_versions`: `id`, `note_id`, `user_id`, `version`, `text`, `segments_json`, `sha256`, `origin` (`transcription` | `edit`), `created_at`.
- `user_knowledge_settings`: `user_id`, `auto_evaluate_mitschnitte` (0/1), `updated_at`.
- `knowledge_jobs`: `id`, `user_id`, `kind` (`distillate` | `wiki`), `target_key`, `status` (`pending` | `running` | `done` | `failed`), `error`, `attempts`, `created_at`, `started_at`, `finished_at`, `updated_at`.

### Vault (hidden JSON, Git-versioniert, owner-only)

- `wiki/.knowledge/distillates.json`
- `wiki/.knowledge/wiki-pages.json`
- `wiki/.knowledge/corrections.json`

Diese Dateien liegen unter `wiki/`, sind aber keine `.md`-Dateien und erscheinen daher nicht in Wiki-Liste/Index/Reflexion. Schreibzugriffe sind pro Nutzer serialisiert und atomar (Temp+rename). KI-Inhalte werden nie unter `raw/` geschrieben.

## Server-API

Alle Routen unter `/api/knowledge`, `authGuard`, ausschließlich `request.user.id`. Fehler als `VaultError`/`AiFailure` (`statusCode`, `code`, `message`).

### Einstellungen

- `GET /api/knowledge/settings`
  → `{ autoEvaluateMitschnitte: boolean, includeLocalOnly: boolean, aiProvider: AiProvider|null, hasAiKey: boolean }`
- `PUT /api/knowledge/settings` body `{ autoEvaluateMitschnitte?: boolean, includeLocalOnly?: boolean }` (strict)
  → gleiche Form wie GET. `includeLocalOnly` schreibt denselben Wert wie die Entitäts-KI-Einstellung.

### Status / Synchronisation

- `GET /api/knowledge/status`
  → `{ sourcesTotal, sourcesEligible, localOnlyExcluded, distilled, pending, running, failed, stale, entityPages, wikiGenerated, wikiStale, jobs: { pending, running } }`
- `POST /api/knowledge/sync` body `{}` optional
  → `{ queued: number, alreadyDone: number, skippedLocalOnly: number }`
  Enqueued Destillate für alle auswertbaren Quellen, deren kanonischer Hash fehlt/abweicht oder deren Destillat nicht `done` ist.

### Mitschnitt / Dossier / Destillat

- `GET /api/knowledge/notes/:noteId`
  → `{ noteId, isMitschnitt, occasion, participants: string[], transcript: { version, text, createdAt, hasTranscript, speakerLabels: string[], privacy: "cloud"|"local_only"|"mixed"|null, localOnly: boolean }, evaluation: { status: "idle"|"queued"|"running"|"done"|"failed"|"stale", error: string|null, canEvaluate: boolean, blockReason: string|null, autoEvaluate: boolean, provider: string|null, model: string|null, generatedAt: string|null, summary: string|null, participants: Array<{name, role?: string|null}>, occasion: string|null, units: DistilledUnit[], dossier: { facts: DistilledUnit[], decisions: DistilledUnit[], openQuestions: DistilledUnit[], actionItems: DistilledUnit[] } } }`
- `POST /api/knowledge/notes/:noteId/evaluate`
  → `{ queued: true, alreadyQueued?: boolean }`
  Fehler: 404 Notiz; 409 `NOT_A_MITSCHNITT`, 409 `TRANSCRIPT_NOT_READY`, 409 `LOCAL_ONLY_EXCLUDED`, 400 `AI_PROVIDER_NOT_SET`/`AI_KEY_MISSING`.
- `PATCH /api/knowledge/notes/:noteId/distillate/units/:unitId` body `{ text?: string, type?: "fact"|"decision"|"open_question"|"action_item", owner?: string|null, dueDate?: string|null }`
  → aktualisierte `GET`-Ansicht. Markiert `userEdited` am Unit, macht abhängige KI-Wiki-Seiten veraltet. 404 bei fehlendem Unit.
- `GET /api/knowledge/source?key=<sourceKey>`
  → `{ sourceKey, sourceType, title, kind, date, noteId: string|null, isTranscript: boolean, text: string, segments: Array<{ recordingId: string, idx: number, startMs: number, endMs: number, speaker: string|null, text: string }> }`

`DistilledUnit`:
```ts
{
  id: string;                 // stabil innerhalb des Destillats, z. B. "u1"
  type: "fact" | "decision" | "open_question" | "action_item";
  text: string;
  quote: string;              // wörtlicher Beleg aus der Quelle
  anchor: { recordingId?: string; startMs?: number; endMs?: number; segmentIdxs?: number[]; speaker?: string | null } | null;
  entities: Array<{ name: string; type: "person"|"theme"|"place"|"organization" }>;
  owner?: string | null;
  dueDate?: string | null;    // YYYY-MM-DD
  userEdited?: boolean;
}
```

### KI-Wiki-Seiten

- `GET /api/knowledge/wiki/page?path=<wikiPath>`
  → `{ supported: boolean, entity: { id, name, type, slug, pagePath } | null, page: AiWikiPageView | null, generation: { status: "none"|"queued"|"running"|"ready"|"stale"|"failed", error: string|null, provider: string|null, model: string|null, generatedAt: string|null }, corrections: CorrectionAudit[] }`
  Nur Entitätsseiten (`wiki/{people|organizations|places|themes}/{slug}.md`) liefern `supported: true`.
- `POST /api/knowledge/wiki/build` body `{ pagePath?: string, all?: boolean }`
  → `{ queued: number, pagePaths: string[] }`
  `all: true` enqueued alle Entitätsseiten; sonst genau `pagePath`.
- `POST /api/knowledge/corrections` body `{ pagePath, mode: "replace"|"add", blockId?: string, selectedText?: string, feedback: string, userEvidence?: string }`
  → `{ correction: CorrectionAudit }` (Status `proposed`). `replace` verlangt `blockId` + `selectedText` innerhalb des aktuell gerenderten Blocks; `add` verlangt `feedback` (der neue Fakt) und optional `userEvidence`.
- `POST /api/knowledge/corrections/:id/accept` → `{ correction, page: AiWikiPageView }`
- `POST /api/knowledge/corrections/:id/reject` → `{ correction }`
- `GET /api/knowledge/corrections?pagePath=<wikiPath>` → `{ items: CorrectionAudit[] }`

`AiWikiPageView`:
```ts
{
  pagePath: string;
  entity: { id, name, type, slug };
  generatedAt: string;
  provider: string;
  model: string;
  stale: boolean;
  coverage: { sources: number; units: number; sourcesUsed: number; localOnlyExcluded: number };
  summary: AiBlock[];
  prose: Array<{ heading: string; blocks: AiBlock[] }>;
  steckbrief: AiBlock[];
  conflicts: AiBlock[];
  corrections: { accepted: number };
}
```
`AiBlock`:
```ts
{
  id: string;
  label?: string | null;
  text: string;
  citations: Array<{ sourceKey, sourceTitle, sourceDate, sourceKind, quote, anchor, noteId?: string|null }>;
  origin?: "ai" | "user_correction";
  correctionId?: string;
  feedback?: string;
}
```
`CorrectionAudit`:
```ts
{
  id, pagePath, mode: "replace"|"add", blockId: string|null, selectedText: string|null,
  feedback: string, originalText: string, proposedText: string, explanation: string,
  userEvidence: string|null, status: "proposed"|"accepted"|"rejected", createdAt,
  resolvedAt: string|null, sourceGeneratedAt: string|null
}
```

### Graph

- `GET /api/knowledge/graph?focusPath=&focus=&depth=1|2&types=person,theme&source=<sourceKey>&from=YYYY-MM-DD&to=YYYY-MM-DD`
  → `{ nodes: Array<{ id, label, type, wikiPath, hasWikiPage, evidenceCount }>, edges: Array<{ id, source, target, weight, evidence: Array<{ sourceKey, sourceTitle, sourceDate, unitId, text, quote, anchor, noteId?: string|null }> }>, focusNodeId: string|null, totalNodes, totalEdges }`
  Kanten sind ungerichtet, ungelabelt, aus gemeinsamem Vorkommen in derselben destillierten Aussage. `focus`/`focusPath` filtert auf die 1–2-Schritt-Nachbarschaft; ohne Fokus wird der Gesamtgraph geliefert. Nur Entitäten aus der effektiven Entitätsliste (Registry + explizite Marker) werden zu Knoten.

## Notizen/Transkript-Erweiterungen

- `POST /api/notes` akzeptiert zusätzlich `isMitschnitt?: boolean`, `occasion?: string|null`, `participants?: string[]`; nur für `kind: "audio"` erlaubt.
- `PATCH /api/notes/:id` akzeptiert dieselben Felder (nur Audio). Markieren einer bestehenden Audio-Notiz ist möglich.
- `GET /api/notes?mitschnitt=true` filtert auf Mitschnitt-Notizen. Listeneinträge enthalten `isMitschnitt`, `occasion`, `participants`.
- `GET /api/notes/:id` liefert zusätzlich diese Felder; Segmente enthalten `speaker`.
- `PUT /api/recordings/:id/segments` akzeptiert optional `speaker` pro Segment; Antwort enthält `speaker`.
- Aufnahme-Limit: bis 4 Stunden, bis 512 MiB pro Aufnahme. Remote-Transkription wird für lange Aufnahmen chunked (20-Minuten-Blöcke); jeder Block wird über die bestehende Trim-/Zeitabbildung auf die Originalzeit zurückgeführt.
- Bei Transkriptionsabschluss und Segmentbearbeitung wird automatisch eine neue kanonische Transkriptversion angelegt. Bei aktivierter Automatik (und vorhandenem KI-Schlüssel) wird für Mitschnitt-Notizen ein Destillat-Job eingereiht.
- Manuelles Löschen einer Notiz entfernt zusätzlich Rohtranskripte + Manifest, Transkriptversionen, Destillate, betroffene KI-Wiki-Seiten/Korrekturen und Entitätserwähnungen; die Suche/Wiki-Kompilierung kann anschließend neu aufgebaut werden.

## KI-Verarbeitung

- Zweck `synthesis` über `completeForUser`; kein lokaler Text-LLM, kein stiller Cloud-Fallback.
- Keine Provider-JSON-Modi: Prompts mit strengen JSON-Anweisungen, tolerantes Parsen (Codefences/Objektfindung) und Validierung.
- Destillat: Chunking nach ca. 12–16k Zeichen; pro Chunk ein Aufruf. Aussagen müssen einen wörtlichen Beleg enthalten; der Server prüft den Beleg gegen den Chunk und leitet daraus die Anker (Segment/Zeit) ab. Ungültige Aussagen werden verworfen.
- KI-Wiki: Relevante Destillat-Bausteine werden in Batches (~14k Zeichen) aufgeteilt. Jeder Batch liefert belegte Kurzfassungs-, Fließtext-, Steckbrief- und Widerspruchsblöcke; alle Batches werden zusammengeführt. Jeder Block muss gültige Unit-IDs zitieren. Übernommene Nutzerkorrekturen werden als verbindlicher Kontext mitgegeben und anschließend als Overlay angewendet (auch wenn der Block bei der Neugenerierung nicht mehr existiert).
- Korrekturvorschlag: ein synchroner `synthesis`-Aufruf mit Block, Auswahl, Feedback, Entität und Belegkontext; Antwort `{ correctedText, explanation }`. Für `add` wird der neue Fakt daraus formuliert. Kein automatisches Übernehmen.
- Jobs: eigener Scheduler (Intervall ~2 s) verarbeitet `knowledge_jobs` sequenziell; `running` wird beim Start auf `pending` zurückgesetzt. Schreibfehler werden als Jobfehler sichtbar. Jobs sind wiederholbar (gleicher Zielschlüssel wird nicht doppelt eingereiht, solange pending/running).

## Graph-Logik

1. Einheiten (Units) aus allen `done`-Destillaten sammeln.
2. Entitätsnennungen je Unit gegen die effektive Entitätsliste (Name + Aliase + Typ) auflösen; nur aufgelöste Entitäten zählen.
3. Für jede Unit alle Paare unterschiedlicher Entitäten als ungerichtete Kante mit Beleg (Unit-Text, Quote, Anker, Quelle) sammeln; gleiche Paare aggregieren (`weight` = Anzahl Belege, Evidenzliste gekappt).
4. Filter (Typ, Quelle, Zeitraum) auf Evidenz anwenden; Fokus über BFS 1–2 Schritte.
5. Knoten-Klick öffnet `wikiPath`; Kanten-Klick zeigt Evidenz.

## Akzeptanz

- Markieren beim Erstellen und nachträglich; Filter und Badge; optionaler Upload; 4h-Limit.
- Manueller und automatischer Auswertungsstart; Lokal-only-Opt-in.
- Dossier und To-do-Vorschläge ohne automatische Aufgabenanlage.
- Sichtbares, editierbares Destillat; kanonische Transkriptversion statt aller Rohrevisionen.
- KI-Wiki mit Kurzfassung, Fließtext, freiem Steckbrief, Belegen, Korrektur-Vorschlag/Bestätigung/Audit, Ergänzen.
- Graph-Tab mit ungelabelten belegten Verbindungen, Filtern und Evidenz.
- Manuelles Löschen räumt die Ableitungskette auf; keine automatische Löschung; kein Consent-Hinweis.
- Server-Build, Web-Build und Tests laufen; neue Tests decken die Kernpfade ab.
