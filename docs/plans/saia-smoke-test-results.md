# GWDG/SAIA-Smoke-Test – Ergebnisse

**Datum:** 2026-12-27

**Zweck:** Phase-0-Verifikation der GWDG-API mit nicht-privaten, synthetischen Testdaten.

**Key:** Wurde ausschließlich zur Laufzeit aus der lokalen DSH-Credential-Ablage gelesen; der
Schlüssel ist nicht in diesem Dokument, in Logs oder im Repository enthalten.

**Verbrauch:** 7 zählende Requests (3 Chat, 3 Audio, 1 Docling); laut Headern blieben am Ende
**793 von 800** Tagesanfragen übrig. Kein 429 wurde provoziert.

## 1. Modellkatalog

`GET https://chat-ai.academiccloud.de/v1/models` mit Bearer-Key: **HTTP 200**, 14 Modelle,
alle `status: "ready"`, alle `owned_by: "chat-ai"`. Kein Eintrag hatte ein `external`-Feld;
kein `id` oder `name` enthielt `External`. Der Models-Aufruf lieferte keine
`x-ratelimit-*`-Header (die Gegenprobe auf Chat-/Audio-/Docling-Antworten schon).

| Modell-ID | Anzeigename | Status | Input | Output |
|---|---|---|---|---|
| `deepseek-v4-flash-0731` | DeepSeek V4 Flash 0731 | ready | text | text, thought |
| `deepseek-v4.1-flash-1017` | DeepSeek V4.1 Flash 1017 | ready | text, image | text, thought |
| `eurollm-22b-instruct-2512` | EuroLLM 22B Instruct 2512 | ready | text | text |
| `gemma-4-31b-it` | Gemma 4 31B Instruct | ready | text, image | text, thought |
| `glm-5.3` | GLM 5.3 | ready | text | text, thought |
| `glm-5.3-flash` | GLM 5.3 Flash | ready | text, image, video | text, thought |
| `meta-llama-3.1-8b-instruct` | Meta Llama 3.1 8B Instruct | ready | text | text |
| `mistral-large-4-1t-a52b` | Mistral Large 4 1T A52B | ready | text, image | text, thought |
| `qwen3-30b-a3b-instruct-2507` | Qwen 3 30B A3B Instruct 2507 | ready | text | text |
| `qwen3-coder-next` | Qwen 3 Coder Next | ready | text | text |
| `qwen3-omni-30b-a3b-instruct` | Qwen 3 Omni 30B A3B Instruct | ready | text, image, audio | text |
| `qwen3.5-397b-a17b` | Qwen 3.5 397B A17B | ready | text, image | text, thought |
| `qwen3.6-35b-a3b` | Qwen 3.6 35B A3B | ready | text, image | text |
| `qwen3.8-27b` | Qwen 3.8 27B | ready | text, image, video | text, thought |

**Einordnung für die statische Allowlist:**

- Die sieben in der Aufgabe genannten IDs sind vorhanden und `ready`.
- Vorgeschlagene kuratierte Allowlist: die sieben genannten IDs; die übrigen sieben Modelle
  werden nur nach ausdrücklicher Prüfung/Freigabe aufgenommen. Kein Modell wird allein aufgrund
  seines Fehlens eines `(External)`-Suffixes automatisch erlaubt.
- `eurollm-22b-instruct-2512` und `deepseek-v4-flash-0731` sind gemäß Aufgabe zusätzlich für
  `reflection`/`mentoring` gesperrt; ein Purpose-Router setzt das durch.
- Ein Live-Test der `(External)`-Sperre war nicht möglich, weil in diesem Account kein solches
  Modell gelistet war. Die Sperre wird mit Fixtures (`(External)` in `name`, `external: true`,
  `external: false` + `(External)`, `bridge/…`, unbekannte IDs, Status nicht `ready`) getestet.
- `qwen3-omni-30b-a3b-instruct` akzeptiert Audio als Eingabe; der Audio-Pfad wurde in diesem
  Smoke-Test nicht separat aufgerufen.

## 2. Rate Limits und Header

