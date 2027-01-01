import { config } from "../../config.js";
import { eq } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { recordings } from "../../db/schema.js";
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
import { VAULT_KINDS, VaultError, type VaultKind } from "../vault/vault.types.js";
import { listNonVaultKnowledgeSources } from "../knowledge/knowledge.sources.js";
import type { KnowledgeSource } from "../knowledge/knowledge.types.js";
import {
  entityIgnoredLabels,
  entityRegistryFingerprint,
  readEntityRegistry,
} from "../entities/entity.registry.js";
import { getEntityAiSettings, isEntityAiEffectivelyEnabled } from "../entities/entity.settings.js";
import {
  ENTITY_TYPES,
  ENTITY_TYPE_FOLDERS,
  ENTITY_TYPE_LABELS,
  ENTITY_TYPE_PATTERN_PREFIX,
  ENTITY_TYPE_PLURALS,
  cleanEntityLabel,
  normalizeEntityLabel,
  type EffectiveEntityView,
  type EntityRegistry,
  type EntityType,
  type StoredEntity,
  type StoredMention,
} from "../entities/entity.types.js";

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
  places: number;
  organizations: number;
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
  entity: EntityType;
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

export interface WikiEntityMutationContext {
  registry: EntityRegistry;
  enabled: boolean;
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
  id: string;
  type: EntityType;
  slug: string;
  label: string;
  aliases: string[];
  sources: CompilerSource[];
  count: number;
  months: string[];
  firstDate: string | null;
  lastDate: string | null;
  explicitSources: CompilerSource[];
  aiOnlySources: CompilerSource[];
  mentions: StoredMention[];
  explicitLabels: string[];
  origin: "explicit" | "manual" | "ai";
  ai: boolean;
  explicit: boolean;
  manual: boolean;
  materialized: boolean;
}

interface PatternRecord {
  type: EntityType;
  entity: EntityRecord;
  path: string;
}

