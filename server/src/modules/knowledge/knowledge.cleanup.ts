import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { knowledgeJobs, knowledgeTaskSuggestions, noteTranscriptVersions } from "../../db/schema.js";
import {
  readEntityRegistry,
  withEntityRegistryLock,
  writeEntityRegistry,
} from "../entities/entity.registry.js";
import { commitVaultChanges } from "../vault/vault.git.js";
import { deleteRawFile } from "../vault/vault.store.js";
import { allWikiBlocks } from "./knowledge.ai.js";
import { parseKnowledgeSourceKey } from "./knowledge.sources.js";
import {
  commitKnowledgeVault,
  mutateCorrections,
  mutateDistillates,
  mutateWikiPages,
} from "./knowledge.store.js";

/** Offene (noch nicht entschiedene) To-do-Vorschläge einer Quelle entfernen. */
function clearOpenTaskSuggestionsForSource(userId: string, sourceKey: string): void {
  try {
    getDb()
      .delete(knowledgeTaskSuggestions)
      .where(
        and(
          eq(knowledgeTaskSuggestions.userId, userId),
          eq(knowledgeTaskSuggestions.sourceKey, sourceKey),
          inArray(knowledgeTaskSuggestions.status, ["pending", "info"])
        )
      )
      .run();
  } catch {
    // Tabelle fehlt (altes Schema) oder bereits bereinigt.
  }
}

/**
 * Räumt die Wissens-Ableitungskette einer gelöschten Quelle auf, die nicht
 * über Raw-Transkripte verfügt (Meditation, Tagebuch). Offene Vorschläge
 * verschwinden mit der Quelle; bereits entschiedene bleiben als Nachweis.
 */
export async function cleanupKnowledgeForDeletedSource(userId: string, sourceKey: string): Promise<void> {
  if (!parseKnowledgeSourceKey(sourceKey)) return;
  clearOpenTaskSuggestionsForSource(userId, sourceKey);

  await mutateDistillates(userId, (items) => {
    delete items[sourceKey];
  });

  const removedPagePaths = await mutateWikiPages(userId, (pages) => {
    const removed: string[] = [];
    for (const [pagePath, page] of Object.entries(pages)) {
      const citesSource = allWikiBlocks(page).some((block) =>
        block.citations.some((citation) => citation.sourceKey === sourceKey)
      );
      if (citesSource) {
        delete pages[pagePath];
        removed.push(pagePath);
      }
    }
    return removed;
  });

  if (removedPagePaths.length > 0) {
    const removedSet = new Set(removedPagePaths);
    await mutateCorrections(userId, (items) => {
      for (let index = items.length - 1; index >= 0; index -= 1) {
        if (removedSet.has(items[index].pagePath)) items.splice(index, 1);
      }
    });
  }

  try {
    getDb()
      .delete(knowledgeJobs)
      .where(
        and(
          eq(knowledgeJobs.userId, userId),
          inArray(knowledgeJobs.status, ["pending", "running"]),
          inArray(knowledgeJobs.kind, ["distillate", "task_suggestions"]),
          eq(knowledgeJobs.targetKey, sourceKey)
        )
      )
      .run();
  } catch {
    // Jobs-Tabelle fehlt oder bereits bereinigt.
  }

  await withEntityRegistryLock(userId, () => {
    const registry = readEntityRegistry(userId);
    const now = new Date().toISOString();
    let changed = false;
    if (registry.sources[sourceKey]) {
      delete registry.sources[sourceKey];
      changed = true;
    }
    for (const entity of registry.entities) {
      if (!entity.mentions.some((mention) => mention.rawPath === sourceKey)) continue;
      entity.mentions = entity.mentions.filter((mention) => mention.rawPath !== sourceKey);
      entity.updatedAt = now;
      changed = true;
    }
    for (const question of registry.questions) {
      if (!Array.isArray(question.occurrences)) continue;
      const before = question.occurrences.length;
      question.occurrences = question.occurrences.filter((occurrence) => occurrence.rawPath !== sourceKey);
      if (question.occurrences.length !== before) {
        question.updatedAt = now;
        changed = true;
      }
    }
    if (changed) writeEntityRegistry(userId, registry, new Date());
  });

  await commitKnowledgeVault(userId, "Wissens-Artefakte nach Quellenlöschung bereinigt");
}

