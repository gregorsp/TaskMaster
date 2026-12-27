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
