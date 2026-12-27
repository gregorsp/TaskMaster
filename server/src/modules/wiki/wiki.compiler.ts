import { config } from "../../config.js";
import {
  commitVaultChanges,
  ensureVaultInitialized,
  getVaultScaffoldContent,
} from "../vault/vault.git.js";
import {
  deleteDerivedFile,
  listDerivedMarkdown,
  listRawMarkdown,
  readDerivedFile,
  writeDerivedFile,
} from "../vault/vault.store.js";
import {
  parseEntryFromMarkdown,
  serializeVaultMarkdown,
  sha256Hex,
} from "../vault/vault.markdown.js";
import { assertDerivedPath, isValidIsoDate } from "../vault/vault.paths.js";
import { VaultError, type VaultKind } from "../vault/vault.types.js";

/**
 * Deterministischer Wiki-Compiler (Phase 6).
 *
 * - Liest ausschließlich `raw/`-Markdown (nie `raw/audio`, keine Reflection-
 *   Gesprächsprotokolle, um keinen AI-Feedback-Loop zu erzeugen) und schreibt
 *   abgeleitete Seiten unter `wiki/` sowie `reviews/pending-cards.md`.
 * - Keine KI, keine Netzwerkaufrufe, keine Zeitabhängigkeit in den Seiten:
 *   gleiche Quellen + gleicher Diskussionsstand ⇒ gleiche Seiteninhalte.
 * - Nutzeränderungen an generierten Seiten werden erkannt (Hash-Vergleich mit
 *   `wiki/.compiler-state.json`) und NICHT überschrieben; sie landen als
 *   Prüfkarte in `reviews/pending-cards.md`. Auch unsichere Slug-Merges werden
 *   dort ausgewiesen.
 * - `wiki/log.md` wird nur bei tatsächlichen Änderungen fortgeschrieben.
 * - `raw/` ist für den Compiler strikt read-only.
 */

export const WIKI_STATE_PATH = "wiki/.compiler-state.json";
export const WIKI_LOG_PATH = "wiki/log.md";
export const WIKI_PENDING_CARDS_PATH = "reviews/pending-cards.md";
const GENERATED_BY = "taskmaster-wiki-compiler";
/** Reflexionen sind Gesprächsprotokolle und werden nicht in die Wissensbibliothek eingerechnet. */
const EXCLUDED_SOURCE_KINDS = new Set(["reflection", "audio"]);

export interface WikiCounts {
  sources: number;
  themes: number;
  people: number;
  patterns: number;
  events: number;
  timeline: number;
  pages: number;
}

export interface WikiConflictCard {
  path: string;
  reason: string;
}

export interface WikiMergeCard {
  entity: "theme" | "person";
  slug: string;
  labels: string[];
}

export interface WikiPendingCards {
  total: number;
  conflicts: WikiConflictCard[];
  merges: WikiMergeCard[];
}

export interface WikiCompileResult {
  compiledAt: string;
  changed: boolean;
  sourceCount: number;
  sourceFingerprint: string;
  counts: WikiCounts;
  pendingCards: WikiPendingCards;
  added: string[];
  updated: string[];
  removed: string[];
  pages: string[];
}

export interface WikiStatus {
  compiled: boolean;
  stale: boolean;
  sourceCount: number;
  compiledSourceCount: number;
  compiledAt: string | null;
  sourceFingerprint: string | null;
  counts: WikiCounts;
  pendingCards: WikiPendingCards;
}

export interface WikiPageSummary {
  path: string;
  title: string;
  kind: string;
  date: string | null;
  bytes: number;
}

export interface WikiPageDetail extends WikiPageSummary {
  frontmatter: Record<string, unknown>;
  body: string;
  sha256: string;
}

interface CompilerSource {
  path: string;
  kind: VaultKind;
  title: string;
  date: string | null;
  body: string;
  frontmatter: Record<string, unknown>;
  sha256: string;
}

interface EntityRecord {
  slug: string;
  label: string;
  aliases: string[];
  sources: CompilerSource[];
  count: number;
  months: string[];
  firstDate: string | null;
  lastDate: string | null;
}

interface PatternRecord {
  type: "theme" | "person";
  entity: EntityRecord;
  path: string;
}

interface WikiState {
  version: 1;
  sourceFingerprint: string;
  sourceCount: number;
  compiledAt: string;
  counts: WikiCounts;
  pendingCards: WikiPendingCards;
  pages: Record<string, string>;
}

const KIND_LABELS: Record<string, string> = {
  note: "Notiz",
  journal_entry: "Tagebucheintrag",
  journal_answer: "Tagebuchantwort",
  meditation: "Meditation",
  transcript: "Transkript",
  document: "Dokument",
  audio: "Audio",
  reflection: "Reflexion",
  wiki_index: "Index",
  wiki_purpose: "Zweck",
  wiki_page: "Wiki-Seite",
  wiki_log: "Protokoll",
  pending_cards: "Prüfkarten",
};

function emptyCounts(): WikiCounts {
  return { sources: 0, themes: 0, people: 0, patterns: 0, events: 0, timeline: 0, pages: 0 };
}

function emptyPendingCards(): WikiPendingCards {
  return { total: 0, conflicts: [], merges: [] };
}

const compileLocks = new Map<string, Promise<unknown>>();

