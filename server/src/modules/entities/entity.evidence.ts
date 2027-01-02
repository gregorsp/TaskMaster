/**
 * Deterministische Belegzitate für die KI-Entitätserkennung.
 *
 * Das Modell liefert nur Oberfläche, Typ und Konfidenz – niemals ein Zitat.
 * Das Belegzitat wird serverseitig aus dem tatsächlich analysierten Quelltext
 * geschnitten (wörtlicher Teilstring um die genannte Oberfläche, ~240–320
 * Zeichen, an Satz-/Wortgrenzen ausgerichtet). Damit kann das Zitat nicht
 * halluziniert werden und bleibt für Bestandsdaten reproduzierbar.
 */

export const EVIDENCE_QUOTE_MAX_CHARS = 320;
export const EVIDENCE_QUOTE_MIN_CHARS = 240;

export interface EvidenceQuoteOptions {
  /** Obergrenze der Zitatlänge (Standard 320). */
  maxChars?: number;
  /** Mindestlänge, damit beim Kürzen an Wortgrenzen genug Kontext bleibt (Standard 240). */
  minChars?: number;
}

export interface EvidenceResolutionInput {
  /** Aktueller Quelltext (analysiert bzw. nachträglich geladen). */
  body: string | null | undefined;
  /** Gesuchte Oberfläche der Erwähnung/Frage. */
  surface: string;
  /** Gespeichertes Zitat aus der Registry (Bestandsdaten: fehlt). */
  storedQuote?: string | null;
  /** SHA-256 der Quelle zum Analysezeitpunkt. */
  analyzedSha256?: string | null;
  /** SHA-256 der aktuellen Quelle. */
  currentSha256?: string | null;
}

