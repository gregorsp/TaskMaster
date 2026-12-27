import { eq } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { recordings, transcriptionJobs, userAudioSettings } from "../../db/schema.js";
import { getAiKeyFlags } from "../ai/keyStore.js";
import { VaultError } from "../vault/vault.types.js";
import type { AudioBackend, AudioPrivacy, RecordingRow } from "../vault/vault.audio.js";

/**
 * Audio-Einstellungen pro Nutzer (Phase 4).
 *
 * Backends: `saia` (GWDG Whisper, Cloud, Default sobald ein GWDG-Key existiert),
 * `local` (OpenAI-kompatibler Sidecar im lokalen Netz) und `parakeet` (bestehender
 * lokaler Weg, nur Ogg/WebM, nur wenn ausdrücklich aktiviert – bzw. automatischer
 * Fallback für Bestandsnutzer ohne GWDG-Key).
 *
 * „Nur lokal“ ist ein harter Deckel: `privacy = "local_only"` verbietet `saia`
 * dauerhaft; ein Wechsel von `local_only` zu `cloud` wird abgelehnt.
 */

export interface AudioSettings {
  backend: AudioBackend;
  localEndpoint: string | null;
  localModel: string;
  diarize: boolean;
  parakeetEnabled: boolean;
  prompt: string | null;
}

export const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  backend: "saia",
  localEndpoint: null,
  localModel: "whisper-1",
  diarize: true,
  parakeetEnabled: false,
  prompt: null,
};

export interface AudioSettingsResponse {
  settings: AudioSettings;
  hasGwdgKey: boolean;
  availableBackends: AudioBackend[];
}

const BACKENDS: AudioBackend[] = ["saia", "local", "parakeet"];

export function hasGwdgKey(userId: string): boolean {
  return getAiKeyFlags(userId).gwdg;
}

function storedRow(userId: string) {
  return getDb().select().from(userAudioSettings).where(eq(userAudioSettings.userId, userId)).get();
}

/** Effektive Einstellungen inklusive Defaults (SAIA nur bei vorhandenem GWDG-Key). */
export function getAudioSettings(userId: string): AudioSettings {
  const row = storedRow(userId);
  const fallbackBackend: AudioBackend = hasGwdgKey(userId) ? "saia" : "parakeet";
  if (!row) {
    return { ...DEFAULT_AUDIO_SETTINGS, backend: fallbackBackend };
  }
  return {
    backend: BACKENDS.includes(row.backend as AudioBackend) ? (row.backend as AudioBackend) : fallbackBackend,
    localEndpoint: row.localEndpoint,
    localModel: row.localModel || DEFAULT_AUDIO_SETTINGS.localModel,
    diarize: row.diarize,
    parakeetEnabled: row.parakeetEnabled,
    prompt: row.prompt,
  };
}

function availableBackends(userId: string, settings: AudioSettings): AudioBackend[] {
  const available: AudioBackend[] = [];
  if (hasGwdgKey(userId)) available.push("saia");
  if (settings.localEndpoint) available.push("local");
  if (settings.parakeetEnabled) available.push("parakeet");
  return available;
}

export function getAudioSettingsResponse(userId: string): AudioSettingsResponse {
  const settings = getAudioSettings(userId);
  return { settings, hasGwdgKey: hasGwdgKey(userId), availableBackends: availableBackends(userId, settings) };
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return true;
  if (/^127\./.test(host)) return true;
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  // Link-Local/Metadaten (169.254.x.x) und öffentliche Ziele sind ausgeschlossen.
  if (/^169\.254\./.test(host)) return false;
  // Docker-Service-Namen / kurze Hostnamen ohne Punkt
  if (!host.includes(".")) return true;
  if (/\.(local|lan|internal|home\.arpa|localhost)$/.test(host)) return true;
  return false;
}

/**
 * Normalisiert und validiert den Sidecar-Endpunkt. Nur http(s), keine Zugangsdaten,
 * keine Query/Fragmente und nur lokale/private Hosts (kein SSRF ins öffentliche Netz
 * oder zu Cloud-Metadaten).
 */