Live beobachtet auf Chat-, Audio- und Docling-Antworten (nicht auf `/models`):

```text
x-ratelimit-limit-requests-10s: 10
x-ratelimit-limit-requests-hour: 400
x-ratelimit-limit-requests-day: 800
x-ratelimit-remaining-requests-10s: 9 … 8
x-ratelimit-remaining-requests-hour: 399 … 393
x-ratelimit-remaining-requests-day: 799 … 793
x-ratelimit-reset-requests-10s: 12 … 20
x-ratelimit-reset-requests-hour: 6297 … 6236
x-ratelimit-reset-requests-day: 27897 … 27836
```

- Die Chat-, Audio- und Docling-Aufrufe **teilten sich sichtbar dieselben Tages-/Stundenzähler**;
  die frühere Community-Annahme eines separaten Audio-Quotas bestätigt sich in diesen Headern
  nicht. Der 10-s-Zähler sinkt pro Aufruf und erholt sich schnell.
- Der Default von 1 Request/s ist konservativer als 10 Requests/10 s und bleibt als
  Token-Bucket-Standard geeignet.
- `x-ratelimit-scope` und `x-should-retry` erschienen nicht auf erfolgreichen Antworten; ihr
  Verhalten bei 429 ist aus der GWDG-Doku übernommen und wird mit Mocks getestet, nicht durch
  absichtliches Auslösen eines Limits.
- Die Kostenfelder der Antworten meldeten `cost: 0`, `cost_currency: "EUR"`. Das ist kein
  belastbarer Preisnachweis; Kostenkontrolle bleibt konfigurierbar.

## 3. Chat, Tool-Calling und Reasoning

### 3.1 Qwen 3.6 35B A3B – Tool-Calling, Reasoning aus

Request-Kern: `model: "qwen3.6-35b-a3b"`,
`chat_template_kwargs: { enable_thinking: false }`, eine Funktionsdefinition `echo_test`.

```text
HTTP 200
finish_reason: tool_calls
message.tool_calls[0].function.name: echo_test
message.tool_calls[0].function.arguments: {"value": "saia-smoke"}
usage: prompt_tokens=310, completion_tokens=29, reasoning_tokens=0
```

**Ergebnis:** Tool-Calling funktioniert; Reasoning ist mit `enable_thinking: false`
deaktivierbar (0 Reasoning-Tokens). `x-ratelimit-scope`/`x-should-retry` fehlten auf der
Erfolgsantwort.

### 3.2 Qwen 3.8 27B – Tool-Calling, Reasoning aus

Gleicher Test mit `model: "qwen3.8-27b"` und `enable_thinking: false`.

```text
HTTP 200
finish_reason: tool_calls
message.tool_calls[0].function.name: echo_test
message.tool_calls[0].function.arguments: {"value": "saia-qwen38"}
usage: prompt_tokens=312, completion_tokens=31, reasoning_tokens=0
```

**Ergebnis:** Tool-Calling funktioniert auch hier; Routine-Tool-Calls können ohne Reasoning
laufen. Beide Qwen-Modelle sind als `tool_calling`-Kandidaten geeignet.

### 3.3 GLM 5.3 Flash – Reasoning-Parameter

Request mit `chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low" }`, sehr
einfacher Prompt („Reply with exactly OK“):

```text
HTTP 200
finish_reason: stop
content: "OK"
usage: prompt_tokens=27, completion_tokens=3, reasoning_tokens=0
```

**Ergebnis:** Der Parameter wird akzeptiert. Wegen des trivialen Prompts ist nicht belegt,
dass Reasoning tatsächlich sichtbar/erzwungen wird; die Antwort war regulär und ohne
separates Reasoning-Feld. Für teure Synthese-Prompts wird Reasoning über die jeweilige
Provider-Konfiguration getestet und protokolliert. `qwen3.5-397b-a17b` ist `ready`, wurde aber
nicht separat aufgerufen.

### 3.4 Fehlerformat unbekanntes Modell

`POST /v1/chat/completions` mit `model: "__definitely_not_a_real_model__"`:

