import {
  completeRecording,
  createRecordingForOwner,
  uploadChunk,
  type RecordingOwnerType,
} from "../api/notesApi";

/**
 * Lokaler Pending-Speicher und Upload-Pipeline für Aufnahmen (Phase 4).
 *
 * IndexedDB-first: Eine Aufnahme wird vollständig als Blob im Browser
 * gespeichert, bevor irgendein Netzaufruf passiert. Der Upload ist idempotent
 * und fortsetzbar:
 *
 *  - `recordingId` wird direkt nach `POST /recordings` persistiert, damit ein
 *    Retry denselben Server-Upload weiterführt statt eine zweite Aufnahme anzulegen.
 *  - Nach jedem Chunk wird `uploadedSeq` gespeichert. Ein erneuter Lauf beginnt
 *    dort und gleicht Abweichungen über `409 CHUNK_OUT_OF_ORDER` (`expectedSeq`) ab.
 *  - Erst nach `complete` wird der Pending-Eintrag entfernt.
 *
 * Es werden keine Abhängigkeiten benötigt; die Datenbank heißt `taskmaster-audio`
 * und enthält den Store `pendingRecordings` mit Key-Path `localId`.
 */

export type PendingRecordingStatus = "recorded" | "uploading" | "failed";

export interface PendingRecording {
  localId: string;
  /**
   * Konto, das die Aufnahme gestartet hat. Pending-Einträge werden nur für
   * dieses Konto synchronisiert, damit ein Kontowechsel auf demselben Browser
   * keine fremden Upload-Versuche auslöst.
   */
  userId?: string;
  ownerType: RecordingOwnerType;
  ownerId: string;
  mimeType: string;
  /** ISO-Zeitpunkt des Aufnahmebeginns (für `POST /recordings`). */
  startedAt: string;
  durationMs: number;
  blob: Blob;
  byteSize: number;
  recordingId?: string;
  /** Anzahl der auf dem Server bestätigten Chunks (= nächster freier `seq`). */
  uploadedSeq?: number;
  status: PendingRecordingStatus;
  error?: string;
  createdAt: string;
}

let currentPendingUserId: string | null = null;

/**
 * Wird vom `AuthContext` gesetzt: aktuell angemeldetes Konto für die
 * Pending-Synchronisation. Ohne Konto wird nichts synchronisiert.
 */
export function setPendingRecordingUserId(userId: string | null): void {
  currentPendingUserId = userId;
}

/** Aktuell für neue Pending-Einträge zu verwendende Konto-ID. */
export function getPendingRecordingUserId(): string | null {
  return currentPendingUserId;
}

export interface UploadAudioBlobInput {
  localId?: string;
  ownerType: RecordingOwnerType;
  ownerId: string;
  blob: Blob;
  mimeType: string;
  startedAt: string;
  durationMs: number;
  onProgress?: (uploadedBytes: number, totalBytes: number) => void;
  /**
   * Interne Option für Datei-Uploads: kein Pending-Eintrag in IndexedDB,
   * direkter Upload. Der Recorder persistiert immer zuerst.
   */
  skipPersistence?: boolean;
}

export interface SyncPendingRecordingsResult {
  synced: number;
  failed: number;
}

const DB_NAME = "taskmaster-audio";
const DB_VERSION = 1;
const STORE_NAME = "pendingRecordings";

/** 1 MiB pro Chunk; der Server hängt Chunks in Reihenfolge an die Staging-Datei an. */
const CHUNK_SIZE = 1024 * 1024;
/** Serverseitige Obergrenze (`MAX_AUDIO_BYTES` in audio.storage.ts): 4 Stunden bzw. 512 MiB. */
const MAX_FILE_BYTES = 512 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Fehler
// ---------------------------------------------------------------------------

