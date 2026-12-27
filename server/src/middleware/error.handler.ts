import { FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";

export function errorHandler(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof ZodError) {
    return reply.status(400).send({
      error: {
        code: "VALIDATION_ERROR",
        message: "Validation failed",
        details: error.errors,
      },
    });
  }

  const err = error as { statusCode?: number; message?: string; code?: string; retryAfterSec?: number };

  if (err.statusCode === 429) {
    if (typeof err.retryAfterSec === "number" && err.retryAfterSec > 0) {
      reply.header("Retry-After", String(Math.ceil(err.retryAfterSec)));
    }
    return reply.status(429).send({
      error: { code: err.code || "RATE_LIMITED", message: err.message || "Too many requests" },
    });
  }

  const statusCode = err.statusCode || 500;
  // Erwartete Client-Fehler (404, 409 …) sind keine "unhandled errors" und
  // würden sonst bei jedem abgelehnten Schreibversuch das Log fluten.
  // KI-Fehler sind erwartbare Upstream-/Konfigurationsfehler und werden dem
  // Client bereits sicher gemeldet; sie sollen das Log nicht als Stacktrace fluten.
  if (statusCode >= 500 && !(err.code ?? "").startsWith("AI_")) console.error("Unhandled error:", error);

  return reply.status(statusCode).send({
    error: {
      code: err.code || "INTERNAL_ERROR",
      message: err.message || "Internal server error",
    },
  });
}