export interface EvidenceResolution {
  quote: string | null;
  /** true, wenn die Quelle sich seit der Analyse geändert hat (oder nicht verifizierbar ist). */
  quoteStale: boolean;
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const WHITESPACE = /\s/;
const SENTENCE_END = /[.!?…]/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isWordBoundary(body: string, start: number, end: number): boolean {
  const before = start > 0 ? body[start - 1] : "";
  const after = end < body.length ? body[end] : "";
  return (!before || !WORD_CHAR.test(before)) && (!after || !WORD_CHAR.test(after));
}

interface LocatedMatch {
  start: number;
  end: number;
}

/** Sammelt Kandidaten eines Musters; bevorzugt Treffer an Wortgrenzen. */
function pickMatch(body: string, pattern: RegExp): LocatedMatch | null {
  const regex = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  let first: LocatedMatch | null = null;
  let boundary: LocatedMatch | null = null;
  let guard = 0;
  for (let match = regex.exec(body); match && guard < 500; match = regex.exec(body)) {
    guard += 1;
    if (match[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    const located: LocatedMatch = { start: match.index, end: match.index + match[0].length };
    if (!first) first = located;
    if (isWordBoundary(body, located.start, located.end)) {
      boundary = located;
      break;
    }
  }
  return boundary ?? first;
}

/**
 * Findet die Oberfläche im Quelltext – deterministisch und tolerant gegenüber
 * Groß-/Kleinschreibung sowie Zeilenumbrüchen/Mehrfach-Leerzeichen. Der
 * zurückgegebene Bereich bezieht sich immer auf den unveränderten Originaltext.
 */
function locateSurface(body: string, surface: string): LocatedMatch | null {
  const needle = surface.normalize("NFC").trim().replace(/\s+/g, " ");
  if (!needle) return null;
  const literal = escapeRegExp(needle);
  const attempts: RegExp[] = [
    new RegExp(literal, "gu"),
    new RegExp(literal, "giu"),
  ];
  const tokens = needle.split(" ").filter(Boolean);
  if (tokens.length > 1) {
    attempts.push(new RegExp(tokens.map(escapeRegExp).join("\\s+"), "giu"));
  }
  for (const pattern of attempts) {
    const match = pickMatch(body, pattern);
    if (match) return match;
  }
  return null;
}

/** Verschiebt den Zitatbeginn an die nächste Satz- bzw. Wortgrenze (innerhalb des Budgets). */
function snapStart(body: string, start: number, matchStart: number, end: number, minChars: number): number {
  const limit = Math.min(matchStart, end - minChars);
  if (limit <= start) return start;
  // 1. Bevorzugt nach einem Satzende beginnen.
  let sentenceStart = -1;
  for (let index = start; index <= limit; index += 1) {
    if (!SENTENCE_END.test(body[index])) continue;
    const next = index + 1 < body.length ? body[index + 1] : "";
    if (next && !WHITESPACE.test(next)) continue;
    let candidate = index + 1;
    while (candidate < body.length && WHITESPACE.test(body[candidate]) && candidate < matchStart) candidate += 1;
    if (candidate <= matchStart && end - candidate >= minChars) sentenceStart = candidate;
  }
  if (sentenceStart >= 0) return sentenceStart;
  // 2. Sonst an der letzten Wortgrenze abschneiden.
  for (let index = limit; index >= start; index -= 1) {
    if (!WHITESPACE.test(body[index])) continue;
    let candidate = index + 1;
    while (candidate < body.length && WHITESPACE.test(body[candidate]) && candidate < matchStart) candidate += 1;
    if (candidate <= matchStart && end - candidate >= minChars) return candidate;
  }
  return start;
}

/** Kürzt das Zitatende an der nächsten Satz- bzw. Wortgrenze (innerhalb des Budgets). */
function snapEnd(body: string, start: number, end: number, matchEnd: number, minChars: number): number {
  if (end >= body.length) return end;
  const lowerBound = Math.max(matchEnd, start + minChars);
  const from = Math.max(lowerBound - 1, start);
  // 1. Bevorzugt an einem Satzende aufhören (Punkt bleibt im Zitat).
  for (let index = end - 1; index >= from; index -= 1) {
    if (!SENTENCE_END.test(body[index])) continue;
    const candidate = index + 1;
    if (candidate < lowerBound) continue;
    const next = candidate < body.length ? body[candidate] : "";
    // Nur akzeptieren, wenn das Zitat dort tatsächlich endet (Zeilenumbruch,
    // Leerzeichen, Textende) oder wir genau an der Fenstergrenze schneiden.
    if (!next || WHITESPACE.test(next) || candidate === end) return candidate;
  }
  // 2. Sonst an der letzten Wortgrenze abschneiden.
  for (let index = end - 1; index >= from; index -= 1) {
    if (!WHITESPACE.test(body[index])) continue;
    if (index >= lowerBound) return index;
  }
  return end;
}

/**
 * Schneidet ein wörtliches Belegzitat rund um die erste (bevorzugt an einer
 * Wortgrenze stehende) Nennung der Oberfläche aus `body`.
 *
 * - Rückgabe ist immer ein exakter Teilstring von `body` (außen getrimmt).
 * - Kurze Quellen werden vollständig zurückgegeben.
 * - Bei langen Quellen liegt das Fenster bei ~240–320 Zeichen um die Nennung
 *   und wird an Satz-/Wortgrenzen ausgerichtet.
 * - Oberfläche nicht gefunden oder leerer Text ⇒ `null`.
 */
export function buildEvidenceQuote(
  body: string,
  surface: string,
  options: EvidenceQuoteOptions = {}
): string | null {
  if (typeof body !== "string" || !body.trim()) return null;
  if (typeof surface !== "string" || !surface.trim()) return null;
  const maxChars = Math.max(
    80,
    Math.min(2000, Math.floor(options.maxChars ?? EVIDENCE_QUOTE_MAX_CHARS))
  );
  const minChars = Math.min(
    maxChars,
    Math.max(40, Math.floor(options.minChars ?? EVIDENCE_QUOTE_MIN_CHARS))
  );
  const match = locateSurface(body, surface);
  if (!match) return null;

  if (body.length <= maxChars) {
    const whole = body.trim();
    return whole ? whole : null;
  }

  const matchLength = match.end - match.start;
  let start: number;
  let end: number;
  if (matchLength >= maxChars) {
    // Sehr lange Oberfläche: vollständig aufnehmen, damit sie enthalten bleibt.
    start = match.start;
    end = match.end;
  } else {
    const padding = Math.floor((maxChars - matchLength) / 2);
    start = Math.max(0, match.start - padding);
    end = Math.min(body.length, start + maxChars);
    start = Math.max(0, Math.min(start, body.length - maxChars));
  }

  if (start > 0) start = snapStart(body, start, match.start, end, minChars);
  if (end < body.length) end = snapEnd(body, start, end, match.end, minChars);
  if (start < 0) start = 0;
  if (end > body.length) end = body.length;
  if (end <= start) return null;

  const quote = body.slice(start, end).trim();
  return quote || null;
}

/**
 * Löst Belegzitat und Veraltet-Hinweis für Snapshot/DTO auf:
 *
 * - Gespeichertes Zitat vorhanden ⇒ immer anzeigen (auch wenn die Quelle sich
 *   geändert hat; dann `quoteStale: true`).
 * - Kein gespeichertes Zitat (Bestandsdaten) ⇒ aus dem aktuellen Quelltext
 *   nachschlagen; `quoteStale` richtet sich nach dem SHA-Vergleich.
 * - Oberfläche im aktuellen Text nicht auffindbar ⇒ `quote: null`.
 */
export function resolveEvidenceQuote(input: EvidenceResolutionInput): EvidenceResolution {
  const stored =
    typeof input.storedQuote === "string" && input.storedQuote.trim().length > 0
      ? input.storedQuote
      : null;
  const analyzed =
    typeof input.analyzedSha256 === "string" && input.analyzedSha256.length > 0
      ? input.analyzedSha256
      : null;
  const current =
    typeof input.currentSha256 === "string" && input.currentSha256.length > 0
      ? input.currentSha256
      : null;
  // Ohne aufgezeichneten Analyse-Hash ist die Aktualität nicht verifizierbar.
  const quoteStale = !analyzed || (current !== null && analyzed !== current);
  if (stored) return { quote: stored, quoteStale };
  const quote =
    typeof input.body === "string" && input.body.trim()
      ? buildEvidenceQuote(input.body, input.surface)
      : null;
  return { quote, quoteStale };
}
