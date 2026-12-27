# Wiki als deterministischer Compiler und Reflexion nur aus dem eigenen Vault

**Datum:** 2026-12-27

**Status:** angenommen (Phase 6)

**Kontext:** [Phase-0-Bericht](../plans/phase-0-audit-und-entscheidungen.md) (Q1, Q7, Q8, Q11, Q12),
[ADR 0006](0006-vault-fundament.md), [Phase-6-Bericht](../plans/phase-6-wiki-und-reflexion.md)

## Kontext

Die Phase-0-Entscheidungen verlangen für Phase 6:

- `wiki/index.md`, `wiki/log.md`, `wiki/purpose.md` sowie `people/`, `events/`, `themes/`,
  `patterns/`, `timeline/` und `reviews/pending-cards.md` werden von einem Compiler mit
  klaren Frontmatter-Regeln aus dem Vault erzeugt; `raw/` bleibt unverändert.
- Konflikte werden nicht still überschrieben; Nutzeränderungen und unsichere
  Zusammenführungen erscheinen in `pending-cards.md`.
- Der Reflexions-/Mentoring-Chat ist ein getrennter Datenraum: Er liest und schreibt nur
  Vault-Inhalte, besitzt keine Werkzeuge und keinen Zugriff auf Aufgaben/Kalender/andere
  Nutzer; Quellen und Zitate müssen nachvollziehbar sein; Provider und Modell werden
  sichtbar gespeichert.
- Keine Arcana-/RAG-Nutzung; Reflexionsinhalte dürfen nicht in einen AI-Feedback-Loop
  geraten. Reflexionen sind als `raw/reflections/YYYY/<timestamp>_<id>.md` vorgesehen.

Vor Phase 6 existierten der Vault-Store (write-once, Manifest, Git, FTS5-Index), die
Migrationszentrum-APIs und der generische KI-Aufrufweg (`completeForUser`) mit
Reflexions-Purpose und Modell-Policy. Es gab keinen Compiler, keine Prüfkarten-Logik und
keinen Reflexions-Endpunkt.

## Entscheidung

### Kein KI-Compiler, keine neuen Tabellen

- Das Wiki wird **deterministisch** aus den Raw-Quellen kompiliert: keine KI, keine
  Netzwerkaufrufe, keine Zeitabhängigkeit in den Seiteninhalten. Zeit erscheint nur im
  Protokolleintrag (`wiki/log.md`) und als `compiledAt` im Zustand.
- Es werden **keine DB-Tabellen/Migrationen** ergänzt. Der Compiler-Zustand liegt als
  `wiki/.compiler-state.json` im Nutzer-Vault (versioniert), ebenso Protokoll und
  Prüfkarten. Schema bleibt 26 mit 29 Migrationen und 32 Tabellen.
- `listWikiPages`/`getWikiPage` lesen nur abgeleitete Dateien (`wiki/…md`, `reviews/…md`);
  Raw-Dateien sind über diese Endpunkte nicht erreichbar. `wiki/index.md` verlinkt die
  Prüfkarten ohne Zahl, weil die Konfliktzahl erst nach dem Seitenvergleich feststeht und
  die Index-Seite eine reine Funktion der Quellen bleiben soll.

### Quellen, Extraktion und Seitenmodell

- Quellen sind alle Raw-Markdown-Dateien außer `reflection` (kein Feedback-Loop) und
  `audio`; `transcript`/`document` sind einbezogen. Sortierung nach Pfad.
- Themen: Frontmatter-`tags` und Inline-Hashtags; Personen: Frontmatter-`people` und
  `[[Name]]`-Links. Codeblöcke werden ignoriert. Labels sind auf 2–60 Zeichen begrenzt.
- Slugs sind deterministisch (Umlaute, Diakritika, Kleinschreibung, Nicht-Alphanumerisches
  → `-`, max. 60 Zeichen, Hash-Fallback). Kanonisches Label ist das häufigste, Tie per
  `localeCompare("de")`; weitere Schreibweisen werden als `aliases` geführt.
- Unterscheiden sich Labels desselben Slugs mehr als durch Case/Whitespace, wird eine
  Merge-Prüfkarte erzeugt; die Seite entsteht trotzdem deterministisch. Das ist bewusst
  „flaggen statt blockieren“.
- Seiten: Themen/Personen je mit Index, Ereignisse nach Monat (plus `undatiert`),
  Zeitachse nach Jahr, Muster nur bei `count >= 3 && (months >= 2 || count >= 5)`,
  `purpose.md` und `index.md`. Jede Seite trägt `generated_by`, `source_fingerprint`,
  `sources` und folgt `serializeVaultMarkdown`.