interface WikiState {
  version: 1;
  sourceFingerprint: string;
  entityFingerprint?: string;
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
  return {
    sources: 0,
    themes: 0,
    people: 0,
    places: 0,
    organizations: 0,
    patterns: 0,
    events: 0,
    timeline: 0,
    pages: 0,
  };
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

const VAULT_KIND_SET = new Set<string>(VAULT_KINDS);

function asVaultKind(kind: string): VaultKind {
  return VAULT_KIND_SET.has(kind) ? (kind as VaultKind) : "note";
}

/**
 * DB-Quellen (Notiz, Audio-Notiz mit kanonischem Transkript, Tagebuch,
 * Meditation) als Compiler-Quelle. Vault-Quellen bleiben bewusst bei
 * `listRawMarkdown` und ihren bestehenden `raw/...`-Pfaden, damit Fingerprints
 * und Konfliktkarten kompatibel bleiben.
 */
function compilerSourceFromKnowledgeSource(source: KnowledgeSource): CompilerSource {
  return {
    path: source.key,
    kind: asVaultKind(source.kind),
    title: source.title,
    date: source.date,
    body: source.text,
    frontmatter: {},
    sha256: source.canonicalHash,
  };
}

function loadCompilerSources(userId: string): CompilerSource[] {
  const rawSources: CompilerSource[] = listRawMarkdown(userId)
    .filter((entry) => !EXCLUDED_SOURCE_KINDS.has(entry.summary.kind))
    .map((entry) => ({
      path: entry.summary.rawPath,
      kind: entry.summary.kind,
      title: entry.summary.title,
      date: deriveSourceDate(entry),
      body: entry.body,
      frontmatter: entry.frontmatter,
      sha256: entry.summary.sha256,
    }));
  return [
    ...rawSources,
    ...listNonVaultKnowledgeSources(userId).map(compilerSourceFromKnowledgeSource),
  ]
    .sort((a, b) => a.path.localeCompare(b.path));
}

export interface EntityAnalysisSource {
  path: string;
  kind: VaultKind;
  title: string;
  date: string | null;
  body: string;
  frontmatter: Record<string, unknown>;
  sha256: string;
  explicitLabels: Record<EntityType, string[]>;
}

/**
 * Quellen für die KI-Entitätserkennung: dieselben Wiki-Quellen, aber
 * `local_only`-Transkripte nur mit ausdrücklichem Opt-in. Die Privacy-Markierung
 * liegt an der Aufnahme, nicht im Transkript-Frontmatter; daher wird die
 * recording_id über die aktuelle recordings-Tabelle aufgelöst (nur Metadatum,
 * kein Inhalts-Lesepfad an der Vault-Migration vorbei).
 */
export function listEntityAnalysisSources(
  userId: string,
  includeLocalOnly: boolean
): { sources: EntityAnalysisSource[]; excludedLocalOnly: number } {
  let localOnlyIds = new Set<string>();
  if (!includeLocalOnly) {
    try {
      const rows = getDb()
        .select({ id: recordings.id })
        .from(recordings)
        .where(eq(recordings.privacy, "local_only"))
        .all();
      localOnlyIds = new Set(rows.map((row) => row.id));
    } catch {
      localOnlyIds = new Set();
    }
  }
  let excludedLocalOnly = 0;
  const sources: EntityAnalysisSource[] = [];
  for (const entry of listRawMarkdown(userId)) {
    if (EXCLUDED_SOURCE_KINDS.has(entry.summary.kind)) continue;
    const recordingId =
      typeof entry.frontmatter.recording_id === "string"
        ? entry.frontmatter.recording_id
        : entry.summary.sourceId ?? null;
    if (!includeLocalOnly && recordingId && localOnlyIds.has(recordingId)) {
      excludedLocalOnly += 1;
      continue;
    }
    const labelSource: CompilerSource = {
      path: entry.summary.rawPath,
      kind: entry.summary.kind,
      title: entry.summary.title,
      date: deriveSourceDate(entry),
      body: entry.body,
      frontmatter: entry.frontmatter,
      sha256: entry.summary.sha256,
    };
    const explicitLabels = Object.fromEntries(
      ENTITY_TYPES.map((type) => [
        type,
        uniqueStrings(
          extractExplicitLabels(labelSource, type)
            .map((label) => cleanEntityLabel(label) ?? "")
            .filter(Boolean)
        ),
      ])
    ) as Record<EntityType, string[]>;
    sources.push({
      path: entry.summary.rawPath,
      kind: entry.summary.kind,
      title: entry.summary.title,
      date: deriveSourceDate(entry),
      body: entry.body,
      frontmatter: entry.frontmatter,
      sha256: entry.summary.sha256,
      explicitLabels,
    });
  }
  for (const source of listNonVaultKnowledgeSources(userId)) {
    if (!includeLocalOnly && source.localOnly) {
      excludedLocalOnly += 1;
      continue;
    }
    const labelSource = compilerSourceFromKnowledgeSource(source);
    const explicitLabels = Object.fromEntries(
      ENTITY_TYPES.map((type) => [
        type,
        uniqueStrings(
          extractExplicitLabels(labelSource, type)
            .map((label) => cleanEntityLabel(label) ?? "")
            .filter(Boolean)
        ),
      ])
    ) as Record<EntityType, string[]>;
    sources.push({
      path: labelSource.path,
      kind: labelSource.kind,
      title: labelSource.title,
      date: labelSource.date,
      body: labelSource.body,
      frontmatter: labelSource.frontmatter,
      sha256: labelSource.sha256,
      explicitLabels,
    });
  }
  sources.sort((a, b) => a.path.localeCompare(b.path));
  return { sources, excludedLocalOnly };
}

/** Pfade, die aktuell für die KI-Entitätserkennung zugelassen sind. */
export function getAiEligibleSourcePaths(userId: string, includeLocalOnly: boolean): Set<string> {
  return new Set(listEntityAnalysisSources(userId, includeLocalOnly).sources.map((source) => source.path));
}

function effectiveEntityFingerprint(
  registry: EntityRegistry,
  enabled: boolean,
  eligiblePaths: Set<string>
): string {
  return sha256Hex(
    `${entityRegistryFingerprint(registry, enabled)}:${[...eligiblePaths].sort().join("|")}`
  );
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

export function slugifyLabel(label: string): string {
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

function extractPlaceLabels(source: CompilerSource): string[] {
  return [...toStringList(source.frontmatter.places), ...toStringList(source.frontmatter.orte)];
}

function extractOrganizationLabels(source: CompilerSource): string[] {
  return [
    ...toStringList(source.frontmatter.organizations),
    ...toStringList(source.frontmatter.organisationen),
  ];
}

function extractExplicitLabels(source: CompilerSource, type: EntityType): string[] {
  switch (type) {
    case "theme":
      return extractThemeLabels(source);
    case "person":
      return extractPeopleLabels(source);
    case "place":
      return extractPlaceLabels(source);
    case "organization":
      return extractOrganizationLabels(source);
  }
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const key = value.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(value.trim());
  }
  return result;
}

function registryEntityVisible(entity: StoredEntity, enabled: boolean, ignored: Set<string>): boolean {
  if (entity.ignored) return false;
  if (ignored.has(normalizeEntityLabel(entity.name))) return false;
  if (enabled) return true;
  return entity.origin !== "ai" || entity.explicitLabels.length > 0;
}

function visibleRegistryAliases(entity: StoredEntity, enabled: boolean, ignored: Set<string>): string[] {
  const labels: string[] = [];
  for (const alias of entity.aliases) {
    const normalized = normalizeEntityLabel(alias.label);
    if (ignored.has(normalized)) continue;
    if (!enabled && alias.origin === "ai") continue;
    labels.push(alias.label);
  }
  for (const explicit of entity.explicitLabels) {
    if (!ignored.has(normalizeEntityLabel(explicit))) labels.push(explicit);
  }
  return uniqueStrings(labels).filter((label) => normalizeEntityLabel(label) !== normalizeEntityLabel(entity.name));
}

/**
 * Effektive Entitäten = explizite Marker (autoritativ) + gespeicherte Registry.
 *
 * - Explizite Marker werden deterministisch extrahiert. Eine Registry-Entität
 *   kann explizite Labels per Name/Alias/Slug übernehmen (Merge/Rename), ohne
 *   dass Raw-Dateien verändert werden.
 * - KI-Erwähnungen werden nur bei aktivierter Erkennung eingerechnet; beim
 *   Ausschalten bleiben explizite und manuelle Entitäten sichtbar.
 * - Ignorierte Labels/Entitäten und nicht (mehr) eligible Quellen werden
 *   ausgefiltert.
 */
function collectEffectiveEntities(
  sources: CompilerSource[],
  registry: EntityRegistry,
  enabled: boolean,
  aiEligiblePaths: Set<string> | null
): { byType: Record<EntityType, EntityRecord[]>; merges: WikiMergeCard[] } {
  const byPath = new Map(sources.map((source) => [source.path, source]));
  const ignored = entityIgnoredLabels(registry);
  const merges: WikiMergeCard[] = [];
  const byType = Object.fromEntries(ENTITY_TYPES.map((type) => [type, [] as EntityRecord[]])) as Record<
    EntityType,
    EntityRecord[]
  >;
  const sortedEntities = [...registry.entities].sort((a, b) => a.id.localeCompare(b.id));
  const visibleEntities = sortedEntities.filter((entity) => registryEntityVisible(entity, enabled, ignored));

  // 1. Explizite Vorkommen je Typ und Slug gruppieren (bisheriges Verhalten).
  const rawGroups: Record<EntityType, Map<string, { variants: Map<string, number>; paths: Set<string> }>> = {
    person: new Map(),
    theme: new Map(),
    place: new Map(),
    organization: new Map(),
  };
  for (const source of sources) {
    for (const type of ENTITY_TYPES) {
      const labels = new Set<string>();
      for (const raw of extractExplicitLabels(source, type)) {
        const cleaned = cleanEntityLabel(raw);
        if (cleaned && !ignored.has(normalizeEntityLabel(cleaned))) labels.add(cleaned);
      }
      for (const label of labels) {
        const slug = slugifyLabel(label);
        const group = rawGroups[type].get(slug) ?? { variants: new Map<string, number>(), paths: new Set<string>() };
        group.variants.set(label, (group.variants.get(label) ?? 0) + 1);
        group.paths.add(source.path);
        rawGroups[type].set(slug, group);
      }
    }
  }

  const explicitAssignments = new Map<string, Map<string, Set<string>>>();
  const assignExplicit = (entityId: string, sourcePath: string, labels: string[]): void => {
    const bySource = explicitAssignments.get(entityId) ?? new Map<string, Set<string>>();
    const set = bySource.get(sourcePath) ?? new Set<string>();
    for (const label of labels) set.add(label);
    bySource.set(sourcePath, set);
    explicitAssignments.set(entityId, bySource);
  };

  for (const type of ENTITY_TYPES) {
    const typeEntities = visibleEntities.filter((entity) => entity.type === type);
    const usedSlugs = new Set<string>();
    const groups = [...rawGroups[type].entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [slug, group] of groups) {
      const variants = [...group.variants.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "de"));
      const labels = variants.map(([label]) => label);
      const labelSet = new Set(labels.map((label) => normalizeEntityLabel(label)));
      const matchingEntity = typeEntities.find((entity) => {
        // Nur echte explizite Zuordnungen (Name des Markers oder gespeicherte
        // explizite Labels aus Merge/Rename) übernehmen einen Marker. Ein
        // KI-generierter Alias darf niemals einen expliziten Marker still
        // vereinnahmen – sonst würden zwei explizite Labels automatisch
        // verschmelzen.
        if (labelSet.has(normalizeEntityLabel(entity.name))) return true;
        return entity.explicitLabels.some((label) => labelSet.has(normalizeEntityLabel(label)));
      });
      if (matchingEntity) {
        for (const path of group.paths) assignExplicit(matchingEntity.id, path, labels);
        const distinctKeys = new Set(labels.map((label) => normalizeEntityLabel(label)));
        const storedExplicit = new Set(matchingEntity.explicitLabels.map((label) => normalizeEntityLabel(label)));
        if (distinctKeys.size > 1 && !labels.every((label) => storedExplicit.has(normalizeEntityLabel(label)))) {
          merges.push({ entity: type, slug, labels: [...labels].sort((a, b) => a.localeCompare(b, "de")) });
        }
        continue;
      }
      // Keine Registry-Entität übernimmt diese Schreibweisen: implizite explizite Entität.
      const label = variants[0]?.[0] ?? slug;
      const aliases = labels.slice(1).sort((a, b) => a.localeCompare(b, "de"));
      const entitySources = [...group.paths]
        .map((path) => byPath.get(path))
        .filter((source): source is CompilerSource => Boolean(source))
        .sort(compareSourcesByDateAsc);
      const dated = entitySources.filter((source) => source.date);
      const months = [...new Set(entitySources.map((source) => source.date?.slice(0, 7)).filter((value): value is string => Boolean(value)))].sort();
      let uniqueSlug = slug;
      if (usedSlugs.has(uniqueSlug)) uniqueSlug = `${slug}-${sha256Hex(`${type}:${slug}`).slice(0, 6)}`;
      usedSlugs.add(uniqueSlug);
      byType[type].push({
        id: `explicit:${type}:${slug}`,
        type,
        slug: uniqueSlug,
        label,
        aliases,
        sources: entitySources,
        count: entitySources.length,
        months,
        firstDate: dated[0]?.date ?? null,
        lastDate: dated[dated.length - 1]?.date ?? null,
        explicitSources: entitySources,
        aiOnlySources: [],
        mentions: [],
        explicitLabels: [...labels],
        origin: "explicit",
        ai: false,
        explicit: true,
        manual: false,
        materialized: false,
      });
      const distinctKeys = new Set(labels.map((labelKey) => normalizeEntityLabel(labelKey)));
      if (distinctKeys.size > 1) {
        merges.push({ entity: type, slug, labels: [...labels].sort((a, b) => a.localeCompare(b, "de")) });
      }
    }

    // 2. Registry-Entitäten dieses Typs (auch ohne aktuelle Quellen).
    for (const entity of typeEntities) {
      const assignment = explicitAssignments.get(entity.id) ?? new Map<string, Set<string>>();
      const explicitLabels = uniqueStrings([
        ...entity.explicitLabels.filter((label) => !ignored.has(normalizeEntityLabel(label))),
        ...[...assignment.values()].flatMap((labels) => [...labels]),
      ]);
      const explicitSources = [...assignment.keys()]
        .map((path) => byPath.get(path))
        .filter((source): source is CompilerSource => Boolean(source))
        .sort(compareSourcesByDateAsc);
      const explicitPaths = new Set(explicitSources.map((source) => source.path));
      const mentions = enabled
        ? entity.mentions.filter((mention) => {
            if (!byPath.has(mention.rawPath)) return false;
            if (aiEligiblePaths && !aiEligiblePaths.has(mention.rawPath)) return false;
            return !ignored.has(normalizeEntityLabel(mention.surface));
          })
        : [];
      // Datenschutz: Wurden alle KI-Erwähnungen einer rein KI-entstandenen
      // Entität durch Opt-out (z. B. local_only) ausgeblendet, bleibt die
      // Entität in der Registry, erscheint aber nicht im Wiki/der Liste.
      if (
        enabled &&
        entity.mentions.length > 0 &&
        mentions.length === 0 &&
        entity.origin === "ai" &&
        !entity.manual &&
        entity.explicitLabels.length === 0
      ) {
        continue;
      }
      const aiSourcesByPath = new Map<string, CompilerSource>();
      for (const mention of mentions) {
        const source = byPath.get(mention.rawPath);
        if (source && !explicitPaths.has(source.path)) aiSourcesByPath.set(source.path, source);
      }
      const aiOnlySources = [...aiSourcesByPath.values()].sort(compareSourcesByDateAsc);
      const allSources = [...explicitSources, ...aiOnlySources].sort(compareSourcesByDateAsc);
      const dated = allSources.filter((source) => source.date);
      const months = [...new Set(allSources.map((source) => source.date?.slice(0, 7)).filter((value): value is string => Boolean(value)))].sort();
      const aliasCandidates = uniqueStrings([
        ...visibleRegistryAliases(entity, enabled, ignored),
        ...explicitLabels,
      ]).filter((label) => normalizeEntityLabel(label) !== normalizeEntityLabel(entity.name));
      let slug = slugifyLabel(entity.name);
      if (usedSlugs.has(slug)) slug = `${slug}-${sha256Hex(entity.id).slice(0, 6)}`;
      usedSlugs.add(slug);
      byType[type].push({
        id: entity.id,
        type,
        slug,
        label: entity.name,
        aliases: aliasCandidates.sort((a, b) => a.localeCompare(b, "de")),
        sources: allSources,
        count: allSources.length,
        months,
        firstDate: dated[0]?.date ?? null,
        lastDate: dated[dated.length - 1]?.date ?? null,
        explicitSources,
        aiOnlySources,
        mentions,
        explicitLabels,
        origin: entity.origin,
        ai: mentions.length > 0 || entity.origin === "ai",
        explicit: explicitSources.length > 0 || explicitLabels.length > 0,
        manual: entity.manual || entity.origin === "manual",
        materialized: true,
      });
    }
  }

  for (const type of ENTITY_TYPES) {
    byType[type].sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label, "de") || a.slug.localeCompare(b.slug)
    );
  }
  merges.sort(
    (a, b) =>
      a.entity.localeCompare(b.entity) ||
      a.labels.join("|").localeCompare(b.labels.join("|"), "de") ||
      a.slug.localeCompare(b.slug)
  );
  return { byType, merges };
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