/**
 * Räumt die komplette Wissens-Ableitungskette einer gelöschten Notiz auf:
 * Rohtranskripte (+ Manifest), kanonische Transkriptversionen, Destillat,
 * belegte KI-Wiki-Seiten samt Korrekturen, wartende Jobs und die
 * Entitäts-Registry-Erwähnungen der gelöschten Rohtranskripte.
 *
 * Wird von der Notiz-/Audio-Löschung aufgerufen; normale Notizen werden
 * ebenfalls von `note:<id>`-Wissensartefakten befreit. Idempotent und tolerant
 * gegenüber bereits gelöschten DB-Zeilen.
 */
export async function cleanupKnowledgeForDeletedNote(
  userId: string,
  noteId: string,
  rawTranscriptPaths: string[]
): Promise<void> {
  const rawPaths = [
    ...new Set(
      (Array.isArray(rawTranscriptPaths) ? rawTranscriptPaths : [])
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter((value) => value.length > 0)
    ),
  ];
  const noteKey = `note:${noteId}`;
  const removedSourceKeys = new Set<string>([noteKey, ...rawPaths.map((rawPath) => `vault:${rawPath}`)]);
  clearOpenTaskSuggestionsForSource(userId, noteKey);

  // 1. Rohtranskripte aus Vault + Manifest entfernen (nur raw/-Pfade; deleteRawFile validiert).
  for (const rawPath of rawPaths) {
    try {
      deleteRawFile(userId, rawPath);
    } catch {
      // Ungültiger/bereits entfernter Pfad – Löschung bleibt idempotent.
    }
  }

  // 2. Kanonische Transkriptversionen der Notiz.
  try {
    getDb()
      .delete(noteTranscriptVersions)
      .where(and(eq(noteTranscriptVersions.noteId, noteId), eq(noteTranscriptVersions.userId, userId)))
      .run();
  } catch {
    // Tabelle fehlt (altes Schema) oder Zeilen bereits per Cascade entfernt.
  }

  // 3. Destillate der Notiz (und etwaige Raw-Transkript-Destillate) entfernen.
  await mutateDistillates(userId, (items) => {
    for (const [key, distillate] of Object.entries(items)) {
      if (removedSourceKeys.has(key) || distillate.noteId === noteId) delete items[key];
    }
  });

  // 4. KI-Wiki-Seiten entfernen, die die Quelle belegen (keine Geister-Belege).
  const removedPagePaths = await mutateWikiPages(userId, (pages) => {
    const removed: string[] = [];
    for (const [pagePath, page] of Object.entries(pages)) {
      const citesSource = allWikiBlocks(page).some((block) =>
        block.citations.some(
          (citation) =>
            removedSourceKeys.has(citation.sourceKey) ||
            (citation.noteId !== null && citation.noteId !== undefined && citation.noteId === noteId)
        )
      );
      if (citesSource) {
        delete pages[pagePath];
        removed.push(pagePath);
      }
    }
    return removed;
  });

  // 5. Korrekturen zu den entfernten Seiten (Audit-Historie der gelöschten Inhalte).
  if (removedPagePaths.length > 0) {
    const removedSet = new Set(removedPagePaths);
    await mutateCorrections(userId, (items) => {
      for (let index = items.length - 1; index >= 0; index -= 1) {
        if (removedSet.has(items[index].pagePath)) items.splice(index, 1);
      }
    });
  }

  // 6. Wartende/laufende Jobs auf die gelöschten Ziele entfernen.
  try {
    const db = getDb();
    const rows = db
      .select({ id: knowledgeJobs.id, kind: knowledgeJobs.kind, targetKey: knowledgeJobs.targetKey })
      .from(knowledgeJobs)
      .where(and(eq(knowledgeJobs.userId, userId), inArray(knowledgeJobs.status, ["pending", "running"])))
      .all();
    const removedPageSet = new Set(removedPagePaths);
    const removeIds = rows
      .filter(
        (row) =>
          (row.kind === "distillate" && removedSourceKeys.has(row.targetKey)) ||
          (row.kind === "wiki" && removedPageSet.has(row.targetKey))
      )
      .map((row) => row.id);
    if (removeIds.length > 0) {
      db.delete(knowledgeJobs)
        .where(and(eq(knowledgeJobs.userId, userId), inArray(knowledgeJobs.id, removeIds)))
        .run();
    }
  } catch {
    // Jobs-Tabelle fehlt oder bereits bereinigt.
  }

  await commitKnowledgeVault(userId, "Wissens-Artefakte nach Notizlöschung bereinigt");

  // 7. Entitäts-Registry: Erwähnungen/Quellenzustände/Fragen der gelöschten
  //    Rohtranskripte und der virtuellen Notizquelle (`note:<id>`) entfernen.
  //    Manuelle Entscheidungen bleiben erhalten.
  const rawSet = new Set([...rawPaths, noteKey]);
  let registryChanged = false;
  await withEntityRegistryLock(userId, () => {
    const registry = readEntityRegistry(userId);
    const now = new Date().toISOString();

    for (const rawPath of rawSet) {
      if (registry.sources[rawPath]) {
        delete registry.sources[rawPath];
        registryChanged = true;
      }
    }

    for (const entity of registry.entities) {
      if (!entity.mentions.some((mention) => rawSet.has(mention.rawPath))) continue;
      entity.mentions = entity.mentions.filter((mention) => !rawSet.has(mention.rawPath));
      entity.updatedAt = now;
      registryChanged = true;
    }

    // Reine KI-Entitäten ohne verbleibende Erwähnung entfernen; explizite,
    // manuelle, gemergte, umbenannte oder ignorierte Entitäten bleiben.
    const droppedEntityIds = new Set<string>();
    registry.entities = registry.entities.filter((entity) => {
      const aiOnly =
        entity.origin === "ai" &&
        !entity.manual &&
        entity.explicitLabels.length === 0 &&
        !entity.ignored;
      if (aiOnly && entity.mentions.length === 0) {
        droppedEntityIds.add(entity.id);
        return false;
      }
      return true;
    });
    if (droppedEntityIds.size > 0) registryChanged = true;

    // Fragen ohne verbleibende Vorkommen entfernen; Zielverweise auf
    // entfernte KI-Entitäten lösen.
    const beforeQuestions = registry.questions.length;
    registry.questions = registry.questions.filter((question) => {
      if (!Array.isArray(question.occurrences)) return true;
      const before = question.occurrences.length;
      question.occurrences = question.occurrences.filter((occurrence) => !rawSet.has(occurrence.rawPath));
      if (question.occurrences.length !== before) {
        question.updatedAt = now;
        registryChanged = true;
      }
      return question.occurrences.length > 0;
    });
    if (registry.questions.length !== beforeQuestions) registryChanged = true;
    for (const question of registry.questions) {
      if (question.targetEntityId && droppedEntityIds.has(question.targetEntityId)) {
        question.targetEntityId = null;
        question.targetName = null;
        question.updatedAt = now;
        registryChanged = true;
      }
    }

    // Trennungen auf entfernte KI-Entitäten bereinigen (manuelle Trennungen
    // zu bestehenden Entitäten bleiben unangetastet).
    if (droppedEntityIds.size > 0) {
      const beforeSeparations = registry.separations.length;
      registry.separations = registry.separations.filter(
        (separation) => !(separation.targetEntityId && droppedEntityIds.has(separation.targetEntityId))
      );
      if (registry.separations.length !== beforeSeparations) registryChanged = true;
      for (const entry of registry.ignored) {
        if (entry.entityId && droppedEntityIds.has(entry.entityId)) entry.entityId = null;
      }
    }

    if (registryChanged) {
      writeEntityRegistry(userId, registry, new Date());
    }
  });

  if (registryChanged) {
    try {
      await commitVaultChanges(userId, "Entitäts-Registry nach Notizlöschung bereinigt");
    } catch {
      // Registry ist atomar gespeichert; Commit wird beim nächsten Lauf nachgeholt.
    }
  }
}
