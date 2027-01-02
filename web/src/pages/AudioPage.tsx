import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  IconButton,
  LinearProgress,
  Paper,
  Skeleton,
  Stack,
  Tooltip,
  Typography,
} from "@mui/material";
import { OpenInNew as OpenIcon, Replay as ReplayIcon } from "@mui/icons-material";
import { useAuth } from "../context/AuthContext";
import { useNotify } from "../context/NotifyContext";
import { useActivity } from "../context/ActivityContext";
import {
  getAudioOverview,
  requeueFailedJobs,
  type AudioJob,
  type AudioOverview,
  type AudioScope,
} from "../api/audioApi";
import { retryJob } from "../api/notesApi";
import { AudioStatsPanel } from "../components/stats/AudioStatsPanel";
import { BusyArea } from "../components/common/BusyArea";
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatEta,
  formatDay,
  formatPercent,
  formatRate,
} from "../utils/format";

const ACTIVE_REFRESH_MS = 3_000;
const IDLE_REFRESH_MS = 20_000;

const STATUS_LABEL: Record<string, string> = {
  pending: "wartet",
  claimed: "übernommen",
  running: "läuft",
  done: "fertig",
  failed: "Fehler",
};

function jobTitle(job: AudioJob): string {
  switch (job.ownerType) {
    case "note":
      return job.ownerTitle ? `Notiz · ${job.ownerTitle}` : "Notiz";
    case "journal_entry":
      return `Journal · ${formatDay(job.ownerDate)}`;
    case "journal_answer":
      return `Journalfrage · ${formatDay(job.ownerDate)}${job.ownerTitle ? ` – ${job.ownerTitle}` : ""}`;
    case "meditation_session":
      return `Meditation · ${formatDay(job.ownerDate)}`;
    default:
      return job.ownerType;
  }
}

function JobRow({
  job,
  isOwn,
  onOpen,
  onRetry,
  retrying,
  actionsDisabled,
}: {
  job: AudioJob;
  isOwn: boolean;
  onOpen: (path: string) => void;
  onRetry: (job: AudioJob) => void;
  retrying: boolean;
  actionsDisabled: boolean;
}) {
  const finished = job.finishedAt ?? (job.status === "done" ? job.updatedAt : null);
  const meta = [
    formatDuration(job.durationMs),
    formatBytes(job.byteSize),
    job.language ? job.language.toUpperCase() : null,
    finished ? `fertig ${formatDateTime(finished)}` : null,
    job.status === "failed" ? `zuletzt ${formatDateTime(job.updatedAt)}` : null,
  ].filter(Boolean);

  return (
    <Box
      sx={{
        display: "flex",
        alignItems: "center",
        gap: 1.5,
        py: 0.75,
        borderBottom: 1,
        borderColor: "divider",
        "&:last-of-type": { borderBottom: 0 },
      }}
    >
      <Box sx={{ flexGrow: 1, minWidth: 0 }}>
        <Typography variant="body2" noWrap title={jobTitle(job)}>
          {jobTitle(job)}
        </Typography>
        <Typography variant="caption" color="text.secondary" display="block" noWrap>
          {meta.join(" · ")}
        </Typography>
        {job.error && (
          <Typography variant="caption" color="error.main" display="block">
            {job.error}
          </Typography>
        )}
      </Box>

      {job.percent !== null && job.status !== "done" && (
        <Box sx={{ width: 90 }}>
          <LinearProgress variant="determinate" value={job.percent * 100} sx={{ height: 6, borderRadius: 3 }} />
          <Typography variant="caption" color="text.secondary">
            {formatPercent(job.percent)}
          </Typography>
        </Box>
      )}

      <Chip
        size="small"
        variant="outlined"
        color={job.status === "failed" ? "error" : job.status === "done" ? "success" : "default"}
        label={STATUS_LABEL[job.status] ?? job.status}
      />

      {job.status === "failed" && (
        <Tooltip title="Erneut in die Warteschlange">
          <span>
            <IconButton
              size="small"
              onClick={() => onRetry(job)}
              disabled={actionsDisabled || retrying}
              aria-label={`${jobTitle(job)} erneut in die Warteschlange`}
            >
              {retrying ? <CircularProgress size={16} color="inherit" /> : <ReplayIcon fontSize="small" />}
            </IconButton>
          </span>
        </Tooltip>
      )}

      {isOwn && job.path ? (
        <Tooltip title="Quelle öffnen">
          <IconButton size="small" onClick={() => onOpen(job.path as string)}>
            <OpenIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      ) : (
        <Box sx={{ width: 28 }} />
      )}
    </Box>
  );
}