function entityLink(entity: EntityRecord, base: string, folder: EntityType): string {
  return linkTo(entity.label, `${base}${ENTITY_TYPE_FOLDERS[folder]}/${entity.slug}.md`);
}

function sourceListBlock(sources: CompilerSource[]): string[] {
  const lines: string[] = [];
  for (const source of sources) {
    lines.push(...sourceBullet(source), "");
  }
  if (lines.length > 0) lines.pop();
  return lines;
}

const PROVIDER_SHORT: Record<string, string> = {
  gwdg: "GWDG",
  gemini: "Gemini",
  deepseek: "DeepSeek",
};

function mentionLine(mention: StoredMention): string {
  const provider = PROVIDER_SHORT[mention.provider] ?? mention.provider;
  return `  - **KI-erkannt** · ${provider} · ${inlineTitle(mention.model)} · ${mention.confidence} % · Erwähnung „${inlineTitle(mention.surface)}“`;
}

/** Quellenliste einer Entität mit sichtbarer KI-Kennzeichnung je Erwähnung. */
function entitySourceListBlock(entity: EntityRecord): string[] {
  const lines: string[] = [];
  for (const source of entity.sources) {
    lines.push(...sourceBullet(source));
    const mentions = entity.mentions
      .filter((mention) => mention.rawPath === source.path)
      .sort((a, b) => b.confidence - a.confidence || a.surface.localeCompare(b.surface, "de"));
    for (const mention of mentions) lines.push(mentionLine(mention));
    lines.push("");
  }
  if (lines.length > 0) lines.pop();
  return lines;
}