- **Konsequenz der Fingerprint-Aufnahme:** Weil der globale Quellenstand in jeder Seite
  steht, werden bei jeder Quellenänderung alle Seiten neu geschrieben (`updated` umfasst
  alle bestehenden Modellseiten). Das ist für Git-Diffs noisy, aber macht jede Datei
  eindeutig einem Quellenstand zuordenbar; ein Lauf ohne Änderungen bleibt byte-identisch.

### Eigentum, Konflikte, Waisen und Protokoll

- Der Zustand speichert die Hashes der zuletzt generierten Seiten. Beim Lauf wird jede
  neue Seite gegen den aktuellen Dateiinhalt und den letzten generierten Hash geprüft.
  Schreiben ist nur erlaubt, wenn die Datei fehlt, schon dem neuen Inhalt entspricht, dem
  letzten generierten Hash entspricht oder beim ersten Lauf unverändert dem Gerüst
  entspricht.
- Andernfalls wird die Datei **nicht** verändert; es entsteht eine Konflikt-Prüfkarte.
  Der alte Eigentums-Hash bleibt erhalten, sodass der Konflikt stabil gemeldet wird, bis
  der Nutzer die Seite entfernt oder die Änderung in eine Raw-Quelle überführt.
- Verwaiste, früher generierte Seiten werden nur gelöscht, wenn sie unangetastet sind;
  sonst bleiben sie als Orphan-Konflikt erhalten.
- `reviews/pending-cards.md` wird als dokumentierte Ausnahme immer vom Compiler
  geschrieben (kein Konflikt für diese Datei), damit Prüfkarten nicht durch manuelle
  Änderungen unsichtbar werden.
- `wiki/log.md` wird nur bei tatsächlichen Änderungen (Seiten, Prüfkarten, Zustand,
  Initialisierung) fortgeschrieben; ein No-op lässt alle abgeleiteten Dateien unverändert.
  Persistierende Konflikte erzeugen keinen wiederholten Protokolleintrag.
- Kompilierungen je Nutzer werden serialisiert (`withCompileLock`), damit parallele
  Aufrufe nicht denselben Zustand überschreiben. `raw/` wird nie beschrieben.
- Schreibfehler bei Index/Git werden nicht zu Compile-Fehlern: Dateien bleiben gültig,
  Index und nächster Commit holen nach.

### Reflexions-Chat: getrennter Datenraum, FTS5-Retrieval, keine Embeddings

- Retrieval nutzt ausschließlich den lokalen FTS5-Index des eigenen Vaults und die
  jüngsten Raw-Einträge als Fallback. Es gibt keine Embedding-Erzeugung, keine
  Vektorsuche und keine Dritt-Suche; `sqlite-vec` bleibt ungenutzt.
- Kandidaten: Raw-Markdown ohne `reflection`, abgeleitete Seiten ohne `wiki_log` und
  `pending_cards`. Suchbegriffe: ≥ 3 Zeichen, Stoppwörter entfernt, max. 8, dedupliziert.
  Maximal 5 Suchtreffer; mit Treffern wird auf bis zu 6 Quellen mit jüngsten Raw-Einträgen
  aufgefüllt, ohne Treffer gibt es bis zu 4 jüngste Raw-Einträge. Ausschnitte sind max.
  500 Zeichen und bevorzugen die Stelle des ersten Suchtreffers.
- **Reflexionen werden nie als Quelle angeboten** – weder als Raw-Kandidat noch als
  abgeleitete Seite –, obwohl sie nach dem Speichern im FTS-Index liegen und über die
  normale Suche auffindbar sind. Die gerade erzeugte Antwort wird erst nach der
  Quellenauswahl gespeichert. Damit ist ein Feedback-Loop ausgeschlossen.
- Der Systemprompt behandelt Quellen ausdrücklich als Daten, nicht als Anweisungen;
  Zitate `[n]` sind nur für nummerierte Quellen erlaubt; keine Diagnosen/Therapie, bei
  Krisenhinweisen Verweis auf professionelle Hilfe; Deutsch, ca. 250 Wörter, 1–2 offene
  Fragen. Der Server ergänzt die Quellenliste und verlässt sich nicht auf Modellangaben.
- Zitatprüfung: Nur `1 ≤ n ≤ Quellenzahl` bleibt in der Antwort; ungültige `[n]` werden
  entfernt. `citedSourceIndexes` und `cited` werden daraus abgeleitet. Assistant-History
  wird von `[n]` bereinigt, weil sich alte Nummern auf eine andere Quellenliste beziehen.
