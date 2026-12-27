# Wiki als deterministischer Compiler und Reflexion nur aus dem eigenen Vault

**Datum:** 2026-12-27

**Status:** angenommen (Phase 6); Phase-8-Nachtrag (opt-in KI-Entitätserkennung)

**Kontext:** [Phase-0-Bericht](../plans/phase-0-audit-und-entscheidungen.md) (Q1, Q7, Q8, Q11, Q12),
[ADR 0006](0006-vault-fundament.md), [ADR 0011](0011-ki-entitaetserkennung-und-modellwahl.md),
[Phase-6-Bericht](../plans/phase-6-wiki-und-reflexion.md),
[Phase-8-Bericht](../plans/phase-8-ki-entitaetserkennung.md)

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

### Kein KI-Aufruf im Compiler; Tabellenstand (Phase 6)

- Das Wiki wird **deterministisch** kompiliert: Der Compiler selbst ruft **keine KI**
  und keine Netzwerkdienste auf; Zeit erscheint nur im Protokolleintrag
  (`wiki/log.md`) und als `compiledAt` im Zustand. Seit Phase 8 liest er zusätzlich die
  opt-in Entitäts-Registry und rechnet gespeicherte, als KI-erkannt gekennzeichnete
  Erwähnungen ein. Das sind gespeicherte Registry-Daten, **kein Modellaufruf zur
  Kompilierzeit**; die Erkennung läuft vorher/getrennt über die KI-Queue
  ([ADR 0011](0011-ki-entitaetserkennung-und-modellwahl.md)).
- In Phase 6 wurden **keine DB-Tabellen/Migrationen** ergänzt. Der Compiler-Zustand
  liegt als `wiki/.compiler-state.json` im Nutzer-Vault (versioniert), ebenso Protokoll
  und Prüfkarten. Schema war damals 26 mit 29 Migrationen und 32 Tabellen. Phase 8
  ergänzt mit Migration `0029` nur die Einstellungstabellen
  `user_ai_model_settings` und `user_entity_ai_settings` (Schema 27, 30 Migrationen,
  34 Tabellen); die Entitäts-Registry bleibt als `wiki/.entity-registry.json` im Vault.
- `listWikiPages`/`getWikiPage` lesen nur abgeleitete Dateien (`wiki/…md`, `reviews/…md`);
  Raw-Dateien sind über diese Endpunkte nicht erreichbar. `wiki/index.md` verlinkt die
  Prüfkarten ohne Zahl, weil die Konfliktzahl erst nach dem Seitenvergleich feststeht und
  die Index-Seite eine reine Funktion der Quellen bleiben soll.

### Quellen, Extraktion und Seitenmodell

- Quellen sind alle Raw-Markdown-Dateien außer `reflection` (kein Feedback-Loop) und
  `audio`; `transcript`/`document` sind einbezogen. Sortierung nach Pfad. Für die
  optionale KI-Entitätserkennung gelten dieselben Quellen, aber `local_only`-Transkripte
  nur mit separatem Opt-in; KI-Erwähnungen aus nicht (mehr) berechtigten Quellen werden
  ausgefiltert. Der Compiler selbst liest Raw-Quellen weiterhin für explizite Marker
  und Muster.
- Themen: Frontmatter-`tags` und Inline-Hashtags; Personen: Frontmatter-`people` und
  `[[Name]]`-Links; seit Phase 8 optional Orte/Organisationen aus Frontmatter-`places`
  bzw. `organizations`. Codeblöcke werden ignoriert. Labels sind auf 2–60 Zeichen
  begrenzt.
- Slugs sind deterministisch (Umlaute, Diakritika, Kleinschreibung, Nicht-Alphanumerisches
  → `-`, max. 60 Zeichen, Hash-Fallback). Kanonisches Label ist das häufigste, Tie per
  `localeCompare("de")`; weitere Schreibweisen werden als `aliases` geführt.
- Unterscheiden sich Labels desselben Slugs mehr als durch Case/Whitespace, wird eine
  Merge-Prüfkarte erzeugt; die Seite entsteht trotzdem deterministisch. Das ist bewusst
  „flaggen statt blockieren“.