async function withCompileLock<T>(userId: string, task: () => Promise<T>): Promise<T> {
  const previous = compileLocks.get(userId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  compileLocks.set(userId, tail);
  try {
    return await run;
  } finally {
    if (compileLocks.get(userId) === tail) {
      void tail.then(() => {
        if (compileLocks.get(userId) === tail) compileLocks.delete(userId);
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Quellen einlesen
// ---------------------------------------------------------------------------

function isoDateOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return match && isValidIsoDate(match[1]) ? match[1] : null;
}

function deriveSourceDate(entry: ReturnType<typeof listRawMarkdown>[number]): string | null {
  const fm = entry.frontmatter;
  const direct = isoDateOf(fm.date);
  if (direct) return direct;
  for (const key of ["created_at", "started_at", "updated_at"]) {
    const value = isoDateOf(fm[key]);
    if (value) return value;
  }
  return isoDateOf(entry.summary.date) ?? isoDateOf(entry.summary.createdAt) ?? isoDateOf(entry.summary.updatedAt);
}

function loadCompilerSources(userId: string): CompilerSource[] {
  return listRawMarkdown(userId)
    .filter((entry) => !EXCLUDED_SOURCE_KINDS.has(entry.summary.kind))
    .map((entry) => ({
      path: entry.summary.rawPath,
      kind: entry.summary.kind,
      title: entry.summary.title,
      date: deriveSourceDate(entry),
      body: entry.body,
      frontmatter: entry.frontmatter,
      sha256: entry.summary.sha256,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

function sourceFingerprint(sources: CompilerSource[]): string {
  return sha256Hex(JSON.stringify(sources.map((source) => [source.path, source.sha256])));
}

// ---------------------------------------------------------------------------
// Extraktion: Labels, Slugs, Themen/Personen
// ---------------------------------------------------------------------------

const UMLAUT_MAP: Array<[RegExp, string]> = [
  [/ä/g, "ae"],
  [/ö/g, "oe"],
  [/ü/g, "ue"],
  [/Ä/g, "Ae"],
  [/Ö/g, "Oe"],
  [/Ü/g, "Ue"],
  [/ß/g, "ss"],
];

function slugifyLabel(label: string): string {
  let value = label;
  for (const [pattern, replacement] of UMLAUT_MAP) value = value.replace(pattern, replacement);
  value = value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  if (!value) value = `eintrag-${sha256Hex(label).slice(0, 8)}`;
  return value;
}

function cleanLabel(raw: string): string | null {
  const value = raw
    .trim()
    .replace(/^#+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (value.length < 2 || value.length > 60) return null;
  if (/[\u0000-\u001f\u007f<>]/.test(value)) return null;
  return value;
}

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  if (typeof value === "string") {
    return value.split(/\s*,\s*/).filter((item) => item.trim().length > 0);
  }
  return [];
}

function stripCode(body: string): string {
  return body.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
}

const HASHTAG_RE = /(^|[\s(\[])#([\p{L}][\p{L}\p{N}_-]{1,39})/gu;
const WIKILINK_RE = /\[\[([^\[\]\n|]{2,60})(?:\|[^\[\]\n]*)?\]\]/gu;

function extractThemeLabels(source: CompilerSource): string[] {
  const labels = [...toStringList(source.frontmatter.tags)];
  const body = stripCode(source.body);
  for (const match of body.matchAll(HASHTAG_RE)) {
    if (match[2]) labels.push(match[2]);
  }
  return labels;
}

function extractPeopleLabels(source: CompilerSource): string[] {
  const labels = [...toStringList(source.frontmatter.people)];
  const body = stripCode(source.body);
  for (const match of body.matchAll(WIKILINK_RE)) {
    if (match[1]) labels.push(match[1]);
  }
  return labels;
}

function collectEntities(
  sources: CompilerSource[],
  extractor: (source: CompilerSource) => string[],
  entity: "theme" | "person"
): { records: EntityRecord[]; merges: WikiMergeCard[]; byPath: Map<string, CompilerSource> } {
  const byPath = new Map(sources.map((source) => [source.path, source]));
  const collected = new Map<string, { variants: Map<string, number>; sourcePaths: Set<string> }>();

  for (const source of sources) {
    const labels = new Set<string>();
    for (const raw of extractor(source)) {
      const cleaned = cleanLabel(raw);
      if (cleaned) labels.add(cleaned);
    }
    for (const label of labels) {
      const slug = slugifyLabel(label);
      const entry = collected.get(slug) ?? { variants: new Map<string, number>(), sourcePaths: new Set<string>() };
      entry.variants.set(label, (entry.variants.get(label) ?? 0) + 1);
      entry.sourcePaths.add(source.path);
      collected.set(slug, entry);
    }
  }

  const records: EntityRecord[] = [];
  const merges: WikiMergeCard[] = [];

  for (const [slug, entry] of collected.entries()) {
    const variants = [...entry.variants.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "de"));
    const label = variants[0]?.[0] ?? slug;
    const aliases = variants.slice(1).map(([name]) => name).sort((a, b) => a.localeCompare(b, "de"));
    const distinctKeys = new Set(variants.map(([name]) => name.toLowerCase().replace(/\s+/g, " ")));
    if (distinctKeys.size > 1) {
      merges.push({ entity, slug, labels: [...entry.variants.keys()].sort((a, b) => a.localeCompare(b, "de")) });
    }

    const entitySources = [...entry.sourcePaths]
      .map((path) => byPath.get(path))
      .filter((source): source is CompilerSource => Boolean(source))
      .sort(compareSourcesByDateAsc);
    const dated = entitySources.filter((source) => source.date);
    const months = [...new Set(entitySources.map((source) => source.date?.slice(0, 7)).filter((value): value is string => Boolean(value)))].sort();

    records.push({
      slug,
      label,
      aliases,
      sources: entitySources,
      count: entitySources.length,
      months,
      firstDate: dated[0]?.date ?? null,
      lastDate: dated[dated.length - 1]?.date ?? null,
    });
  }

  records.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "de") || a.slug.localeCompare(b.slug));
  merges.sort(
    (a, b) =>
      a.entity.localeCompare(b.entity) ||
      a.labels.join("|").localeCompare(b.labels.join("|"), "de") ||
      a.slug.localeCompare(b.slug)
  );
  return { records, merges, byPath };
}

function compareSourcesByDateAsc(a: CompilerSource, b: CompilerSource): number {
  if (a.date && b.date && a.date !== b.date) return a.date.localeCompare(b.date);
  if (a.date && !b.date) return -1;
  if (!a.date && b.date) return 1;
  return a.path.localeCompare(b.path);
}

function compareSourcesByDateDesc(a: CompilerSource, b: CompilerSource): number {
  if (a.date && b.date && a.date !== b.date) return b.date.localeCompare(a.date);
  if (a.date && !b.date) return -1;
  if (!a.date && b.date) return 1;
  return a.path.localeCompare(b.path);
}

// ---------------------------------------------------------------------------
// Markdown-Bausteine
// ---------------------------------------------------------------------------

function compactText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function excerptOf(source: CompilerSource, maxLength = 220): string {
  const text = compactText(source.body) || compactText(source.title);
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1)}…`;
}

function inlineTitle(title: string): string {
  return compactText(title).replace(/([\\`*_{}\[\]<>])/g, "\\$1");
}

function sourceBullet(source: CompilerSource): string[] {
  const date = source.date ?? "ohne Datum";
  const series = `${KIND_LABELS[source.kind] ?? source.kind}${source.frontmatter.question ? ` · Frage: ${inlineTitle(String(source.frontmatter.question))}` : ""}`;
  const lines = [`- **${date}** · ${series} · **${inlineTitle(source.title)}** · \`${source.path}\``];
  const excerpt = excerptOf(source);
  if (excerpt) lines.push(`  > ${excerpt}`);
  return lines;
}

function linkTo(label: string, href: string): string {
  return `[${label.replace(/([\[\]])/g, "\\$1")}](${href})`;
}

function entityLink(entity: EntityRecord, base: string, folder: "themes" | "people"): string {
  return linkTo(entity.label, `${base}${folder}/${entity.slug}.md`);
}

function sourceListBlock(sources: CompilerSource[]): string[] {
  const lines: string[] = [];
  for (const source of sources) {
    lines.push(...sourceBullet(source), "");
  }
  if (lines.length > 0) lines.pop();
  return lines;
}

function sourcesFrontmatter(sources: CompilerSource[]): string[] {
  return sources.map((source) => source.path);
}

// ---------------------------------------------------------------------------
// Seiten bauen
// ---------------------------------------------------------------------------

interface WikiModel {
  pages: Map<string, string>;
  counts: WikiCounts;
  merges: WikiMergeCard[];
  themes: EntityRecord[];
  people: EntityRecord[];
  patterns: PatternRecord[];
  eventKeys: string[];
  years: string[];
}

function isRecurring(entity: EntityRecord): boolean {
  return entity.count >= 3 && (entity.months.length >= 2 || entity.count >= 5);
}

function entityPage(entity: EntityRecord, kind: "theme" | "person", fingerprint: string): string {
  const folder = kind === "theme" ? "themes" : "people";
  const title = kind === "theme" ? `Thema: ${entity.label}` : `Person: ${entity.label}`;
  const lines = [
    `# ${title}`,
    "",
    kind === "theme"
      ? "Dieses Thema wurde deterministisch aus deinen Vault-Quellen extrahiert (Frontmatter `tags` und Inline-Hashtags `#thema`). Keine KI, keine Bewertung."
      : "Diese Person wurde deterministisch aus deinen Vault-Quellen extrahiert (Frontmatter `people` und `[[Name]]`-Verweise). Keine KI, keine Bewertung.",
    "",
    `- **Quellen:** ${entity.count}`,
    `- **Zeitraum:** ${entity.firstDate ?? "ohne Datum"}${entity.lastDate && entity.lastDate !== entity.firstDate ? ` bis ${entity.lastDate}` : ""}`,
    ...(entity.months.length > 0 ? [`- **Monate:** ${entity.months.join(", ")}`] : []),
    ...(entity.aliases.length > 0 ? [`- **Weitere Schreibweisen:** ${entity.aliases.join(", ")}`] : []),
    "",
    "## Quellen",
    "",
    ...sourceListBlock(entity.sources),
    "",
    `[← Wiki-Übersicht](../index.md) · [Alle ${kind === "theme" ? "Themen" : "Personen"}](index.md)`,
  ];
  return serializeVaultMarkdown(
    {
      kind: "wiki_page",
      title,
      topic: kind,
      slug: entity.slug,
      aliases: entity.aliases.length > 0 ? entity.aliases : undefined,
      source_count: entity.count,
      first_seen: entity.firstDate ?? undefined,
      last_seen: entity.lastDate ?? undefined,
      generated_by: GENERATED_BY,
      source_fingerprint: fingerprint,
      sources: sourcesFrontmatter(entity.sources),
    },
    lines.join("\n")
  );
}

function entityIndexPage(kind: "theme" | "person", records: EntityRecord[], fingerprint: string): string {
  const title = kind === "theme" ? "Themen" : "Personen";
  const lines = [
    `# ${title}`,
    "",
    kind === "theme"
      ? "Alle Themen, die in deinen Vault-Quellen über Frontmatter-`tags` oder Inline-Hashtags vorkommen, mit Anzahl und Quellen."
      : "Alle Personen, die in deinen Vault-Quellen über Frontmatter-`people` oder `[[Name]]`-Verweise vorkommen, mit Anzahl und Quellen.",
    "",
  ];
  if (records.length === 0) {
    lines.push(
      kind === "theme"
        ? "Noch keine Themen erkannt. Schreibe in Notizen/Tagebuch z. B. `#thema` oder ergänze `tags: [thema]` im Frontmatter einer Raw-Datei; anschließend neu kompilieren."
        : "Noch keine Personen erkannt. Nutze z. B. `[[Name]]` in einer Notiz oder `people: [Name]` im Frontmatter; anschließend neu kompilieren.",
      ""
    );
  } else {
    lines.push(`Insgesamt ${records.length} ${kind === "theme" ? "Themen" : "Personen"}.`, "");
    for (const record of records) {
      const months = record.months.length > 0 ? ` · ${record.months.length} Monat${record.months.length === 1 ? "" : "e"}` : "";
      lines.push(`- ${linkTo(record.label, `${record.slug}.md`)} – ${record.count} Quelle${record.count === 1 ? "" : "n"}${months}`);
    }
    lines.push("");
  }
  lines.push("[← Wiki-Übersicht](../index.md)", "");
  return serializeVaultMarkdown(
    {
      kind: "wiki_page",
      title,
      topic: kind === "theme" ? "theme_index" : "person_index",
      generated_by: GENERATED_BY,
      source_fingerprint: fingerprint,
    },
    lines.join("\n")
  );
}

function patternPage(pattern: PatternRecord, fingerprint: string): string {
  const entity = pattern.entity;
  const typeLabel = pattern.type === "theme" ? "Thema" : "Person";
  const title = `Muster: ${typeLabel} „${entity.label}“`;
  const lines = [
    `# ${title}`,
    "",
    `Dieses Muster wurde deterministisch erkannt: ${typeLabel === "Thema" ? "Das Thema" : "Die Person"} kommt in **${entity.count} Quellen** über **${entity.months.length} Monat${entity.months.length === 1 ? "" : "e"}** vor.`,
    "",
    "Schwelle: mindestens 3 Quellen und mindestens 2 verschiedene Monate – oder mindestens 5 Quellen. Das ist eine regelbasierte Beobachtung, keine KI-Interpretation und keine Wertung.",
    "",
    "## Quellen",
    "",
    ...sourceListBlock(entity.sources),
    "",
    `[← Muster-Übersicht](index.md) · [${typeLabel}: ${linkTo(entity.label, `../${pattern.type === "theme" ? "themes" : "people"}/${entity.slug}.md`)}]`,
  ];
  return serializeVaultMarkdown(
    {
      kind: "wiki_page",
      title,
      topic: "pattern",
      pattern_type: pattern.type,
      target_slug: entity.slug,
      count: entity.count,
      months: entity.months,
      generated_by: GENERATED_BY,
      source_fingerprint: fingerprint,
      sources: sourcesFrontmatter(entity.sources),
    },
    lines.join("\n")
  );
}

function patternsIndexPage(patterns: PatternRecord[], fingerprint: string): string {
  const themePatterns = patterns.filter((pattern) => pattern.type === "theme");
  const peoplePatterns = patterns.filter((pattern) => pattern.type === "person");
  const lines = [
    "# Muster",
    "",
    "Regelbasierte, deterministische Wiederkehr-Muster aus deinen Vault-Quellen (keine KI). Eine Beobachtung wird als Muster geführt, wenn sie in **mindestens 3 Quellen und mindestens 2 verschiedenen Monaten** vorkommt – oder in **mindestens 5 Quellen**.",
    "",
  ];
  if (patterns.length === 0) {
    lines.push("Noch keine wiederkehrenden Muster erkannt. Mit mehr datierten Quellen erscheinen hier wiederkehrende Themen und Personen.", "");
  }
  if (themePatterns.length > 0) {
    lines.push("## Wiederkehrende Themen", "");
    for (const pattern of themePatterns) {
      lines.push(
        `- [${pattern.entity.label}](thema-${pattern.entity.slug}.md) – ${pattern.entity.count} Quellen in ${pattern.entity.months.length} Monat${pattern.entity.months.length === 1 ? "" : "en"}`
      );
    }
    lines.push("");
  }
  if (peoplePatterns.length > 0) {
    lines.push("## Wiederkehrende Personen", "");
    for (const pattern of peoplePatterns) {
      lines.push(
        `- [${pattern.entity.label}](person-${pattern.entity.slug}.md) – ${pattern.entity.count} Quellen in ${pattern.entity.months.length} Monat${pattern.entity.months.length === 1 ? "" : "en"}`
      );
    }
    lines.push("");
  }
  lines.push("[← Wiki-Übersicht](../index.md)", "");
  return serializeVaultMarkdown(
    {
      kind: "wiki_page",
      title: "Muster",
      topic: "pattern_index",
      generated_by: GENERATED_BY,
      source_fingerprint: fingerprint,
    },
    lines.join("\n")
  );
}

function buildEventPages(sources: CompilerSource[], fingerprint: string): { pages: Map<string, string>; keys: string[]; groups: Map<string, CompilerSource[]> } {
  const pages = new Map<string, string>();
  const groups = new Map<string, CompilerSource[]>();
  for (const source of sources) {
    const key = source.date ? source.date.slice(0, 7) : "undatiert";
    const list = groups.get(key) ?? [];
    list.push(source);
    groups.set(key, list);
  }
  for (const list of groups.values()) list.sort(compareSourcesByDateAsc);
  const keys = [...groups.keys()].sort((a, b) => (a === "undatiert" ? 1 : b === "undatiert" ? -1 : a.localeCompare(b)));

  for (const key of keys) {
    const list = groups.get(key)!;
    const title = key === "undatiert" ? "Ereignisse ohne Datum" : `Ereignisse ${key}`;
    const lines = [
      `# ${title}`,
      "",
      "Datumssortierte Quellen aus deinem Vault, deterministisch gruppiert (keine KI).",
      "",
    ];
    const byDate = new Map<string, CompilerSource[]>();
    for (const source of list) {
      const dateKey = source.date ?? "ohne Datum";
      const day = byDate.get(dateKey) ?? [];
      day.push(source);
      byDate.set(dateKey, day);
    }
    for (const [dateKey, day] of byDate.entries()) {
      lines.push(`## ${dateKey}`, "");
      for (const source of day) lines.push(...sourceBullet(source), "");
    }
    lines.push("[← Wiki-Übersicht](../index.md) · [Alle Ereignisse](index.md)", "");
    pages.set(
      `wiki/events/${key}.md`,
      serializeVaultMarkdown(
        {
          kind: "wiki_page",
          title,
          topic: "event",
          period: key,
          source_count: list.length,
          generated_by: GENERATED_BY,
          source_fingerprint: fingerprint,
          sources: sourcesFrontmatter(list),
        },
        lines.join("\n")
      )
    );
  }

  const indexLines = [
    "# Ereignisse",
    "",
    "Alle datierten Quellen nach Monaten. Monatsspalten sind chronologisch sortiert; die Übersicht zeigt die neuesten zuerst.",
    "",
  ];
  if (keys.length === 0) {
    indexLines.push("Noch keine Quellen vorhanden. Sobald Notizen, Tagebuch- oder Meditationsquellen im Vault liegen, erscheinen sie hier.", "");
  } else {
    for (const key of [...keys].reverse()) {
      const count = groups.get(key)!.length;
      indexLines.push(
        `- [${key === "undatiert" ? "Ereignisse ohne Datum" : `Ereignisse ${key}`}](${key}.md) – ${count} Quelle${count === 1 ? "" : "n"}`
      );
    }
    indexLines.push("");
  }
  indexLines.push("[← Wiki-Übersicht](../index.md)", "");
  pages.set(
    "wiki/events/index.md",
    serializeVaultMarkdown(
      {
        kind: "wiki_page",
        title: "Ereignisse",
        topic: "event_index",
        periods: keys.length,
        generated_by: GENERATED_BY,
        source_fingerprint: fingerprint,
      },
      indexLines.join("\n")
    )
  );
  return { pages, keys, groups };
}

function buildTimelinePages(
  sources: CompilerSource[],
  themes: EntityRecord[],
  people: EntityRecord[],
  fingerprint: string
): { pages: Map<string, string>; years: string[] } {
  const pages = new Map<string, string>();
  const byYear = new Map<string, CompilerSource[]>();
  for (const source of sources) {
    if (!source.date) continue;
    const year = source.date.slice(0, 4);
    const list = byYear.get(year) ?? [];
    list.push(source);
    byYear.set(year, list);
  }
  for (const list of byYear.values()) list.sort(compareSourcesByDateAsc);
  const years = [...byYear.keys()].sort();

  for (const year of years) {
    const list = byYear.get(year)!;
    const months = [...new Set(list.map((source) => source.date!.slice(0, 7)))].sort();
    const yearThemes = themes.filter((theme) => theme.sources.some((source) => source.date?.startsWith(`${year}-`))).slice(0, 8);
    const yearPeople = people.filter((person) => person.sources.some((source) => source.date?.startsWith(`${year}-`))).slice(0, 8);
    const lines = [
      `# Zeitachse ${year}`,
      "",
      `Quellen dieses Jahres: ${list.length}. Die Monatsseiten mit Auszügen findest du unter [Ereignisse](../events/index.md).`,
      "",
      "## Monate",
      "",
    ];
    for (const month of months) {
      const count = list.filter((source) => source.date?.startsWith(month)).length;
      lines.push(`- ${linkTo(`Ereignisse ${month}`, `../events/${month}.md`)} – ${count} Quelle${count === 1 ? "" : "n"}`);
    }
    lines.push("");
    if (yearThemes.length > 0) {
      lines.push("## Häufige Themen", "");
      for (const theme of yearThemes) lines.push(`- ${entityLink(theme, "../", "themes")} – ${theme.count} Quellen insgesamt`);
      lines.push("");
    }
    if (yearPeople.length > 0) {
      lines.push("## Häufige Personen", "");
      for (const person of yearPeople) lines.push(`- ${entityLink(person, "../", "people")} – ${person.count} Quellen insgesamt`);
      lines.push("");
    }
    lines.push("## Quellen", "");
    for (const source of list) lines.push(...sourceBullet(source), "");
    lines.push("[← Zeitachsen-Übersicht](index.md) · [Wiki-Übersicht](../index.md)", "");
    pages.set(
      `wiki/timeline/${year}.md`,
      serializeVaultMarkdown(
        {
          kind: "wiki_page",
          title: `Zeitachse ${year}`,
          topic: "timeline",
          year,
          source_count: list.length,
          months,
          generated_by: GENERATED_BY,
          source_fingerprint: fingerprint,
          sources: sourcesFrontmatter(list),
        },
        lines.join("\n")
      )
    );
  }

  const indexLines = [
    "# Zeitachsen",
    "",
    "Jahresübersichten mit Monaten, häufigen Themen/Personen und allen Quellen des Jahres.",
    "",
  ];
  if (years.length === 0) {
    indexLines.push("Noch keine datierten Quellen vorhanden.", "");
  } else {
    for (const year of [...years].reverse()) {
      const count = byYear.get(year)!.length;
      indexLines.push(`- ${linkTo(`Zeitachse ${year}`, `${year}.md`)} – ${count} Quelle${count === 1 ? "" : "n"}`);
    }
    indexLines.push("");
  }
  const undated = sources.filter((source) => !source.date).length;
  if (undated > 0) {
    indexLines.push(`${undated} Quelle${undated === 1 ? "" : "n"} ohne Datum ${undated === 1 ? "ist" : "sind"} unter [Ereignisse ohne Datum](../events/undatiert.md) gelistet.`, "");
  }
  indexLines.push("[← Wiki-Übersicht](../index.md)", "");
  pages.set(
    "wiki/timeline/index.md",
    serializeVaultMarkdown(
      {
        kind: "wiki_page",
        title: "Zeitachsen",
        topic: "timeline_index",
        years,
        generated_by: GENERATED_BY,
        source_fingerprint: fingerprint,
      },
      indexLines.join("\n")
    )
  );
  return { pages, years };
}

function buildPurposePage(
  sources: CompilerSource[],
  themes: EntityRecord[],
  people: EntityRecord[],
  patterns: PatternRecord[],
  fingerprint: string
): string {
  const dated = sources.map((source) => source.date).filter((date): date is string => Boolean(date)).sort();
  const range = dated.length > 0 ? `${dated[0]} bis ${dated[dated.length - 1]}` : "noch kein datierter Zeitraum";
  const kindCounts = new Map<string, number>();
  for (const source of sources) kindCounts.set(source.kind, (kindCounts.get(source.kind) ?? 0) + 1);
  const kindLine = [...kindCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([kind, count]) => `${KIND_LABELS[kind] ?? kind}: ${count}`)
    .join(", ");
  const lines = [
    "# Zweck",
    "",
    "Diese Wissensbibliothek wird **deterministisch** aus deinen eigenen Vault-Quellen kompiliert – ohne KI, ohne externe Aufrufe. Sie fasst Notizen, Tagebucheinträge, Meditationsnotizen, Transkripte und Dokumente zu Themen, Personen, Ereignissen, Zeitachsen und wiederkehrenden Mustern zusammen. Rohdaten unter `raw/` werden dabei nie verändert.",
    "",
    "## Was deine Quellen zeigen",
    "",
    `- **Zeitraum:** ${range}`,
    `- **Quellen:** ${sources.length}${kindLine ? ` (${kindLine})` : ""}`,
    `- **Themen:** ${themes.length}${themes.length > 0 ? ` – u. a. ${themes.slice(0, 6).map((theme) => theme.label).join(", ")}` : ""}`,
    `- **Personen:** ${people.length}${people.length > 0 ? ` – u. a. ${people.slice(0, 6).map((person) => person.label).join(", ")}` : ""}`,
    `- **Wiederkehrende Muster:** ${patterns.length}`,
    "",
    "## Arbeitsweise",
    "",
    "- Themen entstehen aus Frontmatter-`tags` und Inline-Hashtags (`#thema`), Personen aus Frontmatter-`people` und `[[Name]]`-Verweisen.",
    "- Ereignisse werden nach Monat gruppiert, Zeitachsen nach Jahr. Wiederkehrende Themen/Personen werden als Muster geführt (Schwelle: mindestens 3 Quellen und 2 Monate oder mindestens 5 Quellen).",
    "- Konflikte und unsichere Merges stehen in [den offenen Prüfkarten](../reviews/pending-cards.md) statt still überschrieben zu werden.",
    "- Reflexions-Chats werden nicht in die Wissensbibliothek eingerechnet; sie bleiben eigene Raw-Quellen.",
    "- Die Wiki-Seiten sind abgeleitet und werden bei jeder Kompilierung neu erzeugt. Eigene Inhalte gehören in Raw-Quellen, nicht in generierte Wiki-Seiten.",
    "",
    "[← Wiki-Übersicht](index.md)",
  ];
  return serializeVaultMarkdown(
    {
      kind: "wiki_purpose",
      title: "Zweck",
      generated_by: GENERATED_BY,
      source_fingerprint: fingerprint,
      source_count: sources.length,
    },
    lines.join("\n")
  );
}

function buildIndexPage(
  sources: CompilerSource[],
  themes: EntityRecord[],
  people: EntityRecord[],
  patterns: PatternRecord[],
  eventKeys: string[],
  years: string[],
  fingerprint: string
): string {
  const dated = sources.map((source) => source.date).filter((date): date is string => Boolean(date)).sort();
  const range = dated.length > 0 ? `${dated[0]} bis ${dated[dated.length - 1]}` : "noch kein datierter Zeitraum";
  const lines = [
    "# Wissensbibliothek",
    "",
    `Deterministisch aus deinen Vault-Quellen kompiliert (keine KI; Stand \`${fingerprint.slice(0, 16)}\`). **${sources.length} Quellen**, Zeitraum ${range}.`,
    "",
    "## Einstieg",
    "",
    "- [Zweck](purpose.md)",
    "- [Ereignisse](events/index.md)",
    "- [Zeitachsen](timeline/index.md)",
    `- [Themen](themes/index.md) – ${themes.length}`,
    `- [Personen](people/index.md) – ${people.length}`,
    `- [Muster](patterns/index.md) – ${patterns.length}`,
    "- [Änderungsprotokoll](log.md)",
    "- [Offene Prüfkarten](../reviews/pending-cards.md)",
    "",
  ];
  if (themes.length > 0) {
    lines.push(`## Themen (${themes.length})`, "");
    for (const theme of themes.slice(0, 30)) {
      lines.push(`- ${linkTo(theme.label, `themes/${theme.slug}.md`)} – ${theme.count} Quelle${theme.count === 1 ? "" : "n"}`);
    }
    if (themes.length > 30) lines.push(`- … und ${themes.length - 30} weitere in der [Themenübersicht](themes/index.md)`);
    lines.push("");
  }
  if (people.length > 0) {
    lines.push(`## Personen (${people.length})`, "");
    for (const person of people.slice(0, 30)) {
      lines.push(`- ${linkTo(person.label, `people/${person.slug}.md`)} – ${person.count} Quelle${person.count === 1 ? "" : "n"}`);
    }
    if (people.length > 30) lines.push(`- … und ${people.length - 30} weitere in der [Personenübersicht](people/index.md)`);
    lines.push("");
  }
  lines.push("## Zeitraum", "");
  if (eventKeys.length === 0) {
    lines.push("Noch keine Quellen. Sobald Raw-Quellen im Vault liegen (Notizen, Tagebuch, Meditation, Transkripte, Dokumente), kann das Wiki kompiliert werden.", "");
  } else {
    lines.push(
      `- ${eventKeys.length} Ereignisgruppe${eventKeys.length === 1 ? "" : "n"} (${eventKeys.includes("undatiert") ? "inkl. undatierter Quellen" : "alle datiert"})`,
      `- ${years.length} Jahresübersicht${years.length === 1 ? "" : "en"}`,
      ""
    );
  }
  lines.push(
    "## Hinweise",
    "",
    "- Seiten unter `wiki/` sind abgeleitete Artefakte; eigene Inhalte gehören in Raw-Quellen.",
    "- Manuell geänderte Wiki-Seiten werden nicht überschrieben; sie erscheinen als Konflikt in den Prüfkarten.",
    "- Reflexions-Chats sind eigene Raw-Quellen und werden nicht in Themen/Muster eingerechnet.",
    ""
  );
  return serializeVaultMarkdown(
    {
      kind: "wiki_index",
      title: "Wissensbibliothek",
      generated_by: GENERATED_BY,
      source_fingerprint: fingerprint,
      source_count: sources.length,
      theme_count: themes.length,
      people_count: people.length,
      pattern_count: patterns.length,
      event_group_count: eventKeys.length,
      timeline_count: years.length,
    },
    lines.join("\n")
  );
}

function buildWikiModel(sources: CompilerSource[], fingerprint: string): WikiModel {
  const pages = new Map<string, string>();
  const themeCollection = collectEntities(sources, extractThemeLabels, "theme");
  const peopleCollection = collectEntities(sources, extractPeopleLabels, "person");
  const themes = themeCollection.records;
  const people = peopleCollection.records;
  const merges = [...themeCollection.merges, ...peopleCollection.merges].sort(
    (a, b) =>
      a.entity.localeCompare(b.entity) ||
      a.labels.join("|").localeCompare(b.labels.join("|"), "de") ||
      a.slug.localeCompare(b.slug)
  );

  for (const theme of themes) pages.set(`wiki/themes/${theme.slug}.md`, entityPage(theme, "theme", fingerprint));
  pages.set("wiki/themes/index.md", entityIndexPage("theme", themes, fingerprint));
  for (const person of people) pages.set(`wiki/people/${person.slug}.md`, entityPage(person, "person", fingerprint));
  pages.set("wiki/people/index.md", entityIndexPage("person", people, fingerprint));

  const patterns: PatternRecord[] = [];
  for (const theme of themes.filter(isRecurring)) {
    const pattern: PatternRecord = { type: "theme", entity: theme, path: `wiki/patterns/thema-${theme.slug}.md` };
    patterns.push(pattern);
    pages.set(pattern.path, patternPage(pattern, fingerprint));
  }
  for (const person of people.filter(isRecurring)) {
    const pattern: PatternRecord = { type: "person", entity: person, path: `wiki/patterns/person-${person.slug}.md` };
    patterns.push(pattern);
    pages.set(pattern.path, patternPage(pattern, fingerprint));
  }
  patterns.sort(
    (a, b) =>
      a.type.localeCompare(b.type) ||
      b.entity.count - a.entity.count ||
      a.entity.label.localeCompare(b.entity.label, "de")
  );
  pages.set("wiki/patterns/index.md", patternsIndexPage(patterns, fingerprint));

  const events = buildEventPages(sources, fingerprint);
  for (const [path, content] of events.pages) pages.set(path, content);
  const timeline = buildTimelinePages(sources, themes, people, fingerprint);
  for (const [path, content] of timeline.pages) pages.set(path, content);

  pages.set("wiki/purpose.md", buildPurposePage(sources, themes, people, patterns, fingerprint));
  pages.set(
    "wiki/index.md",
    buildIndexPage(
      sources,
      themes,
      people,
      patterns,
      events.keys,
      timeline.years,
      fingerprint
    )
  );

  return {
    pages,
    counts: {
      sources: sources.length,
      themes: themes.length,
      people: people.length,
      patterns: patterns.length,
      events: events.keys.length,
      timeline: timeline.years.length,
      pages: pages.size,
    },
    merges,
    themes,
    people,
    patterns,
    eventKeys: events.keys,
    years: timeline.years,
  };
}

// ---------------------------------------------------------------------------
// Zustand, Prüfkarten, Protokoll
// ---------------------------------------------------------------------------

function readState(userId: string): WikiState | null {
  const raw = readDerivedFile(userId, WIKI_STATE_PATH);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<WikiState>;
    if (parsed.version !== 1 || typeof parsed.sourceFingerprint !== "string" || typeof parsed.compiledAt !== "string") return null;
    if (!parsed.pages || typeof parsed.pages !== "object") return null;
    if (!parsed.counts || !parsed.pendingCards) return null;
    return parsed as WikiState;
  } catch {
    return null;
  }
}

function serializeState(state: WikiState): string {
  const sortedPages: Record<string, string> = {};
  for (const key of Object.keys(state.pages).sort()) sortedPages[key] = state.pages[key];
  const normalized: WikiState = { ...state, pages: sortedPages };
  return `${JSON.stringify(normalized, null, 2)}\n`;
}

function stateComparable(state: WikiState): string {
  return serializeState(state);
}

function renderPendingCards(conflicts: WikiConflictCard[], merges: WikiMergeCard[], fingerprint: string): string {
  const sortedConflicts = [...conflicts].sort(
    (a, b) => a.path.localeCompare(b.path) || a.reason.localeCompare(b.reason)
  );
  const sortedMerges = [...merges].sort(
    (a, b) =>
      a.entity.localeCompare(b.entity) ||
      a.labels.join("|").localeCompare(b.labels.join("|"), "de") ||
      a.slug.localeCompare(b.slug)
  );
  const lines = [
    "# Offene Prüfkarten",
    "",
    "Automatisch erzeugt beim Wiki-Lauf. Manuell geänderte oder kollidierende Wiki-Seiten werden **nicht still überschrieben**; sie bleiben unangetastet, bis du den Konflikt bewusst auflöst.",
    "",
    `Quellenstand \`${fingerprint.slice(0, 16)}\` · Konflikte: ${sortedConflicts.length} · Unsichere Merges: ${sortedMerges.length}`,
    "",
  ];
  if (sortedConflicts.length === 0 && sortedMerges.length === 0) {
    lines.push(
      "## Keine offenen Prüfkarten",
      "",
      "Alle generierten Seiten passen zum letzten Compiler-Stand; es wurden keine unsicheren Merges erkannt.",
      ""
    );
  } else {
    if (sortedConflicts.length > 0) {
      lines.push("## Konflikte", "");
      sortedConflicts.forEach((conflict, index) => {
        lines.push(
          `### ${index + 1}. \`${conflict.path}\``,
          "",
          `- **Art:** ${conflict.reason}`,
          "- **Vorgehen:** Eigene Änderung in eine Raw-Quelle überführen oder die Wiki-Seite entfernen bzw. auf den letzten Compiler-Stand zurücksetzen; danach erneut kompilieren.",
          ""
        );
      });
    }
    if (sortedMerges.length > 0) {
      lines.push("## Unsichere Merges", "");
      sortedMerges.forEach((merge, index) => {
        lines.push(
          `### ${index + 1}. ${merge.entity === "theme" ? "Thema" : "Person"}: ${merge.labels.map((label) => `„${label}“`).join(" und ")} → \`${merge.slug}\``,
          "",
          "- **Art:** Mehrere Schreibweisen fielen auf dieselbe Seiten-ID. Sie wurden deterministisch unter dem häufigsten Label zusammengeführt.",
          "- **Vorgehen:** Schreibweisen in den Raw-Quellen vereinheitlichen, falls die Zusammenführung nicht gewünscht ist; danach erneut kompilieren.",
          ""
        );
      });
    }
  }
  return serializeVaultMarkdown(
    {
      kind: "pending_cards",
      title: "Offene Prüfkarten",
      generated_by: GENERATED_BY,
      source_fingerprint: fingerprint,
      conflict_count: sortedConflicts.length,
      merge_count: sortedMerges.length,
    },
    lines.join("\n")
  );
}

const LOG_HEADER = [
  "---",
  "kind: wiki_log",
  'title: "Änderungsprotokoll"',
  `generated_by: ${GENERATED_BY}`,
  "---",
  "",
  "# Änderungsprotokoll",
  "",
  "Jeder Eintrag dokumentiert einen tatsächlichen Wiki-Lauf mit Änderungen (Quellenstand, Seiten, Prüfkarten). Läufe ohne Änderungen werden nicht protokolliert.",
].join("\n");

function buildLog(existing: string | null, entry: string): string {
  const scaffold = getVaultScaffoldContent(WIKI_LOG_PATH);
  const isFresh = !existing || existing === scaffold || existing.includes("Noch keine Einträge.");
  if (isFresh) return `${LOG_HEADER}\n\n${entry}\n`;
  return `${existing.replace(/\s+$/, "")}\n\n${entry}\n`;
}

function timestampLabel(date: Date): string {
  try {
    return new Intl.DateTimeFormat("de-DE", {
      timeZone: config.transcriptionTz,
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

// ---------------------------------------------------------------------------
// Kompilierung
// ---------------------------------------------------------------------------

async function compileUnlocked(userId: string, options: { now?: Date }): Promise<WikiCompileResult> {
  await ensureVaultInitialized(userId);
  const now = options.now ?? new Date();
  const sources = loadCompilerSources(userId);
  const fingerprint = sourceFingerprint(sources);
  const previous = readState(userId);
  const model = buildWikiModel(sources, fingerprint);

  const previousPages = previous?.pages ?? {};
  const statePages: Record<string, string> = {};
  const conflicts: WikiConflictCard[] = [];
  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  const pendingWrites = new Map<string, string>();

  // 1. Neue/aktualisierte Seiten prüfen (Konflikte nie überschreiben).
  for (const path of [...model.pages.keys()].sort()) {
    const content = model.pages.get(path)!;
    const newHash = sha256Hex(content);
    const current = readDerivedFile(userId, path);
    const previousHash = previousPages[path] ?? null;
    if (current === null) {
      pendingWrites.set(path, content);
      added.push(path);
      statePages[path] = newHash;
      continue;
    }
    if (current === content) {
      statePages[path] = newHash;
      continue;
    }
    const scaffold = getVaultScaffoldContent(path);
    const currentHash = sha256Hex(current);
    const owned = previousHash !== null ? currentHash === previousHash : scaffold !== null && current === scaffold;
    if (!owned) {
      conflicts.push({
        path,
        reason:
          previousHash !== null
            ? "Seite wurde seit der letzten Kompilierung manuell geändert."
            : "Vorhandene Seite stammt nicht vom Compiler und würde überschrieben.",
      });
      if (previousHash !== null) statePages[path] = previousHash;
      continue;
    }
    pendingWrites.set(path, content);
    updated.push(path);
    statePages[path] = newHash;
  }

  // 2. Verwaiste früher generierte Seiten entfernen – nur wenn unangetastet.
  for (const path of Object.keys(previousPages).sort()) {
    if (model.pages.has(path)) continue;
    const current = readDerivedFile(userId, path);
    if (current === null) continue;
    if (sha256Hex(current) === previousPages[path]) {
      if (deleteDerivedFile(userId, path)) removed.push(path);
    } else {
      conflicts.push({
        path,
        reason: "Seite wurde manuell geändert; sie gehört nicht mehr zur aktuellen Kompilierung und wird nicht gelöscht.",
      });
      statePages[path] = previousPages[path];
    }
  }

  const pendingCards: WikiPendingCards = {
    total: conflicts.length + model.merges.length,
    conflicts: [...conflicts].sort((a, b) => a.path.localeCompare(b.path) || a.reason.localeCompare(b.reason)),
    merges: [...model.merges],
  };
  const pendingContent = renderPendingCards(conflicts, model.merges, fingerprint);
  const currentPending = readDerivedFile(userId, WIKI_PENDING_CARDS_PATH);
  const pendingChanged = currentPending !== pendingContent;

  const counts = model.counts;
  const stateBase: Omit<WikiState, "compiledAt"> = {
    version: 1,
    sourceFingerprint: fingerprint,
    sourceCount: sources.length,
    counts,
    pendingCards,
    pages: Object.fromEntries(Object.keys(statePages).sort().map((key) => [key, statePages[key]])),
  };
  const previousComparable = previous ? stateComparable({ ...previous, compiledAt: "" }) : null;
  const nextComparable = stateComparable({ ...stateBase, compiledAt: "" });
  const stateDirty = previousComparable !== nextComparable;

  const currentLog = readDerivedFile(userId, WIKI_LOG_PATH);
  const logScaffold = getVaultScaffoldContent(WIKI_LOG_PATH);
  const logNeedsInit = !currentLog || currentLog === logScaffold || currentLog.includes("Noch keine Einträge.");
  const pagesChanged = added.length + updated.length + removed.length > 0;
  const changed = pagesChanged || pendingChanged || stateDirty || logNeedsInit;

  if (!changed && previous) {
    return {
      compiledAt: previous.compiledAt,
      changed: false,
      sourceCount: previous.sourceCount,
      sourceFingerprint: previous.sourceFingerprint,
      counts: previous.counts,
      pendingCards: previous.pendingCards,
      added: [],
      updated: [],
      removed: [],
      pages: [...model.pages.keys()].sort(),
    };
  }

  // Schreiben: zuerst Seiten, dann Prüfkarten, Protokoll, Zustand.
  for (const path of [...pendingWrites.keys()].sort()) {
    writeDerivedFile(userId, path, pendingWrites.get(path)!);
  }
  if (pendingChanged) writeDerivedFile(userId, WIKI_PENDING_CARDS_PATH, pendingContent);
  if (changed) {
    const entry = [
      `## ${timestampLabel(now)}`,
      `- Quellenstand \`${fingerprint.slice(0, 16)}\`: ${sources.length} Quellen, ${counts.themes} Themen, ${counts.people} Personen, ${counts.patterns} Muster, ${counts.pages} Seiten.`,
      `- Änderungen: ${added.length} neu, ${updated.length} aktualisiert, ${removed.length} entfernt; Prüfkarten: ${conflicts.length} Konflikte, ${model.merges.length} Merges.`,
    ].join("\n");
    writeDerivedFile(userId, WIKI_LOG_PATH, buildLog(currentLog, entry));
  }
  const nextState: WikiState = { ...stateBase, compiledAt: changed ? now.toISOString() : previous?.compiledAt ?? now.toISOString() };
  if (stateDirty || changed || !previous) writeDerivedFile(userId, WIKI_STATE_PATH, serializeState(nextState));

  try {
    await rebuildIndexSafely(userId);
  } catch {
    // Index bleibt nachholbar; die Dateien sind geschrieben.
  }
  try {
    await commitVaultChanges(userId, `Wiki kompiliert (${sources.length} Quellen, ${counts.pages} Seiten)`);
  } catch {
    // Nächster Commit holt die Änderungen nach; Dateien bleiben gültig.
  }

  return {
    compiledAt: nextState.compiledAt,
    changed: true,
    sourceCount: sources.length,
    sourceFingerprint: fingerprint,
    counts,
    pendingCards,
    added,
    updated,
    removed,
    pages: [...model.pages.keys()].sort(),
  };
}

async function rebuildIndexSafely(userId: string): Promise<void> {
  const { rebuildVaultIndex } = await import("../vault/vault.index.js");
  await rebuildVaultIndex(userId);
}

export function compileVaultWiki(userId: string, options: { now?: Date } = {}): Promise<WikiCompileResult> {
  return withCompileLock(userId, () => compileUnlocked(userId, options));
}

export function getWikiStatus(userId: string): WikiStatus {
  const sources = loadCompilerSources(userId);
  const currentFingerprint = sourceFingerprint(sources);
  const state = readState(userId);
  if (!state) {
    return {
      compiled: false,
      stale: sources.length > 0,
      sourceCount: sources.length,
      compiledSourceCount: 0,
      compiledAt: null,
      sourceFingerprint: null,
      counts: emptyCounts(),
      pendingCards: emptyPendingCards(),
    };
  }
  return {
    compiled: true,
    stale: state.sourceFingerprint !== currentFingerprint,
    sourceCount: sources.length,
    compiledSourceCount: state.sourceCount,
    compiledAt: state.compiledAt,
    sourceFingerprint: state.sourceFingerprint,
    counts: state.counts,
    pendingCards: state.pendingCards,
  };
}

const PAGE_KIND_RANK: Record<string, number> = {
  wiki_index: 0,
  wiki_purpose: 1,
  wiki_page: 2,
  wiki_log: 3,
  pending_cards: 4,
};

export function listWikiPages(userId: string): { items: WikiPageSummary[]; total: number } {
  const entries = listDerivedMarkdown(userId);
  const items: WikiPageSummary[] = entries
    .map((entry) => ({
      path: entry.summary.rawPath,
      title: entry.summary.title,
      kind: entry.summary.kind,
      date: entry.summary.date,
      bytes: entry.summary.bytes,
    }))
    .sort((a, b) => {
      const rankA = PAGE_KIND_RANK[a.kind] ?? 9;
      const rankB = PAGE_KIND_RANK[b.kind] ?? 9;
      if (rankA !== rankB) return rankA - rankB;
      return a.path.localeCompare(b.path);
    });
  return { items, total: items.length };
}

export function getWikiPage(userId: string, relPath: string): WikiPageDetail | null {
  let safe: string;
  try {
    safe = assertDerivedPath(relPath);
  } catch {
    throw new VaultError(400, "VAULT_PATH_INVALID", "Ungültiger Wiki-Pfad.");
  }
  if (!(safe.startsWith("wiki/") || safe.startsWith("reviews/")) || !safe.endsWith(".md")) {
    throw new VaultError(400, "VAULT_PATH_INVALID", "Nur Wiki- und Review-Seiten können gelesen werden.");
  }
  const raw = readDerivedFile(userId, safe);
  if (raw === null) return null;
  const entry = parseEntryFromMarkdown(safe, raw);
  return {
    path: safe,
    title: entry.summary.title,
    kind: entry.summary.kind,
    date: entry.summary.date,
    bytes: entry.summary.bytes,
    frontmatter: entry.frontmatter,
    body: entry.body,
    sha256: entry.summary.sha256,
  };
}
