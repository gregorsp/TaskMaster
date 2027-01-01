import type { RecordingOwnerType } from "../api/notesApi";
import {
  createPendingRecordingId,
  getPendingRecordingUserId,
  savePendingRecording,
  uploadAudioBlobToServer,
  type PendingRecording,
} from "./recordingStore";

export type { RecordingOwnerType } from "../api/notesApi";

/**
 * MIME-Kaskade: WebM/Opus ist der kleinste gemeinsame Nenner für Chrome,
 * Firefox und Edge; MP4 ist der Fallback für Safari. Die Endung vergibt der
 * Server anhand des MIME-Typs (`audio/mp4` → `.m4a`).
 */
const MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"] as const;

const SECURE_CONTEXT_ERROR =
  "Aufnahmen sind nur über HTTPS oder localhost möglich. Bitte die App über eine sichere Verbindung öffnen.";
const BROWSER_UNSUPPORTED_ERROR = "Dieser Browser unterstützt keine Audioaufnahme.";
const NO_ACTIVE_RECORDING_ERROR = "Es läuft keine Aufnahme";
const EMPTY_PREFLIGHT_ERROR =
  "Die Testaufnahme lieferte keine Audiodaten. Bitte prüfe das Mikrofon und den Browser.";

const PREFLIGHT_DURATION_MS = 600;

/** Dieselben Aufnahmeeinstellungen für den Vorabtest und die echte Aufnahme. */
const AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  channelCount: 1,
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
};

export interface RecordingPreflightResult {
  mimeType: string;
  bytes: number;
  durationMs: number;
}

function errorName(error: unknown): string {
  if (error && typeof error === "object" && "name" in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string") return name;
  }
  return "";
}

/** Übersetzt Browser-Fehler in verständliche deutsche Meldungen für die UI. */
export function describeRecordingError(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : "";
  switch (errorName(error)) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      return "Mikrofonzugriff wurde abgelehnt. Bitte erlaube den Zugriff in den Browser-Einstellungen.";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "Kein Mikrofon gefunden. Bitte prüfe, ob ein Mikrofon verfügbar ist.";
    case "NotReadableError":
    case "TrackStartError":
      return "Das Mikrofon wird gerade von einer anderen App verwendet oder ist nicht verfügbar.";
    case "OverconstrainedError":
    case "ConstraintNotSatisfiedError":
      return "Das Mikrofon unterstützt die benötigte Aufnahmeeinstellung nicht.";
    case "NotSupportedError":
      return "Dieser Browser unterstützt das benötigte Audioformat nicht.";
    case "AbortError":
      return "Die Mikrofonaufnahme wurde vom Gerät abgebrochen.";
    case "SecurityError":
      return "Der Browser verweigert den Mikrofonzugriff in dieser Umgebung.";
    default:
      return message || "Die Audioaufnahme konnte nicht gestartet werden.";
  }
}

/**
 * Kurzer Vorabtest vor einer Aufnahme: prüft sicheren Kontext, Format,
 * Mikrofonzugriff und ob der Browser tatsächlich Audiodaten liefert.
 *
 * Der Test nimmt ca. 0,6 s auf und beendet die Mikrofon-Spuren anschließend
 * wieder. Fehler kommen als verständliche deutsche Meldung an.
 */
export async function testAudioRecording(options?: {
  durationMs?: number;
}): Promise<RecordingPreflightResult> {
  if (!window.isSecureContext) {
    throw new Error(SECURE_CONTEXT_ERROR);
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(BROWSER_UNSUPPORTED_ERROR);
  }
  const mimeType = pickMimeType();
  const durationMs = Math.max(250, Math.min(options?.durationMs ?? PREFLIGHT_DURATION_MS, 5000));

  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let timer: number | undefined;

  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: AUDIO_CONSTRAINTS });
    const chunks: Blob[] = [];
    const activeRecorder = new MediaRecorder(stream, {
      mimeType,
      audioBitsPerSecond: 128_000,
    });
    recorder = activeRecorder;
    activeRecorder.ondataavailable = (event: BlobEvent) => {
      if (event.data.size > 0) chunks.push(event.data);
    };

    const bytesRecorded = await new Promise<number>((resolve, reject) => {
      activeRecorder.onerror = () => {
        reject(new Error("Die Testaufnahme ist fehlgeschlagen."));
      };
      activeRecorder.onstop = () => {
        resolve(chunks.reduce((total, chunk) => total + chunk.size, 0));
      };
      try {
        activeRecorder.start();
      } catch (error) {
        reject(error);
        return;
      }
      timer = window.setTimeout(() => {
        try {
          if (activeRecorder.state !== "inactive") activeRecorder.stop();
        } catch (error) {
          reject(error);
        }
      }, durationMs);
    });

    if (bytesRecorded <= 0) throw new Error(EMPTY_PREFLIGHT_ERROR);
    return { mimeType, bytes: bytesRecorded, durationMs };
  } catch (error) {
    throw new Error(describeRecordingError(error));
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
    if (recorder) {
      try {
        recorder.ondataavailable = null;
        recorder.onerror = null;
        recorder.onstop = null;
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        // Der Test ist beendet; Aufräumen darf den ursprünglichen Fehler nicht verdecken.
      }
    }
    stream?.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        // Spur eventuell bereits vom Browser beendet.
      }
    });
  }
}

