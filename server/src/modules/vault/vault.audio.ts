import { and, eq } from "drizzle-orm";
import { existsSync, readFileSync } from "node:fs";
import { getDb } from "../../db/client.js";
import { recordings, transcriptSegments, vaultAudioBlobs } from "../../db/schema.js";
import { audioFilePath, deleteAudioFile } from "../recordings/audio.storage.js";
import { deleteRawFile, rawPathExists, writeRaw } from "./vault.store.js";
import {
  assertRawPath,
  localDateKey,
  rawAudioPath,
  rawTranscriptPath,
  resolveUserVaultPath,
} from "./vault.paths.js";
import { serializeVaultMarkdown, sha256Hex } from "./vault.markdown.js";
import { VaultError } from "./vault.types.js";

/**
 * Vault-Ablage für Audio (Phase 4).
 *
 * Das Original wird unverändert unter `<vault>/raw/audio/YYYY/…` abgelegt.
 * Innerhalb eines Nutzer-Vaults werden identische Blobs (gleicher SHA-256)
 * dedupliziert: mehrere Aufnahmen zeigen auf dieselbe Rohdatei, `vault_audio_blobs`
 * zählt die Referenzen. Fällt der Zähler auf 0, werden Rohdatei und Manifest-
 * Eintrag entfernt (GC). Die Dedupe ist bewusst nutzerlokal, nie global.
 */

export type AudioBackend = "saia" | "local" | "parakeet";
export type AudioPrivacy = "cloud" | "local_only";

export type RecordingRow = typeof recordings.$inferSelect;

const AUDIO_MIME_EXTENSIONS: Array<[RegExp, string]> = [
  [/ogg/i, "ogg"],
  [/webm/i, "webm"],
  [/mp4|m4a|aac/i, "m4a"],
  [/mpeg|mp3/i, "mp3"],
  [/wav/i, "wav"],
  [/flac/i, "flac"],
];

/** Dateiendung passend zum MIME-Typ (`.webm`/`.m4a`/`.ogg`/`.mp3`/`.wav`/`.flac`). */
export function extensionForAudioMimeType(mimeType: string): string {
  for (const [pattern, extension] of AUDIO_MIME_EXTENSIONS) {
    if (pattern.test(mimeType)) return extension;
  }
  throw new VaultError(400, "UNSUPPORTED_AUDIO_TYPE", "Nicht unterstütztes Audioformat.");
}

export function isSupportedAudioMimeType(mimeType: string): boolean {
  return AUDIO_MIME_EXTENSIONS.some(([pattern]) => pattern.test(mimeType));
}

export interface AudioStorageResult {
  rawPath: string;
  sha256: string;
  bytes: number;
  deduplicated: boolean;
}

/**
 * Legt den Blob (falls neu) write-once im Vault ab und verknüpft die Aufnahme.
 * Idempotent: ist die Aufnahme bereits mit vorhandener Rohdatei verknüpft, wird
 * weder neu geschrieben noch der Referenzzähler erhöht.
 */