```text
HTTP 404
{"error":{"message":"Unknown model/service","type":"not_found_error","param":null,"code":null}}
```

Bestätigt das OpenAI-kompatible Fehlerformat; `type`/`code` werden im Client nicht zur
Steuerung verwendet, sondern Status + `message`. Die beiden anderen Formate (`detail` und
Gateway-`message`/`request_id`) wurden bereits in Phase 0 ohne Auth beobachtet und werden im
Client generisch geparst.

## 4. Audio-Transkription

Alle Audio-Tests nutzten **synthetische** lokale TTS-Aufnahmen (ca. 9,5 s deutsch bzw. 16,6 s
deutsch/englisch mit zwei Stimmen). Keine echten Personen- oder Projektdaten.

### 4.1 Whisper large v3, `verbose_json`, ohne Diarization

```text
POST https://saia.gwdg.de/v1/audio/transcriptions
model=whisper-large-v3
response_format=verbose_json
diarize=false
prompt="TaskMaster, Academic Cloud, Notizbuch"
```

```text
HTTP 200, Dauer ca. 1,2 s
Top-Level-Keys: task, language, duration, text, segments
language: "de"
segments[0]: { start, end, text, avg_logprob }
segment_count: 2
```

Transkribierter Text (synthetisch):

> Hallo, dies ist ein synthetischer Test für Taskmaster und die Academic Cloud. Der Termin mit
> dem Notizbuch ist am Montag.

**Ergebnis:** `verbose_json` liefert Segmente mit Start/Ende/Text/`avg_logprob`. Es gibt keinen
`words`- oder `timestamp_granularities`-Pfad in der Antwort; das Segmentmodell der Pipeline
kann direkt auf `segments[].{start,end,text}` abgebildet werden. Der Prompt wurde angenommen.

### 4.2 Whisper large v3, `verbose_json`, mit Diarization

Request mit `diarize=true` auf der Aufnahme mit zwei synthetischen Stimmen:

```text
HTTP 200, Dauer ca. 1,4 s
Top-Level-Keys: task, language, duration, text, segments
segment_count: 4
Segment-Keys: start, end, text, avg_logprob, speaker
speaker-Beispiele: "SPEAKER_01", "SPEAKER_00"
text enthält Zeilenprefixe "SPEAKER_01:" / "SPEAKER_00:"
```

**Ergebnis:** Bei `diarize=true` liefert `verbose_json` pro Segment ein `speaker`-Feld und
zusätzlich Labels im Fließtext. Die synthetischen zwei Stimmen wurden qualitativ nicht sauber
getrennt (der zweite Sprecher landete teilweise beim selben Label); das ist ein
Qualitätshinweis, kein Vertragsfehler. Die Pipeline sollte `segments[].speaker` bevorzugen
und Label-Prefixe im Text nicht doppelt anzeigen. Diarization-Qualität wird nicht garantiert.

### 4.3 Whisper large v2, `response_format=json`, `language=de`

```text
model=whisper-large-v2
response_format=json
diarize=false
language=de
```

```text
HTTP 200, Dauer ca. 1,0 s
Top-Level-Keys: text
```

Der Rückgabewert enthielt ausschließlich `text`; `language=de` wurde akzeptiert und der
deutsche Text korrekt wiedergegeben. **Für Diarization muss `verbose_json` verwendet werden**
(mit `json` gibt es keine Segmente/Speaker). `whisper-large-v2` funktioniert als Fallback.

### 4.4 Konsequenzen für Modul B

- Normalisierte 16-kHz-Mono-WAV-Dateien können direkt an `/v1/audio/transcriptions` gesendet
  werden; die Vorverarbeitung mit `ffmpeg` ist damit kompatibel.
- `response_format` ist `verbose_json`, wenn Segmente/Diarization gebraucht werden; sonst
  reicht `json` und liefert nur Text.
- `prompt` und `language` werden akzeptiert. `timestamp_granularities` wird nicht verwendet.
- Die tatsächliche Segment-/Speaker-Struktur ist jetzt bekannt; der Adapter muss sie auf das
  interne `Segment[]`-Format abbilden und `avg_logprob`/`speaker` optional erhalten.