export function normalizeLocalEndpoint(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 300) {
    throw new VaultError(400, "AUDIO_LOCAL_ENDPOINT_INVALID", "Der lokale Endpunkt ist zu lang.");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new VaultError(400, "AUDIO_LOCAL_ENDPOINT_INVALID", "Der lokale Endpunkt ist keine gültige URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new VaultError(400, "AUDIO_LOCAL_ENDPOINT_INVALID", "Der lokale Endpunkt muss http:// oder https:// verwenden.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new VaultError(
      400,
      "AUDIO_LOCAL_ENDPOINT_INVALID",
      "Der lokale Endpunkt darf keine Zugangsdaten, Query-Parameter oder Fragmente enthalten."
    );
  }
  if (!isPrivateHost(url.hostname)) {
    throw new VaultError(
      400,
      "AUDIO_LOCAL_ENDPOINT_INVALID",
      "Der lokale Sidecar muss auf localhost oder einem lokalen/privaten Hostnamen laufen."
    );
  }
  return trimmed.replace(/\/+$/, "");
}

export interface AudioSettingsInput {
  backend?: AudioBackend;
  localEndpoint?: string | null;
  localModel?: string;
  diarize?: boolean;
  parakeetEnabled?: boolean;
  prompt?: string | null;
}

export function saveAudioSettings(userId: string, input: AudioSettingsInput): AudioSettingsResponse {
  const current = getAudioSettings(userId);
  const next: AudioSettings = {
    backend: input.backend ?? current.backend,
    localEndpoint: input.localEndpoint !== undefined ? normalizeLocalEndpoint(input.localEndpoint) : current.localEndpoint,
    localModel: input.localModel !== undefined ? input.localModel.trim() : current.localModel,
    diarize: input.diarize ?? current.diarize,
    parakeetEnabled: input.parakeetEnabled ?? current.parakeetEnabled,
    prompt: input.prompt !== undefined ? (input.prompt === null ? null : input.prompt.trim() || null) : current.prompt,
  };

  if (!BACKENDS.includes(next.backend)) {
    throw new VaultError(400, "AUDIO_BACKEND_INVALID", "Unbekanntes Audio-Backend.");
  }
  if (!next.localModel) next.localModel = DEFAULT_AUDIO_SETTINGS.localModel;
  if (next.prompt && next.prompt.length > 500) {
    throw new VaultError(400, "AUDIO_PROMPT_TOO_LONG", "Der Vokabular-Prompt darf höchstens 500 Zeichen lang sein.");
  }
  if (next.backend === "saia" && !hasGwdgKey(userId)) {
    throw new VaultError(
      400,
      "AI_KEY_MISSING",
      "Für SAIA Whisper ist ein eigener GWDG-API-Schlüssel nötig. Bitte in den Einstellungen hinterlegen."
    );
  }
  if (next.backend === "local" && !next.localEndpoint) {
    throw new VaultError(
      400,
      "AUDIO_LOCAL_ENDPOINT_REQUIRED",
      "Für den lokalen Sidecar muss zuerst ein Endpunkt konfiguriert werden."
    );
  }
  if (next.backend === "parakeet" && !next.parakeetEnabled) {
    throw new VaultError(
      400,
      "AUDIO_PARAKEET_DISABLED",
      "Parakeet ist standardmäßig inaktiv. Bitte zuerst ausdrücklich aktivieren."
    );
  }

  const now = new Date();
  getDb()
    .insert(userAudioSettings)
    .values({
      userId,
      backend: next.backend,
      localEndpoint: next.localEndpoint,
      localModel: next.localModel,
      diarize: next.diarize,
      parakeetEnabled: next.parakeetEnabled,
      prompt: next.prompt,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: userAudioSettings.userId,
      set: {
        backend: next.backend,
        localEndpoint: next.localEndpoint,
        localModel: next.localModel,
        diarize: next.diarize,
        parakeetEnabled: next.parakeetEnabled,
        prompt: next.prompt,
        updatedAt: now,
      },
    })
    .run();
  return getAudioSettingsResponse(userId);
}

