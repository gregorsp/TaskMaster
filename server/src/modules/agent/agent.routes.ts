import { FastifyInstance, FastifyReply } from "fastify";
import { authGuard } from "../../middleware/auth.hooks.js";
import { AgentToolError } from "./agent.errors.js";
import { runAgentChat } from "./agent.chat.js";
import {
  confirmAgentProposal,
  getAgentProposal,
  listAgentProposals,
  rejectAgentProposal,
} from "./agent.proposals.js";
import { rejectProposalInputSchema } from "./agent.schema.js";

/**
 * Task-Agent-API (owner-only).
 *
 * - `POST /api/agent/chat` führt einen Dialogzug mit Werkzeug-Loop aus.
 * - `GET /api/agent/proposals` / `:id` liefern Vorschläge mit serverseitigem Diff.
 * - `POST /api/agent/proposals/:id/confirm` ist der einzige Schreibweg und
 *   wird ausschließlich vom angemeldeten Nutzer in der Web-Oberfläche
 *   ausgelöst – niemals vom Modell.
 *
 * Die Nutzer-ID stammt immer aus `request.user`. Es gibt keine Admin-Sicht und
 * keine `userId`-Parameter.
 */
export async function agentRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authGuard);

  function sendAgentError(reply: FastifyReply, error: unknown) {
    if (error instanceof AgentToolError) {
      return reply
        .status(error.statusCode ?? 400)
        .send({ error: { code: error.code, message: error.message } });
    }
    throw error;
  }

  app.post("/chat", async (request, reply) => {
    const user = request.user as { id: string };
    try {
      return await runAgentChat(user.id, request.body ?? {});
    } catch (error) {
      return sendAgentError(reply, error);
    }
  });

  app.get("/proposals", async (request, reply) => {
    const user = request.user as { id: string };
    const query = (request.query ?? {}) as { limit?: string };
    const parsedLimit = query.limit !== undefined && /^\d+$/.test(query.limit) ? Number(query.limit) : undefined;
    try {
      return listAgentProposals(user.id, { limit: parsedLimit });
    } catch (error) {
      return sendAgentError(reply, error);
    }
  });

  app.get("/proposals/:id", async (request, reply) => {
    const user = request.user as { id: string };
    const { id } = request.params as { id: string };
    try {
      return getAgentProposal(user.id, id);
    } catch (error) {
      return sendAgentError(reply, error);
    }
  });

  app.post("/proposals/:id/confirm", async (request, reply) => {
    const user = request.user as { id: string };
    const { id } = request.params as { id: string };
    try {
      return confirmAgentProposal(user.id, id, request.body ?? {});
    } catch (error) {
      return sendAgentError(reply, error);
    }
  });

  app.post("/proposals/:id/reject", async (request, reply) => {
    const user = request.user as { id: string };
    const { id } = request.params as { id: string };
    try {
      rejectProposalInputSchema.parse(request.body ?? {});
      return rejectAgentProposal(user.id, id);
    } catch (error) {
      return sendAgentError(reply, error);
    }
  });
}
