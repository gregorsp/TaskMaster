import { appendFileSync, existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config } from "../../config.js";

/**
 * Harte Obergrenze pro Aufnahme.
 * 512 MB decken bei 128 kbit/s etwa 9 Stunden – das Produktlimit von 4 Stunden
 * bleibt damit auch bei höheren Bitraten (z. B. MP4/AAC-Uploads) erreichbar.
 */
export const MAX_AUDIO_BYTES = 512 * 1024 * 1024;

/** Produktlimit für einzelne Aufnahmen (Mitschnitte bis 4 Stunden). */
export const MAX_AUDIO_DURATION_MS = 4 * 60 * 60 * 1000;

export function ensureAudioDir(): void {
  if (!existsSync(config.audioDir)) {
    mkdirSync(config.audioDir, { recursive: true });
  }
}

export function audioFilePath(filename: string): string {
  if (!filename || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
    throw Object.assign(new Error("Invalid audio filename"), { statusCode: 400, code: "INVALID_PATH" });
  }
  const resolved = path.join(config.audioDir, filename);
  if (!resolved.startsWith(config.audioDir)) {
    throw Object.assign(new Error("Invalid audio filename"), { statusCode: 400, code: "INVALID_PATH" });
  }
  return resolved;
}

export function createAudioFile(filename: string): void {
  ensureAudioDir();
  writeFileSync(audioFilePath(filename), Buffer.alloc(0));
}

export function appendAudioChunk(filename: string, chunk: Buffer): number {
  const filePath = audioFilePath(filename);
  appendFileSync(filePath, chunk);
  return statSync(filePath).size;
}

export function audioFileSize(filename: string): number {
  const filePath = audioFilePath(filename);
  return existsSync(filePath) ? statSync(filePath).size : 0;
}

export function deleteAudioFile(filename: string): void {
  const filePath = audioFilePath(filename);
  try {
    unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw Object.assign(new Error("Audiodatei konnte nicht gelöscht werden"), {
      statusCode: 500,
      code: "AUDIO_DELETE_FAILED",
    });
  }
}
