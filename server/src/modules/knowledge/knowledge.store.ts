import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { userKnowledgeSettings } from "../../db/schema.js";
import { getDefaultAiProvider, getAiKeyFlags } from "../ai/keyStore.js";
import type { AiProvider } from "../ai/types.js";
import { getEntityAiSettings, saveEntityAiSettings } from "../entities/entity.settings.js";
import { isEntityType, type EntityType } from "../entities/entity.types.js";
import { commitVaultChanges } from "../vault/vault.git.js";
import { resolveUserVaultPath } from "../vault/vault.paths.js";
import { readDerivedFile } from "../vault/vault.store.js";
import {
  DISTILLED_UNIT_TYPES,
  KNOWLEDGE_SOURCE_TYPES,
  type DistilledUnit,
  type DistilledUnitType,
  type KnowledgeAiBlock,
  type KnowledgeAnchor,
  type KnowledgeCitation,
  type KnowledgeDistillate,
  type KnowledgeParticipant,
  type KnowledgeSettingsView,
  type KnowledgeSourceType,
  type KnowledgeUnitEntity,
  type KnowledgeWikiProseSection,
  type StoredKnowledgeCorrection,
  type StoredKnowledgeWikiPage,
} from "./knowledge.types.js";

/**
 * Persistenz der Wissens-KI.
 *
 * Die Wissensartefakte liegen als versteckte JSON-Dateien unter
 * `wiki/.knowledge/` im Nutzer-Vault (Git-versioniert, owner-only, nicht Teil
 * der `.md`-Listings). Schreibzugriffe sind pro Nutzer serialisiert und atomar
 * (Temp-Datei + Rename). Zusätzlich liegen hier die kleinen DB-Helfer für die
 * Wissens-Einstellungen, weil sowohl der Scheduler als auch der Service sie
 * ohne Zyklus benötigen.
 */

export const KNOWLEDGE_DIR = "wiki/.knowledge";
export const DISTILLATES_PATH = `${KNOWLEDGE_DIR}/distillates.json`;
export const WIKI_PAGES_PATH = `${KNOWLEDGE_DIR}/wiki-pages.json`;
export const CORRECTIONS_PATH = `${KNOWLEDGE_DIR}/corrections.json`;

export interface DistillatesFile {
  version: 1;
  updatedAt: string;
  items: Record<string, KnowledgeDistillate>;
}

export interface WikiPagesFile {
  version: 1;
  updatedAt: string;
  pages: Record<string, StoredKnowledgeWikiPage>;
}

export interface CorrectionsFile {
  version: 1;
  updatedAt: string;
  items: StoredKnowledgeCorrection[];
}

const storeLocks = new Map<string, Promise<unknown>>();

