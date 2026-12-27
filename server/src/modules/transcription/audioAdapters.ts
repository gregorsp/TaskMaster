import { readFile } from "node:fs/promises";
import path from "node:path";
import { config } from "../../config.js";
import { AudioFailure } from "./audioFailure.js";

/**
 * Server-Adapter für die Audio-Transkription (Phase 4):
 * - SAIA Whisper (GWDG): `POST https://saia.gwdg.de/v1/audio/transcriptions`,
 *   `whisper-large-v3`, Fallback `whisper-large-v2` nur bei nachweislich nicht
 *   verfügbarem Modell, `verbose_json` mit Segmenten/Speaker.
 * - Lokaler OpenAI-kompatibler Sidecar: `POST <endpoint>/audio/transcriptions`,
 *   kein Cloud-Fallback, kein API-Key des Nutzers.
 *
 * Beide Adapter liefern Segmente in Sekunden → Millisekunden der *gesendeten*
 * ASR-Datei; die Rückabbildung auf das Original übernimmt die Queue anhand der
 * Trim-Intervalle. Fehlermeldungen enthalten niemals Schlüssel oder Roh-Bodies.
 */

export type RemoteAudioBackend = "saia" | "local";

export interface AsrSegment {
  startMs: number;
  endMs: number;
  text: string;
  speaker?: string | null;
}

export interface AsrResult {
  segments: AsrSegment[];
  text: string;
  language: string | null;
  model: string;
  providerRequestId: string | null;
  backend: RemoteAudioBackend;
  durationSec: number | null;
}

export const SAIA_AUDIO_URL = "https://saia.gwdg.de/v1/audio/transcriptions";
export const SAIA_AUDIO_MODELS = ["whisper-large-v3", "whisper-large-v2"] as const;

export interface SaiaTranscribeOptions {
  apiKey: string;
  filePath: string;
  mimeType: string;
  language: string | null;
  prompt: string | null;
  diarize: boolean;
  /** Wird vor jedem HTTP-Aufruf aufgerufen (globales Token-Bucket + Tagesbudget). */
  acquire?: () => Promise<void>;
  timeoutMs?: number;
}

export interface LocalTranscribeOptions {
  endpoint: string;
  model: string;
  filePath: string;
  mimeType: string;
  language: string | null;
  prompt: string | null;
  timeoutMs?: number;
}

interface RawResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000));
  return undefined;
}

function extractErrorMessage(bodyText: string): string {
  if (!bodyText) return "";
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: string } | string;
      detail?: string;
      message?: string;
    };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error && typeof parsed.error.message === "string") return parsed.error.message;
    if (typeof parsed.detail === "string") return parsed.detail;
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
    // kein JSON
  }
  return bodyText.slice(0, 300);
}