let activeRecordings = 0;

/** Solange aufgenommen wird, pausiert die automatische Transkription. */
export function isRecordingActive(): boolean {
  return activeRecordings > 0;
}

function pickMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    throw new Error(BROWSER_UNSUPPORTED_ERROR);
  }
  for (const candidate of MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(candidate)) return candidate;
  }
  throw new Error("Dieser Browser unterstützt kein Audioformat für Aufnahmen.");
}

export interface StartOptions {
  ownerType: RecordingOwnerType;
  ownerId: string;
}

export interface StopResult {
  /** Server-ID, sobald der Upload abgeschlossen ist; sonst `null`. */
  recordingId: string | null;
  durationMs: number;
  truncated: boolean;
  /** `true`, wenn die Aufnahme lokal (IndexedDB) liegt und später hochgeladen wird. */
  pending: boolean;
}

/**
 * Aufnahme mit IndexedDB-first-Upload.
 *
 * Während der Aufnahme werden die 10-s-Blobs ausschließlich im Speicher
 * gesammelt; es gibt noch keine Server-Aufnahme und keinen Upload. Beim Stoppen
 * wird die vollständige Aufnahme zuerst als Pending-Eintrag in IndexedDB
 * gespeichert und erst danach hochgeladen. Schlägt der Upload fehl (offline,
 * Serverfehler), bleibt der Eintrag erhalten und `stop()` liefert
 * `{ recordingId: null, pending: true }`; `syncPendingRecordings()` setzt den
 * Upload später fort.
 *
 * Firefox beendet jede Aufnahme, sobald der Tab nicht mehr sichtbar ist — das
 * ist kein Fehlerfall, sondern der Normalfall auf dieser Plattform. Feuert
 * `onstop` ohne vorheriges `stop()`, gilt die Aufnahme als vom Browser beendet
 * (`truncated: true`), wird aber genauso lokal gespeichert und synchronisiert.
 */
export class AudioRecorder {
  private mediaRecorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private localId: string | null = null;
  private ownerType: RecordingOwnerType | null = null;
  private ownerId: string | null = null;
  private mimeType = "";
  private startedAt = 0;
  private startedAtIso = "";
  private chunks: Blob[] = [];
  private recordingId: string | null = null;
  private stopResolve: ((result: StopResult) => void) | null = null;
  private stopPromise: Promise<StopResult> | null = null;
  private finishPromise: Promise<void> | null = null;
  /** Ergebnis des letzten Abschlusses; erlaubt `stop()` nach einem Browser-Stopp. */
  private lastResult: StopResult | null = null;
  private stopInitiated = false;
  private stoppedByBrowser = false;
  private countedActive = false;
  private wakeLock: { release: () => Promise<void> } | null = null;
  private visibilityHandler: (() => void) | null = null;

  get isRecording(): boolean {
    return this.mediaRecorder?.state === "recording";
  }

  get elapsedMs(): number {
    return this.startedAt ? Date.now() - this.startedAt : 0;
  }

  /** Server-ID der letzten abgeschlossenen Aufnahme; während der Aufnahme `null`. */
  get activeRecordingId(): string | null {
    return this.recordingId;
  }

  /** Lokale Pending-ID, solange aufgenommen oder hochgeladen wird. */
  get activeLocalId(): string | null {
    return this.localId;
  }

