/**
 * Fachlicher Fehler eines Task-Agent-Werkzeugs. Wird dem Modell als
 * strukturiertes Werkzeugergebnis zurückgegeben (nie als ungeprüfter
 * Stacktrace/HTTP-Fehler an den Client) und bei der Vorschlagsbestätigung
 * in einen Konflikt übersetzt.
 *
 * `statusCode` wird nur für die Proposal-HTTP-Routen gesetzt; im Tool-Loop
 * wird der Fehler unabhängig davon in `{ error: { code, message } }` übersetzt.
 */
export class AgentToolError extends Error {
  readonly code: string;
  readonly statusCode?: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    options?: { statusCode?: number; details?: Record<string, unknown> }
  ) {
    super(message);
    this.name = "AgentToolError";
    this.code = code;
    this.statusCode = options?.statusCode;
    this.details = options?.details;
  }
}

export function isAgentToolError(error: unknown): error is AgentToolError {
  return error instanceof AgentToolError;
}