/** Serialisiert alle Schreibzugriffe pro Nutzer (auch über mehrere Dateien). */
export function withKnowledgeStoreLock<T>(userId: string, task: () => Promise<T>): Promise<T> {
  const previous = storeLocks.get(userId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  storeLocks.set(userId, tail);
  return run.finally(() => {
    if (storeLocks.get(userId) === tail) {
      void tail.then(() => {
        if (storeLocks.get(userId) === tail) storeLocks.delete(userId);
      });
    }
  });
}

function readJsonFile(userId: string, relPath: string): unknown {
  let raw: string | null = null;
  try {
    raw = readDerivedFile(userId, relPath);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function atomicWriteJson(userId: string, relPath: string, payload: unknown): void {
  const dest = resolveUserVaultPath(userId, relPath);
  const dir = path.dirname(dest);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-knowledge-${process.pid}-${randomUUID()}.json`);
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmp, dest);
}

function sortedRecord<T>(input: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(input).sort()) out[key] = input[key];
  return out;
}

/** Best-effort-Commit der Wissens-JSON-Dateien (Fehler werden nachholbar verschluckt). */
export async function commitKnowledgeVault(userId: string, message: string): Promise<boolean> {
  try {
    const result = await commitVaultChanges(userId, message);
    return result.committed;
  } catch {
    return false;
  }
}

/* ------------------------------- Normalisierung ------------------------------ */

function normalizeAnchor(raw: unknown): KnowledgeAnchor | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const anchor: KnowledgeAnchor = {};
  if (typeof value.recordingId === "string" && value.recordingId.trim()) anchor.recordingId = value.recordingId;
  if (typeof value.startMs === "number" && Number.isFinite(value.startMs)) anchor.startMs = value.startMs;
  if (typeof value.endMs === "number" && Number.isFinite(value.endMs)) anchor.endMs = value.endMs;
  if (Array.isArray(value.segmentIdxs)) {
    anchor.segmentIdxs = value.segmentIdxs
      .filter((item): item is number => typeof item === "number" && Number.isInteger(item))
      .sort((a, b) => a - b);
  }
  if (typeof value.speaker === "string") anchor.speaker = value.speaker;
  else if (value.speaker === null) anchor.speaker = null;
  return Object.keys(anchor).length > 0 ? anchor : null;
}

function normalizeUnitEntities(raw: unknown): KnowledgeUnitEntity[] {
  if (!Array.isArray(raw)) return [];
  const out: KnowledgeUnitEntity[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const value = item as Record<string, unknown>;
    if (typeof value.name !== "string" || !value.name.trim() || !isEntityType(value.type)) continue;
    const key = `${value.type}\u0000${value.name.trim().toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: value.name.trim(), type: value.type });
  }
  return out;
}

function normalizeDistilledUnit(raw: unknown, index: number): DistilledUnit | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const type = typeof value.type === "string" && (DISTILLED_UNIT_TYPES as readonly string[]).includes(value.type)
    ? (value.type as DistilledUnitType)
    : null;
  if (!type || typeof value.text !== "string" || !value.text.trim()) return null;
  const unit: DistilledUnit = {
    id: typeof value.id === "string" && value.id.trim() ? value.id.trim() : `u${index + 1}`,
    type,
    text: value.text.trim(),
    quote: typeof value.quote === "string" ? value.quote.trim() : "",
    anchor: normalizeAnchor(value.anchor),
    entities: normalizeUnitEntities(value.entities),
  };
  if (typeof value.owner === "string") unit.owner = value.owner;
  else if (value.owner === null) unit.owner = null;
  if (typeof value.dueDate === "string") unit.dueDate = value.dueDate;
  else if (value.dueDate === null) unit.dueDate = null;
  if (value.userEdited === true) unit.userEdited = true;
  return unit;
}

function normalizeParticipantList(raw: unknown): KnowledgeParticipant[] {
  if (!Array.isArray(raw)) return [];
  const out: KnowledgeParticipant[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string") {
      const name = item.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name, role: null });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const value = item as Record<string, unknown>;
    if (typeof value.name !== "string" || !value.name.trim()) continue;
    const name = value.name.trim();
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, role: typeof value.role === "string" && value.role.trim() ? value.role.trim() : null });
  }
  return out;
}

function normalizeSourceType(value: unknown): KnowledgeSourceType {
  return typeof value === "string" && (KNOWLEDGE_SOURCE_TYPES as readonly string[]).includes(value)
    ? (value as KnowledgeSourceType)
    : "vault";
}

export function normalizeDistillate(raw: unknown): KnowledgeDistillate | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.sourceKey !== "string" || !value.sourceKey) return null;
  const units: DistilledUnit[] = [];
  if (Array.isArray(value.units)) {
    for (let index = 0; index < value.units.length; index += 1) {
      const unit = normalizeDistilledUnit(value.units[index], index);
      if (unit) units.push(unit);
    }
  }
  return {
    sourceKey: value.sourceKey,
    sourceType: normalizeSourceType(value.sourceType),
    sourceTitle: typeof value.sourceTitle === "string" ? value.sourceTitle : value.sourceKey,
    sourceKind: typeof value.sourceKind === "string" ? value.sourceKind : "note",
    sourceDate: typeof value.sourceDate === "string" ? value.sourceDate : null,
    noteId: typeof value.noteId === "string" ? value.noteId : null,
    isTranscript: Boolean(value.isTranscript),
    inputSha256: typeof value.inputSha256 === "string" ? value.inputSha256 : "",
    transcriptVersion:
      typeof value.transcriptVersion === "number" && Number.isFinite(value.transcriptVersion)
        ? value.transcriptVersion
        : null,
    provider: typeof value.provider === "string" ? value.provider : "unknown",
    model: typeof value.model === "string" ? value.model : "unknown",
    generatedAt: typeof value.generatedAt === "string" ? value.generatedAt : new Date(0).toISOString(),
    summary: typeof value.summary === "string" ? value.summary : "",
    participants: normalizeParticipantList(value.participants),
    occasion: typeof value.occasion === "string" && value.occasion.trim() ? value.occasion.trim() : null,
    topics: Array.isArray(value.topics)
      ? value.topics.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [],
    units,
    localOnly: Boolean(value.localOnly),
  };
}

