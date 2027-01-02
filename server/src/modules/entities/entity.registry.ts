import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveUserVaultPath, userVaultDir } from "../vault/vault.paths.js";
import { ensureVaultDirs } from "../vault/vault.store.js";
import {
  emptyAnalysisState,
  emptyRegistry,
  isEntityType,
  type EntityRegistry,
  type EntityType,
  type IgnoredEntry,
  type QuestionOccurrence,
  type Separation,
  type StoredAlias,
  type StoredEntity,
  type StoredQuestion,
} from "./entity.types.js";

/**
 * Persistenz der Entitäts-Registry im Vault.
 *
 * Schreibzugriffe sind pro Nutzer serialisiert und atomar (Temp-Datei +
 * Rename). Die Datei liegt unter `wiki/`, wird aber von Index/Compiler nur
 * gezielt gelesen; `listWikiPages` findet nur Markdown-Dateien.
 */

export const ENTITY_REGISTRY_PATH = "wiki/.entity-registry.json";

const registryLocks = new Map<string, Promise<unknown>>();

export async function withEntityRegistryLock<T>(userId: string, task: () => Promise<T> | T): Promise<T> {
  const previous = registryLocks.get(userId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  registryLocks.set(userId, tail);
  try {
    return await run;
  } finally {
    if (registryLocks.get(userId) === tail) {
      void tail.then(() => {
        if (registryLocks.get(userId) === tail) registryLocks.delete(userId);
      });
    }
  }
}

function normalizeAliases(raw: unknown): StoredAlias[] {
  if (!Array.isArray(raw)) return [];
  const result: StoredAlias[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const value = item as Partial<StoredAlias>;
    if (typeof value.label !== "string" || !value.label.trim()) continue;
    const origin =
      value.origin === "explicit" ||
      value.origin === "ai" ||
      value.origin === "manual" ||
      value.origin === "merge" ||
      value.origin === "rename"
        ? value.origin
        : "manual";
    result.push({
      label: value.label.trim(),
      origin,
      createdAt: typeof value.createdAt === "string" ? value.createdAt : new Date(0).toISOString(),
    });
  }
  return result;
}

function normalizeStoredEntity(raw: unknown): StoredEntity | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Partial<StoredEntity>;
  if (
    typeof value.id !== "string" ||
    !isEntityType(value.type) ||
    typeof value.name !== "string" ||
    !value.name.trim()
  ) {
    return null;
  }
  const now = new Date(0).toISOString();
  const origin =
    value.origin === "explicit" || value.origin === "manual" || value.origin === "ai" ? value.origin : "ai";
  const explicitLabels = Array.isArray(value.explicitLabels)
    ? value.explicitLabels.filter((label): label is string => typeof label === "string" && label.trim().length > 0)
    : [];
  return {
    id: value.id,
    type: value.type,
    name: value.name.trim(),
    aliases: normalizeAliases(value.aliases),
    explicitLabels,
    origin,
    ai: Boolean(value.ai),
    manual: Boolean(value.manual),
    ignored: Boolean(value.ignored),
    mentions: Array.isArray(value.mentions)
      ? value.mentions
          .filter(
            (mention): mention is StoredEntity["mentions"][number] =>
              Boolean(mention) &&
              typeof mention === "object" &&
              typeof (mention as { rawPath?: unknown }).rawPath === "string" &&
              typeof (mention as { surface?: unknown }).surface === "string" &&
              typeof (mention as { id?: unknown }).id === "string"
          )
          // Tolerante Normalisierung: alte Einträge ohne `quote` bleiben gültig
          // und werden beim Snapshot aus der aktuellen Quelle nachgetragen.
          .map((mention) => ({
            ...mention,
            quote: typeof mention.quote === "string" ? mention.quote : null,
          }))
      : [],
    createdAt: typeof value.createdAt === "string" ? value.createdAt : now,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : now,
  };
}

function normalizeOccurrences(raw: unknown): QuestionOccurrence[] {
  if (!Array.isArray(raw)) return [];
  const result: QuestionOccurrence[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const occurrence = item as Partial<QuestionOccurrence>;
    if (typeof occurrence.rawPath !== "string" || typeof occurrence.surface !== "string") continue;
    result.push({
      ...(occurrence as QuestionOccurrence),
      quote: typeof occurrence.quote === "string" ? occurrence.quote : null,
    });
  }
  return result;
}

function normalizeQuestions(raw: unknown): StoredQuestion[] {
  if (!Array.isArray(raw)) return [];
  const result: StoredQuestion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const value = item as Partial<StoredQuestion>;
    if (
      typeof value.id !== "string" ||
      typeof value.surface !== "string" ||
      !isEntityType(value.type) ||
      (value.kind !== "merge" && value.kind !== "type" && value.kind !== "vague")
    ) {
      continue;
    }
    const status =
      value.status === "answered" || value.status === "ignored" || value.status === "obsolete"
        ? value.status
        : "open";
    result.push({
      ...(value as StoredQuestion),
      kind: value.kind,
      type: value.type,
      status,
      normalized: typeof value.normalized === "string" ? value.normalized : value.surface.toLowerCase(),
      typeConfidence: typeof value.typeConfidence === "number" ? value.typeConfidence : 0,
      typeScores:
        value.typeScores && typeof value.typeScores === "object" ? value.typeScores : {},
      userNote: typeof value.userNote === "string" ? value.userNote : null,
      userNoteUpdatedAt:
        typeof value.userNoteUpdatedAt === "string" ? value.userNoteUpdatedAt : null,
      occurrences: normalizeOccurrences(value.occurrences),
      createdAt: typeof value.createdAt === "string" ? value.createdAt : new Date(0).toISOString(),
      updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date(0).toISOString(),
    });
  }
  return result;
}

