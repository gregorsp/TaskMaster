import { FastifyInstance } from "fastify";
import { z } from "zod";
import { authGuard } from "../../middleware/auth.hooks.js";
import {
  answerEntityQuestion,
  cancelEntityAnalysis,
  changeEntityType,
  continueEntityAnalysis,
  createManualEntity,
  getEntitySnapshot,
  ignoreEntity,
  mergeEntities,
  reanalyzeAllEntities,
  removeEntity,
  renameEntity,
  retryFailedEntitySources,
  saveEntityQuestionNote,
  splitEntity,
  unignoreEntry,
  updateEntitySettings,
  type EntityQuestionAnswer,
} from "./entity.service.js";
import { ENTITY_TYPES } from "./entity.types.js";

/**
 * Owner-only API der KI-Entitätserkennung. Die Nutzer-ID stammt ausschließlich
 * aus der Session; es gibt keine Admin-/scope-all-Variante.
 */

const entityTypeSchema = z.enum(ENTITY_TYPES);
const aiProviderSchema = z.enum(["gwdg", "gemini", "deepseek"]);

const settingsPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    analysisProvider: aiProviderSchema.optional(),
    autoThreshold: z.number().int().min(1).max(100).optional(),
    questionThreshold: z.number().int().min(1).max(100).optional(),
    externalProviders: z.array(z.enum(["gemini", "deepseek"])).max(2).optional(),
  })
  .strict();

const manualEntitySchema = z.object({
  name: z.string().trim().min(1).max(120),
  type: entityTypeSchema,
  aliases: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
});

const renameSchema = z.object({ name: z.string().trim().min(1).max(120) });
const typeSchema = z.object({ type: entityTypeSchema });
const mergeSchema = z.object({
  sourceIds: z.array(z.string().trim().min(1).max(200)).min(1).max(100),
  name: z.string().trim().min(1).max(120).optional(),
});
const splitSchema = z
  .object({
    label: z.string().trim().min(1).max(120).optional(),
    rawPath: z.string().trim().min(1).max(500).optional(),
  })
  .refine((value) => Boolean(value.label) || Boolean(value.rawPath), {
    message: "Bitte label oder rawPath angeben.",
  });

const answerSchema = z
  .object({
    action: z.enum(["merge", "separate", "accept", "type", "ignore", "later"]),
    type: entityTypeSchema.optional(),
    /** Nur bei action=merge: abweichende, bestehende Ziel-Entität desselben Typs. */
    targetEntityId: z.string().trim().min(1).max(200).optional(),
  })
  .refine((value) => value.action !== "type" || value.type !== undefined, {
    message: "Für action=type muss ein Typ angegeben werden.",
  })
  .refine((value) => value.targetEntityId === undefined || value.action === "merge", {
    message: "targetEntityId ist nur bei action=merge erlaubt.",
  });

const questionNoteSchema = z.object({
  note: z.string().max(1000),
});

function parseAnswer(input: z.infer<typeof answerSchema>): EntityQuestionAnswer {
  if (input.action === "type") return { action: "type", type: input.type! };
  if (input.action === "merge") {
    return input.targetEntityId
      ? { action: "merge", targetEntityId: input.targetEntityId }
      : { action: "merge" };
  }
  return { action: input.action };
}

export async function entityRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authGuard);

  app.get("/", async (request) => {
    const user = request.user as { id: string };
    return getEntitySnapshot(user.id);
  });

  app.put("/settings", async (request) => {
    const user = request.user as { id: string };
    const input = settingsPatchSchema.parse(request.body ?? {});
    return updateEntitySettings(user.id, input);
  });

  app.post("/analysis/continue", async (request) => {
    const user = request.user as { id: string };
    return continueEntityAnalysis(user.id);
  });

  app.post("/analysis/cancel", async (request) => {
    const user = request.user as { id: string };
    return cancelEntityAnalysis(user.id);
  });

  app.post("/analysis/retry-failed", async (request) => {
    const user = request.user as { id: string };
    return retryFailedEntitySources(user.id);
  });

  app.post("/analysis/reanalyze", async (request) => {
    const user = request.user as { id: string };
    return reanalyzeAllEntities(user.id);
  });

  app.post("/manual", async (request, reply) => {
    const user = request.user as { id: string };
    const input = manualEntitySchema.parse(request.body ?? {});
    const snapshot = await createManualEntity(user.id, {
      name: input.name,
      type: input.type,
      aliases: input.aliases,
    });
    return reply.status(201).send(snapshot);
  });

  app.post("/questions/:id/answer", async (request) => {
    const user = request.user as { id: string };
    const { id } = request.params as { id: string };
    const input = answerSchema.parse(request.body ?? {});
    return answerEntityQuestion(user.id, id, parseAnswer(input));
  });

  app.put("/questions/:id/note", async (request) => {
    const user = request.user as { id: string };
    const { id } = request.params as { id: string };
    const input = questionNoteSchema.parse(request.body ?? {});
    return saveEntityQuestionNote(user.id, id, input.note);
  });

  app.delete("/ignored/:id", async (request) => {
    const user = request.user as { id: string };
    const { id } = request.params as { id: string };
    return unignoreEntry(user.id, id);
  });

  app.post("/:id/rename", async (request) => {
    const user = request.user as { id: string };
    const { id } = request.params as { id: string };
    const input = renameSchema.parse(request.body ?? {});
    return renameEntity(user.id, id, input.name);
  });

  app.post("/:id/type", async (request) => {
    const user = request.user as { id: string };
    const { id } = request.params as { id: string };
    const input = typeSchema.parse(request.body ?? {});
    return changeEntityType(user.id, id, input.type);
  });

  app.post("/:id/merge", async (request) => {
    const user = request.user as { id: string };
    const { id } = request.params as { id: string };
    const input = mergeSchema.parse(request.body ?? {});
    return mergeEntities(user.id, id, input.sourceIds, input.name);
  });

  app.post("/:id/split", async (request) => {
    const user = request.user as { id: string };
    const { id } = request.params as { id: string };
    const input = splitSchema.parse(request.body ?? {});
    return splitEntity(user.id, id, input);
  });

  app.post("/:id/ignore", async (request) => {
    const user = request.user as { id: string };
    const { id } = request.params as { id: string };
    return ignoreEntity(user.id, id);
  });

  app.delete("/:id", async (request) => {
    const user = request.user as { id: string };
    const { id } = request.params as { id: string };
    return removeEntity(user.id, id);
  });
}
