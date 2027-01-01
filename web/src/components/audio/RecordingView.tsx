import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  IconButton,
  MenuItem,
  Paper,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from "@mui/material";
import { Check, Close, ContentCopy, Edit as EditIcon, Lock, Pause, PlayArrow } from "@mui/icons-material";
import {
  getPlaybackUrl,
  getRawTranscript,
  putSegments,
  retryJob,
  updateRecordingTranscriptionSettings,
  type NoteRecording,
  type RawTranscriptResponse,
} from "../../api/notesApi";
import { getAudioSettings, type AudioBackend } from "../../api/audioSettingsApi";
import { useNotify } from "../../context/NotifyContext";

const BACKEND_LABELS: Record<AudioBackend, string> = {
  saia: "GWDG SAIA (Cloud)",
  local: "Lokaler Sidecar",
  parakeet: "Parakeet (lokal)",
};

/** Fehlermeldung aus der einheitlichen API-Antwort `{ error: { code, message } }` lesen. */
function getApiErrorMessage(error: unknown, fallback: string): string {
  const apiError = (
    error as { response?: { data?: { error?: { message?: unknown } } } } | null | undefined
  )?.response?.data?.error;
  const message = typeof apiError?.message === "string" ? apiError.message.trim() : "";
  return message || fallback;
}

function formatMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Fließtext statt einer Zeile pro Segment: Segmente werden zu Absätzen
 * zusammengezogen. Auch alte Aufnahmen mit wortweisen Segmenten lesen sich
 * dadurch wie Text.
 */
function toParagraphs(segments: Array<{ text: string }>): string[] {
  const paragraphs: string[] = [];
  let current = "";
  let sentences = 0;

  for (const segment of segments) {
    const text = segment.text.trim();
    if (!text) continue;
    current = current ? `${current} ${text}` : text;
    if (/[.!?…]$/.test(text)) sentences += 1;

    if (current.length >= 420 || sentences >= 4) {
      paragraphs.push(current);
      current = "";
      sentences = 0;
    }
  }

  if (current) paragraphs.push(current);
  return paragraphs;
}

interface Props {
  recording: NoteRecording;
  onSaved?: () => void;
  /** Schreibgeschützte Archivansicht: nur Abspielen, Lesen und Kopieren. */
  readOnly?: boolean;
}

/**
 * Gemeinsamer Baustein für jede Aufnahme: Player, Textansicht und
 * Segment-Korrektur. Notizen und Meditations-Sessions nutzen ihn identisch —
 * nur die Hülle drumherum unterscheidet sich.
 */