function normalizeCitation(raw: unknown): KnowledgeCitation | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.sourceKey !== "string" || typeof value.quote !== "string") return null;
  return {
    sourceKey: value.sourceKey,
    sourceTitle: typeof value.sourceTitle === "string" ? value.sourceTitle : value.sourceKey,
    sourceDate: typeof value.sourceDate === "string" ? value.sourceDate : null,
    sourceKind: typeof value.sourceKind === "string" ? value.sourceKind : "note",
    quote: value.quote,
    anchor: normalizeAnchor(value.anchor),
    noteId: typeof value.noteId === "string" ? value.noteId : null,
  };
}

function normalizeBlocks(raw: unknown): KnowledgeAiBlock[] {
  if (!Array.isArray(raw)) return [];
  const out: KnowledgeAiBlock[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const value = item as Record<string, unknown>;
    if (typeof value.id !== "string" || typeof value.text !== "string" || !value.text.trim()) continue;
    const block: KnowledgeAiBlock = {
      id: value.id,
      label: typeof value.label === "string" ? value.label : null,
      text: value.text,
      citations: Array.isArray(value.citations)
        ? value.citations.map(normalizeCitation).filter((citation): citation is KnowledgeCitation => Boolean(citation))
        : [],
    };
    if (value.origin === "ai" || value.origin === "user_correction") block.origin = value.origin;
    if (typeof value.correctionId === "string") block.correctionId = value.correctionId;
    if (typeof value.feedback === "string") block.feedback = value.feedback;
    out.push(block);
  }
  return out;
}

function normalizeProse(raw: unknown): KnowledgeWikiProseSection[] {
  if (!Array.isArray(raw)) return [];
  const out: KnowledgeWikiProseSection[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const value = item as Record<string, unknown>;
    if (typeof value.heading !== "string") continue;
    out.push({ heading: value.heading, blocks: normalizeBlocks(value.blocks) });
  }
  return out;
}

function normalizeWikiPage(raw: unknown): StoredKnowledgeWikiPage | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.pagePath !== "string" || !value.pagePath) return null;
  const entityRaw = value.entity && typeof value.entity === "object" ? (value.entity as Record<string, unknown>) : null;
  if (
    !entityRaw ||
    typeof entityRaw.id !== "string" ||
    typeof entityRaw.name !== "string" ||
    !isEntityType(entityRaw.type) ||
    typeof entityRaw.slug !== "string"
  ) {
    return null;
  }
  const coverageRaw =
    value.coverage && typeof value.coverage === "object" ? (value.coverage as Record<string, unknown>) : {};
  const numberOrZero = (input: unknown): number =>
    typeof input === "number" && Number.isFinite(input) ? input : 0;
  return {
    pagePath: value.pagePath,
    entity: {
      id: entityRaw.id,
      name: entityRaw.name,
      type: entityRaw.type as EntityType,
      slug: entityRaw.slug,
    },
    generatedAt: typeof value.generatedAt === "string" ? value.generatedAt : new Date(0).toISOString(),
    provider: typeof value.provider === "string" ? value.provider : "unknown",
    model: typeof value.model === "string" ? value.model : "unknown",
    inputFingerprint: typeof value.inputFingerprint === "string" ? value.inputFingerprint : "",
    coverage: {
      sources: numberOrZero(coverageRaw.sources),
      units: numberOrZero(coverageRaw.units),
      sourcesUsed: numberOrZero(coverageRaw.sourcesUsed),
      localOnlyExcluded: numberOrZero(coverageRaw.localOnlyExcluded),
    },
    summary: normalizeBlocks(value.summary),
    prose: normalizeProse(value.prose),
    steckbrief: normalizeBlocks(value.steckbrief),
    conflicts: normalizeBlocks(value.conflicts),
  };
}

