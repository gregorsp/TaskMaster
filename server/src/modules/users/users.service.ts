import { and, eq, inArray, ne, or } from "drizzle-orm";
import { existsSync, rmSync } from "node:fs";
import { getDb } from "../../db/client.js";
import {
  agentProposalActions,
  agentProposals,
  aiDailyUsage,
  aiJobs,
  categories,
  contexts,
  journalAnswers,
  journalEntries,
  journalQuestions,
  knowledgeJobs,
  knowledgeTaskSuggestions,
  meditationComments,
  meditationSessions,
  mindmapBoards,
  noteTranscriptVersions,
  notes,
  recordings,
  taskAssignees,
  taskCategories,
  taskContexts,
  taskEvents,
  taskLinks,
  taskOccurrences,
  tasks,
  transcriptRevisions,
  transcriptSegments,
  transcriptionJobs,
  userAiKeys,
  userAiModelSettings,
  userAudioSettings,
  userEntityAiSettings,
  userKnowledgeSettings,
  users,
  vaultAudioBlobs,
  vaultMigrationItems,
  vaultMigrationRuns,
  vaultMigrationSettings,
} from "../../db/schema.js";
import { getProfilePictureUrl, deleteProfilePictureFiles } from "../auth/profile.service.js";
import { parseCapacity, serializeCapacity, type Capacity } from "../../lib/capacity.js";
import { userVaultDir } from "../vault/vault.paths.js";
import { deleteAudioFile } from "../recordings/audio.storage.js";

function userToResponse(user: typeof users.$inferSelect) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    displayName: user.displayName,
    isAdmin: user.isAdmin,
    profilePicture: getProfilePictureUrl(user.profilePicture),
    capacity: parseCapacity(user.capacity),
    createdAt: user.createdAt,
  };
}

function countAdmins(): number {
  const db = getDb();
  return db.select().from(users).where(eq(users.isAdmin, true)).all().length;
}

function assertNotLastAdmin(userId: string): void {
  const db = getDb();
  const user = db.select().from(users).where(eq(users.id, userId)).get();
  if (!user || !user.isAdmin) return;

  if (countAdmins() <= 1) {
    throw Object.assign(new Error("Cannot remove the last admin"), { statusCode: 403, code: "LAST_ADMIN" });
  }
}

export function listUsers() {
  const db = getDb();
  const all = db
    .select({
      id: users.id,
      username: users.username,
      email: users.email,
      displayName: users.displayName,
      isAdmin: users.isAdmin,
      profilePicture: users.profilePicture,
      capacity: users.capacity,
      createdAt: users.createdAt,
    })
    .from(users)
    .all();

  return all.map((u) => ({
    id: u.id,
    username: u.username,
    email: u.email,
    displayName: u.displayName,
    isAdmin: u.isAdmin,
    profilePicture: getProfilePictureUrl(u.profilePicture),
    capacity: parseCapacity(u.capacity),
    createdAt: u.createdAt,
  }));
}

export function getUser(id: string) {
  const db = getDb();
  const user = db
    .select({
      id: users.id,
      username: users.username,
      email: users.email,
      displayName: users.displayName,
      isAdmin: users.isAdmin,
      profilePicture: users.profilePicture,
      capacity: users.capacity,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.id, id))
    .get();

  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    displayName: user.displayName,
    isAdmin: user.isAdmin,
    profilePicture: getProfilePictureUrl(user.profilePicture),
    capacity: parseCapacity(user.capacity),
    createdAt: user.createdAt,
  };
}

export async function updateUser(id: string, input: { username?: string; email?: string; displayName?: string; isAdmin?: boolean; capacity?: Capacity | null }) {
  const db = getDb();
  const existing = db.select().from(users).where(eq(users.id, id)).get();
  if (!existing) return null;

  if (input.isAdmin === false) {
    assertNotLastAdmin(id);
  }

  const updates: Record<string, unknown> = {};
  if (input.username !== undefined) updates.username = input.username;
  if (input.email !== undefined) updates.email = input.email;
  if (input.displayName !== undefined) updates.displayName = input.displayName;
  if (input.isAdmin !== undefined) updates.isAdmin = input.isAdmin;
  if (input.capacity !== undefined) updates.capacity = serializeCapacity(input.capacity);

  if (Object.keys(updates).length > 0) {
    db.update(users).set(updates).where(eq(users.id, id)).run();
  }

  return getUser(id);
}

