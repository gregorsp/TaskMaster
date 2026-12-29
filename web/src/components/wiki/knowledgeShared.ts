import {
  ENTITY_TYPES,
  ENTITY_TYPE_LABELS,
  ENTITY_TYPE_PLURALS,
} from "../../api/entitiesApi";
import { getApiErrorMessage } from "../../api/apiError";
import { AI_PROVIDER_LABELS } from "../../api/aiModelsApi";
import type {
  AiBlock,
  AiWikiPageView,
  CorrectionAudit,
  KnowledgeCitation,
  KnowledgeEntityType,
} from "../../api/knowledgeApi";

/* -------------------------------------------------------------------------- */
/* Entitäts-Typen, Farben und Wiki-Pfade                                       */
/* -------------------------------------------------------------------------- */

export const KNOWLEDGE_ENTITY_TYPES: readonly KnowledgeEntityType[] = ENTITY_TYPES;

export const KNOWLEDGE_ENTITY_TYPE_LABELS: Record<KnowledgeEntityType, string> =
  ENTITY_TYPE_LABELS;

export const KNOWLEDGE_ENTITY_TYPE_PLURALS: Record<KnowledgeEntityType, string> =
  ENTITY_TYPE_PLURALS;

/** Ordner, in denen der deterministische Compiler die Entitätsseiten ablegt. */
export const KNOWLEDGE_ENTITY_FOLDERS: Record<KnowledgeEntityType, string> = {
  person: "people",
  theme: "themes",
  place: "places",
  organization: "organizations",
};

/** Farbpalette der Graph-Knoten je Entitätstyp (gut unterscheidbar, hell/dunkel). */
export const KNOWLEDGE_ENTITY_COLORS: Record<KnowledgeEntityType, string> = {
  person: "#1976d2",
  organization: "#7b1fa2",
  place: "#2e7d32",
  theme: "#ed6c02",
};

const ENTITY_PAGE_PATTERN = /^wiki\/(people|organizations|places|themes)\/[^/]+\.md$/;

/** Pfad einer Entitätsseite, für die eine KI-Wissensseite unterstützt wird. */
export function isKnowledgeEntityPagePath(path: string | null | undefined): path is string {
  return Boolean(path && ENTITY_PAGE_PATTERN.test(path));
}

export function entityWikiPathFor(type: KnowledgeEntityType, slug: string): string {
  return `wiki/${KNOWLEDGE_ENTITY_FOLDERS[type]}/${slug}.md`;
}

export function fallbackEntityLabelFromPath(path: string): string {
  const file = path.split("/").pop() ?? path;
  const base = file.replace(/\.md$/i, "").replace(/[-_]+/g, " ").trim();
  return base ? base.charAt(0).toUpperCase() + base.slice(1) : path;
}

/* -------------------------------------------------------------------------- */
/* Fehler, Anbieter und Formatierung                                           */
/* -------------------------------------------------------------------------- */