  async start(options: StartOptions): Promise<void> {
    if (this.mediaRecorder || this.finishPromise) {
      throw new Error("Es läuft bereits eine Aufnahme");
    }
    // Vor getUserMedia prüfen: In unsicheren Kontexten ist `mediaDevices`
    // undefined und die Fehlermeldung wäre sonst nicht hilfreich.
    if (!window.isSecureContext) {
      throw new Error(SECURE_CONTEXT_ERROR);
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(BROWSER_UNSUPPORTED_ERROR);
    }
    const mimeType = pickMimeType();

    // AudioContext im User-Click entsperren (v. a. iOS/Safari). Das ist
    // optional; Fehler dürfen die Aufnahme nicht verhindern.
    await this.unlockAudioContext();

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: AUDIO_CONSTRAINTS });

      this.mimeType = mimeType;
      this.ownerType = options.ownerType;
      this.ownerId = options.ownerId;
      this.localId = createPendingRecordingId();
      this.recordingId = null;
      this.startedAt = Date.now();
      this.startedAtIso = new Date(this.startedAt).toISOString();
      this.chunks = [];
      this.stopResolve = null;
      this.stopPromise = null;
      this.finishPromise = null;
      this.lastResult = null;
      this.stopInitiated = false;
      this.stoppedByBrowser = false;

      const recorder = new MediaRecorder(this.stream, {
        mimeType,
        audioBitsPerSecond: 128_000,
      });
      this.mediaRecorder = recorder;

      recorder.ondataavailable = (event: BlobEvent) => {
        // Nur sammeln: Der Server sieht die Aufnahme erst nach dem Stoppen.
        if (event.data.size > 0) this.chunks.push(event.data);
      };

      recorder.onstop = () => {
        // onstop ohne vorheriges stop() heißt: Der Browser hat die Aufnahme
        // selbst beendet (z. B. Firefox beim Verstecken des Tabs).
        if (!this.stopInitiated) this.stoppedByBrowser = true;
        const durationMs = this.elapsedMs;
        void this.beginFinish(durationMs);
      };

      this.visibilityHandler = () => {
        if (document.visibilityState === "visible") {
          // Wake Lock nach Rückkehr erneut anfordern; die Aufnahme läuft auch
          // ohne. Beendet der Browser die Aufnahme beim Verstecken (Firefox),
          // feuert `onstop` – der Handler oben markiert sie als unvollständig.
          void this.requestWakeLock();
        }
      };
      document.addEventListener("visibilitychange", this.visibilityHandler);

      await this.requestWakeLock();
      recorder.start(10_000);
      activeRecordings += 1;
      this.countedActive = true;
    } catch (error) {
      // Keine Mikrofon-Spuren oder Listener zurücklassen, wenn der Start scheitert.
      this.cleanup();
      throw new Error(describeRecordingError(error));
    }
  }

  /**
   * Beendet die Aufnahme und liefert das Ergebnis. Ein zweiter Aufruf während
   * des Abschlusses erhält dasselbe Promise; ohne laufende Aufnahme wird wie
   * bisher `"Es läuft keine Aufnahme"` geworfen.
   */
  async stop(): Promise<StopResult> {
    const recorder = this.mediaRecorder;
    if (!recorder && !this.finishPromise) {
      // Der Browser hat die Aufnahme bereits von sich aus beendet und
      // abgeschlossen (z. B. beim Sperren des Bildschirms). Dann liegt das
      // Ergebnis schon vor und muss nicht als „keine Aufnahme“ gemeldet werden.
      if (this.lastResult) return this.lastResult;
      throw new Error(NO_ACTIVE_RECORDING_ERROR);
    }

    if (!this.stopPromise) {
      this.stopPromise = new Promise<StopResult>((resolve) => {
        this.stopResolve = resolve;
      });
    }

    if (!this.finishPromise && recorder && !this.stopInitiated) {
      if (recorder.state === "recording" || recorder.state === "paused") {
        this.stopInitiated = true;
        try {
          recorder.stop();
        } catch {
          // Manche Browser werfen, wenn der Recorder gerade von selbst endet.
          this.stoppedByBrowser = true;
          void this.beginFinish(this.elapsedMs);
        }
      } else {
        // Der Recorder ist bereits inaktiv: Der Browser hat die Aufnahme von
        // sich aus beendet, `onstop` (samt letztem dataavailable-Chunk) steht
        // aber noch aus. Nicht sofort abschließen, sonst geht der letzte Chunk
        // verloren. Ein Fallback-Timer verhindert Hänger, falls das Event
        // ausnahmsweise ausbleibt. (Ein bereits ausgelöstes `stop()` erkennt
        // man an `stopInitiated` und wartet oben ebenfalls auf `onstop`.)
        this.stoppedByBrowser = true;
        window.setTimeout(() => {
          if (this.mediaRecorder === recorder && !this.finishPromise) {
            void this.beginFinish(this.elapsedMs);
          }
        }, 1500);
      }
    }

    return this.stopPromise;
  }

  private async unlockAudioContext(): Promise<void> {
    try {
      const audioWindow = window as unknown as {
        AudioContext?: typeof AudioContext;
        webkitAudioContext?: typeof AudioContext;
      };
      const AudioContextCtor = audioWindow.AudioContext ?? audioWindow.webkitAudioContext;
      if (!AudioContextCtor) return;
      const context = new AudioContextCtor();
      await context.resume().catch(() => {});
      await context.close().catch(() => {});
    } catch {
      // AudioContext ist optional; die Aufnahme funktioniert auch ohne.
    }
  }

  private beginFinish(durationMs: number): Promise<void> {
    if (this.finishPromise) return this.finishPromise;
    const run = this.runFinish(durationMs).finally(() => {
      if (this.finishPromise === run) this.finishPromise = null;
    });
    this.finishPromise = run;
    return run;
  }

  /**
   * Persistiert die vollständige Aufnahme vor jedem Netzaufruf und versucht
   * anschließend den Upload. Netzfehler führen nicht zu einer Rejection,
   * sondern zu `pending: true`; der Pending-Eintrag bleibt für den Sync liegen.
   */
  private async runFinish(durationMs: number): Promise<void> {
    const duration = Math.max(0, Math.round(durationMs));
    const localId = this.localId;
    const ownerType = this.ownerType;
    const ownerId = this.ownerId;
    const mimeType = this.mimeType || "audio/webm";
    const startedAt = this.startedAtIso || new Date(Date.now() - duration).toISOString();
    const stoppedByBrowser = this.stoppedByBrowser;
    const blob = new Blob(this.chunks, { type: mimeType });

    let result: StopResult = {
      recordingId: null,
      durationMs: duration,
      truncated: true,
      pending: false,
    };

    try {
      if (!localId || !ownerType || !ownerId) {
        throw new Error("Aufnahmezustand ist unvollständig.");
      }

      const pendingRecording: PendingRecording = {
        localId,
        userId: getPendingRecordingUserId() ?? undefined,
        ownerType,
        ownerId,
        mimeType,
        startedAt,
        durationMs: duration,
        blob,
        byteSize: blob.size,
        status: "recorded",
        createdAt: new Date().toISOString(),
      };

      let persisted = false;
      try {
        // IndexedDB-first: Die komplette Aufnahme liegt lokal, bevor das Netz
        // überhaupt angefasst wird.
        await savePendingRecording(pendingRecording);
        persisted = true;
      } catch (error) {
        console.error("[audio] Aufnahme konnte nicht lokal gespeichert werden:", error);
      }

      if (persisted) {
        try {
          const uploaded = await uploadAudioBlobToServer({
            localId,
            ownerType,
            ownerId,
            blob,
            mimeType,
            startedAt,
            durationMs: duration,
          });
          result = {
            recordingId: uploaded.recordingId,
            durationMs: duration,
            truncated: stoppedByBrowser,
            pending: false,
          };
        } catch {
          // Offline/Serverfehler: Der Pending-Eintrag bleibt für später liegen.
          result = { recordingId: null, durationMs: duration, truncated: true, pending: true };
        }
      } else {
        // Ohne IndexedDB bleibt nur der direkte Upload; die Aufnahme ist dann
        // nicht gegen Verbindungsabbrüche abgesichert.
        try {
          const uploaded = await uploadAudioBlobToServer({
            ownerType,
            ownerId,
            blob,
            mimeType,
            startedAt,
            durationMs: duration,
            skipPersistence: true,
          });
          result = {
            recordingId: uploaded.recordingId,
            durationMs: duration,
            truncated: stoppedByBrowser,
            pending: false,
          };
        } catch {
          result = { recordingId: null, durationMs: duration, truncated: true, pending: false };
        }
      }
    } catch (error) {
      console.error("[audio] Aufnahme konnte nicht abgeschlossen werden:", error);
    } finally {
      try {
        this.cleanup();
      } catch (error) {
        console.error("[audio] Aufräumen nach der Aufnahme fehlgeschlagen:", error);
      }
    }

    if (result.recordingId) this.recordingId = result.recordingId;
    this.lastResult = result;
    const resolve = this.stopResolve;
    this.stopResolve = null;
    resolve?.(result);
  }

  private cleanup(): void {
    if (this.countedActive) {
      this.countedActive = false;
      activeRecordings = Math.max(0, activeRecordings - 1);
    }
    if (this.visibilityHandler) {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
      this.visibilityHandler = null;
    }
    const wakeLock = this.wakeLock;
    this.wakeLock = null;
    if (wakeLock) {
      try {
        void wakeLock.release().catch(() => {});
      } catch {
        // Wake Lock ist optional.
      }
    }
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.mediaRecorder = null;
    this.ownerType = null;
    this.ownerId = null;
    this.localId = null;
    this.chunks = [];
  }

  private async requestWakeLock(): Promise<void> {
    try {
      const wakeLock = (
        navigator as Navigator & {
          wakeLock?: { request: (type: string) => Promise<{ release: () => Promise<void> }> };
        }
      ).wakeLock;
      if (!wakeLock) return;
      this.wakeLock = await wakeLock.request("screen");
    } catch {
      // Wake Lock ist optional; die Aufnahme läuft auch ohne.
    }
  }
}