/** Lokaler Lade-Platzhalter für die erste Audio-Übersicht (statt zentriertem Spinner). */
function AudioOverviewSkeleton() {
  return (
    <Stack spacing={2} aria-hidden="true">
      <Paper sx={{ p: 2 }}>
        <Skeleton variant="text" width="32%" height={32} />
        <Skeleton variant="rounded" height={8} sx={{ my: 1.5 }} />
        <Skeleton variant="text" width="62%" />
        <Skeleton variant="text" width="40%" />
      </Paper>
      <Stack direction="row" spacing={1.5} flexWrap="wrap" useFlexGap>
        {[0, 1, 2, 3].map((index) => (
          <Paper key={index} variant="outlined" sx={{ p: 1.5, flex: "1 1 130px" }}>
            <Skeleton variant="text" width="55%" />
            <Skeleton variant="text" width="35%" height={32} />
          </Paper>
        ))}
      </Stack>
      <Paper sx={{ p: 2 }}>
        <Skeleton variant="text" width="28%" height={30} />
        {[0, 1, 2].map((index) => (
          <Stack key={index} direction="row" spacing={1.5} alignItems="center" sx={{ py: 0.75 }}>
            <Box sx={{ flexGrow: 1, minWidth: 0 }}>
              <Skeleton variant="text" width="60%" />
              <Skeleton variant="text" width="38%" />
            </Box>
            <Skeleton variant="rounded" width={64} height={24} />
          </Stack>
        ))}
      </Paper>
    </Stack>
  );
}

function ProgressPanel({ data, scope }: { data: AudioOverview; scope: AudioScope }) {
  const { run, eta, server, deviceJobs, queue } = data;
  const scopeLabel = scope === "all" ? "alle Aufnahmen" : "deine Warteschlange";

  if (run) {
    return (
      <Paper sx={{ p: 2, mb: 2 }}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" flexWrap="wrap" gap={1} mb={1}>
          <Typography variant="h6">Verarbeitung läuft</Typography>
          <Stack direction="row" spacing={1} alignItems="center">
            <Chip size="small" variant="outlined" label={`seit ${formatDateTime(run.startedAt)}`} />
            <Chip
              size="small"
              variant="outlined"
              label={run.triggeredBy === "admin" ? "manuell gestartet" : "Nachtlauf"}
            />
          </Stack>
        </Stack>

        <LinearProgress variant="determinate" value={run.percent * 100} sx={{ height: 8, borderRadius: 1 }} />

        <Stack direction="row" justifyContent="space-between" flexWrap="wrap" gap={1} mt={1}>
          <Typography variant="body2">
            {formatPercent(run.percent)} der Audiolänge · {run.doneJobs + run.remainingJobs} Aufnahmen in der
            Schlange
          </Typography>
          {eta.etaQueueMs !== null && (
            <Typography variant="body2">
              Restzeit für {scopeLabel}: <strong>ca. {formatEta(eta.etaQueueMs)}</strong>
            </Typography>
          )}
        </Stack>

        {run.current && (
          <Typography variant="body2" color="text.secondary" display="block" mt={0.5}>
            Aktuelle Aufnahme: {formatDuration(run.current.durationMs)} · {formatPercent(run.current.percent)}
            {eta.etaCurrentMs !== null ? ` · noch ca. ${formatEta(eta.etaCurrentMs)}` : ""}
          </Typography>
        )}

        {eta.rate !== null && (
          <Typography variant="caption" color="text.secondary" display="block" mt={0.5}>
            Tempo: {formatRate(eta.rate)}
            {eta.rateSource === "history" ? " (aus dem Verlauf geschätzt)" : ""}
          </Typography>
        )}
      </Paper>
    );
  }

  if (deviceJobs > 0) {
    return (
      <Alert severity="info" sx={{ mb: 2 }}>
        {deviceJobs} Aufnahme{deviceJobs === 1 ? "" : "n"} laufen gerade auf einem Gerät (Browser-Tab). Dort ist kein
        Fortschritt messbar – der Browser meldet nur einen Heartbeat, keine Position im Audio.
      </Alert>
    );
  }

  return (
    <Alert severity={queue.pending > 0 || queue.failed > 0 ? "warning" : "info"} sx={{ mb: 2 }}>
      {queue.pending > 0 || queue.failed > 0
        ? "Wartet — kein Verarbeiter aktiv."
        : "Nichts zu tun — alle Aufnahmen sind transkribiert."}
      {server.enabled
        ? ` Der nächste Server-Lauf startet ${server.nextRunAt ? formatDateTime(server.nextRunAt) : "nachts"}.`
        : " Die Verarbeitung startet, sobald die App in einem Browser geöffnet ist."}
    </Alert>
  );
}