/** Der Pending-Eintrag wurde inzwischen entfernt (bereits synchronisiert). */
export class PendingRecordingMissingError extends Error {
  constructor(localId: string) {
    super(`Ausstehende Aufnahme wurde nicht gefunden (${localId}).`);
    this.name = "PendingRecordingMissingError";
  }
}

/** Upload-Fehler mit der vom Server gelieferten Fehlermeldung (deutsch) und Code. */
export class RecordingUploadError extends Error {
  readonly code?: string;
  readonly status?: number;

  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.name = "RecordingUploadError";
    this.code = code;
    this.status = status;
  }
}

interface ApiErrorInfo {
  status?: number;
  code?: string;
  message?: string;
  expectedSeq?: number;
}

function apiErrorInfo(error: unknown): ApiErrorInfo {
  const response = (
    error as
      | {
          response?: {
            status?: number;
            data?: {
              error?: { code?: unknown; message?: unknown; expectedSeq?: unknown };
            };
          };
        }
      | null
      | undefined
  )?.response;
  const body = response?.data?.error;
  return {
    status: response?.status,
    code: typeof body?.code === "string" ? body.code : undefined,
    message: typeof body?.message === "string" ? body.message.trim() || undefined : undefined,
    expectedSeq:
      typeof body?.expectedSeq === "number" && Number.isInteger(body.expectedSeq)
        ? body.expectedSeq
        : undefined,
  };
}

/** Fehlermeldung für Pending-Eintrag und UI: Servermeldung, sonst verständlicher Fallback. */
function uploadErrorMessage(error: unknown): string {
  const api = apiErrorInfo(error);
  if (api.message) return api.message;
  if (api.status === undefined) return "Keine Verbindung zum Server.";
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return "Aufnahme konnte nicht hochgeladen werden.";
}

// ---------------------------------------------------------------------------
// IndexedDB-Zugriff (ohne Bibliothek)
// ---------------------------------------------------------------------------

let databasePromise: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  const factory = typeof indexedDB !== "undefined" ? indexedDB : null;
  if (!factory) {
    return Promise.reject(new Error("IndexedDB ist in diesem Browser nicht verfügbar."));
  }

  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(error instanceof Error ? error : new Error("IndexedDB konnte nicht geöffnet werden."));
      return;
    }

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "localId" });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        databasePromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      databasePromise = null;
      reject(request.error ?? new Error("IndexedDB konnte nicht geöffnet werden."));
    };
  });

  databasePromise = opening.catch((error) => {
    databasePromise = null;
    throw error;
  });
  return databasePromise;
}

/** Liest einen Wert; die Transaktion ist erst nach `oncomplete` wirklich abgeschlossen. */
async function readFromStore<T>(action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    let transaction: IDBTransaction;
    try {
      transaction = db.transaction(STORE_NAME, "readonly");
    } catch (error) {
      reject(error instanceof Error ? error : new Error("IndexedDB-Lesen fehlgeschlagen."));
      return;
    }

    const request = action(transaction.objectStore(STORE_NAME));
    let value: T | undefined;
    let hasValue = false;
    let failed = false;

    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      reject(error instanceof Error ? error : new Error("IndexedDB-Lesen fehlgeschlagen."));
    };

    request.onsuccess = () => {
      value = request.result;
      hasValue = true;
    };
    request.onerror = () => fail(request.error);
    transaction.onerror = () => fail(transaction.error);
    transaction.onabort = () => fail(transaction.error);
    transaction.oncomplete = () => {
      if (failed) return;
      if (!hasValue) {
        fail(new Error("IndexedDB-Lesen lieferte kein Ergebnis."));
        return;
      }
      resolve(value as T);
    };
  });
}