const KNOWLEDGE_ERROR_MESSAGES: Record<string, string> = {
  WIKI_PAGE_NOT_FOUND: "Die Wiki-Seite wurde nicht gefunden.",
  NOT_A_MITSCHNITT: "Diese Notiz ist kein Mitschnitt.",
  KNOWLEDGE_SOURCE_NOT_FOUND: "Die Quelle wurde nicht gefunden.",
  KNOWLEDGE_SOURCE_KEY_INVALID: "Der Quellenschlüssel ist ungültig.",
  KNOWLEDGE_WIKI_PAGE_MISSING:
    "Für diese Seite liegt noch keine KI-Wissensseite vor. Bitte die Seite zuerst erzeugen.",
  KNOWLEDGE_WIKI_PATH_INVALID: "KI-Wissensseiten sind nur für Entitätsseiten möglich.",
  KNOWLEDGE_CORRECTION_NOT_FOUND: "Der Korrekturvorschlag wurde nicht gefunden.",
  KNOWLEDGE_CORRECTION_INVALID: "Die Korrekturangaben sind unvollständig oder ungültig.",
  KNOWLEDGE_CORRECTION_RESOLVED: "Diese Korrektur wurde bereits übernommen oder abgelehnt.",
  KNOWLEDGE_BLOCK_NOT_FOUND:
    "Der Aussage-Block ist nicht mehr aktuell. Bitte die KI-Wissensseite neu laden.",
  KNOWLEDGE_SELECTION_INVALID:
    "Die Auswahl kommt im aktuellen Aussage-Block nicht vor. Bitte den Text erneut markieren.",
  KNOWLEDGE_GRAPH_FILTER_INVALID: "Die Graph-Filter sind ungültig.",
  ENTITY_NOT_FOUND: "Die Entität wurde nicht gefunden.",
  AI_MODEL_MISSING:
    "Kein Modell für die Wissens-KI verfügbar. Bitte in den Einstellungen ein Modell wählen.",
  AI_MODEL_UNKNOWN:
    "Das gewählte Modell wird vom Anbieter nicht angeboten. Bitte die Modellwahl prüfen.",
  AI_MODEL_INVALID: "Die Modellwahl ist ungültig.",
};

/** Einheitliche Fehlermeldung der Wissens-API (Servermeldung hat Vorrang). */
export function getKnowledgeApiErrorMessage(err: unknown, fallback: string): string {
  return getApiErrorMessage(err, fallback, KNOWLEDGE_ERROR_MESSAGES);
}

export function knowledgeProviderLabel(provider: string | null | undefined): string {
  if (!provider) return "–";
  return AI_PROVIDER_LABELS[provider as keyof typeof AI_PROVIDER_LABELS] ?? provider;
}

const SOURCE_KIND_LABELS: Record<string, string> = {
  note: "Notiz",
  journal_entry: "Tagebucheintrag",
  journal_answer: "Tagebuch-Antwort",
  meditation: "Meditation",
  reflection: "Reflexion",
  document: "Dokument",
  audio: "Audio",
  transcript: "Transkript",
  mitschnitt: "Mitschnitt",
};

export function knowledgeSourceKindLabel(kind: string | null | undefined): string {
  if (!kind) return "Quelle";
  return SOURCE_KIND_LABELS[kind] ?? kind;
}