- Weitere Containerformate (m4a/mp3/flac) wurden nicht an die API gesendet; die Pipeline
  normalisiert vor dem Upload ohnehin auf WAV/FLAC. Die WAV-Unterstützung ist bestätigt.

## 5. Docling-Dokumentkonvertierung

`POST https://chat-ai.academiccloud.de/v1/documents/convert/file` mit einer synthetischen
Markdown-Datei (`files=@sample.md`, `do_ocr=false`):

```text
HTTP 200, Dauer ca. 2,2 s
Top-Level-Keys: document, status, errors, processing_time, timings, confidence
status: "success"
errors: []
document-Keys: filename, md_content, json_content, html_content,
                text_content, doctags_content, doclang_content
```

`document.md_content` enthielt die erwartete Überschrift, Absätze, Aufzählung, Fettdruck,
Inline-Code und Formel. `confidence` war weitgehend `null`/`unspecified`, `processing_time`
bei der einfachen Markdown-Eingabe sehr niedrig; daraus lässt sich keine PDF-Qualität oder
Laufzeit für echte Dokumente ableiten. PDF/DOCX/OCR wurden nicht getestet.

**Konsequenz:** Der Docling-Adapter ist optional für den Dokumentimport geeignet; Uploads
bleiben synthetisch/getestet, keine privaten Dokumente an den Endpunkt. Der Parser liest
`document.md_content` und prüft `status`/`errors`.

## 6. Offene Punkte für die Umsetzung

- `429` inkl. `Retry-After`, `x-ratelimit-scope`, `x-should-retry`: Doku-konform implementieren,
  mit Mocks testen; kein absichtliches Limit-Auslösen.
- Externe Modelle: `(External)`-Blockierung mit Fixtures umfassend testen; im Live-Account
  war derzeit kein externes Modell sichtbar.
- Provider-Datenziehen: Gemini-/DeepSeek-APIs wurden nicht getestet (andere Keys, später
  per-Nutzer-konfiguriert); die freie Providerwahl und Warnhinweise bleiben wie beschlossen.
- Audio-Qualität bei Diarization und Dokumentqualität bei echten PDFs sind keine Ergebnis-
  garantien dieses Smoke-Tests.
- Die Ergebnisse sind ein Momentbild vom 2026-12-27; Modellliste und Limits können sich
  ändern. Der Modellkatalog wird zur Laufzeit geprüft und gegen die statische Allowlist
  geschnitten.

## Nachtrag Phase 4: Live-Smoke der umgesetzten Audio-Pipeline (2026-12-27)

Zusätzlich zu den manuellen Phase-0-Aufrufen wurde die umgesetzte Pipeline einmal
end-to-end mit einer synthetischen deutschen TTS-Aufnahme (Windows-SAPI-Stimme, ca. 12 s,
WAV) geprüft – über die echten App-Routen, die echte ffmpeg-Vorverarbeitung, die
Audio-Queue und den echten SAIA-Endpunkt. Der Key wurde nur zur Laufzeit aus der lokalen
DSH-Credential-Ablage gelesen und nicht ausgegeben oder geloggt; die temporären Dateien
wurden danach entfernt. Verbrauch: **1 SAIA-Request**.

Ergebnis: `audio-settings` wählte mit hinterlegtem GWDG-Key automatisch `saia`
(`privacy=cloud`); der Upload wurde write-once im Vault abgelegt; ffmpeg entfernte Stille
(`trimmed: true`); die Queue lieferte `done` mit `whisper-large-v3`, 3 Segmenten und
`SPEAKER_00`; das Rohtranskript wurde als `_r1.md` samt `transcript_revisions`-Eintrag
geschrieben; `GET /api/recordings/:id/raw-transcript` lieferte den korrekten Text
(„Dies ist ein synthetischer Test der Audio-Pipeline von TaskMaster. Der schnelle braune
Fuchs springt über den faulen Hund. …“); die FTS-Suche nach „Fuchs“ fand 1 Treffer.
Details und Grenzen: [Phase-4-Umsetzungsstand](phase-4-audio-pipeline.md).