interface EntityTypeMeta {
  singular: string;
  plural: string;
  folder: string;
  patternPrefix: string;
  markers: string;
  emptyHint: string;
  indexDescription: string;
}

const ENTITY_TYPE_META: Record<EntityType, EntityTypeMeta> = {
  theme: {
    singular: "Thema",
    plural: "Themen",
    folder: "themes",
    patternPrefix: "thema",
    markers: "Frontmatter-`tags` und Inline-Hashtags `#thema`",
    emptyHint:
      "Noch keine Themen erkannt. Schreibe in Notizen/Tagebuch z. B. `#thema` oder ergänze `tags: [thema]` im Frontmatter einer Raw-Datei; optional schlägt die KI-Entitätserkennung (opt-in) fehlende Themen vor. Anschließend neu kompilieren.",
    indexDescription:
      "Alle Themen, die in deinen Vault-Quellen über Frontmatter-`tags` oder Inline-Hashtags vorkommen, mit Anzahl und Quellen. KI-erkannte Einträge sind als solche gekennzeichnet.",
  },
  person: {
    singular: "Person",
    plural: "Personen",
    folder: "people",
    patternPrefix: "person",
    markers: "Frontmatter-`people` und `[[Name]]`-Verweise",
    emptyHint:
      "Noch keine Personen erkannt. Nutze z. B. `[[Name]]` in einer Notiz oder `people: [Name]` im Frontmatter; optional erkennt die KI-Entitätserkennung (opt-in) Personen auch ohne Marker. Anschließend neu kompilieren.",
    indexDescription:
      "Alle Personen, die in deinen Vault-Quellen über Frontmatter-`people` oder `[[Name]]`-Verweise vorkommen, mit Anzahl und Quellen. KI-erkannte Einträge sind als solche gekennzeichnet.",
  },
  place: {
    singular: "Ort",
    plural: "Orte",
    folder: "places",
    patternPrefix: "ort",
    markers: "Frontmatter-`places`",
    emptyHint:
      "Noch keine Orte erkannt. Lege Orte manuell im Wiki-Untermenü „Entitäten“ an oder aktiviere die KI-Entitätserkennung (opt-in); optional akzeptiert der Compiler auch Frontmatter-`places`.",
    indexDescription:
      "Alle Orte aus expliziten Frontmatter-`places`, manuell angelegten Entitäten und KI-erkannten Erwähnungen, mit Anzahl und Quellen. KI-erkannte Einträge sind als solche gekennzeichnet.",
  },
  organization: {
    singular: "Organisation",
    plural: "Organisationen",
    folder: "organizations",
    patternPrefix: "organisation",
    markers: "Frontmatter-`organizations`",
    emptyHint:
      "Noch keine Organisationen erkannt. Lege Organisationen manuell im Wiki-Untermenü „Entitäten“ an oder aktiviere die KI-Entitätserkennung (opt-in); optional akzeptiert der Compiler auch Frontmatter-`organizations`.",
    indexDescription:
      "Alle Organisationen aus explizitem Frontmatter-`organizations`, manuell angelegten Entitäten und KI-erkannten Erwähnungen, mit Anzahl und Quellen. KI-erkannte Einträge sind als solche gekennzeichnet.",
  },
};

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
  places: EntityRecord[];
  organizations: EntityRecord[];
  patterns: PatternRecord[];
  eventKeys: string[];
  years: string[];
}

function isRecurring(entity: EntityRecord): boolean {
  return entity.count >= 3 && (entity.months.length >= 2 || entity.count >= 5);
}