/** Schreibt atomar; erst nach `oncomplete` ist der Eintrag dauerhaft gespeichert. */
async function writeToStore(action: (store: IDBObjectStore) => void): Promise<void> {
  const db = await openDatabase();
  return new Promise<void>((resolve, reject) => {
    let transaction: IDBTransaction;
    try {
      transaction = db.transaction(STORE_NAME, "readwrite");
    } catch (error) {
      reject(error instanceof Error ? error : new Error("IndexedDB-Schreiben fehlgeschlagen."));
      return;
    }

    let failed = false;
    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      reject(error instanceof Error ? error : new Error("IndexedDB-Schreiben fehlgeschlagen."));
    };

    transaction.oncomplete = () => {
      if (!failed) resolve();
    };
    transaction.onerror = () => fail(transaction.error);
    transaction.onabort = () => fail(transaction.error);

    try {
      action(transaction.objectStore(STORE_NAME));
    } catch (error) {
      try {
        transaction.abort();
      } catch {
        // Transaktion eventuell schon beendet.
      }
      fail(error);
    }
  });
}

// ---------------------------------------------------------------------------
// Pending-Records
// ---------------------------------------------------------------------------

export async function savePendingRecording(record: PendingRecording): Promise<void> {
  await writeToStore((store) => {
    store.put(record);
  });
}

/** Teil-Update eines Pending-Eintrags (liest und schreibt in einer Transaktion). */
export async function updatePendingRecording(
  localId: string,
  patch: Partial<Omit<PendingRecording, "localId">>
): Promise<PendingRecording | null> {
  const db = await openDatabase();
  return new Promise<PendingRecording | null>((resolve, reject) => {
    let transaction: IDBTransaction;
    try {
      transaction = db.transaction(STORE_NAME, "readwrite");
    } catch (error) {
      reject(error instanceof Error ? error : new Error("IndexedDB-Aktualisierung fehlgeschlagen."));
      return;
    }

    const store = transaction.objectStore(STORE_NAME);
    let updated: PendingRecording | null = null;
    let failed = false;
    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      reject(error instanceof Error ? error : new Error("IndexedDB-Aktualisierung fehlgeschlagen."));
    };

    transaction.onerror = () => fail(transaction.error);
    transaction.onabort = () => fail(transaction.error);
    transaction.oncomplete = () => {
      if (!failed) resolve(updated);
    };

    const getRequest = store.get(localId);
    getRequest.onerror = () => fail(getRequest.error);
    getRequest.onsuccess = () => {
      const current = getRequest.result as PendingRecording | undefined;
      if (!current) return;
      const next: PendingRecording = { ...current, ...patch, localId };
      updated = next;
      try {
        store.put(next);
      } catch (error) {
        try {
          transaction.abort();
        } catch {
          // Transaktion eventuell schon beendet.
        }
        fail(error);
      }
    };
  });
}

export async function deletePendingRecording(localId: string): Promise<void> {
  await writeToStore((store) => {
    store.delete(localId);
  });
}

