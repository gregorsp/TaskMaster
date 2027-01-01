import { FastifyInstance } from "fastify";
import { z } from "zod";
import { authGuard } from "../../middleware/auth.hooks.js";
import { wakeEntityAnalysis } from "../entities/entity.analysis.js";
import { isValidIsoDate } from "../vault/vault.paths.js";
import {
  acceptKnowledgeCorrection,
  buildAiWiki,
  evaluateNote,
  getAiWikiPageView,
  getKnowledgeGraph,
  getKnowledgeSettings,
  getKnowledgeSourceView,
  getKnowledgeStatus,
  getMitschnittNoteView,
  listKnowledgeCorrections,
  proposeKnowledgeCorrection,
  rejectKnowledgeCorrection,
  syncKnowledge,
  updateDistillateUnit,
  updateKnowledgeSettings,
} from "./knowledge.service.js";
import { runAutoProcessSweep } from "./knowledge.jobs.js";
import {
  acceptTaskSuggestion,
  getTaskSuggestionCount,
  listTaskSuggestions,
  rejectTaskSuggestion,
  retryFailedTaskSuggestions,
} from "./knowledge.suggestions.js";
import { DISTILLED_UNIT_TYPES } from "./knowledge.types.js";

/**
 * Owner-only API der Wissens-KI unter `/api/knowledge`.
 *
 * Die Nutzer-ID stammt ausschließlich aus der Session (`request.user.id`);
 * es gibt keine Admin-/scope-all-Variante. Alle Bodies werden strikt mit Zod
 * validiert; Fehler laufen über den globalen Error-Handler (`VaultError`,
 * `AiFailure`, Zod → `{ error: { code, message } }`).
 */

const emptyBodySchema = z.object({}).strict();

const settingsPatchSchema = z
  .object({
    autoEvaluateMitschnitte: z.boolean().optional(),
    autoMaintainWiki: z.boolean().optional(),
    includeLocalOnly: z.boolean().optional(),
  })
  .strict();

const unitPatchSchema = z
  .object({
    text: z.string().trim().min(1).max(4000).optional(),
    type: z.enum(DISTILLED_UNIT_TYPES).optional(),
    owner: z.string().trim().max(120).nullable().optional(),
    dueDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Datum muss YYYY-MM-DD sein")
      .refine((value) => isValidIsoDate(value), "Ungültiges Datum")
      .nullable()
      .optional(),
  })
  .strict();

const buildWikiSchema = z
  .object({
    pagePath: z.string().trim().min(1).max(500).optional(),
    all: z.boolean().optional(),
  })
  .strict()
  .refine((value) => value.all === true || Boolean(value.pagePath), {
    message: "Bitte pagePath angeben oder all=true setzen.",
  });

const correctionSchema = z
  .object({
    pagePath: z.string().trim().min(1).max(500),
    mode: z.enum(["replace", "add"]),
    blockId: z.string().trim().min(1).max(120).optional(),
    selectedText: z
      .string()
      .min(1)
      .max(4000)
      .refine((value) => value.trim().length > 0, "Auswahl darf nicht leer sein")
      .optional(),
    feedback: z.string().trim().min(1).max(2000),
    userEvidence: z.string().trim().max(2000).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.mode !== "replace") return;
    if (!value.blockId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["blockId"],
        message: "Für mode=replace ist blockId erforderlich.",
      });
    }
    if (!value.selectedText || !value.selectedText.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["selectedText"],
        message: "Für mode=replace ist selectedText erforderlich.",
      });
    }
  });

const sourceQuerySchema = z.object({
  key: z.string().trim().min(1).max(1000),
});

const wikiPageQuerySchema = z.object({
  path: z.string().trim().min(1).max(500),
});

const correctionsQuerySchema = z.object({
  pagePath: z.string().trim().min(1).max(500).optional(),
});

const optionalQueryString = z.preprocess(
  (value) => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed === "" ? undefined : trimmed;
    }
    return value;
  },
  z.string().max(1000).optional()
);

const optionalQueryDate = z.preprocess(
  (value) => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed === "" ? undefined : trimmed;
    }
    return value;
  },
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Datum muss YYYY-MM-DD sein")
    .refine((value) => isValidIsoDate(value), "Ungültiges Datum")
    .optional()
);

const graphQuerySchema = z.object({
  focusPath: optionalQueryString,
  focus: optionalQueryString,
  depth: z.preprocess(
    (value) => {
      if (value === undefined || value === null || value === "") return undefined;
      if (typeof value === "string") return Number(value);
      return value;
    },
    z.union([z.literal(1), z.literal(2)]).optional()
  ),
  types: optionalQueryString,
  source: optionalQueryString,
  from: optionalQueryDate,
  to: optionalQueryDate,
});

/* ---------------------------- To-do-Vorschläge --------------------------- */

const taskSuggestionSourceKeySchema = z.preprocess(
  (value) => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed === "" ? undefined : trimmed;
    }
    return value;
  },
  z.string().min(1).max(1000).optional()
);

const taskSuggestionCountQuerySchema = z
  .object({
    sourceKey: taskSuggestionSourceKeySchema,
  })
  .strict();

const taskSuggestionRetrySchema = z
  .object({
    sourceKey: taskSuggestionSourceKeySchema,
  })
  .strict();

const taskSuggestionAcceptSchema = z
  .object({
    fields: z.record(z.unknown()).optional(),
    comment: z.string().optional(),
    descriptionAppend: z.string().optional(),
    dueAt: z.string().nullable().optional(),
  })
  .strict();