- Der KI-Aufruf läuft über die bestehende Queue (`purpose: "reflection"`, temp 0.6,
  maxTokens 2048, reasoning low) und respektiert den optionalen Provider-Override der
  Anfrage; ohne Override gilt der Standardanbieter. GWDG wählt nur aus der
  Reflexions-Reihenfolge (`glm-5.3-flash`, `qwen3.5-397b-a17b`), EuroLLM und
  DeepSeek V4 Flash bleiben gesperrt. Kein Tool-Calling, keine Tools im Request.
- Eingaben werden strikt validiert (`.strict()`): nur `user`/`assistant`-History,
  Längenlimits, gültige `sessionId`. System-/Tool-Rollen sind nicht einschleusbar.

### Write-once-Speicherung und Fehlerverhalten

- Jeder Zug wird als eigene Rohdatei `raw/reflections/YYYY/YYYY-MM-DD_HHmmss_<id>.md`
  geschrieben (write-once), mit `session_id`, `provider`, `model`, `cited_sources`,
  `sources` und Body `## Frage`/`## Antwort`/`## Quellen`. Ohne `sessionId` erzeugt der
  Server eine UUID; mehrere Züge einer Session sind mehrere Dateien mit gleicher ID.
- Scheitert nur das Speichern, liefert die API die Antwort dennoch (`reflection: null`,
  `saveError`). Es wird nie nachträglich angewendet oder überschrieben; die Antwort bleibt
  sichtbar, der Fehler wird nicht verschluckt.
- Nach erfolgreichem Schreiben wird der FTS-Index neu aufgebaut (Fehler nachholbar).
  Lesen/Historie laufen über die bestehenden Entry-APIs (`kind=reflection`).

### Oberfläche

- `/wiki` (Nav „Wiki“): Status, Kompilieren, veraltet-/Prüfkarten-Hinweise, Seitenliste,
  Detailansicht; relative `.md`-Links bleiben im Wiki, externe Links öffnen einen neuen Tab.
- `/reflection` (Nav „Reflexion“): Providerauswahl aus hinterlegten Keys mit Warnhinweis
  für externe Anbieter, Chat mit 12-Nachrichten-History und Session-ID, Quellen mit
  Zitatmarkierung, gespeicherte Reflexionen samt Detaildialog, „Neues Gespräch“.
- Die Chat-Historie bleibt im Browser; gespeichert sind nur die Rohreflexionen.

### Bewusst nicht enthalten (v1)

- Kein KI-Compiler, keine automatische/Hintergrund-Kompilierung, kein Watcher.
- Keine Embedding-Erzeugung oder Vektorsuche; keine Quellenauswahl/Gewichtung durch Nutzer.
- Kein Streaming/SSE, kein Chat-Thread auf dem Server, kein Löschen/Editieren von
  Reflexionen über die UI, keine Konflikt-Auflösung per Klick, kein MCP/Scoped-Token.
- Keine Arcana-/RAG-Nutzung, keine Daten aus Aufgaben/Kalender/anderen Nutzern im Prompt.

## Konsequenzen

- Wiki und Prüfkarten sind vollständig aus Dateien und Quellen reproduzierbar; ein
  Neuaufbau ist jederzeit möglich, und Nutzeränderungen gehen nicht verloren.
- Der Compiler ist ohne KI lauffähig und damit offline, kostenlos und deterministisch;
  KI wird nur für den Reflexions-Chat genutzt. Das senkt Fehlerflächen und Kosten.
- Alle abgeleiteten Seiten ändern sich mit dem Quellen-Fingerprint; Git-Diffs sind
  dadurch umfangreicher als bei selektiver Aktualisierung. Das wird für die eindeutige
  Provenienz bewusst in Kauf genommen.
- Die Trennung von Raw, abgeleitetem Wiki und Reflexionsprotokollen bleibt erhalten:
  Raw ist unveränderlich, Wiki darf neu erzeugt werden (außer Nutzeränderungen),
  Reflexionen sind unveränderliche Gesprächsprotokolle und kein Wissensinput.
- Externe Anbieter (Gemini/DeepSeek) erhalten die ausgewählten Vault-Auszüge; das ist die
  bewusste Nutzerentscheidung aus Phase 2 mit UI-Warnung, kein Serverzwang.
- Offen für Phase 7: Betriebs-/Backup-/Restore-/Purge-Konzept, ARM64-/Docker-Smoke,
  Performance-/Speichercheck, optionale MCP-Schicht nur mit Scoped-Token/Revocation.
