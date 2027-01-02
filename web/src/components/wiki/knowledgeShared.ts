import {
  ENTITY_TYPES,
  ENTITY_TYPE_LABELS,
  ENTITY_TYPE_PLURALS,
} from "../../api/entitiesApi";
import { getApiErrorMessage } from "../../api/apiError";
import { AI_PROVIDER_LABELS } from "../../api/aiModelsApi";
import { formatDay } from "../../utils/format";
import type {
  AiBlock,
  AiWikiPageView,
  CorrectionAudit,
  KnowledgeCitation,
  KnowledgeEntityType,
  KnowledgeWikiPageResponse,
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

const KNOWLEDGE_ENTITY_FOLDER_TYPES: Record<string, KnowledgeEntityType> = {
  people: "person",
  themes: "theme",
  places: "place",
  organizations: "organization",
};

export interface EntityMergeTarget {
  slug: string;
  entityType: KnowledgeEntityType;
}

/**
 * Leitet aus einer Entitätsseite (`wiki/{people,organizations,places,themes}/<slug>.md`)
 * das Ziel für den Merge-Einstieg in der Entitäten-Ansicht ab. Für alle anderen
 * Wiki-Seiten (Index, Muster, Ereignisse, Zeitachse …) gibt es keinen Merge-Einstieg.
 */
export function entityMergeTargetForPath(
  path: string | null | undefined
): EntityMergeTarget | null {
  if (!path) return null;
  const match = /^wiki\/(people|organizations|places|themes)\/([^/]+)\.md$/.exec(path);
  if (!match) return null;
  const entityType = KNOWLEDGE_ENTITY_FOLDER_TYPES[match[1] ?? ""];
  const slug = match[2] ?? "";
  if (!entityType || !slug) return null;
  return { slug, entityType };
}

/** Deep-Link in die Entitäten-Ansicht, der dort den Merge-Dialog öffnet. */
export function entityMergeUrl(target: EntityMergeTarget): string {
  return `/wiki?tab=entitaeten&mergeEntity=${encodeURIComponent(
    target.slug
  )}&mergeType=${target.entityType}`;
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

/* -------------------------------------------------------------------------- */
/* Meta-Daten der KI-Wissensseite (für Info-Seitenleiste / (i))                 */
/* -------------------------------------------------------------------------- */

/**
 * Kompakte Metadaten der KI-Wissensseite einer Entitätsseite. Die
 * `EntityAiWikiSection` meldet sie nach oben, damit die Info-Seitenleiste
 * Anbieter/Modell/Erzeugungszeit/Abdeckung anzeigen kann, ohne dass diese
 * Angaben im Lesefluss stehen. Wird beim Polling aktuell gehalten.
 */
export interface AiWikiPageMeta {
  pagePath: string;
  supported: boolean;
  hasPage: boolean;
  status: KnowledgeWikiPageResponse["generation"]["status"];
  error: string | null;
  provider: string | null;
  model: string | null;
  generatedAt: string | null;
  coverage: { sources: number; units: number; sourcesUsed: number } | null;
  stale: boolean;
  correctionsAccepted: number;
}

export function aiWikiPageMetaEqual(a: AiWikiPageMeta, b: AiWikiPageMeta): boolean {
  return (
    a.pagePath === b.pagePath &&
    a.supported === b.supported &&
    a.hasPage === b.hasPage &&
    a.status === b.status &&
    a.error === b.error &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.generatedAt === b.generatedAt &&
    a.stale === b.stale &&
    a.correctionsAccepted === b.correctionsAccepted &&
    a.coverage?.sources === b.coverage?.sources &&
    a.coverage?.units === b.coverage?.units &&
    a.coverage?.sourcesUsed === b.coverage?.sourcesUsed
  );
}

/** Menschliche Beschreibung des Erzeugungszustands der KI-Wissensseite. */
export function aiWikiGenerationLabel(meta: AiWikiPageMeta): string {
  if (!meta.supported) return "nicht unterstützt";
  switch (meta.status) {
    case "queued":
      return meta.hasPage
        ? "vorhanden · Aktualisierung in Warteschlange"
        : "in Warteschlange";
    case "running":
      return meta.hasPage ? "vorhanden · wird aktualisiert" : "wird erstellt";
    case "failed":
      return meta.hasPage
        ? "vorhanden · letzte Aktualisierung fehlgeschlagen"
        : "Erstellung fehlgeschlagen";
    case "stale":
      return "vorhanden · veraltet";
    case "ready":
      return "vorhanden";
    default:
      return meta.hasPage ? "vorhanden" : "noch nicht erzeugt";
  }
}

/* -------------------------------------------------------------------------- */
/* Frontmatter tolerant lesen (Info-Seitenleiste)                              */
/* -------------------------------------------------------------------------- */

function fmString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function fmNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function fmBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

function fmStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const text = fmString(item);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

export function formatMonthLabel(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return month;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (!Number.isFinite(year) || monthIndex < 0 || monthIndex > 11) return month;
  try {
    return new Date(Date.UTC(year, monthIndex, 1)).toLocaleDateString("de-DE", {
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
  } catch {
    return month;
  }
}

export function formatMonthRange(months: string[]): string | null {
  const sorted = months.filter((month) => /^\d{4}-\d{2}$/.test(month)).sort();
  if (sorted.length === 0) return null;
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  return first === last ? formatMonthLabel(first) : `${formatMonthLabel(first)} – ${formatMonthLabel(last)}`;
}

export interface WikiPageFacts {
  origin: string | null;
  originLabel: string | null;
  aiRecognized: boolean;
  sourceCount: number | null;
  explicitSourceCount: number | null;
  aiSourceCount: number | null;
  aiMentionCount: number | null;
  aliases: string[];
  months: string[];
  periodLabel: string | null;
  sources: string[];
  generatedBy: string | null;
  fingerprint: string | null;
  title: string | null;
  conflictCount: number | null;
  mergeCount: number | null;
}

/**
 * Liest die für die Info-Seitenleiste relevanten Frontmatter-Felder tolerant:
 * fehlende oder anders benannte Felder blenden die jeweilige Zeile einfach aus.
 * Der Zeitraum wird, wenn vorhanden, aus `first_seen`/`last_seen` abgeleitet;
 * andernfalls aus `months` (bzw. `period` bei Ereignisseiten).
 */
export function readWikiPageFacts(
  frontmatter: Record<string, unknown> | null | undefined
): WikiPageFacts {
  const fm = frontmatter ?? {};
  const origin = fmString(fm.origin);
  const aiRecognized = fmBoolean(fm.ai_recognized) === true || origin === "ai";
  let originLabel: string | null = null;
  if (origin === "explicit") {
    originLabel = aiRecognized ? "Explizite Marker + KI-erkannt" : "Explizite Marker";
  } else if (origin === "manual") {
    originLabel = aiRecognized ? "Manuell angelegt + KI-erkannt" : "Manuell angelegt";
  } else if (origin === "ai") {
    originLabel = "KI-erkannt (opt-in)";
  } else if (aiRecognized) {
    originLabel = "KI-erkannt";
  } else if (origin) {
    originLabel = origin;
  }

  const aliases = fmStringArray(fm.aliases);
  const months = fmStringArray(fm.months).filter((month) => /^\d{4}-\d{2}$/.test(month));
  const sources = fmStringArray(fm.sources);
  const firstSeen = fmString(fm.first_seen);
  const lastSeen = fmString(fm.last_seen);

  let periodLabel: string | null = null;
  if (firstSeen && lastSeen) {
    periodLabel =
      firstSeen === lastSeen
        ? formatDay(firstSeen)
        : `${formatDay(firstSeen)} – ${formatDay(lastSeen)}`;
  } else if (firstSeen) {
    periodLabel = `ab ${formatDay(firstSeen)}`;
  } else if (lastSeen) {
    periodLabel = `bis ${formatDay(lastSeen)}`;
  } else {
    const monthRange = formatMonthRange(months);
    if (monthRange) {
      periodLabel = monthRange;
    } else {
      const period = fmString(fm.period);
      if (period) {
        periodLabel = /^\d{4}-\d{2}$/.test(period)
          ? formatMonthLabel(period)
          : period === "undatiert"
            ? "ohne Datum"
            : period;
      }
    }
  }

  const sourceCount =
    fmNumber(fm.source_count) ?? fmNumber(fm.count) ?? (sources.length > 0 ? sources.length : null);

  return {
    origin,
    originLabel,
    aiRecognized,
    sourceCount,
    explicitSourceCount: fmNumber(fm.explicit_source_count),
    aiSourceCount: fmNumber(fm.ai_source_count),
    aiMentionCount: fmNumber(fm.ai_mention_count),
    aliases,
    months,
    periodLabel,
    sources,
    generatedBy: fmString(fm.generated_by),
    fingerprint: fmString(fm.source_fingerprint),
    title: fmString(fm.title),
    conflictCount: fmNumber(fm.conflict_count),
    mergeCount: fmNumber(fm.merge_count),
  };
}