export function RecordingView({ recording, onSaved, readOnly = false }: Props) {
  const notify = useNotify();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentMs, setCurrentMs] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"text" | "transcript" | "raw">("text");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [speakerDraft, setSpeakerDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [segments, setSegments] = useState(recording.segments);
  const [savingSettings, setSavingSettings] = useState(false);
  const [availableBackends, setAvailableBackends] = useState<AudioBackend[] | null>(null);
  const [rawCache, setRawCache] = useState<Record<string, RawTranscriptResponse>>({});
  const [rawLoadingId, setRawLoadingId] = useState<string | null>(null);
  const [rawError, setRawError] = useState<{ recordingId: string; message: string } | null>(null);
  const rawCacheRef = useRef<Record<string, RawTranscriptResponse>>({});
  const rawRequestRef = useRef<string | null>(null);

  useEffect(() => {
    setSegments(recording.segments);
  }, [recording.segments]);

  useEffect(() => {
    let cancelled = false;
    getPlaybackUrl(recording.id)
      .then((result) => {
        if (!cancelled) setUrl(result.url);
      })
      .catch(() => {
        if (!cancelled) setError("Audio konnte nicht geladen werden");
      });
    return () => {
      cancelled = true;
    };
  }, [recording.id]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const onTime = () => setCurrentMs(audio.currentTime * 1000);
    const onEnded = () => {
      setPlaying(false);
      setCurrentMs(0);
      audio.currentTime = 0;
    };

    audio.addEventListener("timeupdate", onTime);
    audio.addEventListener("ended", onEnded);
    return () => {
      audio.removeEventListener("timeupdate", onTime);
      audio.removeEventListener("ended", onEnded);
    };
  }, [url]);

  // Backend-Verfügbarkeit einmal laden; ohne Einstellungen bleibt nur das
  // aktuelle Backend wählbar (Fallback in den abgeleiteten Optionen).
  useEffect(() => {
    let cancelled = false;
    getAudioSettings()
      .then((settings) => {
        if (!cancelled) setAvailableBackends(settings.availableBackends);
      })
      .catch(() => {
        if (!cancelled) setAvailableBackends(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const loadRawTranscript = async (recordingId: string, rawPath?: string | null) => {
    const cached = rawCacheRef.current[recordingId];
    // Eine neue Rohrevision (geänderter Pfad, z. B. nach Re-Transkription) wird
    // neu geladen; sonst dient der Cache pro Aufnahme-ID.
    if (cached && (!rawPath || cached.rawPath === rawPath)) {
      setRawError(null);
      return;
    }
    if (rawRequestRef.current === recordingId) return;
    rawRequestRef.current = recordingId;
    setRawError(null);
    setRawLoadingId(recordingId);
    try {
      const data = await getRawTranscript(recordingId);
      rawCacheRef.current = { ...rawCacheRef.current, [recordingId]: data };
      setRawCache(rawCacheRef.current);
    } catch (err) {
      setRawError({
        recordingId,
        message: getApiErrorMessage(err, "Rohtranskript konnte nicht geladen werden."),
      });
    } finally {
      if (rawRequestRef.current === recordingId) rawRequestRef.current = null;
      setRawLoadingId((current) => (current === recordingId ? null : current));
    }
  };

  // Rohtranskript erst beim Umschalten in den Modus "raw" laden (und je
  // Aufnahme-ID cachen); Fehler werden im Alert mit Retry angeboten.
  useEffect(() => {
    const cached = rawCacheRef.current[recording.id];
    if (
      mode === "raw" &&
      recording.transcriptRawPath &&
      (!cached || cached.rawPath !== recording.transcriptRawPath) &&
      rawRequestRef.current !== recording.id
    ) {
      void loadRawTranscript(recording.id, recording.transcriptRawPath);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, recording.id, recording.transcriptRawPath]);

  useEffect(() => {
    if (mode === "raw" && !recording.transcriptRawPath) setMode("text");
  }, [mode, recording.transcriptRawPath]);

  const currentBackend: AudioBackend | null = recording.backend ?? null;
  const privacy: "cloud" | "local_only" | null =
    recording.privacy ?? (currentBackend ? (currentBackend === "saia" ? "cloud" : "local_only") : null);

  // Eindeutige Optionen: verfügbare Backends + das aktuelle. „Nur lokal“ ist
  // ein harter Deckel – SAIA darf dann nicht angeboten werden.
  const backendOptions: AudioBackend[] = [];
  for (const candidate of [...(availableBackends ?? []), ...(currentBackend ? [currentBackend] : [])]) {
    if (!backendOptions.includes(candidate)) backendOptions.push(candidate);
  }
  if (privacy === "local_only") {
    const saiaIndex = backendOptions.indexOf("saia");
    if (saiaIndex >= 0) backendOptions.splice(saiaIndex, 1);
  }
  const selectedBackendValue =
    currentBackend && backendOptions.includes(currentBackend) ? currentBackend : "";
  const rawText = rawCache[recording.id]?.text ?? "";

  const changeBackend = async (next: AudioBackend) => {
    if (savingSettings || next === currentBackend) return;
    setSavingSettings(true);
    try {
      await updateRecordingTranscriptionSettings(recording.id, { backend: next });
      notify("Backend geändert – Transkription wird neu eingeplant.");
      onSaved?.();
    } catch (err) {
      notify(getApiErrorMessage(err, "Backend konnte nicht geändert werden."), "error");
    } finally {
      setSavingSettings(false);
    }
  };

  const enforceLocalOnly = async () => {
    if (savingSettings) return;
    let target: AudioBackend;
    if (currentBackend && currentBackend !== "saia") {
      target = currentBackend;
    } else {
      const available = availableBackends ?? [];
      if (available.includes("local")) {
        target = "local";
      } else if (available.includes("parakeet")) {
        target = "parakeet";
      } else {
        notify("Kein lokales Backend verfügbar – bitte zuerst Audio-Einstellungen konfigurieren.", "error");
        return;
      }
    }
    setSavingSettings(true);
    try {
      await updateRecordingTranscriptionSettings(recording.id, {
        backend: target,
        privacy: "local_only",
      });
      notify("„Nur lokal“ erzwungen – die Aufnahme wird dauerhaft nur lokal verarbeitet.");
      onSaved?.();
    } catch (err) {
      notify(getApiErrorMessage(err, "„Nur lokal“ konnte nicht erzwungen werden."), "error");
    } finally {
      setSavingSettings(false);
    }
  };

  const toggle = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      await audio.play();
      setPlaying(true);
    } else {
      audio.pause();
      setPlaying(false);
    }
  };

  const seek = (ms: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.currentTime = ms / 1000;
    setCurrentMs(ms);
  };

  const startEdit = (segmentId: string, text: string, speaker?: string | null) => {
    setEditingId(segmentId);
    setDraft(text);
    setSpeakerDraft(speaker ?? "");
  };

  const saveEdit = async () => {
    if (!editingId || readOnly) return;
    setSaving(true);
    try {
      const next = segments.map((segment) =>
        segment.id === editingId
          ? { ...segment, text: draft.trim(), speaker: speakerDraft.trim() || null }
          : segment
      );
      const result = await putSegments(
        recording.id,
        next.map((segment) => ({
          startMs: segment.startMs,
          endMs: segment.endMs,
          text: segment.text,
          speaker: segment.speaker ?? null,
        }))
      );
      setSegments(result.segments);
      setEditingId(null);
      onSaved?.();
    } catch {
      notify("Korrektur konnte nicht gespeichert werden", "error");
    }
    setSaving(false);
  };

  const copyText = async () => {
    const text = mode === "raw" ? rawText : segments.map((segment) => segment.text).join(" ");
    try {
      await navigator.clipboard.writeText(text);
      notify("Text kopiert");
    } catch {
      notify("Kopieren nicht möglich", "error");
    }
  };

  const activeIndex = segments.findIndex(
    (segment) => currentMs >= segment.startMs && currentMs <= segment.endMs
  );
  const totalMs = recording.durationMs || 0;
  const progress = totalMs > 0 ? Math.min(100, (currentMs / totalMs) * 100) : 0;
  const copyDisabled = mode === "raw" ? rawText.length === 0 : segments.length === 0;

  if (error) {
    return (
      <Typography variant="body2" color="error">
        {error}
      </Typography>
    );
  }

  return (
    <Box>
      {url && <audio ref={audioRef} src={url} preload="metadata" />}

      {(currentBackend || privacy || recording.backendModel) && (
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mb: 1 }}>
          {currentBackend && (
            <Chip size="small" variant="outlined" label={BACKEND_LABELS[currentBackend] ?? currentBackend} />
          )}
          {privacy && (
            <Chip
              size="small"
              variant="outlined"
              color={privacy === "local_only" ? "success" : "default"}
              icon={privacy === "local_only" ? <Lock sx={{ fontSize: 14 }} /> : undefined}
              label={privacy === "local_only" ? "Nur lokal" : "Cloud erlaubt"}
            />
          )}
          {!readOnly && currentBackend && backendOptions.length > 1 && (
            <TextField
              select
              size="small"
              label="Backend"
              value={selectedBackendValue}
              onChange={(event) => void changeBackend(event.target.value as AudioBackend)}
              disabled={savingSettings}
              sx={{ minWidth: 200 }}
            >
              {backendOptions.map((option) => (
                <MenuItem key={option} value={option}>
                  {BACKEND_LABELS[option]}
                </MenuItem>
              ))}
            </TextField>
          )}
          {!readOnly && privacy === "cloud" && (
            <Tooltip title="„Nur lokal“ ist dauerhaft: Die Aufnahme kann danach nicht mehr an einen Cloud-Anbieter gegeben werden.">
              <span>
                <Button
                  size="small"
                  variant="outlined"
                  color="warning"
                  onClick={() => void enforceLocalOnly()}
                  disabled={savingSettings}
                >
                  Nur lokal erzwingen
                </Button>
              </span>
            </Tooltip>
          )}
          {recording.backendModel && (
            <Typography variant="caption" color="text.secondary">
              Modell: {recording.backendModel}
            </Typography>
          )}
        </Stack>
      )}

      <Stack direction="row" spacing={1} alignItems="center">
        <IconButton onClick={toggle} disabled={!url} aria-label={playing ? "Pause" : "Abspielen"}>
          {playing ? <Pause /> : <PlayArrow />}
        </IconButton>
        <Box
          sx={{ flex: 1, height: 6, bgcolor: "action.hover", borderRadius: 3, cursor: url ? "pointer" : "default" }}
          onClick={(event) => {
            if (!url || totalMs <= 0) return;
            const rect = event.currentTarget.getBoundingClientRect();
            const ratio = (event.clientX - rect.left) / rect.width;
            seek(Math.max(0, Math.min(totalMs, ratio * totalMs)));
          }}
        >
          <Box sx={{ width: `${progress}%`, height: "100%", bgcolor: "primary.main", borderRadius: 3 }} />
        </Box>
        <Typography variant="caption" sx={{ fontFamily: "JetBrains Mono, monospace", minWidth: 84 }}>
          {formatMs(currentMs)} / {formatMs(totalMs)}
        </Typography>
      </Stack>

      {recording.job?.status === "failed" && (
        <Alert
          severity="error"
          sx={{ mt: 1 }}
          action={readOnly ? undefined : (
            <Button
              size="small"
              color="inherit"
              onClick={async () => {
                if (!recording.job) return;
                await retryJob(recording.job.id);
                notify("Transkription erneut eingeplant");
                onSaved?.();
              }}
            >
              Erneut versuchen
            </Button>
          )}
        >
          Transkription fehlgeschlagen{recording.job.error ? `: ${recording.job.error}` : ""}
        </Alert>
      )}

      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        justifyContent="space-between"
        flexWrap="wrap"
        useFlexGap
        sx={{ mt: 1 }}
      >
        <ToggleButtonGroup
          size="small"
          exclusive
          value={mode}
          onChange={(_event, next: "text" | "transcript" | "raw" | null) => next && setMode(next)}
        >
          <ToggleButton value="text">Text</ToggleButton>
          <ToggleButton value="transcript">Transkript</ToggleButton>
          {recording.transcriptRawPath && <ToggleButton value="raw">Rohtranskript</ToggleButton>}
        </ToggleButtonGroup>
        <Tooltip title={mode === "raw" ? "Rohtext kopieren" : "Text kopieren"}>
          <span>
            <IconButton size="small" onClick={copyText} disabled={copyDisabled}>
              <ContentCopy fontSize="small" />
            </IconButton>
          </span>
        </Tooltip>
      </Stack>

      {(mode === "text" || mode === "transcript") && segments.length === 0 && (
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
          Noch kein Transkript.
        </Typography>
      )}

      {mode === "text" && segments.length > 0 && (
        <Box sx={{ mt: 1 }}>
          {toParagraphs(segments).map((paragraph, index) => (
            <Typography key={index} variant="body1" sx={{ lineHeight: 1.7, mb: 1.5 }}>
              {paragraph}
            </Typography>
          ))}
        </Box>
      )}

      {mode === "transcript" && segments.length > 0 && (
        <Stack spacing={0.5} sx={{ mt: 1, maxHeight: 320, overflowY: "auto" }}>
          {segments.map((segment, index) => (
            <Paper
              key={segment.id}
              variant="outlined"
              sx={{
                px: 1,
                py: 0.5,
                bgcolor: index === activeIndex ? "action.selected" : undefined,
                borderColor: index === activeIndex ? "primary.main" : undefined,
              }}
            >
              {editingId === segment.id ? (
                <Stack spacing={1}>
                  <Stack direction="row" spacing={1} alignItems="flex-start">
                    <TextField
                      autoFocus
                      fullWidth
                      size="small"
                      multiline
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.shiftKey) {
                          event.preventDefault();
                          void saveEdit();
                        } else if (event.key === "Escape") {
                          setEditingId(null);
                        }
                      }}
                    />
                    <IconButton size="small" onClick={() => void saveEdit()} disabled={saving} aria-label="Speichern">
                      <Check fontSize="small" />
                    </IconButton>
                    <IconButton size="small" onClick={() => setEditingId(null)} aria-label="Abbrechen">
                      <Close fontSize="small" />
                    </IconButton>
                  </Stack>
                  <TextField
                    size="small"
                    label="Sprecher (optional)"
                    value={speakerDraft}
                    onChange={(event) => setSpeakerDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void saveEdit();
                      } else if (event.key === "Escape") {
                        setEditingId(null);
                      }
                    }}
                    sx={{ maxWidth: 280 }}
                    inputProps={{ maxLength: 120 }}
                  />
                </Stack>
              ) : (
                <Stack direction="row" spacing={1} alignItems="baseline">
                  <Button
                    size="small"
                    onClick={() => seek(segment.startMs)}
                    sx={{ minWidth: 0, px: 0.5, fontFamily: "JetBrains Mono, monospace", fontSize: 12 }}
                  >
                    {formatMs(segment.startMs)}
                  </Button>
                  {segment.speaker?.trim() && (
                    <Chip
                      size="small"
                      variant="outlined"
                      label={segment.speaker.trim()}
                      sx={{ height: 20, fontSize: 11, maxWidth: 160 }}
                    />
                  )}
                  <Typography
                    variant="body2"
                    sx={{ flex: 1, cursor: readOnly ? "default" : "text" }}
                    onClick={readOnly ? undefined : () => startEdit(segment.id, segment.text, segment.speaker)}
                  >
                    {segment.text}
                  </Typography>
                  {!readOnly && (
                    <IconButton
                      size="small"
                      onClick={() => startEdit(segment.id, segment.text, segment.speaker)}
                      aria-label="Segment bearbeiten"
                    >
                      <EditIcon sx={{ fontSize: 16 }} />
                    </IconButton>
                  )}
                  {index === activeIndex && <Chip size="small" label="läuft" color="primary" variant="outlined" />}
                </Stack>
              )}
            </Paper>
          ))}
        </Stack>
      )}

      {mode === "raw" &&
        recording.transcriptRawPath &&
        (rawError?.recordingId === recording.id ? (
          <Alert
            severity="error"
            sx={{ mt: 1 }}
            action={
              <Button
                size="small"
                color="inherit"
                onClick={() => void loadRawTranscript(recording.id, recording.transcriptRawPath)}
              >
                Erneut versuchen
              </Button>
            }
          >
            {rawError.message}
          </Alert>
        ) : rawLoadingId === recording.id || !rawCache[recording.id] ? (
          <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1 }}>
            <CircularProgress size={16} />
            <Typography variant="body2" color="text.secondary">
              Rohtranskript wird geladen…
            </Typography>
          </Stack>
        ) : (
          <Box sx={{ mt: 1 }}>
            <Typography
              component="pre"
              variant="body2"
              sx={{
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                fontFamily: "inherit",
                m: 0,
                lineHeight: 1.7,
              }}
            >
              {rawCache[recording.id].text}
            </Typography>
            <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
              Unveränderliche Rohrevision; bearbeitete Segmente stehen unter „Transkript“.
            </Typography>
          </Box>
        ))}
    </Box>
  );
}
