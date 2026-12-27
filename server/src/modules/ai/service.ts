import { resolveAiProvider } from "./keyStore.js";
import { resolveModelForRequest } from "./models.js";
import { submitAiRequest } from "./queue.js";
import { AiFailure, type AiChatRequest, type AiChatResult } from "./types.js";

const MAX_OUTPUT_TOKENS = 8192;

/**
 * Hochrangiger Einstieg für alle KI-Aufrufe: ermittelt den vom Nutzer
 * gewählten Anbieter (oder den expliziten Override), prüft dessen Schlüssel und
 * schiebt den Auftrag durch die persistente Queue.
 */
export async function completeForUser(userId: string, request: AiChatRequest): Promise<AiChatResult> {
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    throw new AiFailure({
      code: "AI_INVALID_REQUEST",
      httpStatus: 400,
      message: "Eine KI-Anfrage braucht mindestens eine Nachricht.",
    });
  }
  const maxTokens = request.maxTokens ?? 1024;
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_OUTPUT_TOKENS) {
    throw new AiFailure({
      code: "AI_INVALID_REQUEST",
      httpStatus: 400,
      message: `maxTokens muss zwischen 1 und ${MAX_OUTPUT_TOKENS} liegen.`,
    });
  }
  if (request.temperature !== undefined && (!Number.isFinite(request.temperature) || request.temperature < 0 || request.temperature > 2)) {
    throw new AiFailure({
      code: "AI_INVALID_REQUEST",
      httpStatus: 400,
      message: "temperature muss zwischen 0 und 2 liegen.",
    });
  }

  const provider = resolveAiProvider(userId, request.provider ?? null);
  const resolvedModel = resolveModelForRequest(
    userId,
    provider,
    request.purpose,
    Boolean(request.tools?.length)
  );
  return submitAiRequest({
    userId,
    provider,
    request: {
      ...request,
      maxTokens,
      provider,
      ...(resolvedModel ? { model: resolvedModel } : {}),
    },
  });
}
