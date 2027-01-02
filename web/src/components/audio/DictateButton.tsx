import { useCallback, useEffect, useRef, useState } from "react";
import { Box, CircularProgress, IconButton, Tooltip, Typography } from "@mui/material";
import { Mic, Stop } from "@mui/icons-material";
import { useNotify } from "../../context/NotifyContext";
import { isModelReady, transcribeBlob } from "../../asr/transcription";
import { describeRecordingError, testAudioRecording } from "../../audio/recorder";

export type DictationStatus = "idle" | "starting" | "recording" | "transcribing";

interface Props {
  onText: (text: string) => void;
  disabled?: boolean;
  size?: "small" | "medium";
  /**
   * Meldet, ob gerade vorabgeprüft, aufgenommen oder transkribiert wird.
   * Damit kann der Aufrufer z. B. Senden und „Neues Gespräch“ sperren.
   */
  onBusyChange?: (busy: boolean) => void;
  /** Detaillierter Zustand für sichtbare Statusanzeigen des Aufrufers. */
  onStatusChange?: (status: DictationStatus) => void;
  /** Zeigt den Zustand zusätzlich als Text neben dem Mikrofon-Symbol. */
  showStatus?: boolean;
}

const MIME_CANDIDATES = [
  "audio/ogg;codecs=opus",
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
];

const MODEL_MISSING_MESSAGE =
  "Sprachmodell fehlt – bitte im Profil im Abschnitt „Transkription auf diesem Gerät“ einrichten.";

/** Dieselben Aufnahmeeinstellungen wie beim Vorabtest in `audio/recorder.ts`. */
const AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  channelCount: 1,
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
};

const STATUS_LABELS: Record<DictationStatus, string> = {
  idle: "",
  starting: "Mikrofon wird geprüft…",
  recording: "Aufnahme läuft",
  transcribing: "Wird transkribiert…",
};

function statusTextFor(status: DictationStatus, elapsed: number): string {
  if (status === "recording") return `${STATUS_LABELS.recording} (${elapsed} s)`;
  return STATUS_LABELS[status];
}

/**
 * Diktat in ein beliebiges Textfeld: die Aufnahme bleibt auf dem Gerät, wird
 * lokal (Parakeet) transkribiert und der Text wird über `onText` angehängt.
 * Es wird kein Audio gespeichert oder hochgeladen und nichts automatisch
 * gesendet. Vor dem Start prüft ein kurzer Vorabtest Mikrofon und Browser.
 */
