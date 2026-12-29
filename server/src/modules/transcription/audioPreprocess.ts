import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { config } from "../../config.js";
import { AudioFailure } from "./audioFailure.js";

/**
 * ffmpeg-Vorverarbeitung für die Transkription (Phase 4).
 *
 * 1. Original → 16 kHz Mono WAV (verlustfrei normalisiert).
 * 2. Stille-Erkennung mit `silencedetect` (Standard: -35 dB, ≥ 0,8 s).
 * 3. Nicht-stille Abschnitte werden zu einer abgeleiteten ASR-Datei (FLAC)
 *    zusammengeschnitten. Das Original bleibt unverändert für Playback/Archiv.
 * 4. `trimIntervals` bildet Zeitstempel der ASR-Datei auf das Original zurück.
 *
 * ffmpeg ist ein separates Systemwerkzeug (`FFMPEG_PATH`, Default `ffmpeg`).
 * Es wird ausschließlich per `execFile` ohne Shell aufgerufen; Argumente sind
 * serverkontrollierte Pfade und Zahlen.
 */

export interface TrimInterval {
  originalStartMs: number;
  originalEndMs: number;
  trimmedStartMs: number;
  trimmedEndMs: number;
}

export interface SilenceInfo {
  durationSec: number | null;
  silences: Array<{ start: number; end: number }>;
}

const execFileAsync = promisify(execFile);

const SILENCE_NOISE = "-35dB";
const SILENCE_MIN_SEC = 0.8;
const MIN_KEPT_MS = 500;

/** Ab dieser Dauer der gekürzten ASR-Datei wird blockweise transkribiert (~45 Minuten). */
export const AUDIO_CHUNK_THRESHOLD_MS = 45 * 60_000;
/** Blocklänge der chunked Remote-Transkription (~20 Minuten). */
export const AUDIO_CHUNK_LENGTH_MS = 20 * 60_000;

export function parseSilenceDetect(output: string): SilenceInfo {
  let durationSec: number | null = null;
  const durationMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(output);
  if (durationMatch) {
    durationSec = Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3]);
  }
  const silences: SilenceInfo["silences"] = [];
  let pendingStart: number | null = null;
  const lineRegex = /silence_(start|end):\s*([\d.]+)/g;
  let match: RegExpExecArray | null;
  while ((match = lineRegex.exec(output)) !== null) {
    const value = Number(match[2]);
    if (!Number.isFinite(value)) continue;
    if (match[1] === "start") {
      pendingStart = value;
    } else if (pendingStart !== null) {
      silences.push({ start: pendingStart, end: value });
      pendingStart = null;
    }
  }
  if (pendingStart !== null && durationSec !== null && pendingStart < durationSec) {
    silences.push({ start: pendingStart, end: durationSec });
  }
  return { durationSec, silences };
}

/**
 * Berechnet die beibehaltenen Intervalle (Original-Zeit) und ihre Zuordnung in
 * die gekürzte ASR-Datei. Bei fehlender Dauer oder wenn Kürzen fast alles
 * entfernen würde, wird das vollständige Audio beibehalten.
 */
