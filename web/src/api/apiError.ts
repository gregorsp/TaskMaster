/**
 * Einheitliche Fehlerauswertung für die API-Antwort `{ error: { code, message } }`.
 * Die Servermeldung hat Vorrang; Status-/Code-Fallbacks greifen nur, wenn keine
 * lesbare Meldung ankommt (z. B. Netzwerkfehler oder 429 mit Retry-After).
 */

export interface ApiErrorInfo {
  status: number | null;
  code: string | null;
  /** Servermeldung, sonst der übergebene Fallback. */
  message: string;
  serverMessage: string | null;
  retryAfterSec: number | null;
}

interface ApiErrorEnvelope {
  response?: {
    status?: number;
    data?: {
      error?: {
        code?: string;
        message?: string;
        retryAfter?: number;
        retryAfterSec?: number;
      };
      retryAfter?: number;
      retryAfterSec?: number;
    };
  };
}

export function parseApiError(err: unknown, fallback: string): ApiErrorInfo {
  const envelope = err as ApiErrorEnvelope | null | undefined;
  const response = envelope?.response;
  const apiError = response?.data?.error;
  const serverMessage = typeof apiError?.message === "string" ? apiError.message.trim() : "";
  const rawRetryAfter =
    apiError?.retryAfterSec ??
    apiError?.retryAfter ??
    response?.data?.retryAfterSec ??
    response?.data?.retryAfter;
  const retryAfterSec =
    typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
      ? Math.ceil(rawRetryAfter)
      : null;
  return {
    status: typeof response?.status === "number" ? response.status : null,
    code: typeof apiError?.code === "string" ? apiError.code : null,
    message: serverMessage || fallback,
    serverMessage: serverMessage || null,
    retryAfterSec,
  };
}

export function getApiErrorMessage(
  err: unknown,
  fallback: string,
  codeMessages: Record<string, string> = {}
): string {
  const info = parseApiError(err, fallback);
  if (info.serverMessage) return info.serverMessage;
  if (info.code && codeMessages[info.code]) return codeMessages[info.code];
  if (info.code === "AI_KEY_MISSING") {
    return "Kein KI-Schlüssel hinterlegt. Bitte KI-Anbieter und Schlüssel in den Einstellungen hinterlegen.";
  }
  if (info.code === "AI_PROVIDER_NOT_SET") {
    return "Es ist kein KI-Anbieter ausgewählt. Bitte KI-Anbieter und Schlüssel in den Einstellungen hinterlegen.";
  }
  if (info.status === 429 || info.code === "AI_RATE_LIMITED") {
    return info.retryAfterSec
      ? `Zu viele Anfragen – bitte in ${info.retryAfterSec} Sekunde${info.retryAfterSec === 1 ? "" : "n"} erneut versuchen.`
      : "Zu viele Anfragen – bitte einen Moment warten und erneut versuchen.";
  }
  if (info.status === null) {
    return "Netzwerkfehler – bitte Verbindung prüfen und erneut versuchen.";
  }
  if (info.status === 502 || info.status === 503 || info.status === 504) {
    return "Der Dienst ist derzeit nicht erreichbar. Bitte versuche es später erneut.";
  }
  return fallback;
}