export function DictateButton({
  onText,
  disabled,
  size = "small",
  onBusyChange,
  onStatusChange,
  showStatus = false,
}: Props) {
  const notify = useNotify();
  const [status, setStatus] = useState<DictationStatus>("idle");
  const [elapsed, setElapsed] = useState(0);

  const statusRef = useRef<DictationStatus>("idle");
  const mountedRef = useRef(true);
  const disabledRef = useRef(Boolean(disabled));
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedRef = useRef(0);

  const onTextRef = useRef(onText);
  const notifyRef = useRef(notify);
  const onBusyChangeRef = useRef(onBusyChange);
  const onStatusChangeRef = useRef(onStatusChange);
  onTextRef.current = onText;
  notifyRef.current = notify;
  onBusyChangeRef.current = onBusyChange;
  onStatusChangeRef.current = onStatusChange;
  disabledRef.current = Boolean(disabled);

  const applyStatus = useCallback((next: DictationStatus) => {
    if (statusRef.current === next) return;
    statusRef.current = next;
    if (mountedRef.current) setStatus(next);
    onStatusChangeRef.current?.(next);
    onBusyChangeRef.current?.(next !== "idle");
  }, []);

  const stopStream = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = null;
    stream?.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        // Spur wurde eventuell bereits vom Browser beendet.
      }
    });
  }, []);

  useEffect(() => {
    if (status !== "recording") return;
    const interval = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - startedRef.current) / 1000)),
      250
    );
    return () => window.clearInterval(interval);
  }, [status]);

  // Aufräumen beim Verlassen: Aufnahme stoppen, Mikrofon freigeben, Eltern
  // über den beendeten Busy-Zustand informieren und keine Transkription mehr
  // an das dann unmountete Textfeld liefern.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const recorder = recorderRef.current;
      recorderRef.current = null;
      if (recorder) {
        recorder.ondataavailable = null;
        recorder.onerror = null;
        recorder.onstop = null;
        try {
          if (recorder.state !== "inactive") recorder.stop();
        } catch {
          // Recorder war bereits inaktiv.
        }
      }
      stopStream();
      chunksRef.current = [];
      if (statusRef.current !== "idle") {
        statusRef.current = "idle";
        onStatusChangeRef.current?.("idle");
        onBusyChangeRef.current?.(false);
      }
    };
  }, [stopStream]);

  const handleStop = async (stream: MediaStream, mimeType: string) => {
    stream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        // Spur wurde eventuell bereits vom Browser beendet.
      }
    });
    if (streamRef.current === stream) streamRef.current = null;
    recorderRef.current = null;

    if (!mountedRef.current) {
      chunksRef.current = [];
      return;
    }

    applyStatus("transcribing");
    try {
      const blob = new Blob(chunksRef.current, { type: mimeType });
      chunksRef.current = [];
      const result = await transcribeBlob(blob);
      if (!mountedRef.current) return;
      const text = result.text.trim();
      if (text) onTextRef.current(text);
      else notifyRef.current("Nichts erkannt – bitte deutlicher sprechen und erneut versuchen.", "warning");
    } catch (error) {
      if (!mountedRef.current) return;
      const message = error instanceof Error ? error.message : String(error);
      notifyRef.current(`Transkription fehlgeschlagen: ${message}`, "error");
    } finally {
      chunksRef.current = [];
      if (mountedRef.current) applyStatus("idle");
    }
  };

  const start = async () => {
    if (statusRef.current !== "idle") return;
    applyStatus("starting");
    let stream: MediaStream | null = null;

    const fail = (message: string, severity: "warning" | "error" = "error") => {
      stopStream();
      if (!mountedRef.current) return;
      notifyRef.current(message, severity);
      applyStatus("idle");
    };

    try {
      if (!(await isModelReady())) {
        fail(MODEL_MISSING_MESSAGE, "warning");
        return;
      }
      if (!mountedRef.current || disabledRef.current) {
        if (mountedRef.current) applyStatus("idle");
        return;
      }

      // Kurzer Vorabtest: prüft sicheren Kontext, Mikrofonzugriff und ob
      // tatsächlich Audiodaten ankommen – mit verständlichen Fehlermeldungen.
      try {
        await testAudioRecording();
      } catch (error) {
        fail(`Diktat nicht möglich: ${describeRecordingError(error)}`);
        return;
      }
      if (!mountedRef.current || disabledRef.current) {
        if (mountedRef.current) applyStatus("idle");
        return;
      }

      if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
        fail("Diktat nicht möglich: Dieser Browser unterstützt keine Audioaufnahme.");
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        fail("Diktat nicht möglich: Dieser Browser unterstützt keine Audioaufnahme.");
        return;
      }

      const mimeType = MIME_CANDIDATES.find((candidate) => MediaRecorder.isTypeSupported(candidate));
      if (!mimeType) {
        fail("Diktat nicht möglich: Dieser Browser unterstützt kein Audioformat für Aufnahmen.");
        return;
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: AUDIO_CONSTRAINTS });
      } catch (error) {
        fail(`Diktat nicht möglich: ${describeRecordingError(error)}`);
        return;
      }

      if (!mountedRef.current || disabledRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        if (mountedRef.current) applyStatus("idle");
        return;
      }

      const activeStream = stream;
      streamRef.current = activeStream;
      const recorder = new MediaRecorder(activeStream, { mimeType });
      recorderRef.current = recorder;
      chunksRef.current = [];

      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        if (recorderRef.current === recorder) recorderRef.current = null;
        recorder.ondataavailable = null;
        recorder.onstop = null;
        activeStream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
            // Spur eventuell bereits beendet.
          }
        });
        if (streamRef.current === activeStream) streamRef.current = null;
        chunksRef.current = [];
        if (!mountedRef.current) return;
        notifyRef.current("Die Aufnahme ist fehlgeschlagen. Bitte versuche es erneut.", "error");
        applyStatus("idle");
      };
      recorder.onstop = () => {
        void handleStop(activeStream, mimeType);
      };

      recorder.start();
      startedRef.current = Date.now();
      setElapsed(0);
      applyStatus("recording");
    } catch (error) {
      const recorder = recorderRef.current;
      recorderRef.current = null;
      if (recorder) {
        recorder.ondataavailable = null;
        recorder.onerror = null;
        recorder.onstop = null;
        try {
          if (recorder.state !== "inactive") recorder.stop();
        } catch {
          // Recorder war bereits inaktiv.
        }
      }
      if (stream) {
        stream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
            // Spur eventuell bereits beendet.
          }
        });
      }
      const message = error instanceof Error ? error.message : describeRecordingError(error);
      fail(`Diktat nicht möglich: ${message}`);
    }
  };

  const stop = () => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    recorderRef.current = null;
    try {
      if (recorder.state !== "inactive") recorder.stop();
    } catch {
      // Manche Browser werfen, wenn der Recorder gerade von selbst endet; der
      // onstop-Handler räumt auf, sofern er noch feuert.
      recorder.onstop = null;
      recorder.ondataavailable = null;
      stopStream();
      if (mountedRef.current) applyStatus("idle");
    }
  };

  const recording = status === "recording";
  const busy = status === "starting" || status === "transcribing";
  // Während der Aufnahme darf der Stopp-Klick nie durch ein von außen
  // gesetztes `disabled` blockiert werden (z. B. wenn ein anderes Gerät busy wird).
  const buttonDisabled = busy || (Boolean(disabled) && !recording);

  const tooltip = recording
    ? `Aufnahme stoppen (${elapsed} s)`
    : status === "starting"
      ? "Mikrofon wird geprüft…"
      : status === "transcribing"
        ? "Transkribiert…"
        : "Diktieren (lokal, ohne Server)";

  const ariaLabel = recording
    ? "Aufnahme stoppen"
    : status === "starting"
      ? "Mikrofon wird geprüft"
      : status === "transcribing"
        ? "Diktat wird transkribiert"
        : "Diktieren";

  const visibleText = statusTextFor(status, elapsed);

  return (
    <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75, minWidth: 0 }}>
      <Tooltip title={tooltip}>
        <span>
          <IconButton
            size={size}
            color={recording ? "error" : "default"}
            onClick={recording ? stop : () => void start()}
            disabled={buttonDisabled}
            aria-label={ariaLabel}
            aria-busy={busy}
          >
            {busy ? (
              <CircularProgress size={size === "small" ? 16 : 20} color="inherit" />
            ) : recording ? (
              <Stop fontSize={size} />
            ) : (
              <Mic fontSize={size} />
            )}
          </IconButton>
        </span>
      </Tooltip>
      {showStatus && visibleText ? (
        <Typography
          variant="caption"
          color={recording ? "error.main" : "text.secondary"}
          role="status"
          aria-live="polite"
          sx={{ whiteSpace: "nowrap" }}
        >
          {visibleText}
        </Typography>
      ) : visibleText ? (
        <Box
          component="span"
          role="status"
          aria-live="polite"
          sx={{
            position: "absolute",
            width: 1,
            height: 1,
            overflow: "hidden",
            clip: "rect(0 0 0 0)",
            whiteSpace: "nowrap",
            border: 0,
            p: 0,
            m: -1,
          }}
        >
          {visibleText}
        </Box>
      ) : null}
    </Box>
  );
}