function sanitizeMessage(message: string): string {
  return message
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, "[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._-]{6,}/gi, "Bearer [redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

function failureFromResponse(backend: RemoteAudioBackend, response: RawResponse, model: string): AudioFailure {
  const detail = sanitizeMessage(extractErrorMessage(response.text));
  if (response.status === 429) {
    const shouldRetryHeader = response.headers.get("x-should-retry");
    const retryAfterSec = parseRetryAfter(response.headers.get("retry-after"));
    return new AudioFailure({
      code: "AUDIO_RATE_LIMITED",
      message:
        backend === "saia"
          ? "Der Audio-Dienst hat das Anfrage-Limit erreicht. Bitte später erneut versuchen."
          : "Der lokale Transkriptionsdienst ist gerade überlastet. Bitte später erneut versuchen.",
      retryable: shouldRetryHeader !== "false",
      retryAfterSec,
      httpStatus: 429,
    });
  }
  if (response.status === 401 || response.status === 403) {
    return new AudioFailure({
      code: "AUDIO_AUTH_FAILED",
      message:
        backend === "saia"
          ? "Der GWDG-API-Schlüssel wurde vom Audio-Dienst abgelehnt. Bitte in den Einstellungen prüfen."
          : "Der lokale Transkriptionsdienst hat die Anfrage abgelehnt (Authentifizierung).",
      retryable: false,
      httpStatus: response.status,
    });
  }
  if (response.status >= 500) {
    return new AudioFailure({
      code: "AUDIO_UPSTREAM_ERROR",
      message: `Der Transkriptionsdienst meldet einen Serverfehler (${response.status}).`,
      retryable: true,
      httpStatus: response.status,
    });
  }
  return new AudioFailure({
    code: "AUDIO_UPSTREAM_REJECTED",
    message: sanitizeMessage(
      `Transkription wurde abgelehnt (${response.status}${detail ? `: ${detail}` : ""}).`
    ),
    retryable: false,
    httpStatus: response.status,
  });
}

async function sendRequest(url: string, headers: Record<string, string>, form: FormData, timeoutMs: number): Promise<RawResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: form,
      signal: controller.signal,
    });
    const text = await response.text();
    return { status: response.status, ok: response.ok, headers: response.headers, text };
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === "AbortError" || name === "TimeoutError") {
      throw new AudioFailure({
        code: "AUDIO_TIMEOUT",
        message: "Die Transkription hat zu lange gedauert und wurde abgebrochen.",
        retryable: true,
      });
    }
    throw new AudioFailure({
      code: "AUDIO_NETWORK_ERROR",
      message: "Der Transkriptionsdienst ist nicht erreichbar.",
      retryable: true,
    });
  } finally {
    clearTimeout(timer);
  }
}

function parseAsrJson(
  json: Record<string, unknown>,
  backend: RemoteAudioBackend,
  model: string,
  providerRequestId: string | null
): AsrResult {
  const language = typeof json.language === "string" ? json.language : null;
  const durationSec = typeof json.duration === "number" && Number.isFinite(json.duration) ? json.duration : null;
  const rawSegments = Array.isArray(json.segments) ? json.segments : [];
  const segments: AsrSegment[] = [];
  for (const entry of rawSegments) {
    if (!entry || typeof entry !== "object") continue;
    const segment = entry as { start?: unknown; end?: unknown; text?: unknown; speaker?: unknown };
    if (typeof segment.start !== "number" || typeof segment.end !== "number") continue;
    const speaker = typeof segment.speaker === "string" && segment.speaker.trim() ? segment.speaker.trim() : null;
    let text = typeof segment.text === "string" ? segment.text.trim() : "";
    if (speaker) {
      // SAIA stellt bei diarize=true teils Speaker-Prefixe in den Text; nicht doppelt anzeigen.
      text = text.replace(/^SPEAKER_\d+:\s*/i, "").trim();
    }
    if (!text) continue;
    const startMs = Math.max(0, Math.round(segment.start * 1000));
    const endMs = Math.max(startMs, Math.round(segment.end * 1000));
    segments.push({ startMs, endMs, text, speaker });
  }
  const text = typeof json.text === "string" ? json.text.trim() : segments.map((segment) => segment.text).join(" ");
  if (segments.length === 0 && text) {
    const endMs = durationSec !== null ? Math.max(0, Math.round(durationSec * 1000)) : 0;
    segments.push({ startMs: 0, endMs, text, speaker: null });
  }
  return {
    segments,
    text,
    language,
    model,
    providerRequestId,
    backend,
    durationSec,
  };
}

function shouldFallbackToV2(status: number, errorText: string): boolean {
  if (![400, 404, 409, 422].includes(status)) return false;
  if (!/model/i.test(errorText)) return false;
  return /not\s*found|unavailable|unavailable|does\s*not\s*exist|invalid|unsupported|not\s*available|no\s*such/i.test(errorText);
}