export function isParakeetCompatibleMime(mimeType: string): boolean {
  return /ogg|webm/i.test(mimeType) && !/mp4|m4a|aac|mpeg|mp3|wav|flac/i.test(mimeType);
}

function assertBackendUsableForNewRecording(
  userId: string,
  backend: AudioBackend,
  mimeType: string,
  explicit: boolean
): void {
  if (backend === "saia" && !hasGwdgKey(userId)) {
    throw new VaultError(400, "AI_KEY_MISSING", "Für SAIA Whisper ist ein eigener GWDG-API-Schlüssel nötig.");
  }
  if (backend === "local" && !getAudioSettings(userId).localEndpoint) {
    throw new VaultError(400, "AUDIO_LOCAL_ENDPOINT_REQUIRED", "Für den lokalen Sidecar ist kein Endpunkt konfiguriert.");
  }
  if (backend === "parakeet") {
    if (explicit && !getAudioSettings(userId).parakeetEnabled) {
      throw new VaultError(400, "AUDIO_PARAKEET_DISABLED", "Parakeet ist nicht aktiviert.");
    }
    if (!isParakeetCompatibleMime(mimeType)) {
      throw new VaultError(
        400,
        "AUDIO_BACKEND_INCOMPATIBLE",
        "Parakeet unterstützt nur Ogg/WebM. Bitte GWDG-Key hinterlegen, lokalen Sidecar konfigurieren oder ein kompatibles Format verwenden."
      );
    }
  }
}

export interface NewRecordingAudio {
  backend: AudioBackend;
  privacy: AudioPrivacy;
}

/** Leitet Backend und Privacy für eine neue Aufnahme aus den Nutzereinstellungen ab. */
export function resolveNewRecordingAudio(
  userId: string,
  mimeType: string,
  override?: { backend?: AudioBackend; privacy?: AudioPrivacy }
): NewRecordingAudio {
  const settings = getAudioSettings(userId);
  let backend: AudioBackend = override?.backend ?? settings.backend;

  if (override?.backend) {
    assertBackendUsableForNewRecording(userId, backend, mimeType, true);
  } else {
    // Automatische Defaults: SAIA nur mit GWDG-Key, lokaler Sidecar nur mit Endpunkt;
    // sonst bestehender lokaler Parakeet-Weg (nur Ogg/WebM).
    if (backend === "saia" && !hasGwdgKey(userId)) backend = "parakeet";
    if (backend === "local" && !settings.localEndpoint) backend = "parakeet";
    if (backend === "parakeet") {
      if (!isParakeetCompatibleMime(mimeType)) {
        if (hasGwdgKey(userId)) backend = "saia";
        else if (settings.localEndpoint) backend = "local";
        else {
          throw new VaultError(
            400,
            "AUDIO_BACKEND_INCOMPATIBLE",
            "Für dieses Audioformat ist ein GWDG-Key (SAIA) oder ein lokaler Sidecar nötig; Parakeet unterstützt nur Ogg/WebM."
          );
        }
      }
    }
  }

  const privacy: AudioPrivacy = override?.privacy ?? (backend === "saia" ? "cloud" : "local_only");
  if (privacy === "local_only" && backend === "saia") {
    throw new VaultError(
      400,
      "AUDIO_LOCAL_ONLY",
      "Für „Nur lokal“ muss ein lokales Backend (Parakeet oder lokaler Sidecar) gewählt werden."
    );
  }
  return { backend, privacy };
}