function normalizeIgnored(raw: unknown): IgnoredEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is IgnoredEntry =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as IgnoredEntry).id === "string" &&
        typeof (item as IgnoredEntry).label === "string"
    )
    .map((item) => ({
      ...item,
      normalized: typeof item.normalized === "string" ? item.normalized : item.label.toLowerCase(),
      createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date(0).toISOString(),
    }));
}

function normalizeSeparations(raw: unknown): Separation[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is Separation =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as Separation).id === "string" &&
        typeof (item as Separation).surfaceNormalized === "string"
    )
    .map((item) => ({
      ...item,
      createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date(0).toISOString(),
    }));
}

/** Liest die Registry; fehlende/kaputte Dateien ergeben eine leere Registry. */
export function readEntityRegistry(userId: string): EntityRegistry {
  let raw: string | null = null;
  try {
    const file = resolveUserVaultPath(userId, ENTITY_REGISTRY_PATH);
    raw = existsSync(file) ? readFileSync(file, "utf8") : null;
  } catch {
    raw = null;
  }
  if (!raw) return emptyRegistry();
  try {
    const parsed = JSON.parse(raw) as Partial<EntityRegistry>;
    if (parsed.version !== 1) return emptyRegistry();
    const base = emptyRegistry();
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : base.updatedAt,
      analysis:
        parsed.analysis && typeof parsed.analysis === "object"
          ? { ...emptyAnalysisState(), ...parsed.analysis }
          : emptyAnalysisState(),
      sources:
        parsed.sources && typeof parsed.sources === "object" && !Array.isArray(parsed.sources)
          ? parsed.sources
          : {},
      entities: Array.isArray(parsed.entities)
        ? parsed.entities.map(normalizeStoredEntity).filter((entity): entity is StoredEntity => Boolean(entity))
        : [],
      questions: normalizeQuestions(parsed.questions),
      ignored: normalizeIgnored(parsed.ignored),
      separations: normalizeSeparations(parsed.separations),
    };
  } catch {
    return emptyRegistry();
  }
}

/** Schreibt die Registry atomar. `updatedAt` wird gesetzt. */
export function writeEntityRegistry(userId: string, registry: EntityRegistry, now = new Date()): EntityRegistry {
  ensureVaultDirs(userId);
  const next: EntityRegistry = {
    ...registry,
    version: 1,
    updatedAt: now.toISOString(),
  };
  const file = resolveUserVaultPath(userId, ENTITY_REGISTRY_PATH);
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(userVaultDir(userId), "wiki", `.tmp-entity-registry-${process.pid}-${randomUUID()}.json`);
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
  return next;
}

/**
 * Fingerabdruck aller wiki-relevanten Registry-Daten. Analysefortschritt und
 * Zeitstempel zählen nicht mit, damit ein Analyse-Lauf ohne Entitätsänderung
 * keinen veralteten Wiki-Stand erzeugt.
 */
export function entityRegistryFingerprint(registry: EntityRegistry, enabled: boolean): string {
  const entities = [...registry.entities]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((entity) => ({
      id: entity.id,
      type: entity.type,
      name: entity.name,
      aliases: entity.aliases.map((alias) => [alias.label, alias.origin]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      explicitLabels: [...entity.explicitLabels].sort(),
      origin: entity.origin,
      ai: entity.ai,
      manual: entity.manual,
      ignored: entity.ignored,
      mentions: [...entity.mentions]
        .sort((a, b) => `${a.rawPath}|${a.surface}|${a.id}`.localeCompare(`${b.rawPath}|${b.surface}|${b.id}`))
        .map((mention) => [mention.rawPath, mention.surface, mention.confidence, mention.provider, mention.model, mention.sourceKind ?? ""]),
    }));
  const ignored = [...registry.ignored]
    .map((entry) => [entry.normalized, entry.type ?? ""])
    .sort((a, b) => `${a[0]}|${a[1]}`.localeCompare(`${b[0]}|${b[1]}`));
  return createHash("sha256")
    .update(JSON.stringify({ version: 1, enabled, entities, ignored }))
    .digest("hex");
}

/** Fügt einen Alias hinzu, falls er nicht bereits als Name/Alias existiert. */
export function addEntityAlias(entity: StoredEntity, label: string, origin: StoredAlias["origin"], now: string): void {
  const normalized = label.trim().toLowerCase();
  if (!normalized || normalized === entity.name.trim().toLowerCase()) return;
  if (entity.aliases.some((alias) => alias.label.trim().toLowerCase() === normalized)) return;
  entity.aliases.push({ label: label.trim(), origin, createdAt: now });
}

export function entityIgnoredLabels(registry: EntityRegistry): Set<string> {
  const ignored = new Set(registry.ignored.map((entry) => entry.normalized));
  // Eine ignorierte Registry-Entität blendet alle ihre Schreibweisen aus –
  // auch explizite Marker, die sonst als implizite Entität zurückkämen.
  for (const entity of registry.entities) {
    if (!entity.ignored) continue;
    for (const label of [entity.name, ...entity.aliases.map((alias) => alias.label), ...entity.explicitLabels]) {
      const normalized = label.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
      if (normalized) ignored.add(normalized);
    }
  }
  return ignored;
}

export function findStoredEntityByLabel(
  entities: StoredEntity[],
  type: EntityType,
  label: string
): StoredEntity | undefined {
  const normalized = label.trim().toLowerCase();
  return entities.find(
    (entity) =>
      entity.type === type &&
      (entity.name.trim().toLowerCase() === normalized ||
        entity.aliases.some((alias) => alias.label.trim().toLowerCase() === normalized) ||
        entity.explicitLabels.some((explicit) => explicit.trim().toLowerCase() === normalized))
  );
}