export async function listPendingRecordings(): Promise<PendingRecording[]> {
  const records = await readFromStore<PendingRecording[]>((store) => store.getAll());
  return [...records].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

async function getPendingRecording(localId: string): Promise<PendingRecording | null> {
  const record = await readFromStore<PendingRecording | undefined>((store) => store.get(localId));
  return record ?? null;
}

/** Lokale ID für einen neuen Pending-Eintrag. */
export function createPendingRecordingId(): string {
  const cryptoApi = typeof crypto !== "undefined" ? crypto : undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") return cryptoApi.randomUUID();
  return `rec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

const uploadsInFlight = new Map<string, Promise<{ recordingId: string }>>();

/**
 * Lädt einen Blob als Aufnahme auf den Server hoch, fortsetzbar und idempotent.
 *
 * Mit `localId` wird der bestehende Pending-Eintrag fortgesetzt (Recorder und
 * `syncPendingRecordings`). Ohne `localId` wird ein Pending-Eintrag angelegt
 * (sofern nicht `skipPersistence` gesetzt ist).
 *
 * Bei Fehlern bleibt der Pending-Eintrag mit `status: "failed"`, `error`,
 * `recordingId` und `uploadedSeq` erhalten; der Aufruf wirft einen
 * `RecordingUploadError`.
 */
export async function uploadAudioBlobToServer(
  input: UploadAudioBlobInput
): Promise<{ recordingId: string }> {
  if (input.skipPersistence === true) {
    const localId = input.localId ?? createPendingRecordingId();
    const pending: PendingRecording = {
      localId,
      ownerType: input.ownerType,
      ownerId: input.ownerId,
      mimeType: input.mimeType,
      startedAt: input.startedAt,
      durationMs: input.durationMs,
      blob: input.blob,
      byteSize: input.blob.size,
      status: "recorded",
      createdAt: new Date().toISOString(),
    };
    return runUpload(localId, pending, false, input.onProgress);
  }

  let localId = input.localId;
  if (localId) {
    const running = uploadsInFlight.get(localId);
    if (running) return running;
  } else {
    localId = createPendingRecordingId();
  }

  let pending = await getPendingRecording(localId);
  if (!pending) {
    if (input.localId) {
      // Der Eintrag wurde inzwischen entfernt (z. B. paralleler Sync). Nicht
      // erneut hochladen, sonst entstünde eine doppelte Aufnahme.
      throw new PendingRecordingMissingError(localId);
    }
    pending = {
      localId,
      ownerType: input.ownerType,
      ownerId: input.ownerId,
      mimeType: input.mimeType,
      startedAt: input.startedAt,
      durationMs: input.durationMs,
      blob: input.blob,
      byteSize: input.blob.size,
      status: "recorded",
      createdAt: new Date().toISOString(),
    };
    await savePendingRecording(pending);
  }

  // Zwischen dem Lesen und dem Eintragen in die In-Flight-Map kann ein
  // paralleler Aufruf denselben Eintrag gestartet haben.
  const concurrent = uploadsInFlight.get(localId);
  if (concurrent) return concurrent;

  const uploadPromise = runUpload(localId, pending, true, input.onProgress).finally(() => {
    if (uploadsInFlight.get(localId as string) === uploadPromise) {
      uploadsInFlight.delete(localId as string);
    }
  });
  uploadsInFlight.set(localId, uploadPromise);
  return uploadPromise;
}

async function runUpload(
  localId: string,
  pending: PendingRecording,
  persist: boolean,
  onProgress?: (uploadedBytes: number, totalBytes: number) => void
): Promise<{ recordingId: string }> {
  let state: PendingRecording = pending;
  const totalBytes = pending.blob.size;
  const totalChunks = totalBytes > 0 ? Math.ceil(totalBytes / CHUNK_SIZE) : 0;

  const persistState = async (patch: Partial<PendingRecording>): Promise<void> => {
    state = { ...state, ...patch };
    if (persist) await updatePendingRecording(localId, patch);
  };

  try {
    if (totalBytes === 0) {
      throw new RecordingUploadError("Die Aufnahme enthält keine Audiodaten.");
    }

    let recordingId = state.recordingId ?? null;
    if (!recordingId) {
      const created = await createRecordingForOwner(
        {
          ownerType: state.ownerType,
          ownerId: state.ownerId,
          mimeType: state.mimeType,
          startedAt: state.startedAt,
        },
        { skipLoadingIndicator: true }
      );
      recordingId = created.id;
      // Sofort persistieren: Ein Retry setzt denselben Server-Upload fort.
      await persistState({ recordingId, uploadedSeq: 0, status: "uploading", error: undefined });
    } else {
      await persistState({ status: "uploading", error: undefined });
    }

    let seq = Math.min(Math.max(0, Math.floor(state.uploadedSeq ?? 0)), totalChunks);
    let uploadedBytes = Math.min(totalBytes, seq * CHUNK_SIZE);
    onProgress?.(uploadedBytes, totalBytes);

    let resyncs = 0;
    while (seq < totalChunks) {
      const start = seq * CHUNK_SIZE;
      const end = Math.min(totalBytes, start + CHUNK_SIZE);
      const chunk = state.blob.slice(start, end);

      try {
        // 201 = angenommen, 200 = Duplikat (bereits vorhanden) – beides Erfolg.
        await uploadChunk(recordingId, seq, chunk);
      } catch (error) {
        const api = apiErrorInfo(error);
        if (api.status === 409 && api.code === "CHUNK_OUT_OF_ORDER") {
          // Der Server hat weniger Chunks als angenommen (z. B. weil uploadedSeq
          // zu optimistisch persistiert wurde). Auf den erwarteten Stand gehen
          // und von dort erneut senden; bereits vorhandene Chunks sind Duplikate.
          if (api.expectedSeq !== undefined && api.expectedSeq !== seq && resyncs < totalChunks + 4) {
            resyncs += 1;
            seq = Math.min(api.expectedSeq, totalChunks);
            uploadedBytes = Math.min(totalBytes, seq * CHUNK_SIZE);
            await persistState({ uploadedSeq: seq, status: "uploading", error: undefined });
            onProgress?.(uploadedBytes, totalBytes);
            continue;
          }
          throw new RecordingUploadError(
            "Chunk-Reihenfolge konnte nicht abgeglichen werden.",
            api.code,
            api.status
          );
        }
        throw error;
      }

      seq += 1;
      uploadedBytes = Math.min(totalBytes, seq * CHUNK_SIZE);
      await persistState({ uploadedSeq: seq, status: "uploading", error: undefined });
      onProgress?.(uploadedBytes, totalBytes);
    }

    await completeRecording(recordingId, state.durationMs, totalBytes, {
      skipLoadingIndicator: true,
    });
    onProgress?.(totalBytes, totalBytes);
    if (persist) await deletePendingRecording(localId);
    return { recordingId };
  } catch (error) {
    const api = apiErrorInfo(error);
    const failure =
      error instanceof RecordingUploadError
        ? error
        : new RecordingUploadError(uploadErrorMessage(error), api.code, api.status);
    if (persist) {
      try {
        // Fortschritt (recordingId/uploadedSeq) bleibt erhalten, nur Status/Fehler ändern sich.
        await updatePendingRecording(localId, { status: "failed", error: failure.message });
      } catch {
        // Der ursprüngliche Upload-Fehler ist relevanter als ein Persistenzfehler.
      }
    }
    throw failure;
  }
}

// ---------------------------------------------------------------------------
// Sync ausstehender Aufnahmen
// ---------------------------------------------------------------------------

let syncInFlight: Promise<SyncPendingRecordingsResult> | null = null;

/**
 * Synchronisiert alle Pending-Aufnahmen sequenziell. Wirft nie; parallele
 * Aufrufe teilen sich denselben Lauf. Nach erfolgreichem Sync wird das
 * bestehende Refresh-Event gefeuert, damit Notizen/Tagebuch/Meditation die
 * neuen Aufnahmen nachladen.
 */
export function syncPendingRecordings(): Promise<SyncPendingRecordingsResult> {
  if (syncInFlight) return syncInFlight;
  const run = runPendingSync()
    .catch((): SyncPendingRecordingsResult => ({ synced: 0, failed: 0 }))
    .finally(() => {
      if (syncInFlight === run) syncInFlight = null;
    });
  syncInFlight = run;
  return run;
}

/** Alias für Aufrufer, die den Resume-Charakter betonen. */
export const resumePendingRecordings = syncPendingRecordings;

async function runPendingSync(): Promise<SyncPendingRecordingsResult> {
  const userId = currentPendingUserId;
  if (!userId) return { synced: 0, failed: 0 };

  let pending: PendingRecording[];
  try {
    pending = await listPendingRecordings();
  } catch {
    return { synced: 0, failed: 0 };
  }

  let synced = 0;
  let failed = 0;

  for (const record of pending) {
    // Kontogebundene Einträge gehören ggf. zu einem anderen Konto auf diesem
    // Gerät. Sie bleiben liegen und werden erst mit dem Ursprungskonto wieder
    // hochgeladen; ältere Einträge ohne userId werden wie bisher behandelt.
    if (record.userId && record.userId !== userId) continue;
    try {
      await uploadAudioBlobToServer({
        localId: record.localId,
        ownerType: record.ownerType,
        ownerId: record.ownerId,
        blob: record.blob,
        mimeType: record.mimeType,
        startedAt: record.startedAt,
        durationMs: record.durationMs,
      });
      synced += 1;
    } catch (error) {
      if (error instanceof PendingRecordingMissingError) continue;
      failed += 1;
    }
  }

  if (synced > 0 && typeof window !== "undefined") {
    window.dispatchEvent(new Event("taskmaster:transcription-done"));
  }

  return { synced, failed };
}

// ---------------------------------------------------------------------------
// Datei-Upload
// ---------------------------------------------------------------------------

const EXTENSION_MIME_TYPES: Record<string, string> = {
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  webm: "audio/webm",
  flac: "audio/flac",
};

const SUPPORTED_FORMATS_LABEL = ".m4a, .mp3, .wav, .ogg, .webm und .flac";

/** Kanonischer MIME-Typ zu einem Browser-MIME (nur unterstützte Audioformate). */
function canonicalAudioMime(rawMimeType: string | undefined): string | null {
  const mime = (rawMimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime.startsWith("audio/")) return null;
  if (mime.includes("ogg")) return "audio/ogg";
  if (mime.includes("webm")) return "audio/webm";
  if (mime.includes("mp4") || mime.includes("m4a") || mime.includes("aac")) return "audio/mp4";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "audio/mpeg";
  if (mime.includes("wav")) return "audio/wav";
  if (mime.includes("flac")) return "audio/flac";
  return null;
}

/**
 * Bestimmt den MIME-Typ einer Audiodatei aus Browser-MIME oder Dateiendung.
 * Wirft bei nicht unterstützten Formaten eine deutsche Fehlermeldung.
 */
export function resolveAudioFileMimeType(file: Pick<File, "name" | "type">): string {
  const extensionMatch = /\.([A-Za-z0-9]+)$/.exec(file.name.trim());
  const extension = extensionMatch?.[1]?.toLowerCase() ?? "";
  const fromExtension = EXTENSION_MIME_TYPES[extension] ?? null;
  const fromMime = canonicalAudioMime(file.type);
  const mimeType = fromMime ?? fromExtension;
  if (!mimeType) {
    throw new Error(`Nicht unterstütztes Audioformat. Erlaubt sind ${SUPPORTED_FORMATS_LABEL}.`);
  }
  return mimeType;
}

/**
 * Lädt eine Audiodatei als Aufnahme hoch (Datei-Upload in der Notizenansicht).
 *
 * Datei-Uploads laufen ohne IndexedDB-Pending-Eintrag: Sie sind eine bewusste
 * Online-Aktion; bei einem Fehler räumt der Aufrufer auf. `durationMs` ist 0
 * (der Server akzeptiert 0; die Dauer wird beim Transkribieren aus dem Audio
 * bestimmt).
 */
export async function uploadAudioFileAsRecording(input: {
  ownerType: RecordingOwnerType;
  ownerId: string;
  file: File;
}): Promise<{ recordingId: string }> {
  const { file } = input;
  const mimeType = resolveAudioFileMimeType(file);
  if (file.size === 0) throw new Error("Die Audiodatei ist leer.");
  if (file.size > MAX_FILE_BYTES) throw new Error("Die Audiodatei ist zu groß (maximal 512 MB).");

  const startedAt = new Date().toISOString();
  return uploadAudioBlobToServer({
    ownerType: input.ownerType,
    ownerId: input.ownerId,
    blob: file,
    mimeType,
    startedAt,
    durationMs: 0,
    skipPersistence: true,
  });
}