export function computeTrimIntervals(durationSec: number | null, silences: Array<{ start: number; end: number }>): TrimInterval[] {
  const durationMs = durationSec !== null && durationSec > 0 ? Math.round(durationSec * 1000) : null;
  const full = (endMs: number): TrimInterval[] => [
    { originalStartMs: 0, originalEndMs: endMs, trimmedStartMs: 0, trimmedEndMs: endMs },
  ];
  if (durationMs === null) return [];
  if (durationMs <= 0) return full(0);

  const clamped = silences
    .map((silence) => ({
      start: Math.max(0, Math.min(durationMs, Math.round(silence.start * 1000))),
      end: Math.max(0, Math.min(durationMs, Math.round(silence.end * 1000))),
    }))
    .filter((silence) => silence.end > silence.start)
    .sort((a, b) => a.start - b.start);

  const kept: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const silence of clamped) {
    if (silence.start > cursor) kept.push({ start: cursor, end: silence.start });
    cursor = Math.max(cursor, silence.end);
  }
  if (cursor < durationMs) kept.push({ start: cursor, end: durationMs });

  const totalKept = kept.reduce((sum, part) => sum + (part.end - part.start), 0);
  if (kept.length === 0 || totalKept < MIN_KEPT_MS || totalKept >= durationMs) {
    return full(durationMs);
  }

  let trimmedCursor = 0;
  return kept.map((part) => {
    const interval: TrimInterval = {
      originalStartMs: part.start,
      originalEndMs: part.end,
      trimmedStartMs: trimmedCursor,
      trimmedEndMs: trimmedCursor + (part.end - part.start),
    };
    trimmedCursor = interval.trimmedEndMs;
    return interval;
  });
}

export function isTrimmed(intervals: TrimInterval[], durationMs: number): boolean {
  if (intervals.length === 0) return false;
  if (intervals.length > 1) return true;
  return intervals[0].originalStartMs > 10 || intervals[0].originalEndMs < durationMs - 10;
}

/** Dauer der gekürzten ASR-Datei in Millisekunden. */
export function trimmedDurationMs(intervals: TrimInterval[], fallbackMs = 0): number {
  const duration = intervals.reduce((max, interval) => Math.max(max, interval.trimmedEndMs), 0);
  return duration > 0 ? duration : Math.max(0, fallbackMs);
}

/** Bildet einen Zeitstempel aus der gekürzten ASR-Datei auf das Original zurück. */
export function mapTrimmedToOriginalMs(trimmedMs: number, intervals: TrimInterval[]): number {
  if (intervals.length === 0) return Math.max(0, trimmedMs);
  const clamped = Math.max(0, trimmedMs);
  for (const interval of intervals) {
    if (clamped <= interval.trimmedEndMs) {
      const offset = Math.min(
        Math.max(0, clamped - interval.trimmedStartMs),
        interval.originalEndMs - interval.originalStartMs
      );
      return interval.originalStartMs + offset;
    }
  }
  return intervals[intervals.length - 1].originalEndMs;
}

export interface PreprocessResult {
  /** Pfad zur abgeleiteten ASR-Datei (16 kHz Mono, FLAC oder WAV). */
  asrPath: string;
  asrMimeType: string;
  trimIntervals: TrimInterval[];
  originalDurationMs: number;
  trimmed: boolean;
  /** Temporäres Arbeitsverzeichnis aufräumen (immer im finally aufrufen). */
  cleanup: () => Promise<void>;
}

export interface PreprocessOptions {
  ffmpegPath?: string;
  timeoutMs?: number;
}

export interface AudioChunk {
  index: number;
  /** Pfad zur abgeleiteten FLAC-Datei dieses Blocks. */
  path: string;
  /** Startzeit in der gekürzten ASR-Datei (Millisekunden). */
  offsetMs: number;
  /** Dauer dieses Blocks in der gekürzten ASR-Datei (Millisekunden). */
  durationMs: number;
}

export interface SplitAudioResult {
  chunks: AudioChunk[];
  /** Temporäres Arbeitsverzeichnis aufräumen (immer im finally aufrufen). */
  cleanup: () => Promise<void>;
}

export interface SplitAudioOptions {
  ffmpegPath?: string;
  timeoutMs?: number;
  chunkLengthMs?: number;
  /** Gesamtdauer der Eingabe (ASR-Zeit); ohne Angabe wird sie per ffmpeg ermittelt. */
  durationMs?: number;
}