/** Uhrzeit eines Transkript-Segments als `mm:ss` bzw. `h:mm:ss`. */
export function formatClock(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "–";
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function truncateText(value: string, maxLength: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, Math.max(0, maxLength - 1))}…`;
}

/* -------------------------------------------------------------------------- */
/* Zitat-Hervorhebung                                                          */
/* -------------------------------------------------------------------------- */

export interface QuoteSpan {
  start: number;
  end: number;
}

export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeWithIndexMap(input: string): { text: string; map: number[] } {
  const chars: string[] = [];
  const map: number[] = [];
  let pendingSpace = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index] ?? "";
    if (/\s/.test(char)) {
      if (chars.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      chars.push(" ");
      map.push(index);
      pendingSpace = false;
    }
    chars.push(char.toLowerCase());
    map.push(index);
  }
  return { text: chars.join(""), map };
}

/**
 * Findet ein Zitat im Text – exakt oder (Fallback) ohne Beachtung von
 * Groß-/Kleinschreibung und mehrfachen Leerzeichen. Liefert die Zeichenindizes
 * im Originaltext zurück, damit die Hervorhebung exakt bleibt.
 */
export function findQuoteSpan(text: string, quote: string): QuoteSpan | null {
  const trimmedQuote = quote.trim();
  if (!trimmedQuote || !text) return null;

  const exactIndex = text.indexOf(trimmedQuote);
  if (exactIndex >= 0) {
    return { start: exactIndex, end: exactIndex + trimmedQuote.length };
  }

  const normalizedText = normalizeWithIndexMap(text);
  const normalizedQuote = normalizeWithIndexMap(trimmedQuote).text;
  if (!normalizedQuote) return null;
  const normalizedIndex = normalizedText.text.indexOf(normalizedQuote);
  if (normalizedIndex < 0) return null;

  const firstOriginal = normalizedText.map[normalizedIndex];
  const lastOriginal = normalizedText.map[normalizedIndex + normalizedQuote.length - 1];
  if (firstOriginal === undefined || lastOriginal === undefined) return null;
  return { start: firstOriginal, end: lastOriginal + 1 };
}

/** Text eines Transkript-Segments, das zum Zitat passt (oder `null`). */
export function quoteForTranscriptSegment(segmentText: string, quote: string): string | null {
  const trimmedSegment = segmentText.trim();
  const trimmedQuote = quote.trim();
  if (!trimmedSegment || !trimmedQuote) return null;
  if (findQuoteSpan(segmentText, trimmedQuote)) return trimmedQuote;
  const normalizedSegment = normalizeWhitespace(segmentText).toLowerCase();
  const normalizedQuote = normalizeWhitespace(trimmedQuote).toLowerCase();
  if (normalizedSegment && normalizedQuote.includes(normalizedSegment)) {
    return segmentText;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Seiten-Blöcke, Quellen und Korrekturen                                      */
/* -------------------------------------------------------------------------- */

export function collectPageBlocks(page: AiWikiPageView): AiBlock[] {
  return [
    ...page.summary,
    ...page.prose.flatMap((section) => section.blocks),
    ...page.steckbrief,
    ...page.conflicts,
  ];
}

export function findPageBlock(page: AiWikiPageView, blockId: string): AiBlock | null {
  return collectPageBlocks(page).find((block) => block.id === blockId) ?? null;
}

/** Eindeutige Belege einer Seite (gleiche Quelle + gleiches Zitat nur einmal). */
export function collectPageCitations(page: AiWikiPageView): KnowledgeCitation[] {
  const seen = new Set<string>();
  const citations: KnowledgeCitation[] = [];
  for (const block of collectPageBlocks(page)) {
    for (const citation of block.citations) {
      const key = `${citation.sourceKey}\u0000${citation.quote}`;
      if (seen.has(key)) continue;
      seen.add(key);
      citations.push(citation);
    }
  }
  return citations;
}

export interface PageSourceEntry {
  sourceKey: string;
  sourceTitle: string;
  sourceDate: string | null;
  sourceKind: string;
  citations: KnowledgeCitation[];
}

/** Berücksichtigte Quellen einer KI-Wissensseite, gruppiert nach Quelle. */
export function collectPageSources(page: AiWikiPageView): PageSourceEntry[] {
  const map = new Map<string, PageSourceEntry>();
  for (const citation of collectPageCitations(page)) {
    const existing = map.get(citation.sourceKey);
    if (existing) {
      existing.citations.push(citation);
      continue;
    }
    map.set(citation.sourceKey, {
      sourceKey: citation.sourceKey,
      sourceTitle: citation.sourceTitle,
      sourceDate: citation.sourceDate,
      sourceKind: citation.sourceKind,
      citations: [citation],
    });
  }
  return [...map.values()];
}

export function upsertCorrection(
  items: CorrectionAudit[],
  correction: CorrectionAudit
): CorrectionAudit[] {
  const index = items.findIndex((item) => item.id === correction.id);
  if (index < 0) return [correction, ...items];
  const next = [...items];
  next[index] = correction;
  return next;
}

export function sortCorrectionsByNewest(items: CorrectionAudit[]): CorrectionAudit[] {
  return [...items].sort((a, b) => {
    const byCreated = (b.createdAt ?? "").localeCompare(a.createdAt ?? "");
    if (byCreated !== 0) return byCreated;
    return b.id.localeCompare(a.id);
  });
}

export const CORRECTION_STATUS_LABELS: Record<CorrectionAudit["status"], string> = {
  proposed: "Vorgeschlagen",
  accepted: "Übernommen",
  rejected: "Abgelehnt",
};

export const CORRECTION_MODE_LABELS: Record<CorrectionAudit["mode"], string> = {
  replace: "Text ersetzen",
  add: "Fakt ergänzen",
};