function entityIntro(entity: EntityRecord, type: EntityType): string {
  const meta = ENTITY_TYPE_META[type];
  if (entity.ai) {
    if (entity.explicit) {
      return `Explizite Marker für diese ${meta.singular} (${meta.markers}) wurden deterministisch extrahiert und bleiben autoritativ. Zusätzlich enthält die Entität **KI-erkannte** Erwähnungen (Selbsteinschätzung des Modells, nicht kalibriert); die KI ergänzt nur und überschreibt keine Marker.`;
    }
    if (entity.origin === "manual") {
      return `Diese ${meta.singular} wurde manuell im Wiki-Untermenü „Entitäten“ angelegt und enthält zusätzlich **KI-erkannte** Erwähnungen (Selbsteinschätzung des Modells, nicht kalibriert).`;
    }
    return `Diese ${meta.singular} wurde von der **KI** erkannt (opt-in). Prozentwerte sind Selbsteinschätzung des Modells, nicht kalibriert; Herkunft und Sicherheit stehen bei jeder Erwähnung. Explizite Marker bleiben autoritativ.`;
  }
  if (entity.origin === "manual" || entity.manual) {
    return `Diese ${meta.singular} wurde manuell im Wiki-Untermenü „Entitäten“ angelegt. Keine KI, keine Bewertung.`;
  }
  if (type === "theme") {
    return "Dieses Thema wurde deterministisch aus deinen Vault-Quellen extrahiert (Frontmatter `tags` und Inline-Hashtags `#thema`). Keine KI, keine Bewertung.";
  }
  if (type === "person") {
    return "Diese Person wurde deterministisch aus deinen Vault-Quellen extrahiert (Frontmatter `people` und `[[Name]]`-Verweise). Keine KI, keine Bewertung.";
  }
  return `Diese ${meta.singular} wurde deterministisch aus expliziten Markern (${meta.markers}) deiner Vault-Quellen extrahiert. Keine KI, keine Bewertung.`;
}

function entityPage(entity: EntityRecord, type: EntityType, fingerprint: string): string {
  const meta = ENTITY_TYPE_META[type];
  const title = `${meta.singular}: ${entity.label}`;
  const lines = [
    `# ${title}`,
    "",
    entityIntro(entity, type),
    "",
    `- **Quellen:** ${entity.count}`,
    ...(entity.ai
      ? [`- **Aufschlüsselung:** ${entity.explicitSources.length} explizit, ${entity.aiOnlySources.length} KI`]
      : []),
    `- **Zeitraum:** ${entity.firstDate ?? "ohne Datum"}${entity.lastDate && entity.lastDate !== entity.firstDate ? ` bis ${entity.lastDate}` : ""}`,
    ...(entity.months.length > 0 ? [`- **Monate:** ${entity.months.join(", ")}`] : []),
    ...(entity.aliases.length > 0 ? [`- **Weitere Schreibweisen:** ${entity.aliases.join(", ")}`] : []),
    ...(entity.ai ? ["- **Erkennung:** teils oder vollständig **KI-erkannt** (opt-in); Prozente sind Modell-Selbsteinschätzung, nicht kalibriert."] : []),
    "",
    "## Quellen",
    "",
  ];
  if (entity.sources.length > 0) {
    lines.push(...entitySourceListBlock(entity));
  } else {
    lines.push("Noch keine aktuellen Quellen. Die Entität bleibt gespeichert, bis du sie ausdrücklich entfernst oder ignorierst.");
  }
  lines.push(
    "",
    `[← Wiki-Übersicht](../index.md) · [Alle ${meta.plural}](index.md)`
  );
  return serializeVaultMarkdown(
    {
      kind: "wiki_page",
      title,
      topic: type,
      entity_type: type,
      slug: entity.slug,
      aliases: entity.aliases.length > 0 ? entity.aliases : undefined,
      source_count: entity.count,
      first_seen: entity.firstDate ?? undefined,
      last_seen: entity.lastDate ?? undefined,
      origin: entity.origin,
      ...(entity.ai
        ? {
            ai_recognized: true,
            explicit_source_count: entity.explicitSources.length,
            ai_source_count: entity.aiOnlySources.length,
            ai_mention_count: entity.mentions.length,
          }
        : {}),
      generated_by: GENERATED_BY,
      source_fingerprint: fingerprint,
      sources: sourcesFrontmatter(entity.sources),
    },
    lines.join("\n")
  );
}

function entityIndexPage(type: EntityType, records: EntityRecord[], fingerprint: string): string {
  const meta = ENTITY_TYPE_META[type];
  const title = meta.plural;
  const lines = [`# ${title}`, "", meta.indexDescription, ""];
  if (records.length === 0) {
    lines.push(meta.emptyHint, "");
  } else {
    lines.push(`Insgesamt ${records.length} ${meta.plural}.`, "");
    for (const record of records) {
      const months = record.months.length > 0 ? ` · ${record.months.length} Monat${record.months.length === 1 ? "" : "e"}` : "";
      const breakdown = record.ai
        ? ` (${record.explicitSources.length} explizit, ${record.aiOnlySources.length} KI)`
        : "";
      lines.push(
        `- ${linkTo(record.label, `${record.slug}.md`)} – ${record.count} Quelle${record.count === 1 ? "" : "n"}${breakdown}${months}`
      );
    }
    lines.push("");
  }
  lines.push("[← Wiki-Übersicht](../index.md)", "");
  return serializeVaultMarkdown(
    {
      kind: "wiki_page",
      title,
      topic: `${type}_index`,
      generated_by: GENERATED_BY,
      source_fingerprint: fingerprint,
    },
    lines.join("\n")
  );
}