export function attachRecordingBlob(userId: string, recording: RecordingRow, buffer: Buffer): AudioStorageResult {
  if (recording.rawPath && rawPathExists(userId, recording.rawPath)) {
    return {
      rawPath: recording.rawPath,
      sha256: recording.sha256 ?? sha256Hex(buffer),
      bytes: buffer.byteLength,
      deduplicated: true,
    };
  }

  const db = getDb();
  const sha256 = sha256Hex(buffer);
  const extension = extensionForAudioMimeType(recording.mimeType);
  const existing = db
    .select()
    .from(vaultAudioBlobs)
    .where(and(eq(vaultAudioBlobs.userId, userId), eq(vaultAudioBlobs.sha256, sha256)))
    .get();
  const existingRawAvailable = Boolean(existing && rawPathExists(userId, existing.rawPath));

  let rawPath: string;
  let deduplicated = false;
  if (existing && existingRawAvailable) {
    rawPath = existing.rawPath;
    deduplicated = true;
  } else {
    rawPath = rawAudioPath(recording.id, recording.startedAt, extension);
    writeRaw(userId, {
      path: rawPath,
      content: buffer,
      kind: "audio",
      sourceId: recording.id,
      source: "vault",
      createdAt: recording.startedAt.toISOString(),
    });
    deduplicated = false;
  }

  db.transaction((tx) => {
    if (existing) {
      // Referenz erhöhen; bei verlorengegangener Rohdatei zugleich den Pfad reparieren.
      tx.update(vaultAudioBlobs)
        .set({
          refCount: existing.refCount + 1,
          ...(existingRawAvailable ? {} : { rawPath, byteSize: buffer.byteLength, mimeType: recording.mimeType }),
        })
        .where(and(eq(vaultAudioBlobs.userId, userId), eq(vaultAudioBlobs.sha256, sha256)))
        .run();
    } else {
      tx.insert(vaultAudioBlobs)
        .values({
          userId,
          sha256,
          rawPath,
          byteSize: buffer.byteLength,
          mimeType: recording.mimeType,
          refCount: 1,
          createdAt: new Date(),
        })
        .run();
    }
    tx.update(recordings)
      .set({ rawPath, sha256, byteSize: buffer.byteLength })
      .where(eq(recordings.id, recording.id))
      .run();
  });

  return { rawPath, sha256, bytes: buffer.byteLength, deduplicated };
}

/** Absoluter Pfad der abspielbaren Audiodatei (Vault-Raw bevorzugt, Legacy als Fallback). */
export function resolveRecordingFilePath(userId: string, recording: RecordingRow): string | null {
  if (recording.rawPath) {
    try {
      const vaultFile = resolveUserVaultPath(userId, assertRawPath(recording.rawPath));
      if (existsSync(vaultFile)) return vaultFile;
    } catch {
      // ungültiger Pfad → Legacy-Fallback versuchen
    }
  }
  try {
    const legacyFile = audioFilePath(recording.filename);
    if (existsSync(legacyFile)) return legacyFile;
  } catch {
    // ungültiger Legacy-Dateiname
  }
  return null;
}

/** Liest die Audiodatei eines Legacy-Eintrags aus dem alten AUDIO_DIR (für Migration/Tests). */
export function readLegacyRecordingBuffer(recording: RecordingRow): Buffer | null {
  try {
    const legacyFile = audioFilePath(recording.filename);
    if (existsSync(legacyFile)) return readFileSync(legacyFile);
  } catch {
    // fehlender/ungültiger Dateiname
  }
  return null;
}

/**
 * Gibt die Referenz einer Aufnahme auf ihren Blob frei. Beim letzten Verweis
 * werden Rohdatei und Manifest-Eintrag entfernt (GC). Ohne Vault-Verknüpfung
 * wird die alte AUDIO_DIR-Datei gelöscht.
 */
export function releaseRecordingStorage(userId: string, recording: RecordingRow): void {
  const db = getDb();

  if (recording.rawPath && recording.sha256) {
    const blob = db
      .select()
      .from(vaultAudioBlobs)
      .where(and(eq(vaultAudioBlobs.userId, userId), eq(vaultAudioBlobs.sha256, recording.sha256)))
      .get();
    if (!blob) {
      // Kein Registry-Eintrag (Altbestand/manuell): Datei direkt entfernen.
      deleteRawFile(userId, recording.rawPath);
      return;
    }
    if (blob.refCount <= 1) {
      db.delete(vaultAudioBlobs)
        .where(and(eq(vaultAudioBlobs.userId, userId), eq(vaultAudioBlobs.sha256, recording.sha256)))
        .run();
      deleteRawFile(userId, blob.rawPath);
    } else {
      db.update(vaultAudioBlobs)
        .set({ refCount: blob.refCount - 1 })
        .where(and(eq(vaultAudioBlobs.userId, userId), eq(vaultAudioBlobs.sha256, recording.sha256)))
        .run();
    }
    // Eine eventuell noch vorhandene Legacy-Datei ebenfalls entfernen.
    try {
      deleteAudioFile(recording.filename);
    } catch {
      // Legacy-Datei fehlt bereits – kein Fehler.
    }
    return;
  }

  if (recording.rawPath) {
    deleteRawFile(userId, recording.rawPath);
    return;
  }

  deleteAudioFile(recording.filename);
}