export function AudioPage() {
  const { user } = useAuth();
  const notify = useNotify();
  const navigate = useNavigate();
  const {
    activities,
    isAreaBusy,
    lastCompletedAt,
    refresh: refreshActivity,
  } = useActivity();

  const activityBusy = isAreaBusy("transcription");
  const transcriptionActivity =
    activities.find((activity) => activity.area === "transcription") ?? null;

  const [limit, setLimit] = useState(50);
  const [data, setData] = useState<AudioOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [requeueing, setRequeueing] = useState(false);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const busyRef = useRef(false);
  const loadRef = useRef<() => Promise<void>>(async () => {});
  const wasActivityBusyRef = useRef(activityBusy);
  const previousCompletedAtRef = useRef<string | null>(lastCompletedAt);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(async () => {
    const requestId = ++requestSeqRef.current;
    try {
      const next = await getAudioOverview({ scope: "mine", limit });
      if (!mountedRef.current || requestId !== requestSeqRef.current) return;
      setData(next);
      setError(null);
    } catch (err) {
      if (!mountedRef.current || requestId !== requestSeqRef.current) return;
      setError(err instanceof Error ? err.message : "Übersicht konnte nicht geladen werden");
    } finally {
      if (mountedRef.current && requestId === requestSeqRef.current) setLoading(false);
    }
  }, [limit]);
  loadRef.current = load;

  // Solange eine Transkription läuft (auch auf einem anderen Gerät), häufiger
  // nachladen, damit Fortschritt und Status zeitnah sichtbar bleiben.
  const active = Boolean(data?.run) || (data?.deviceJobs ?? 0) > 0 || activityBusy;

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), active ? ACTIVE_REFRESH_MS : IDLE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load, active]);

  // Cross-Device: Endet die Transkription (oder wurde sie zwischen zwei
  // Abfragen fertig), die Übersicht sofort still nachladen, damit neue
  // Transkripte und Job-Status ohne Warten erscheinen. Ein gemeinsamer
  // Durchlauf verhindert doppelte Abfragen, wenn Busy-Ende und
  // `lastCompletedAt` zusammenfallen.
  useEffect(() => {
    const wasBusy = wasActivityBusyRef.current;
    const previousCompletedAt = previousCompletedAtRef.current;
    wasActivityBusyRef.current = activityBusy;
    previousCompletedAtRef.current = lastCompletedAt;
    if (wasBusy && !activityBusy) {
      void loadRef.current();
      return;
    }
    if (lastCompletedAt && lastCompletedAt !== previousCompletedAt && !activityBusy) {
      void loadRef.current();
    }
  }, [activityBusy, lastCompletedAt]);

  const initialLoading = loading && !data;
  // Lokale Lade-/Aktionszustände und die (auch geräteübergreifende)
  // Transkription sperren und dimmen die Übersicht, statt einen globalen
  // Overlay zu zeigen.
  const busy = Boolean(
    initialLoading || loading || retryingId !== null || requeueing || activityBusy
  );
  busyRef.current = busy;
  const busyLabel = loading
    ? "Audio-Übersicht wird geladen …"
    : retryingId !== null
      ? "Auftrag wird erneut eingeplant …"
      : requeueing
        ? "Fehlgeschlagene Aufträge werden erneut eingereiht …"
        : activityBusy
          ? transcriptionActivity?.label ?? "Transkription läuft …"
          : undefined;

  const handleRetry = async (job: AudioJob) => {
    if (busyRef.current || retryingId !== null) return;
    setRetryingId(job.id);
    try {
      await retryJob(job.id);
      notify("Auftrag wieder eingeplant", "success");
      // Der Server leitet den Transkriptions-Busy-Status aus den Jobs ab;
      // sofort nachfragen, statt bis zum nächsten Activity-Poll zu warten.
      void refreshActivity();
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Erneut einplanen fehlgeschlagen", "error");
    } finally {
      setRetryingId(null);
    }
  };

  const handleRequeueAll = async () => {
    if (busyRef.current || requeueing) return;
    if (!window.confirm("Alle deine fehlgeschlagenen Aufträge erneut in die Warteschlange stellen?")) return;
    setRequeueing(true);
    try {
      const count = await requeueFailedJobs("mine");
      notify(
        count === 0 ? "Keine fehlgeschlagenen Aufträge" : `${count} Auftrag${count === 1 ? "" : "e"} wieder eingeplant`,
        count === 0 ? "info" : "success"
      );
      void refreshActivity();
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Wieder einreihen fehlgeschlagen", "error");
    } finally {
      setRequeueing(false);
    }
  };

  const jobs = data?.jobs;

  return (
    <Box>
      <Typography variant="h4" sx={{ mb: 2 }}>
        Audio-Verarbeitung
      </Typography>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}

      <BusyArea busy={busy} label={busyLabel} block>
        {initialLoading && <AudioOverviewSkeleton />}

        {data && (
          <>
            <ProgressPanel data={data} scope="mine" />

            <Stack direction="row" spacing={1.5} flexWrap="wrap" useFlexGap mb={2}>
              <Paper variant="outlined" sx={{ p: 1.5, flex: "1 1 130px" }}>
                <Typography variant="caption" color="text.secondary" display="block">
                  Offen
                </Typography>
                <Typography variant="h6">{data.queue.pending}</Typography>
              </Paper>
              <Paper variant="outlined" sx={{ p: 1.5, flex: "1 1 130px" }}>
                <Typography variant="caption" color="text.secondary" display="block">
                  Fehlgeschlagen
                </Typography>
                <Typography variant="h6">{data.queue.failed}</Typography>
              </Paper>
              <Paper variant="outlined" sx={{ p: 1.5, flex: "1 1 130px" }}>
                <Typography variant="caption" color="text.secondary" display="block">
                  In Arbeit
                </Typography>
                <Typography variant="h6">{data.queue.running}</Typography>
              </Paper>
              <Paper variant="outlined" sx={{ p: 1.5, flex: "1 1 130px" }}>
                <Typography variant="caption" color="text.secondary" display="block">
                  Offene Audiolänge
                </Typography>
                <Typography variant="h6">{formatDuration(data.eta.openMediaMs)}</Typography>
              </Paper>
            </Stack>

            <Box sx={{ mb: 3 }}>
              <AudioStatsPanel scope="mine" />
            </Box>

            {jobs && jobs.active.length > 0 && (
              <Paper sx={{ p: 2, mb: 2 }}>
                <Typography variant="h6" gutterBottom>
                  In Arbeit
                </Typography>
                {jobs.active.map((job) => (
                  <JobRow
                    key={job.id}
                    job={job}
                    isOwn={job.userId === user?.id}
                    onOpen={navigate}
                    onRetry={handleRetry}
                    retrying={retryingId === job.id}
                    actionsDisabled={busy}
                  />
                ))}
              </Paper>
            )}

            {jobs && (
              <Paper sx={{ p: 2, mb: 2 }}>
                <Stack direction="row" justifyContent="space-between" alignItems="center" mb={1}>
                  <Typography variant="h6">Zuletzt fertig (24 Stunden)</Typography>
                  <Typography variant="caption" color="text.secondary">
                    {jobs.recent.length} von {data.recentTotal}
                  </Typography>
                </Stack>

                {jobs.recent.length === 0 ? (
                  <Typography variant="body2" color="text.secondary">
                    In den letzten 24 Stunden wurde nichts fertig.
                  </Typography>
                ) : (
                  jobs.recent.map((job) => (
                    <JobRow
                      key={job.id}
                      job={job}
                      isOwn={job.userId === user?.id}
                      onOpen={navigate}
                      onRetry={handleRetry}
                      retrying={retryingId === job.id}
                      actionsDisabled={busy}
                    />
                  ))
                )}

                {data.recentTotal > jobs.recent.length && (
                  <Button
                    size="small"
                    sx={{ mt: 1 }}
                    onClick={() => setLimit((value) => value + 50)}
                    disabled={busy}
                  >
                    Mehr laden
                  </Button>
                )}
              </Paper>
            )}

            {jobs && (
              <Paper sx={{ p: 2 }}>
                <Stack direction="row" justifyContent="space-between" alignItems="center" mb={1} flexWrap="wrap" gap={1}>
                  <Typography variant="h6">Fehlgeschlagen</Typography>
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={() => void handleRequeueAll()}
                    disabled={busy || jobs.failed.length === 0}
                    loading={requeueing}
                  >
                    Alle wieder einreihen
                  </Button>
                </Stack>

                {jobs.failed.length === 0 ? (
                  <Typography variant="body2" color="text.secondary">
                    Keine fehlgeschlagenen Aufträge.
                  </Typography>
                ) : (
                  jobs.failed.map((job) => (
                    <JobRow
                      key={job.id}
                      job={job}
                      isOwn={job.userId === user?.id}
                      onOpen={navigate}
                      onRetry={handleRetry}
                      retrying={retryingId === job.id}
                      actionsDisabled={busy}
                    />
                  ))
                )}
              </Paper>
            )}
          </>
        )}
      </BusyArea>
    </Box>
  );
}