export async function deleteUser(id: string): Promise<boolean> {
  const db = getDb();
  const existing = db.select().from(users).where(eq(users.id, id)).get();
  if (!existing) return false;

  assertNotLastAdmin(id);

  // Alle Daten dieses Kontos werden VOR dem Löschen der users-Zeile entfernt.
  // Viele nutzerbezogene Tabellen haben bewusst kein ON DELETE CASCADE; mit
  // aktivierten Fremdschlüsseln (`PRAGMA foreign_keys = ON`) würde das Löschen
  // sonst an einer FK-Verletzung scheitern bzw. verwaiste Klartextdaten
  // hinterlassen. Reihenfolge: Kind- vor Elterntabellen.
  const createdTaskIds = db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.createdById, id))
    .all()
    .map((row) => row.id);
  const ownedCategoryIds = db
    .select({ id: categories.id })
    .from(categories)
    .where(eq(categories.createdById, id))
    .all()
    .map((row) => row.id);
  const ownedContextIds = db
    .select({ id: contexts.id })
    .from(contexts)
    .where(eq(contexts.createdById, id))
    .all()
    .map((row) => row.id);
  const ownedQuestionIds = db
    .select({ id: journalQuestions.id })
    .from(journalQuestions)
    .where(eq(journalQuestions.userId, id))
    .all()
    .map((row) => row.id);
  const ownedSessionIds = db
    .select({ id: meditationSessions.id })
    .from(meditationSessions)
    .where(eq(meditationSessions.userId, id))
    .all()
    .map((row) => row.id);
  const ownedProposalIds = db
    .select({ id: agentProposals.id })
    .from(agentProposals)
    .where(eq(agentProposals.userId, id))
    .all()
    .map((row) => row.id);
  const ownedRecordings = db.select().from(recordings).where(eq(recordings.userId, id)).all();
  const ownedRecordingIds = ownedRecordings.map((row) => row.id);
  const mediaFilenames = ownedRecordings.map((row) => row.filename);

  db.transaction((tx) => {
    // --- Aufgaben ---------------------------------------------------------
    if (createdTaskIds.length > 0) {
      // Andere Nutzer behalten ihre Aufgaben; Unteraufgaben eines gelöschten
      // Projekts werden zu eigenständigen Aufgaben (parentId = NULL).
      tx.update(tasks)
        .set({ parentId: null })
        .where(and(inArray(tasks.parentId, createdTaskIds), ne(tasks.createdById, id)))
        .run();
      tx.delete(taskAssignees).where(inArray(taskAssignees.taskId, createdTaskIds)).run();
      tx.delete(taskCategories).where(inArray(taskCategories.taskId, createdTaskIds)).run();
      tx.delete(taskContexts).where(inArray(taskContexts.taskId, createdTaskIds)).run();
      tx.delete(taskEvents).where(inArray(taskEvents.taskId, createdTaskIds)).run();
      tx.delete(taskOccurrences).where(inArray(taskOccurrences.taskId, createdTaskIds)).run();
      tx.delete(taskLinks)
        .where(or(inArray(taskLinks.taskIdA, createdTaskIds), inArray(taskLinks.taskIdB, createdTaskIds)))
        .run();
      tx.delete(tasks).where(inArray(tasks.id, createdTaskIds)).run();
    }
    // Mitgliedschaften in fremden Aufgaben entfernen; eigene Kommentare/
    // Abschlussvermerke auf fremden Aufgaben löschen bzw. anonymisieren.
    tx.delete(taskAssignees).where(eq(taskAssignees.userId, id)).run();
    tx.delete(taskEvents).where(eq(taskEvents.userId, id)).run();
    tx.update(tasks).set({ completedById: null }).where(eq(tasks.completedById, id)).run();
    tx.update(taskOccurrences).set({ completedById: null }).where(eq(taskOccurrences.completedById, id)).run();

    // Kategorien/Kontexte: Zuordnungen auch auf fremden Aufgaben lösen.
    if (ownedCategoryIds.length > 0) {
      tx.delete(taskCategories).where(inArray(taskCategories.categoryId, ownedCategoryIds)).run();
    }
    tx.delete(categories).where(eq(categories.createdById, id)).run();
    if (ownedContextIds.length > 0) {
      tx.delete(taskContexts).where(inArray(taskContexts.contextId, ownedContextIds)).run();
    }
    tx.delete(contexts).where(eq(contexts.createdById, id)).run();

    // --- Notizen, Aufnahmen, Transkripte ----------------------------------
    tx.delete(knowledgeJobs).where(eq(knowledgeJobs.userId, id)).run();
    tx.delete(knowledgeTaskSuggestions).where(eq(knowledgeTaskSuggestions.userId, id)).run();
    tx.delete(noteTranscriptVersions).where(eq(noteTranscriptVersions.userId, id)).run();
    tx.delete(notes).where(eq(notes.userId, id)).run();
    if (ownedRecordingIds.length > 0) {
      tx.delete(transcriptRevisions).where(inArray(transcriptRevisions.recordingId, ownedRecordingIds)).run();
      tx.delete(transcriptSegments).where(inArray(transcriptSegments.recordingId, ownedRecordingIds)).run();
      tx.delete(transcriptionJobs).where(inArray(transcriptionJobs.recordingId, ownedRecordingIds)).run();
    }
    tx.delete(transcriptionJobs).where(eq(transcriptionJobs.userId, id)).run();
    tx.delete(recordings).where(eq(recordings.userId, id)).run();

    // --- Tagebuch, Meditation, Mindmaps -----------------------------------
    tx.delete(journalAnswers).where(eq(journalAnswers.userId, id)).run();
    if (ownedQuestionIds.length > 0) {
      tx.delete(journalAnswers).where(inArray(journalAnswers.questionId, ownedQuestionIds)).run();
    }
    tx.delete(journalQuestions).where(eq(journalQuestions.userId, id)).run();
    tx.delete(journalEntries).where(eq(journalEntries.userId, id)).run();
    tx.delete(meditationComments).where(eq(meditationComments.userId, id)).run();
    if (ownedSessionIds.length > 0) {
      tx.delete(meditationComments).where(inArray(meditationComments.sessionId, ownedSessionIds)).run();
    }
    tx.delete(meditationSessions).where(eq(meditationSessions.userId, id)).run();
    tx.delete(mindmapBoards).where(eq(mindmapBoards.userId, id)).run();

    // --- KI-/Vault-Metadaten (haben Cascade, werden aber explizit geräumt) -
    if (ownedProposalIds.length > 0) {
      tx.delete(agentProposalActions).where(inArray(agentProposalActions.proposalId, ownedProposalIds)).run();
    }
    tx.delete(agentProposals).where(eq(agentProposals.userId, id)).run();
    tx.delete(aiJobs).where(eq(aiJobs.userId, id)).run();
    tx.delete(aiDailyUsage).where(eq(aiDailyUsage.userId, id)).run();
    tx.delete(userAiKeys).where(eq(userAiKeys.userId, id)).run();
    tx.delete(userAiModelSettings).where(eq(userAiModelSettings.userId, id)).run();
    tx.delete(userEntityAiSettings).where(eq(userEntityAiSettings.userId, id)).run();
    tx.delete(userKnowledgeSettings).where(eq(userKnowledgeSettings.userId, id)).run();
    tx.delete(vaultMigrationItems).where(eq(vaultMigrationItems.userId, id)).run();
    tx.delete(vaultMigrationRuns).where(eq(vaultMigrationRuns.userId, id)).run();
    tx.delete(vaultMigrationSettings).where(eq(vaultMigrationSettings.userId, id)).run();
    tx.delete(vaultAudioBlobs).where(eq(vaultAudioBlobs.userId, id)).run();
    tx.delete(userAudioSettings).where(eq(userAudioSettings.userId, id)).run();

    tx.delete(users).where(eq(users.id, id)).run();
  });

  // Dateien erst NACH der erfolgreichen DB-Transaktion entfernen; schlägt die
  // Transaktion fehl, bleibt der Vault/die Staging-Aufnahme unangetastet.
  deleteProfilePictureFiles(existing.profilePicture);

  // Der private Vault ist an das Konto gebunden und wird nach erfolgreicher
  // Kontolöschung entfernt. (Der Vault ist eine Dateiablage; DB-Kaskaden allein
  // würden ihn nicht löschen.) Fehler werden geloggt, die Löschung ist bereits erfolgt.
  try {
    const vaultDir = userVaultDir(id);
    if (existsSync(vaultDir)) {
      rmSync(vaultDir, { recursive: true, force: true });
    }
  } catch (error) {
    console.error("[vault] Konnte Vault-Verzeichnis eines gelöschten Nutzers nicht entfernen:", error);
  }

  // Staging-/Alt-Aufnahmen in AUDIO_DIR (nicht die migrierten Vault-Originale;
  // diese liegen im soeben entfernten Vault-Verzeichnis).
  for (const filename of mediaFilenames) {
    try {
      deleteAudioFile(filename);
    } catch (error) {
      console.error("[audio] Konnte Aufnahme eines gelöschten Nutzers nicht entfernen:", error);
    }
  }

  return true;
}