async function runFfmpeg(ffmpegPath: string, args: string[], timeoutMs: number): Promise<string> {
  try {
    const { stderr } = await execFileAsync(ffmpegPath, args, {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return String(stderr ?? "");
  } catch (error) {
    const err = error as { stderr?: string; code?: string | number; message?: string; killed?: boolean };
    const detail = String(err.stderr ?? err.message ?? "").split(/\r?\n/).slice(-3).join(" ").slice(0, 300);
    throw new AudioFailure({
      code: err.code === "ENOENT" ? "AUDIO_FFMPEG_MISSING" : "AUDIO_FFMPEG_FAILED",
      message:
        err.code === "ENOENT"
          ? "ffmpeg ist auf dem Server nicht verfügbar (FFMPEG_PATH prüfen)."
          : `Audio-Vorverarbeitung mit ffmpeg fehlgeschlagen${detail ? `: ${detail}` : "."}`,
      retryable: false,
    });
  }
}

async function probeDurationMs(inputPath: string, ffmpegPath: string, timeoutMs: number): Promise<number> {
  let stderr = "";
  try {
    const result = await execFileAsync(ffmpegPath, ["-hide_banner", "-nostdin", "-i", inputPath], {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    stderr = String(result.stderr ?? "");
  } catch (error) {
    const err = error as { stderr?: string; code?: string | number };
    stderr = String(err.stderr ?? "");
    if (err.code === "ENOENT") {
      throw new AudioFailure({
        code: "AUDIO_FFMPEG_MISSING",
        message: "ffmpeg ist auf dem Server nicht verfügbar (FFMPEG_PATH prüfen).",
        retryable: false,
      });
    }
  }
  const info = parseSilenceDetect(stderr);
  if (info.durationSec === null || !Number.isFinite(info.durationSec) || info.durationSec <= 0) {
    throw new AudioFailure({
      code: "AUDIO_FFMPEG_FAILED",
      message: "Die Dauer der ASR-Datei konnte nicht ermittelt werden.",
      retryable: false,
    });
  }
  return Math.round(info.durationSec * 1000);
}

/**
 * Teilt die gekürzte ASR-Datei (WAV oder FLAC, 16 kHz Mono) in zeitlich
 * aufeinanderfolgende FLAC-Blöcke. Die Startzeiten sind exakt die Offsets in
 * der ASR-Datei und werden von der Queue zusammen mit `mapTrimmedToOriginalMs`
 * auf die Originalaufnahme zurückgeführt.
 */
export async function splitAudioIntoChunks(
  inputPath: string,
  options: SplitAudioOptions = {}
): Promise<SplitAudioResult> {
  const ffmpegPath = options.ffmpegPath ?? config.ffmpegPath;
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const chunkLengthMs = Math.max(1, Math.round(options.chunkLengthMs ?? AUDIO_CHUNK_LENGTH_MS));
  let totalDurationMs =
    options.durationMs !== undefined && Number.isFinite(options.durationMs)
      ? Math.max(0, Math.round(options.durationMs))
      : 0;
  if (totalDurationMs <= 0) {
    totalDurationMs = await probeDurationMs(inputPath, ffmpegPath, timeoutMs);
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), "taskmaster-asr-chunks-"));
  const cleanup = async (): Promise<void> => {
    try {
      await rm(workDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  };

  try {
    const chunks: AudioChunk[] = [];
    let index = 0;
    for (let offsetMs = 0; offsetMs < totalDurationMs; offsetMs += chunkLengthMs, index += 1) {
      const durationMs = Math.min(chunkLengthMs, totalDurationMs - offsetMs);
      if (durationMs <= 0) break;
      const chunkPath = path.join(workDir, `chunk_${String(index).padStart(3, "0")}.flac`);
      await runFfmpeg(
        ffmpegPath,
        [
          "-hide_banner",
          "-nostdin",
          "-y",
          "-ss",
          (offsetMs / 1000).toFixed(3),
          "-i",
          inputPath,
          "-t",
          (durationMs / 1000).toFixed(3),
          "-vn",
          "-sn",
          "-dn",
          "-ac",
          "1",
          "-ar",
          "16000",
          "-c:a",
          "flac",
          chunkPath,
        ],
        timeoutMs
      );
      chunks.push({ index, path: chunkPath, offsetMs, durationMs });
    }
    if (chunks.length === 0) {
      throw new AudioFailure({
        code: "AUDIO_PREPROCESS_FAILED",
        message: "Die ASR-Datei enthält keinen verwertbaren Abschnitt.",
        retryable: false,
      });
    }
    return { chunks, cleanup };
  } catch (error) {
    await cleanup();
    if (error instanceof AudioFailure) throw error;
    throw new AudioFailure({
      code: "AUDIO_PREPROCESS_FAILED",
      message: "Audio konnte nicht in Transkriptionsblöcke geteilt werden.",
      retryable: false,
    });
  }
}

/**
 * Normalisiert das Original auf 16 kHz Mono und entfernt Stille. Das temporäre
 * Arbeitsverzeichnis liegt in `os.tmpdir()` und wird über `cleanup()` entfernt.
 */
export async function preprocessAudioFile(
  inputPath: string,
  options: PreprocessOptions = {}
): Promise<PreprocessResult> {
  const ffmpegPath = options.ffmpegPath ?? config.ffmpegPath;
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const workDir = await mkdtemp(path.join(os.tmpdir(), "taskmaster-asr-"));
  const cleanup = async (): Promise<void> => {
    try {
      await rm(workDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  };

  try {
    const normalized = path.join(workDir, "normalized.wav");
    await runFfmpeg(
      ffmpegPath,
      [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-i",
        inputPath,
        "-vn",
        "-sn",
        "-dn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        normalized,
      ],
      timeoutMs
    );

    const silenceOutput = await runFfmpeg(
      ffmpegPath,
      [
        "-hide_banner",
        "-nostdin",
        "-i",
        normalized,
        "-af",
        `silencedetect=noise=${SILENCE_NOISE}:d=${SILENCE_MIN_SEC}`,
        "-f",
        "null",
        "-",
      ],
      timeoutMs
    );
    const parsed = parseSilenceDetect(silenceOutput);
    const durationMs = parsed.durationSec !== null ? Math.round(parsed.durationSec * 1000) : 0;
    const intervals = computeTrimIntervals(parsed.durationSec, parsed.silences);
    const trimmed = isTrimmed(intervals, durationMs);

    if (!trimmed || intervals.length === 0) {
      return {
        asrPath: normalized,
        asrMimeType: "audio/wav",
        trimIntervals:
          intervals.length > 0
            ? intervals
            : [{ originalStartMs: 0, originalEndMs: durationMs, trimmedStartMs: 0, trimmedEndMs: durationMs }],
        originalDurationMs: durationMs,
        trimmed: false,
        cleanup,
      };
    }

    const asrPath = path.join(workDir, "asr.flac");
    const parts = intervals
      .map(
        (interval, index) =>
          `[0:a]atrim=start=${(interval.originalStartMs / 1000).toFixed(3)}:end=${(
            interval.originalEndMs / 1000
          ).toFixed(3)},asetpts=PTS-STARTPTS[a${index}]`
      )
      .join(";");
    const concatInputs = intervals.map((_, index) => `[a${index}]`).join("");
    const filter = `${parts};${concatInputs}concat=n=${intervals.length}:v=0:a=1[out]`;
    await runFfmpeg(
      ffmpegPath,
      [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-i",
        normalized,
        "-filter_complex",
        filter,
        "-map",
        "[out]",
        "-c:a",
        "flac",
        asrPath,
      ],
      timeoutMs
    );
    try {
      await unlink(normalized);
    } catch {
      // normalisierte Datei bleibt bis cleanup liegen
    }
    return {
      asrPath,
      asrMimeType: "audio/flac",
      trimIntervals: intervals,
      originalDurationMs: durationMs,
      trimmed: true,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    if (error instanceof AudioFailure) throw error;
    throw new AudioFailure({
      code: "AUDIO_PREPROCESS_FAILED",
      message: "Audio-Vorverarbeitung fehlgeschlagen.",
      retryable: false,
    });
  }
}