function patternPage(pattern: PatternRecord, fingerprint: string): string {
  const entity = pattern.entity;
  const meta = ENTITY_TYPE_META[pattern.type];
  const typeLabel = meta.singular;
  const title = `Muster: ${typeLabel} „${entity.label}“`;
  const lines = [
    `# ${title}`,
    "",
    `Dieses Muster wurde regelbasiert erkannt: ${typeLabel === "Thema" ? "Das Thema" : typeLabel === "Person" ? "Die Person" : `Die ${typeLabel}`} kommt in **${entity.count} Quellen** über **${entity.months.length} Monat${entity.months.length === 1 ? "" : "e"}** vor.`,
    "",
    "Schwelle: mindestens 3 Quellen und mindestens 2 verschiedene Monate – oder mindestens 5 Quellen. Die Regel selbst ist deterministisch und keine KI-Interpretation; bei aktivierter KI-Entitätserkennung zählen gespeicherte KI-Erwähnungen mit (Prozente: Selbsteinschätzung des Modells, nicht kalibriert). Das ist keine Wertung.",
    ...(entity.ai
      ? ["", `Enthalten: ${entity.explicitSources.length} explizit markierte und ${entity.aiOnlySources.length} ausschließlich KI-erkannte Quellen.`]
      : []),
    "",
    "## Quellen",
    "",
    ...entitySourceListBlock(entity),
    "",
    `[← Muster-Übersicht](index.md) · [${typeLabel}: ${linkTo(entity.label, `../${meta.folder}/${entity.slug}.md`)}]`,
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
      ...(entity.ai
        ? {
            ai_recognized: true,
            explicit_source_count: entity.explicitSources.length,
            ai_source_count: entity.aiOnlySources.length,
          }
        : {}),
      generated_by: GENERATED_BY,
      source_fingerprint: fingerprint,
      sources: sourcesFrontmatter(entity.sources),
    },
    lines.join("\n")
  );
}