export interface LegacyAudioMigrationResult {
  migrated: boolean;
  already: boolean;
  error?: string;
}

/**
 * Überführt die Originaldatei einer Alt-Aufnahme in den Vault (oder bestätigt
 * einen bereits erfolgten Umzug). Bei Erfolg wird die Altdatei aus AUDIO_DIR
 * entfernt, damit keine Klartext-Dublette zurückbleibt.
 */
export function migrateLegacyRecordingAudio(userId: string, recording: RecordingRow): LegacyAudioMigrationResult {
  if (recording.rawPath && rawPathExists(userId, recording.rawPath)) {
    return { migrated: true, already: true };
  }
  const buffer = readLegacyRecordingBuffer(recording);
  if (!buffer) {
    return { migrated: false, already: false, error: "Original-Audiodatei nicht gefunden" };
  }
  try {
    attachRecordingBlob(userId, recording, buffer);
  } catch (error) {
    return {
      migrated: false,
      already: false,
      error: error instanceof Error ? error.message : "Audio-Migration fehlgeschlagen",
    };
  }
  try {
    deleteAudioFile(recording.filename);
  } catch {
    // Altdatei konnte nicht entfernt werden – Vault-Kopie ist maßgeblich.
  }
  return { migrated: true, already: false };
}

function formatTimestamp(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Schreibt das bestehende Transkript (Alt-Segmente) als unveränderliches
 * Rohtranskript ins Vault. Das bearbeitbare Transkript bleibt in
 * `transcript_segments`; das Rohtranskript ist die Quelle für spätere
 * Re-Transkriptionen und Index-Suche.
 */
export function migrateLegacyRecordingTranscript(
  userId: string,
  recording: RecordingRow,
  segments: Array<typeof transcriptSegments.$inferSelect>
): { migrated: boolean; rawPath: string | null; already: boolean } {
  if (segments.length === 0) return { migrated: true, rawPath: recording.transcriptRawPath ?? null, already: true };
  const rawPath = rawTranscriptPath(recording.id, recording.startedAt);
  if (recording.transcriptRawPath && rawPathExists(userId, recording.transcriptRawPath)) {
    return { migrated: true, rawPath: recording.transcriptRawPath, already: true };
  }
  const body = segments
    .slice()
    .sort((a, b) => a.idx - b.idx)
    .map((segment) => `[${formatTimestamp(segment.startMs)}–${formatTimestamp(segment.endMs)}] ${segment.text}`)
    .join("\n");
  const content = serializeVaultMarkdown(
    {
      kind: "transcript",
      title: `Transkript ${localDateKey(recording.startedAt)}`,
      source: "legacy",
      source_id: recording.id,
      recording_id: recording.id,
      backend: recording.backend,
      model: recording.backendModel ?? "legacy-parakeet",
      language: recording.language,
      date: localDateKey(recording.startedAt),
      created_at: recording.createdAt.toISOString(),
    },
    body
  );
  const written = writeRaw(userId, {
    path: rawPath,
    content,
    kind: "transcript",
    sourceId: recording.id,
    source: "legacy",
    createdAt: recording.startedAt.toISOString(),
  });
  getDb()
    .update(recordings)
    .set({ transcriptRawPath: written.path })
    .where(eq(recordings.id, recording.id))
    .run();
  return { migrated: true, rawPath: written.path, already: false };
}
