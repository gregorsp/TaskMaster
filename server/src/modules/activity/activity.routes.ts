import type { FastifyInstance } from "fastify";
import { authGuard } from "../../middleware/auth.hooks.js";
import { getUserActivities } from "./activity.service.js";

/**
 * Owner-only API für den user-weiten Aktivitätsstatus unter `/api/activity`.
 *
 * Liefert ausschließlich die Aktivitäten des angemeldeten Nutzers
 * (`request.user.id`) – es gibt keine Admin-/scope-all-Variante und keine
 * Annahme einer Nutzer-ID aus Query/Pfad. Die Antwort ist bewusst schlank,
 * damit die Clients sie alle ~2,5 s abfragen können:
 *
 * ```json
 * { "activities": [ { "key": "…", "area": "wiki", "label": "…", "startedAt": "…" } ] }
 * ```
 */
export async function activityRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authGuard);

  app.get("/", async (request) => {
    const userId = (request.user as { id: string }).id;
    return { activities: getUserActivities(userId) };
  });
}