- Seiten: Themen/Personen/Orte/Organisationen je mit Index, Ereignisse nach Monat (plus
  `undatiert`), Zeitachse nach Jahr, Muster nur bei
  `count >= 3 && (months >= 2 || count >= 5)`, `purpose.md` und `index.md`. Jede Seite
  trägt `generated_by`, `source_fingerprint`, `sources` und folgt
  `serializeVaultMarkdown`. Phase 8 erweitert Ordner (`wiki/places/`,
  `wiki/organizations/`), Musterpräfixe (`ort-`, `organisation-`), `WikiCounts`
  (`places`, `organizations`) sowie Index, Zweck und Zeitachse um beide Typen.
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
- **KI-Fragen sind keine Prüfkarten:** Offene Merge-, Typ- und vage Fragen der
  optionalen Entitätserkennung (Phase 8) stehen im Wiki-Untermenü **Entitäten**, nicht
  in `reviews/pending-cards.md`. Dort bleiben ausschließlich Seitenkonflikte und
  unsichere Schreibweisen-Merges aus expliziten Markern; der Text der Prüfkarten weist
  ausdrücklich auf das Entitäten-Untermenü hin.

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
  Seit Phase 8 ergänzt um das Untermenü **Entitäten** (Filter, offene Fragen, Merge/
  Umbenennen/Typ/Trennen/Ignorieren/Entfernen, manuelles Anlegen, Ignorierliste,
  Analyse-Status/Aktionen) sowie die Anzeige der erweiterten Zähler und Ordner.
- `/reflection` (Nav „Reflexion“): Providerauswahl aus hinterlegten Keys mit Warnhinweis
  für externe Anbieter, Chat mit 12-Nachrichten-History und Session-ID, Quellen mit
  Zitatmarkierung, gespeicherte Reflexionen samt Detaildialog, „Neues Gespräch“.
- Die Chat-Historie bleibt im Browser; gespeichert sind nur die Rohreflexionen.

### Bewusst nicht enthalten (Phase-6-Stand v1)

- Kein KI-Compiler, keine automatische/Hintergrund-Kompilierung, kein Watcher.
- Keine Embedding-Erzeugung oder Vektorsuche; keine Quellenauswahl/Gewichtung durch Nutzer.
- Kein Streaming/SSE, kein Chat-Thread auf dem Server, kein Löschen/Editieren von
  Reflexionen über die UI, keine Konflikt-Auflösung per Klick, kein MCP/Scoped-Token.
- Keine Arcana-/RAG-Nutzung, keine Daten aus Aufgaben/Kalender/anderen Nutzern im Prompt.

### Nachtrag Phase 8: opt-in Entitätserkennung, gespeicherte KI-Daten

- **Der Compiler bleibt KI-frei:** Er ruft zur Kompilierzeit weder ein Modell noch
  einen Netzwerkdienst auf und startet keine Analyse. Die optionale
  KI-Entitätserkennung liefert ausschließlich **gespeicherte, gekennzeichnete
  Registry-Daten** (`wiki/.entity-registry.json` im Vault), und nur wenn der Nutzer sie
  eingeschaltet hat. Beim Ausschalten werden KI-Entitäten und KI-Aliase ausgeblendet,
  die Registry bleibt erhalten; explizite Marker und manuell angelegte Entitäten
  bleiben sichtbar. Ein Modellwechsel löst keine automatische Neu-Analyse aus.
- **Vier Entitätstypen:** `theme`, `person`, `place`, `organization` mit den Ordnern
  `wiki/themes/`, `wiki/people/`, `wiki/places/`, `wiki/organizations/` (je
  `index.md`) und den Musterpräfixen `thema-`, `person-`, `ort-`, `organisation-`.
  `WikiCounts` enthält zusätzlich `places` und `organizations`; Index, Zweck,
  Zeitachse, Ereignisse und Muster berücksichtigen sie. Neue optionale explizite
  Frontmatter-Felder `places`/`organizations`; `tags`/`#hashtag` und
  `people`/`[[Name]]` bleiben unverändert.