async function transcribeSaiaWithModel(
  options: SaiaTranscribeOptions,
  model: string
): Promise<{ response: RawResponse }> {
  if (options.acquire) await options.acquire();
  const buffer = await readFile(options.filePath);
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: options.mimeType }), path.basename(options.filePath));
  form.append("model", model);
  form.append("response_format", "verbose_json");
  if (options.language && options.language !== "auto") form.append("language", options.language);
  if (options.prompt) form.append("prompt", options.prompt);
  form.append("diarize", options.diarize ? "true" : "false");
  const response = await sendRequest(
    SAIA_AUDIO_URL,
    { authorization: `Bearer ${options.apiKey}`, accept: "application/json" },
    form,
    options.timeoutMs ?? config.aiRequestTimeoutMs
  );
  return { response };
}

/** Transkribiert über SAIA Whisper mit v3→v2-Fallback nur bei Modell-Nichtverfügbarkeit. */
export async function transcribeSaia(options: SaiaTranscribeOptions): Promise<AsrResult> {
  if (!options.apiKey) {
    throw new AudioFailure({
      code: "AI_KEY_MISSING",
      message: "Für SAIA Whisper ist ein eigener GWDG-API-Schlüssel nötig.",
      retryable: false,
    });
  }
  const first = await transcribeSaiaWithModel(options, SAIA_AUDIO_MODELS[0]);
  let usedModel: string = SAIA_AUDIO_MODELS[0];
  let response = first.response;

  if (!response.ok) {
    if (shouldFallbackToV2(response.status, response.text)) {
      const second = await transcribeSaiaWithModel(options, SAIA_AUDIO_MODELS[1]);
      response = second.response;
      usedModel = SAIA_AUDIO_MODELS[1];
    }
  }
  if (!response.ok) {
    throw failureFromResponse("saia", response, usedModel);
  }
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(response.text) as Record<string, unknown>;
  } catch {
    throw new AudioFailure({
      code: "AUDIO_RESPONSE_INVALID",
      message: "Der Audio-Dienst hat eine unlesbare Antwort geliefert.",
      retryable: true,
    });
  }
  const providerRequestId =
    response.headers.get("x-request-id") ?? (typeof json.request_id === "string" ? json.request_id : null);
  return parseAsrJson(json, "saia", usedModel, providerRequestId);
}

function localAudioUrl(endpoint: string): string {
  const base = endpoint.replace(/\/+$/, "");
  return base.endsWith("/audio/transcriptions") ? base : `${base}/audio/transcriptions`;
}

/** Transkribiert über einen lokalen OpenAI-kompatiblen Sidecar (kein Cloud-Fallback). */
export async function transcribeLocal(options: LocalTranscribeOptions): Promise<AsrResult> {
  const buffer = await readFile(options.filePath);
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: options.mimeType }), path.basename(options.filePath));
  form.append("model", options.model);
  form.append("response_format", "verbose_json");
  if (options.language && options.language !== "auto") form.append("language", options.language);
  if (options.prompt) form.append("prompt", options.prompt);

  const response = await sendRequest(
    localAudioUrl(options.endpoint),
    { accept: "application/json" },
    form,
    options.timeoutMs ?? config.aiRequestTimeoutMs
  );
  if (!response.ok) {
    throw failureFromResponse("local", response, options.model);
  }
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(response.text) as Record<string, unknown>;
  } catch {
    throw new AudioFailure({
      code: "AUDIO_RESPONSE_INVALID",
      message: "Der lokale Transkriptionsdienst hat eine unlesbare Antwort geliefert.",
      retryable: true,
    });
  }
  const providerRequestId =
    response.headers.get("x-request-id") ?? (typeof json.request_id === "string" ? json.request_id : null);
  return parseAsrJson(json, "local", options.model, providerRequestId);
}

/** Für Tests/Queue: einheitlicher Dispatcher. */
export async function transcribeRemoteAudio(
  backend: RemoteAudioBackend,
  options:
    | ({ backend: "saia" } & SaiaTranscribeOptions)
    | ({ backend: "local" } & LocalTranscribeOptions)
): Promise<AsrResult> {
  if (backend === "saia") {
    const saia = options as { backend: "saia" } & SaiaTranscribeOptions;
    return transcribeSaia(saia);
  }
  return transcribeLocal(options as { backend: "local" } & LocalTranscribeOptions);
}