function userIdOf(request: { user?: unknown }): string {
  return (request.user as { id: string }).id;
}

export async function knowledgeRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authGuard);

  /* ------------------------------ Einstellungen ----------------------------- */

  app.get("/settings", async (request) => {
    return getKnowledgeSettings(userIdOf(request));
  });

  app.put("/settings", async (request) => {
    const input = settingsPatchSchema.parse(request.body ?? {});
    const userId = userIdOf(request);
    const updated = updateKnowledgeSettings(userId, input);
    // Automatik sofort anstoßen, statt bis zum nächsten periodischen Abgleich
    // zu warten: Bestand nachholen bzw. Entitäts-KI aufwecken.
    if (input.autoEvaluateMitschnitte === true) {
      void runAutoProcessSweep({ userId }).catch(() => {});
    }
    if (input.autoMaintainWiki === true) {
      void wakeEntityAnalysis(userId).catch(() => {});
    }
    return updated;
  });

  /* ----------------------------- Status / Sync ----------------------------- */

  app.get("/status", async (request) => {
    return getKnowledgeStatus(userIdOf(request));
  });

  app.post("/sync", async (request) => {
    emptyBodySchema.parse(request.body ?? {});
    return syncKnowledge(userIdOf(request));
  });

  /* -------------------------- Mitschnitt / Destillat ------------------------ */

  app.get("/notes/:noteId", async (request) => {
    const { noteId } = request.params as { noteId: string };
    return getMitschnittNoteView(userIdOf(request), noteId);
  });

  app.post("/notes/:noteId/evaluate", async (request) => {
    emptyBodySchema.parse(request.body ?? {});
    const { noteId } = request.params as { noteId: string };
    return evaluateNote(userIdOf(request), noteId);
  });

  app.patch("/notes/:noteId/distillate/units/:unitId", async (request) => {
    const { noteId, unitId } = request.params as { noteId: string; unitId: string };
    const input = unitPatchSchema.parse(request.body ?? {});
    return updateDistillateUnit(userIdOf(request), noteId, unitId, input);
  });

  app.get("/source", async (request) => {
    const query = sourceQuerySchema.parse(request.query ?? {});
    return getKnowledgeSourceView(userIdOf(request), query.key);
  });

  /* ----------------------------- To-do-Vorschläge --------------------------- */

  app.get("/task-suggestions", async (request) => {
    return listTaskSuggestions(userIdOf(request));
  });

  app.get("/task-suggestions/count", async (request) => {
    const query = taskSuggestionCountQuerySchema.parse(request.query ?? {});
    return getTaskSuggestionCount(userIdOf(request), query.sourceKey);
  });

  app.post("/task-suggestions/retry", async (request) => {
    const input = taskSuggestionRetrySchema.parse(request.body ?? {});
    return retryFailedTaskSuggestions(userIdOf(request), input.sourceKey);
  });

  app.post("/task-suggestions/:id/accept", async (request) => {
    const input = taskSuggestionAcceptSchema.parse(request.body ?? {});
    const { id } = request.params as { id: string };
    return acceptTaskSuggestion(userIdOf(request), id, input);
  });

  app.post("/task-suggestions/:id/reject", async (request) => {
    emptyBodySchema.parse(request.body ?? {});
    const { id } = request.params as { id: string };
    return rejectTaskSuggestion(userIdOf(request), id);
  });

  /* --------------------------------- KI-Wiki -------------------------------- */

  app.get("/wiki/page", async (request) => {
    const query = wikiPageQuerySchema.parse(request.query ?? {});
    return getAiWikiPageView(userIdOf(request), query.path);
  });

  app.post("/wiki/build", async (request) => {
    const input = buildWikiSchema.parse(request.body ?? {});
    return buildAiWiki(userIdOf(request), input);
  });

  /* ------------------------------- Korrekturen ------------------------------ */

  app.post("/corrections", async (request) => {
    const input = correctionSchema.parse(request.body ?? {});
    return proposeKnowledgeCorrection(userIdOf(request), {
      pagePath: input.pagePath,
      mode: input.mode,
      blockId: input.blockId,
      selectedText: input.selectedText,
      feedback: input.feedback,
      userEvidence: input.userEvidence,
    });
  });

  app.post("/corrections/:id/accept", async (request) => {
    emptyBodySchema.parse(request.body ?? {});
    const { id } = request.params as { id: string };
    return acceptKnowledgeCorrection(userIdOf(request), id);
  });

  app.post("/corrections/:id/reject", async (request) => {
    emptyBodySchema.parse(request.body ?? {});
    const { id } = request.params as { id: string };
    return rejectKnowledgeCorrection(userIdOf(request), id);
  });

  app.get("/corrections", async (request) => {
    const query = correctionsQuerySchema.parse(request.query ?? {});
    return listKnowledgeCorrections(userIdOf(request), query.pagePath);
  });

  /* ---------------------------------- Graph --------------------------------- */

  app.get("/graph", async (request) => {
    const query = graphQuerySchema.parse(request.query ?? {});
    const types = query.types
      ? query.types
          .split(",")
          .map((type) => type.trim())
          .filter((type) => type.length > 0)
      : undefined;
    return getKnowledgeGraph(userIdOf(request), {
      focusPath: query.focusPath,
      focus: query.focus,
      depth: query.depth,
      types,
      source: query.source,
      from: query.from,
      to: query.to,
    });
  });
}