- **Kennzeichnung:** Entitätsseiten zeigen bei KI-Erwähnungen „KI-erkannt“,
  Prozentwert (Modell-Selbsteinschätzung, nicht kalibriert), Anbieter und Modell sowie
  den Quelllink; die Aufschlüsselung nennt „x explizit, y KI“. Frontmatter u. a.
  `ai_recognized`, `explicit_source_count`, `ai_source_count`, `ai_mention_count`,
  `origin`, `aliases`, `sources`. Explizite Marker bleiben unmarkiert und autoritativ;
  manuelle Entitäten heißen „manuell“, Seiten ohne KI-Beteiligung weiterhin „Keine KI“.
- **Effektive Entitäten und Fingerabdruck:** Explizite Marker werden deterministisch
  extrahiert und nur per Name oder gespeichertem `explicitLabels` mit Registry-Daten
  verbunden; ein KI-Alias vereinnahmt keinen expliziten Marker. Der Entity-Fingerprint
  (Registry + `enabled` + zulässige Quellpfade, ohne Analysefortschritt) fließt in den
  Compiler-Zustand ein, sodass `stale` auch reine Entitäts-/Einstellungsänderungen
  erkennt. Ein Lauf ohne Änderungen bleibt byte-identisch.
- **Quellen/Datenschutz:** Die Entitätserkennung nutzt dieselben Vault-Quellen (ohne
  `reflection`/`audio`); `local_only`-Transkripte nur mit separatem Opt-in. Externe
  Anbieter nur nach ausdrücklicher Freigabe und UI-Warnung.
- **Schema:** Migration `0029` ergänzt nur die Einstellungstabellen
  `user_ai_model_settings` und `user_entity_ai_settings` (`SCHEMA_VERSION = 27`,
  30 Migrationen, 34 Tabellen); Entitätsdaten bleiben im Vault. Details:
  [ADR 0011](0011-ki-entitaetserkennung-und-modellwahl.md) und
  [Phase-8-Bericht](../plans/phase-8-ki-entitaetserkennung.md).

## Konsequenzen

- Wiki und Prüfkarten sind vollständig aus Dateien und Quellen reproduzierbar; ein
  Neuaufbau ist jederzeit möglich, und Nutzeränderungen gehen nicht verloren.
- Der Compiler ist ohne KI lauffähig und damit offline, kostenlos und deterministisch.
  KI wird für den Reflexions-Chat und – opt-in – für die Entitätserkennung genutzt;
  deren Ergebnisse sind gespeicherte, gekennzeichnete Registry-Daten und keine
  Compiler-Aufrufe. Das senkt Fehlerflächen und Kosten.
- Alle abgeleiteten Seiten ändern sich mit dem Quellen-Fingerprint; Git-Diffs sind
  dadurch umfangreicher als bei selektiver Aktualisierung. Das wird für die eindeutige
  Provenienz bewusst in Kauf genommen.
- Die Trennung von Raw, abgeleitetem Wiki und Reflexionsprotokollen bleibt erhalten:
  Raw ist unveränderlich, Wiki darf neu erzeugt werden (außer Nutzeränderungen),
  Reflexionen sind unveränderliche Gesprächsprotokolle und kein Wissensinput.
- Externe Anbieter (Gemini/DeepSeek) erhalten die ausgewählten Vault-Auszüge; das ist die
  bewusste Nutzerentscheidung aus Phase 2 mit UI-Warnung, kein Serverzwang. Seit Phase 8
  gilt das auch für die Entitätsanalyse, dort nur nach Opt-in, Freigabe des Anbieters
  und – bei `local_only`-Transkripten – gesondertem Opt-in.
- Die optionale Entitäts-Registry liegt im Vault (Git-versioniert, Klartext innerhalb
  der Vault-Schutzgrenze) und ist owner-only. Offen bleiben lokale Embeddings, der
  UI-Cutover der Bestandsansichten und MCP (nur mit Scoped-Token/Revocation-Konzept).