function normalizeCorrection(raw: unknown): StoredKnowledgeCorrection | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== "string" || typeof value.pagePath !== "string") return null;
  if (value.mode !== "replace" && value.mode !== "add") return null;
  if (value.status !== "proposed" && value.status !== "accepted" && value.status !== "rejected") return null;
  return {
    id: value.id,
    pagePath: value.pagePath,
    mode: value.mode,
    blockId: typeof value.blockId === "string" ? value.blockId : null,
    selectedText: typeof value.selectedText === "string" ? value.selectedText : null,
    feedback: typeof value.feedback === "string" ? value.feedback : "",
    originalText: typeof value.originalText === "string" ? value.originalText : "",
    proposedText: typeof value.proposedText === "string" ? value.proposedText : "",
    explanation: typeof value.explanation === "string" ? value.explanation : "",
    userEvidence: typeof value.userEvidence === "string" ? value.userEvidence : null,
    status: value.status,
    createdAt: typeof value.createdAt === "string" ? value.createdAt : new Date(0).toISOString(),
    resolvedAt: typeof value.resolvedAt === "string" ? value.resolvedAt : null,
    sourceGeneratedAt: typeof value.sourceGeneratedAt === "string" ? value.sourceGeneratedAt : null,
    ...(typeof value.provider === "string" ? { provider: value.provider } : {}),
    ...(typeof value.model === "string" ? { model: value.model } : {}),
  };
}

/* ---------------------------------- Lesen ---------------------------------- */

export function readDistillates(userId: string): Record<string, KnowledgeDistillate> {
  const raw = readJsonFile(userId, DISTILLATES_PATH);
  if (!raw || typeof raw !== "object") return {};
  const items = (raw as { items?: unknown }).items;
  if (!items || typeof items !== "object" || Array.isArray(items)) return {};
  const out: Record<string, KnowledgeDistillate> = {};
  for (const [key, value] of Object.entries(items as Record<string, unknown>)) {
    const distillate = normalizeDistillate(value);
    if (distillate) out[key] = distillate;
  }
  return out;
}

export function readWikiPages(userId: string): Record<string, StoredKnowledgeWikiPage> {
  const raw = readJsonFile(userId, WIKI_PAGES_PATH);
  if (!raw || typeof raw !== "object") return {};
  const pages = (raw as { pages?: unknown }).pages;
  if (!pages || typeof pages !== "object" || Array.isArray(pages)) return {};
  const out: Record<string, StoredKnowledgeWikiPage> = {};
  for (const [key, value] of Object.entries(pages as Record<string, unknown>)) {
    const page = normalizeWikiPage(value);
    if (page) out[key] = page;
  }
  return out;
}