function patternsIndexPage(patterns: PatternRecord[], fingerprint: string): string {
  const lines = [
    "# Muster",
    "",
    "Regelbasierte Wiederkehr-Muster aus deinen Vault-Quellen. Die Schwellen-Regel ist deterministisch; bei aktivierter KI-Entitätserkennung zählen gespeicherte KI-Erwähnungen mit. Eine Beobachtung wird als Muster geführt, wenn sie in **mindestens 3 Quellen und mindestens 2 verschiedenen Monaten** vorkommt – oder in **mindestens 5 Quellen**. Prozente sind Selbsteinschätzung des Modells, nicht kalibriert.",
    "",
  ];
  if (patterns.length === 0) {
    lines.push("Noch keine wiederkehrenden Muster erkannt. Mit mehr datierten Quellen erscheinen hier wiederkehrende Themen, Personen, Orte und Organisationen.", "");
  }
  const headings: Record<EntityType, string> = {
    theme: "Wiederkehrende Themen",
    person: "Wiederkehrende Personen",
    place: "Wiederkehrende Orte",
    organization: "Wiederkehrende Organisationen",
  };
  for (const type of ENTITY_TYPES) {
    const list = patterns.filter((pattern) => pattern.type === type);
    if (list.length === 0) continue;
    const meta = ENTITY_TYPE_META[type];
    lines.push(`## ${headings[type]}`, "");
    for (const pattern of list) {
      lines.push(
        `- [${pattern.entity.label}](${meta.patternPrefix}-${pattern.entity.slug}.md) – ${pattern.entity.count} Quellen in ${pattern.entity.months.length} Monat${pattern.entity.months.length === 1 ? "" : "en"}${pattern.entity.ai ? " (inkl. KI-erkannt)" : ""}`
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
  byType: Record<EntityType, EntityRecord[]>,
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
    const yearEntities = Object.fromEntries(
      ENTITY_TYPES.map((type) => [
        type,
        byType[type].filter((entity) => entity.sources.some((source) => source.date?.startsWith(`${year}-`))).slice(0, 8),
      ])
    ) as Record<EntityType, EntityRecord[]>;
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
    const headings: Record<EntityType, string> = {
      theme: "Häufige Themen",
      person: "Häufige Personen",
      place: "Häufige Orte",
      organization: "Häufige Organisationen",
    };
    for (const type of ENTITY_TYPES) {
      const entities = yearEntities[type];
      if (entities.length === 0) continue;
      lines.push(`## ${headings[type]}`, "");
      for (const entity of entities) {
        lines.push(
          `- ${entityLink(entity, "../", type)} – ${entity.count} Quellen insgesamt${entity.ai ? " (inkl. KI-erkannt)" : ""}`
        );
      }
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
    "Jahresübersichten mit Monaten, häufigen Themen, Personen, Orten und Organisationen sowie allen Quellen des Jahres.",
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
  byType: Record<EntityType, EntityRecord[]>,
  patterns: PatternRecord[],
  aiEnabled: boolean,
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
  const themeList = byType.theme;
  const personList = byType.person;
  const placeList = byType.place;
  const organizationList = byType.organization;
  const lines = [
    "# Zweck",
    "",
    "Diese Wissensbibliothek wird **deterministisch** aus deinen eigenen Vault-Quellen kompiliert – ohne KI-Aufrufe und ohne externe Aufrufe zur Kompilierzeit. Sie fasst Notizen, Tagebucheinträge, Meditationsnotizen, Transkripte und Dokumente zu Themen, Personen, Orten, Organisationen, Ereignissen, Zeitachsen und wiederkehrenden Mustern zusammen. Rohdaten unter `raw/` werden dabei nie verändert.",
    ...(aiEnabled
      ? [
          "",
          "Die optionale **KI-Entitätserkennung** ist aktiviert. Sie liefert gespeicherte, als KI-erkannt gekennzeichnete Erwähnungen aus der Vault-Registry; der Compiler selbst ruft keine KI auf. Prozente sind Selbsteinschätzung des Modells und nicht kalibriert. Explizite Marker bleiben autoritativ.",
        ]
      : []),
    "",
    "## Was deine Quellen zeigen",
    "",
    `- **Zeitraum:** ${range}`,
    `- **Quellen:** ${sources.length}${kindLine ? ` (${kindLine})` : ""}`,
    `- **Themen:** ${themeList.length}${themeList.length > 0 ? ` – u. a. ${themeList.slice(0, 6).map((theme) => theme.label).join(", ")}` : ""}`,
    `- **Personen:** ${personList.length}${personList.length > 0 ? ` – u. a. ${personList.slice(0, 6).map((person) => person.label).join(", ")}` : ""}`,
    `- **Orte:** ${placeList.length}${placeList.length > 0 ? ` – u. a. ${placeList.slice(0, 6).map((place) => place.label).join(", ")}` : ""}`,
    `- **Organisationen:** ${organizationList.length}${organizationList.length > 0 ? ` – u. a. ${organizationList.slice(0, 6).map((org) => org.label).join(", ")}` : ""}`,
    `- **Wiederkehrende Muster:** ${patterns.length}`,
    "",
    "## Arbeitsweise",
    "",
    "- Themen entstehen aus Frontmatter-`tags` und Inline-Hashtags (`#thema`), Personen aus Frontmatter-`people` und `[[Name]]`-Verweisen; Orte/Organisationen optional aus Frontmatter-`places`/`organizations`.",
    ...(aiEnabled
      ? [
          "- Zusätzlich ergänzt die KI-Entitätserkennung Personen, Themen, Orte und Organisationen aus dem Freitext. KI-erkannte Erwähnungen sind mit „KI-erkannt“, Prozentwert, Quelllink und Anbieter/Modell gekennzeichnet; offene KI-Fragen stehen im Wiki-Untermenü „Entitäten“, nicht in den Prüfkarten.",
          "- KI-Ergebnisse sind gespeicherte Registry-Daten; der Compiler bleibt deterministisch und führt keine Modellaufrufe aus. Ein Modellwechsel löst keine automatische Neu-Analyse aus.",
        ]
      : [
          "- Die KI-Entitätserkennung ist ausgeschaltet; nur explizite Marker und manuell angelegte Entitäten werden dargestellt.",
        ]),
    "- Ereignisse werden nach Monat gruppiert, Zeitachsen nach Jahr. Wiederkehrende Themen, Personen, Orte und Organisationen werden als Muster geführt (Schwelle: mindestens 3 Quellen und 2 Monate oder mindestens 5 Quellen).",
    "- Konflikte und unsichere Schreibweisen-Merges aus expliziten Markern stehen in [den offenen Prüfkarten](../reviews/pending-cards.md) statt still überschrieben zu werden.",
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
  byType: Record<EntityType, EntityRecord[]>,
  patterns: PatternRecord[],
  eventKeys: string[],
  years: string[],
  aiEnabled: boolean,
  fingerprint: string
): string {
  const themes = byType.theme;
  const people = byType.person;
  const places = byType.place;
  const organizations = byType.organization;
  const dated = sources.map((source) => source.date).filter((date): date is string => Boolean(date)).sort();
  const range = dated.length > 0 ? `${dated[0]} bis ${dated[dated.length - 1]}` : "noch kein datierter Zeitraum";
  const lines = [
    "# Wissensbibliothek",
    "",
    `Deterministisch aus deinen Vault-Quellen kompiliert (keine KI-Aufrufe beim Kompilieren${aiEnabled ? "; optionale KI-Entitätserkennung aktiv, gespeicherte KI-Daten sind gekennzeichnet" : "; KI-Entitätserkennung aus"}; Stand \`${fingerprint.slice(0, 16)}\`). **${sources.length} Quellen**, Zeitraum ${range}.`,
    "",
    "## Einstieg",
    "",
    "- [Zweck](purpose.md)",
    "- [Ereignisse](events/index.md)",
    "- [Zeitachsen](timeline/index.md)",
    `- [Themen](themes/index.md) – ${themes.length}`,
    `- [Personen](people/index.md) – ${people.length}`,
    `- [Orte](places/index.md) – ${places.length}`,
    `- [Organisationen](organizations/index.md) – ${organizations.length}`,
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
  if (places.length > 0) {
    lines.push(`## Orte (${places.length})`, "");
    for (const place of places.slice(0, 30)) {
      lines.push(`- ${linkTo(place.label, `places/${place.slug}.md`)} – ${place.count} Quelle${place.count === 1 ? "" : "n"}${place.ai ? " (inkl. KI-erkannt)" : ""}`);
    }
    if (places.length > 30) lines.push(`- … und ${places.length - 30} weitere in der [Orteübersicht](places/index.md)`);
    lines.push("");
  }
  if (organizations.length > 0) {
    lines.push(`## Organisationen (${organizations.length})`, "");
    for (const org of organizations.slice(0, 30)) {
      lines.push(`- ${linkTo(org.label, `organizations/${org.slug}.md`)} – ${org.count} Quelle${org.count === 1 ? "" : "n"}${org.ai ? " (inkl. KI-erkannt)" : ""}`);
    }
    if (organizations.length > 30) lines.push(`- … und ${organizations.length - 30} weitere in der [Organisationenübersicht](organizations/index.md)`);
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
    aiEnabled
      ? "- KI-erkannte Entitäten/Erwähnungen sind mit „KI-erkannt“, Prozentwert und Herkunft gekennzeichnet; offene KI-Fragen stehen im Wiki-Untermenü „Entitäten“."
      : "- Die KI-Entitätserkennung ist ausgeschaltet; KI-entstandene Entitäten werden ausgeblendet, bleiben aber im Vault gespeichert.",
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
      place_count: places.length,
      organization_count: organizations.length,
      pattern_count: patterns.length,
      event_group_count: eventKeys.length,
      timeline_count: years.length,
    },
    lines.join("\n")
  );
}

function buildWikiModel(
  sources: CompilerSource[],
  fingerprint: string,
  registry: EntityRegistry,
  aiEnabled: boolean,
  aiEligiblePaths: Set<string> | null
): WikiModel {
  const pages = new Map<string, string>();
  const { byType, merges } = collectEffectiveEntities(sources, registry, aiEnabled, aiEligiblePaths);
  const themes = byType.theme;
  const people = byType.person;
  const places = byType.place;
  const organizations = byType.organization;

  for (const type of ENTITY_TYPES) {
    const meta = ENTITY_TYPE_META[type];
    for (const entity of byType[type]) {
      pages.set(`wiki/${meta.folder}/${entity.slug}.md`, entityPage(entity, type, fingerprint));
    }
    pages.set(`wiki/${meta.folder}/index.md`, entityIndexPage(type, byType[type], fingerprint));
  }

  const patterns: PatternRecord[] = [];
  for (const type of ENTITY_TYPES) {
    const meta = ENTITY_TYPE_META[type];
    for (const entity of byType[type].filter(isRecurring)) {
      const pattern: PatternRecord = {
        type,
        entity,
        path: `wiki/patterns/${meta.patternPrefix}-${entity.slug}.md`,
      };
      patterns.push(pattern);
      pages.set(pattern.path, patternPage(pattern, fingerprint));
    }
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
  const timeline = buildTimelinePages(sources, byType, fingerprint);
  for (const [path, content] of timeline.pages) pages.set(path, content);

  pages.set("wiki/purpose.md", buildPurposePage(sources, byType, patterns, aiEnabled, fingerprint));
  pages.set(
    "wiki/index.md",
    buildIndexPage(
      sources,
      byType,
      patterns,
      events.keys,
      timeline.years,
      aiEnabled,
      fingerprint
    )
  );

  return {
    pages,
    counts: {
      sources: sources.length,
      themes: themes.length,
      people: people.length,
      places: places.length,
      organizations: organizations.length,
      patterns: patterns.length,
      events: events.keys.length,
      timeline: timeline.years.length,
      pages: pages.size,
    },
    merges,
    themes,
    people,
    places,
    organizations,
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
    "Diese Liste enthält Seitenkonflikte und unsichere Schreibweisen-Merges aus expliziten Markern. Offene KI-Fragen (z. B. „Ist Conny dieselbe Person wie Cornelia?“) stehen im Wiki-Untermenü **Entitäten**, nicht in den Prüfkarten.",
    "",
    `Quellenstand \`${fingerprint.slice(0, 16)}\` · Konflikte: ${sortedConflicts.length} · Unsichere Merges: ${sortedMerges.length}`,
    "",
  ];
  if (sortedConflicts.length === 0 && sortedMerges.length === 0) {
    lines.push(
      "## Keine offenen Prüfkarten",
      "",
      "Alle generierten Seiten passen zum letzten Compiler-Stand; es wurden keine unsicheren Merges aus expliziten Markern erkannt. Offene KI-Fragen stehen im Wiki-Untermenü **Entitäten**.",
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
          `### ${index + 1}. ${ENTITY_TYPE_META[merge.entity].singular}: ${merge.labels.map((label) => `„${label}“`).join(" und ")} → \`${merge.slug}\``,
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
  const registry = readEntityRegistry(userId);
  const entitySettings = getEntityAiSettings(userId);
  const entityAiEnabled = isEntityAiEffectivelyEnabled(userId);
  const aiEligiblePaths = getAiEligibleSourcePaths(userId, entitySettings.includeLocalOnly);
  const entityFingerprint = effectiveEntityFingerprint(registry, entityAiEnabled, aiEligiblePaths);
  const previous = readState(userId);
  const model = buildWikiModel(sources, fingerprint, registry, entityAiEnabled, aiEligiblePaths);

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
    entityFingerprint,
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
      `- Quellenstand \`${fingerprint.slice(0, 16)}\`: ${sources.length} Quellen, ${counts.themes} Themen, ${counts.people} Personen, ${counts.places} Orte, ${counts.organizations} Organisationen, ${counts.patterns} Muster, ${counts.pages} Seiten.`,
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
  const registry = readEntityRegistry(userId);
  const entitySettings = getEntityAiSettings(userId);
  const entityAiEnabled = isEntityAiEffectivelyEnabled(userId);
  const aiEligiblePaths = getAiEligibleSourcePaths(userId, entitySettings.includeLocalOnly);
  const currentEntityFingerprint = effectiveEntityFingerprint(registry, entityAiEnabled, aiEligiblePaths);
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
    stale: state.sourceFingerprint !== currentFingerprint || state.entityFingerprint !== currentEntityFingerprint,
    sourceCount: sources.length,
    compiledSourceCount: state.sourceCount,
    compiledAt: state.compiledAt,
    sourceFingerprint: state.sourceFingerprint,
    counts: state.counts,
    pendingCards: state.pendingCards,
  };
}

/**
 * Liefert die effektive Entitätsliste (Registry + explizite Marker) für das
 * Entitäten-Untermenü. Ignorierte Entitäten sind nicht enthalten; die
 * Ignorierliste wird separat aus der Registry gelesen.
 */
export function listEffectiveEntityViews(userId: string): EffectiveEntityView[] {
  const sources = loadCompilerSources(userId);
  const registry = readEntityRegistry(userId);
  const settings = getEntityAiSettings(userId);
  const enabled = isEntityAiEffectivelyEnabled(userId);
  const aiEligiblePaths = getAiEligibleSourcePaths(userId, settings.includeLocalOnly);
  const { byType } = collectEffectiveEntities(sources, registry, enabled, aiEligiblePaths);
  const result: EffectiveEntityView[] = [];
  for (const type of ENTITY_TYPES) {
    for (const entity of byType[type]) {
      const explicitPaths = new Set(entity.explicitSources.map((source) => source.path));
      const mentions = entity.mentions
        .map((mention) => ({
          id: mention.id,
          rawPath: mention.rawPath,
          surface: mention.surface,
          confidence: mention.confidence,
          provider: mention.provider,
          model: mention.model,
          analyzedAt: mention.analyzedAt,
          sourceKind: mention.sourceKind ?? null,
        }))
        .sort((a, b) => b.confidence - a.confidence || a.rawPath.localeCompare(b.rawPath) || a.surface.localeCompare(b.surface, "de"));
      const sourceViews = entity.sources.map((source) => ({
        path: source.path,
        title: source.title,
        kind: source.kind,
        date: source.date,
        explicit: explicitPaths.has(source.path),
        mentions: mentions.filter((mention) => mention.rawPath === source.path),
      }));
      result.push({
        id: entity.id,
        slug: entity.slug,
        type: entity.type,
        name: entity.label,
        aliases: entity.aliases,
        origin: entity.origin,
        ai: entity.ai,
        explicit: entity.explicit,
        manual: entity.manual,
        explicitLabels: entity.explicitLabels,
        count: entity.count,
        explicitCount: entity.explicitSources.length,
        aiCount: entity.aiOnlySources.length,
        confidence: mentions.length > 0 ? Math.max(...mentions.map((mention) => mention.confidence)) : null,
        months: entity.months,
        firstDate: entity.firstDate,
        lastDate: entity.lastDate,
        sources: sourceViews,
        mentions,
        materialized: entity.materialized,
      });
    }
  }
  result.sort(
    (a, b) =>
      (b.confidence ?? -1) - (a.confidence ?? -1) ||
      b.count - a.count ||
      a.name.localeCompare(b.name, "de") ||
      a.id.localeCompare(b.id)
  );
  return result;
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