/** Setzt Backend/Privacy einer Aufnahme; „local_only“ lässt sich nicht zu „cloud“ öffnen. */
export function updateRecordingTranscriptionSettings(
  userId: string,
  recordingId: string,
  patch: { backend?: AudioBackend; privacy?: AudioPrivacy }
): { id: string; backend: AudioBackend; privacy: AudioPrivacy; jobReset: boolean } {
  const db = getDb();
  const recording = db.select().from(recordings).where(eq(recordings.id, recordingId)).get();
  if (!recording || recording.userId !== userId) {
    throw new VaultError(404, "NOT_FOUND", "Aufnahme nicht gefunden.");
  }
  if (patch.backend !== undefined && !BACKENDS.includes(patch.backend)) {
    throw new VaultError(400, "AUDIO_BACKEND_INVALID", "Unbekanntes Audio-Backend.");
  }
  if (patch.privacy !== undefined && patch.privacy !== "cloud" && patch.privacy !== "local_only") {
    throw new VaultError(400, "AUDIO_PRIVACY_INVALID", "Unbekannte Datenschutzstufe.");
  }

  const currentBackend = (BACKENDS.includes(recording.backend as AudioBackend) ? recording.backend : "parakeet") as AudioBackend;
  const currentPrivacy = (recording.privacy === "cloud" ? "cloud" : "local_only") as AudioPrivacy;
  const backend = patch.backend ?? currentBackend;
  const privacy = patch.privacy ?? currentPrivacy;

  if (currentPrivacy === "local_only" && privacy === "cloud") {
    throw new VaultError(
      409,
      "AUDIO_PRIVACY_LOCKED",
      "Diese Aufnahme ist dauerhaft auf „Nur lokal“ festgelegt und kann nicht an einen Cloud-Anbieter gegeben werden."
    );
  }
  if (privacy === "local_only" && backend === "saia") {
    throw new VaultError(
      400,
      "AUDIO_LOCAL_ONLY",
      "Für „Nur lokal“ muss ein lokales Backend (Parakeet oder lokaler Sidecar) gewählt werden."
    );
  }
  if (backend !== currentBackend) {
    const settings = getAudioSettings(userId);
    if (backend === "saia" && !hasGwdgKey(userId)) {
      throw new VaultError(400, "AI_KEY_MISSING", "Für SAIA Whisper ist ein eigener GWDG-API-Schlüssel nötig.");
    }
    if (backend === "local" && !settings.localEndpoint) {
      throw new VaultError(400, "AUDIO_LOCAL_ENDPOINT_REQUIRED", "Für den lokalen Sidecar ist kein Endpunkt konfiguriert.");
    }
    if (backend === "parakeet") {
      if (!settings.parakeetEnabled) {
        throw new VaultError(400, "AUDIO_PARAKEET_DISABLED", "Parakeet ist nicht aktiviert.");
      }
      if (!isParakeetCompatibleMime(recording.mimeType)) {
        throw new VaultError(400, "AUDIO_BACKEND_INCOMPATIBLE", "Parakeet unterstützt nur Ogg/WebM.");
      }
    }
  }

  const changed = backend !== currentBackend || privacy !== currentPrivacy;
  if (!changed) {
    return { id: recording.id, backend, privacy, jobReset: false };
  }

  let jobReset = false;
  db.transaction((tx) => {
    tx.update(recordings).set({ backend, privacy }).where(eq(recordings.id, recording.id)).run();
    const job = tx.select().from(transcriptionJobs).where(eq(transcriptionJobs.recordingId, recording.id)).get();
    if (job) {
      // Revision hochzählen: ein noch laufender Worker/Client darf sein Ergebnis
      // nicht mehr schreiben. Der Job wird für das neue Backend neu eingereiht.
      tx.update(transcriptionJobs)
        .set({
          status: "pending",
          attempts: 0,
          error: null,
          claimedBy: null,
          leaseUntil: null,
          progressMs: 0,
          startedAt: null,
          finishedAt: null,
          engine: null,
          epoch: job.epoch + 1,
          updatedAt: new Date(),
        })
        .where(eq(transcriptionJobs.id, job.id))
        .run();
      jobReset = true;
    }
  });
  return { id: recording.id, backend, privacy, jobReset };
}

/** Prüft, ob ein (Remote-)Job für das aktuelle Backend/Privacy noch verarbeitet werden darf. */
export function assertRecordingAllowedForBackend(recording: RecordingRow, backend: AudioBackend): boolean {
  if (recording.backend !== backend) return false;
  if (recording.privacy === "local_only" && backend === "saia") return false;
  return true;
}