export function readCorrections(userId: string): StoredKnowledgeCorrection[] {
  const raw = readJsonFile(userId, CORRECTIONS_PATH);
  if (!raw || typeof raw !== "object") return [];
  const items = (raw as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  return items
    .map(normalizeCorrection)
    .filter((correction): correction is StoredKnowledgeCorrection => Boolean(correction));
}

/* --------------------------------- Schreiben -------------------------------- */

/** Reads the current distillates, applies `mutator`, persists atomically. */
export async function mutateDistillates<T>(
  userId: string,
  mutator: (items: Record<string, KnowledgeDistillate>) => T
): Promise<T> {
  return withKnowledgeStoreLock(userId, async () => {
    const items = readDistillates(userId);
    const result = mutator(items);
    const file: DistillatesFile = {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: sortedRecord(items),
    };
    atomicWriteJson(userId, DISTILLATES_PATH, file);
    return result;
  });
}

export async function mutateWikiPages<T>(
  userId: string,
  mutator: (pages: Record<string, StoredKnowledgeWikiPage>) => T
): Promise<T> {
  return withKnowledgeStoreLock(userId, async () => {
    const pages = readWikiPages(userId);
    const result = mutator(pages);
    const file: WikiPagesFile = {
      version: 1,
      updatedAt: new Date().toISOString(),
      pages: sortedRecord(pages),
    };
    atomicWriteJson(userId, WIKI_PAGES_PATH, file);
    return result;
  });
}

export async function mutateCorrections<T>(
  userId: string,
  mutator: (items: StoredKnowledgeCorrection[]) => T
): Promise<T> {
  return withKnowledgeStoreLock(userId, async () => {
    const items = readCorrections(userId);
    const result = mutator(items);
    const file: CorrectionsFile = {
      version: 1,
      updatedAt: new Date().toISOString(),
      items,
    };
    atomicWriteJson(userId, CORRECTIONS_PATH, file);
    return result;
  });
}

/* ------------------------------ Einstellungen ------------------------------ */

function readSettingFlags(userId: string): { autoEvaluateMitschnitte: boolean; autoMaintainWiki: boolean } {
  try {
    const row = getDb()
      .select({
        auto: userKnowledgeSettings.autoEvaluateMitschnitte,
        wiki: userKnowledgeSettings.autoMaintainWiki,
      })
      .from(userKnowledgeSettings)
      .where(eq(userKnowledgeSettings.userId, userId))
      .get();
    return { autoEvaluateMitschnitte: Boolean(row?.auto), autoMaintainWiki: Boolean(row?.wiki) };
  } catch {
    return { autoEvaluateMitschnitte: false, autoMaintainWiki: false };
  }
}

export function getKnowledgeSettings(userId: string): KnowledgeSettingsView {
  const flags = readSettingFlags(userId);
  const entitySettings = getEntityAiSettings(userId);
  let aiProvider: AiProvider | null = null;
  let hasAiKey = false;
  try {
    aiProvider = getDefaultAiProvider(userId);
    if (aiProvider) hasAiKey = getAiKeyFlags(userId)[aiProvider];
  } catch {
    aiProvider = null;
    hasAiKey = false;
  }
  return {
    autoEvaluateMitschnitte: flags.autoEvaluateMitschnitte,
    autoMaintainWiki: flags.autoMaintainWiki,
    includeLocalOnly: entitySettings.includeLocalOnly,
    aiProvider,
    hasAiKey,
  };
}

export function updateKnowledgeSettings(
  userId: string,
  patch: { autoEvaluateMitschnitte?: boolean; autoMaintainWiki?: boolean; includeLocalOnly?: boolean }
): KnowledgeSettingsView {
  const db = getDb();
  if (patch.autoEvaluateMitschnitte !== undefined || patch.autoMaintainWiki !== undefined) {
    const now = new Date();
    const existing = db
      .select({ userId: userKnowledgeSettings.userId })
      .from(userKnowledgeSettings)
      .where(eq(userKnowledgeSettings.userId, userId))
      .get();
    const current = existing
      ? db
          .select()
          .from(userKnowledgeSettings)
          .where(eq(userKnowledgeSettings.userId, userId))
          .get()
      : null;
    const autoFlag =
      patch.autoEvaluateMitschnitte !== undefined
        ? patch.autoEvaluateMitschnitte
        : Boolean(current?.autoEvaluateMitschnitte);
    const wikiFlag =
      patch.autoMaintainWiki !== undefined ? patch.autoMaintainWiki : Boolean(current?.autoMaintainWiki);
    if (existing) {
      db.update(userKnowledgeSettings)
        .set({
          autoEvaluateMitschnitte: autoFlag ? 1 : 0,
          autoMaintainWiki: wikiFlag ? 1 : 0,
          updatedAt: now,
        })
        .where(eq(userKnowledgeSettings.userId, userId))
        .run();
    } else {
      db.insert(userKnowledgeSettings)
        .values({
          userId,
          autoEvaluateMitschnitte: autoFlag ? 1 : 0,
          autoMaintainWiki: wikiFlag ? 1 : 0,
          updatedAt: now,
        })
        .run();
    }
  }
  if (patch.includeLocalOnly !== undefined) {
    const current = getEntityAiSettings(userId);
    saveEntityAiSettings(userId, { ...current, includeLocalOnly: patch.includeLocalOnly });
  }
  return getKnowledgeSettings(userId);
}
