import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link as RouterLink } from "react-router-dom";
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Link,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import {
  AutoAwesome as AutoAwesomeIcon,
  ExpandMore as ExpandMoreIcon,
  Refresh as RefreshIcon,
  Source as SourceIcon,
} from "@mui/icons-material";
import {
  evaluateMitschnitt,
  getMitschnittView,
  type DistilledUnit,
  type MitschnittEvaluationStatus,
  type MitschnittView,
  type TaskSuggestionAction,
  type TaskSuggestionStatus,
} from "../../api/knowledgeApi";
import { getApiErrorMessage } from "../../api/apiError";
import { useTranscriptionRefresh } from "../../asr/useTranscriptionRefresh";
import { useNotify } from "../../context/NotifyContext";
import { formatDateTime, formatDay } from "../../utils/format";
import { KnowledgeSourceDialog } from "./KnowledgeSourceDialog";
import { MitschnittUnitEditor } from "./MitschnittUnitEditor";
import { formatAnchorLabel } from "./mitschnittUtils";

const POLL_INTERVAL_MS = 2000;
const GRACE_POLLS = 3;

/** Der Server liefert `blockReason` als Code; für die Anzeige in verständliche Texte übersetzen. */
const BLOCK_REASON_MESSAGES: Record<string, string> = {
  NOT_A_MITSCHNITT: "Nur als Mitschnitt markierte Audio-Notizen können ausgewertet werden.",
  TRANSCRIPT_NOT_READY:
    "Für diese Notiz liegt noch kein Transkript vor. Die Auswertung ist möglich, sobald die Transkription abgeschlossen ist.",
  LOCAL_ONLY_EXCLUDED:
    "Dieser Mitschnitt ist als „Nur lokal“ markiert. Aktiviere in den Einstellungen unter „Wissen & Mitschnitte“ die Option „Lokal-only Quellen in KI-Auswertung einbeziehen“, um ihn auszuwerten.",
  AI_PROVIDER_NOT_SET:
    "Es ist kein KI-Anbieter ausgewählt. Bitte KI-Anbieter und Schlüssel in den Einstellungen hinterlegen.",
  AI_KEY_MISSING:
    "Kein KI-Schlüssel hinterlegt. Bitte KI-Anbieter und Schlüssel in den Einstellungen hinterlegen.",
};

const STATUS_LABEL: Record<MitschnittEvaluationStatus, string> = {
  idle: "nicht ausgewertet",
  queued: "wartet",
  running: "läuft",
  done: "fertig",
  stale: "veraltet",
  failed: "Fehler",
};

const STATUS_COLOR: Record<
  MitschnittEvaluationStatus,
  "default" | "warning" | "info" | "success" | "error"
> = {
  idle: "default",
  queued: "warning",
  running: "info",
  done: "success",
  stale: "warning",
  failed: "error",
};

const SUGGESTION_ACTION_LABELS: Record<TaskSuggestionAction, string> = {
  create_task: "neu anlegen",
  update_task: "ergänzen",
  comment_task: "kommentieren",
  no_action: "keine Aktion",
};

type SuggestionChipColor = "default" | "warning" | "info" | "success" | "error";

/**
 * Status eines To-do-Vorschlags aus dem automatischen Aufgaben-Abgleich als
 * Chip: offen (mit Aktionsart), bereits erledigt/vorhanden, übernommen,
 * verworfen oder Konflikt.
 */
function suggestionChipMeta(suggestion: {
  action: TaskSuggestionAction;
  status: TaskSuggestionStatus;
}): { label: string; color: SuggestionChipColor } {
  if (suggestion.status === "pending") {
    return {
      label: `Vorschlag: ${SUGGESTION_ACTION_LABELS[suggestion.action] ?? "prüfen"}`,
      color: "warning",
    };
  }
  switch (suggestion.status) {
    case "info":
      return { label: "Bereits erledigt/vorhanden", color: "info" };
    case "accepted":
      return { label: "Übernommen", color: "success" };
    case "rejected":
      return { label: "Verworfen", color: "default" };
    case "conflict":
      return { label: "Konflikt", color: "error" };
    default:
      return { label: String(suggestion.status), color: "default" };
  }
}

interface Props {
  noteId: string;
  /** True, solange eine Transkription für die Notiz wartet oder läuft. */
  transcriptionActive?: boolean;
  /** Erhöht sich z. B. nach Segmentbearbeitung, damit der Status neu geladen wird. */
  refreshSignal?: number;
  /** Wird aufgerufen, wenn die Notiz serverseitig ergänzt wurde (z. B. KI-Auto-Fill). */
  onNoteChanged?: () => void | Promise<void>;
}

/**
 * KI-Auswertung eines Mitschnitts: Status/Start, Dossier mit To-do-Vorschlägen
 * (Status je Einheit aus dem Aufgaben-Abgleich, Übernahme nur auf der
 * Vorschlagsseite nach Bestätigung), sichtbares und korrigierbares Destillat
 * sowie Quelltext-Dialog mit Zitat-Hervorhebung.
 *
 * Pollt alle ~2 s, solange ausgewertet wird oder eine Transkription läuft, und
 * aktualisiert zusätzlich bei Transkriptionsereignissen. Es gibt keinen
 * automatischen Aufgabenanstoß und keinen stillen Cloud-Fallback.
 */
export function MitschnittPanel({
  noteId,
  transcriptionActive = false,
  refreshSignal = 0,
  onNoteChanged,
}: Props) {
  const notify = useNotify();
  const [view, setView] = useState<MitschnittView | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [evaluating, setEvaluating] = useState(false);
  const [gracePolls, setGracePolls] = useState(0);
  const [sourceDialog, setSourceDialog] = useState<{ quote: string | null } | null>(null);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const pollInFlightRef = useRef(false);
  const lastSeenRef = useRef<{
    status: MitschnittEvaluationStatus;
    generatedAt: string | null;
    hasTranscript: boolean;
  } | null>(null);
  const onNoteChangedRef = useRef(onNoteChanged);
  onNoteChangedRef.current = onNoteChanged;
  const refreshSignalRef = useRef(refreshSignal);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(
    async (kind: "initial" | "manual" | "poll") => {
      if (kind === "poll" && (pollInFlightRef.current || evaluating)) return;
      if (kind === "poll") pollInFlightRef.current = true;
      const seq = ++requestSeqRef.current;
      if (kind === "initial") setLoading(true);
      if (kind === "manual") setRefreshing(true);
      try {
        const next = await getMitschnittView(noteId);
        if (!mountedRef.current || seq <= appliedSeqRef.current) return;
        appliedSeqRef.current = seq;
        const previous = lastSeenRef.current;
        lastSeenRef.current = {
          status: next.evaluation.status,
          generatedAt: next.evaluation.generatedAt,
          hasTranscript: next.transcript.hasTranscript,
        };
        setView(next);
        setLoadError(null);
        setPollError(null);

        // Nach Abschluss der Auswertung (oder neu verfügbarem Transkript) kann
        // die KI leere Felder der Notiz befüllt haben → Notiz im Dialog neu laden.
        const finishedNow =
          next.evaluation.status === "done" &&
          (previous === null ||
            previous.status !== "done" ||
            previous.generatedAt !== next.evaluation.generatedAt);
        const transcriptAppeared =
          previous !== null && !previous.hasTranscript && next.transcript.hasTranscript;
        const initialDone = previous === null && next.evaluation.status === "done";
        if (finishedNow || transcriptAppeared || initialDone) {
          void Promise.resolve(onNoteChangedRef.current?.()).catch(() => {});
        }
      } catch (err) {
        if (!mountedRef.current || seq <= appliedSeqRef.current) return;
        const message = getApiErrorMessage(
          err,
          kind === "poll"
            ? "Aktualisierung fehlgeschlagen."
            : "KI-Auswertung konnte nicht geladen werden."
        );
        if (kind === "poll") setPollError(message);
        else setLoadError(message);
      } finally {
        if (kind === "poll") pollInFlightRef.current = false;
        if (mountedRef.current) {
          if (kind === "initial") setLoading(false);
          if (kind === "manual") setRefreshing(false);
        }
      }
    },
    [evaluating, noteId]
  );

  // Neuer Mitschnitt (oder Dialog neu geöffnet): Ansicht zurücksetzen und laden.
  useEffect(() => {
    lastSeenRef.current = null;
    setView(null);
    setLoading(true);
    setRefreshing(false);
    setLoadError(null);
    setPollError(null);
    setActionError(null);
    setGracePolls(0);
    setSourceDialog(null);
    void load("initial");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId]);

  // Nach Segmentbearbeitung o. Ä. den Status (z. B. „veraltet“) neu laden.
  useEffect(() => {
    if (refreshSignal === refreshSignalRef.current) return;
    refreshSignalRef.current = refreshSignal;
    void load("manual");
  }, [refreshSignal, load]);

  // Transkriptionsereignisse (Gerät/Sync) lösen sofortige Aktualisierung aus;
  // ein kurzes Nachfassen fängt eine gerade erst eingereihte Auto-Auswertung ab.
  useTranscriptionRefresh(() => {
    void load("manual");
    setGracePolls((count) => Math.max(count, GRACE_POLLS));
  });

  const evaluation = view?.evaluation;
  const status: MitschnittEvaluationStatus = evaluation?.status ?? "idle";
  const activelyEvaluating = status === "queued" || status === "running";
  const shouldPoll =
    Boolean(view) && (activelyEvaluating || transcriptionActive || gracePolls > 0);

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => {
      void load("poll");
      if (!activelyEvaluating && !transcriptionActive) {
        setGracePolls((count) => Math.max(0, count - 1));
      }
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [shouldPoll, activelyEvaluating, transcriptionActive, load]);

  const startEvaluation = async () => {
    if (!view || evaluating || activelyEvaluating) return;
    setEvaluating(true);
    setActionError(null);
    try {
      const result = await evaluateMitschnitt(noteId);
      if (!mountedRef.current) return;
      notify(
        result.alreadyQueued
          ? "KI-Auswertung ist bereits eingereiht."
          : "KI-Auswertung wurde eingereiht."
      );
      // Optimistisch auf „wartet“ setzen, damit das Polling auch dann startet,
      // wenn der unmittelbar folgende GET noch den alten Stand liefert.
      setView((current) =>
        current
          ? {
              ...current,
              evaluation: { ...current.evaluation, status: "queued", error: null },
            }
          : current
      );
      await load("manual");
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getApiErrorMessage(err, "KI-Auswertung konnte nicht gestartet werden.");
      setActionError(message);
      notify(message, "error");
    } finally {
      if (mountedRef.current) setEvaluating(false);
    }
  };

  const handleUnitUpdated = (next: MitschnittView) => {
    if (!mountedRef.current) return;
    // Die Aktualisierung ist die neueste Wahrheit; laufende Abfragen verwerfen.
    appliedSeqRef.current = ++requestSeqRef.current;
    lastSeenRef.current = {
      status: next.evaluation.status,
      generatedAt: next.evaluation.generatedAt,
      hasTranscript: next.transcript.hasTranscript,
    };
    setView(next);
    setLoadError(null);
    setPollError(null);
  };

  const dossier = evaluation?.dossier ?? {
    facts: [] as DistilledUnit[],
    decisions: [] as DistilledUnit[],
    openQuestions: [] as DistilledUnit[],
    actionItems: [] as DistilledUnit[],
  };
  const units: DistilledUnit[] =
    evaluation && Array.isArray(evaluation.units) ? evaluation.units : [];
  const hasResult = status === "done" || status === "stale";
  const autoEvaluate = evaluation?.autoEvaluate ?? false;
  const taskSuggestionPending = evaluation?.taskSuggestions?.pending ?? 0;
  const rawBlockReason = evaluation?.blockReason?.trim() || null;
  const blockReason = rawBlockReason
    ? BLOCK_REASON_MESSAGES[rawBlockReason] ?? rawBlockReason
    : null;
  const evaluationError = evaluation?.error?.trim() || null;
  const suggestedOccasion = evaluation?.occasion?.trim() ?? "";
  const suggestedParticipants =
    evaluation && Array.isArray(evaluation.participants) ? evaluation.participants : [];
  const hasTranscript = view?.transcript.hasTranscript ?? false;
  const generatedLabel = evaluation?.generatedAt
    ? formatDateTime(evaluation.generatedAt)
    : null;
  const modelLabel = [evaluation?.provider, evaluation?.model]
    .filter((part): part is string => Boolean(part))
    .join(" / ");

  const renderDossierUnit = (unit: DistilledUnit) => {
    const quote = unit.quote?.trim() ?? "";
    const anchorLabel = formatAnchorLabel(unit.anchor);
    const owner = unit.owner?.trim() ?? "";
    const dueDate = unit.dueDate?.trim() ?? "";
    const isTodo = unit.type === "action_item";
    const suggestion = isTodo
      ? evaluation?.taskSuggestions?.byUnit?.[unit.id] ?? null
      : null;
    const suggestionChip = suggestion ? suggestionChipMeta(suggestion) : null;
    return (
      <Paper key={unit.id} variant="outlined" sx={{ p: 1.25 }}>
        <Stack spacing={0.75}>
          <Typography variant="body2" sx={{ lineHeight: 1.65, whiteSpace: "pre-wrap" }}>
            {unit.text}
          </Typography>
          {(owner || dueDate || anchorLabel || unit.userEdited || suggestionChip) && (
            <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap>
              {suggestionChip && (
                <Chip
                  size="small"
                  variant="outlined"
                  color={suggestionChip.color}
                  label={suggestionChip.label}
                />
              )}
              {owner && (
                <Chip size="small" variant="outlined" label={`Verantwortlich: ${owner}`} />
              )}
              {dueDate && (
                <Chip size="small" variant="outlined" label={`Fällig: ${formatDay(dueDate)}`} />
              )}
              {anchorLabel && (
                <Typography variant="caption" color="text.secondary">
                  {anchorLabel}
                </Typography>
              )}
              {unit.userEdited && (
                <Chip size="small" variant="outlined" label="bearbeitet" />
              )}
            </Stack>
          )}
          {quote && (
            <Box>
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{
                  fontStyle: "italic",
                  borderLeft: 3,
                  borderColor: "divider",
                  pl: 1,
                  lineHeight: 1.6,
                  whiteSpace: "pre-wrap",
                }}
              >
                „{quote}“
              </Typography>
              <Button
                size="small"
                startIcon={<SourceIcon fontSize="small" />}
                onClick={() => setSourceDialog({ quote })}
                sx={{ mt: 0.25, minWidth: 0 }}
              >
                Quelle anzeigen
              </Button>
            </Box>
          )}
        </Stack>
      </Paper>
    );
  };

  const renderDossierSection = (
    title: string,
    items: DistilledUnit[],
    emptyText: string,
    options?: { action?: ReactNode; hint?: string }
  ) => (
    <Box>
      <Stack
        direction={{ xs: "column", sm: "row" }}
        spacing={0.75}
        alignItems={{ xs: "flex-start", sm: "center" }}
        justifyContent="space-between"
        flexWrap="wrap"
        useFlexGap
        sx={{ mb: options?.hint ? 0.5 : 1 }}
      >
        <Typography variant="subtitle2" fontWeight={600}>
          {title}
        </Typography>
        {options?.action}
      </Stack>
      {options?.hint && (
        <Typography
          variant="caption"
          color="text.secondary"
          display="block"
          sx={{ mb: 1 }}
        >
          {options.hint}
        </Typography>
      )}
      {items.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          {emptyText}
        </Typography>
      ) : (
        <Stack spacing={1}>{items.map((unit) => renderDossierUnit(unit))}</Stack>
      )}
    </Box>
  );

  return (
    <>
      <Paper
        component="section"
        aria-labelledby="mitschnitt-evaluation-title"
        aria-busy={loading || evaluating}
        variant="outlined"
        sx={{ p: { xs: 1.5, sm: 2 } }}
      >
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ mb: 0.5 }}
        >
          <Typography id="mitschnitt-evaluation-title" variant="subtitle1" fontWeight={600}>
            KI-Auswertung
          </Typography>
          {view && (
            <Chip
              size="small"
              color={STATUS_COLOR[status]}
              label={STATUS_LABEL[status]}
              aria-label={`Status der KI-Auswertung: ${STATUS_LABEL[status]}`}
            />
          )}
        </Stack>

        {loading && !view && (
          <Stack direction="row" spacing={1.5} alignItems="center" sx={{ mt: 2 }}>
            <CircularProgress size={18} />
            <Typography variant="body2" color="text.secondary">
              KI-Auswertung wird geladen…
            </Typography>
          </Stack>
        )}

        {loadError && !view && (
          <Alert
            severity="error"
            sx={{ mt: 2 }}
            action={
              <Button
                color="inherit"
                size="small"
                onClick={() => void load("initial")}
                disabled={loading}
              >
                Erneut versuchen
              </Button>
            }
          >
            {loadError}
          </Alert>
        )}

        {view && evaluation && (
          <Box sx={{ mt: 1 }}>
            <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap>
              <Chip
                size="small"
                variant="outlined"
                label={
                  view.transcript.hasTranscript
                    ? `Transkript vorhanden${
                        view.transcript.version != null
                          ? ` (v${view.transcript.version})`
                          : ""
                      }`
                    : "Kein Transkript"
                }
              />
              {view.transcript.localOnly && (
                <Chip size="small" variant="outlined" color="success" label="Nur lokal" />
              )}
              {Array.isArray(view.transcript.speakerLabels) &&
                view.transcript.speakerLabels.length > 0 && (
                  <Chip
                    size="small"
                    variant="outlined"
                    label={`${view.transcript.speakerLabels.length} Sprecher`}
                  />
                )}
            </Stack>

            <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.75 }}>
              {generatedLabel
                ? `${hasResult ? "Auswertung vom" : "Letzte Auswertung vom"} ${generatedLabel}`
                : "Noch keine Auswertung erstellt."}
              {modelLabel ? ` · Modell: ${modelLabel}` : ""}
            </Typography>
            <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.25 }}>
              {autoEvaluate
                ? "Automatische Auswertung ist aktiv: Diese Notiz wird bei Änderungen automatisch ausgewertet (To-do-Vorschläge eingeschlossen)."
                : "Automatische Auswertung ist ausgeschaltet – starte die Auswertung hier manuell."}{" "}
              <Link component={RouterLink} to="/settings#knowledge-settings" underline="hover">
                Einstellungen
              </Link>
            </Typography>

            {(pollError || loadError) && (
              <Alert
                severity="warning"
                sx={{ mt: 1.5 }}
                action={
                  <Button
                    color="inherit"
                    size="small"
                    onClick={() => void load("manual")}
                    disabled={loading || refreshing}
                  >
                    Erneut versuchen
                  </Button>
                }
              >
                Aktualisierung fehlgeschlagen: {pollError ?? loadError}
              </Alert>
            )}

            {status === "failed" && (
              <Alert severity="error" sx={{ mt: 1.5 }}>
                {evaluationError || "Die KI-Auswertung ist fehlgeschlagen."}
              </Alert>
            )}
            {status === "stale" && (
              <Alert severity="warning" sx={{ mt: 1.5 }}>
                Die Auswertung ist veraltet, weil sich Transkript oder Notiz geändert haben. Die
                bisherigen Ergebnisse bleiben sichtbar; mit „Neu auswerten“ werden sie
                aktualisiert.
              </Alert>
            )}
            {blockReason && blockReason !== evaluationError && (
              <Alert severity="info" sx={{ mt: 1.5 }}>
                {blockReason}
              </Alert>
            )}
            {actionError && (
              <Alert severity="error" sx={{ mt: 1.5 }} onClose={() => setActionError(null)}>
                {actionError}
              </Alert>
            )}

            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              flexWrap="wrap"
              useFlexGap
              sx={{ mt: 2 }}
            >
              <Button
                variant="contained"
                onClick={() => void startEvaluation()}
                loading={evaluating || activelyEvaluating}
                disabled={!evaluation.canEvaluate || evaluating || activelyEvaluating}
              >
                {hasResult ? "Neu auswerten" : "KI auswerten"}
              </Button>
              <Button
                size="small"
                variant="outlined"
                startIcon={
                  refreshing ? (
                    <CircularProgress size={14} color="inherit" />
                  ) : (
                    <RefreshIcon />
                  )
                }
                onClick={() => void load("manual")}
                disabled={loading || refreshing || evaluating || activelyEvaluating}
              >
                Aktualisieren
              </Button>
              {hasTranscript && (
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<SourceIcon />}
                  onClick={() => setSourceDialog({ quote: null })}
                >
                  Quelle anzeigen
                </Button>
              )}
            </Stack>

            {activelyEvaluating && (
              <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1.5 }}>
                <CircularProgress size={16} />
                <Typography variant="body2" color="text.secondary">
                  {status === "queued"
                    ? "Die KI-Auswertung wartet in der Warteschlange…"
                    : "Die KI wertet das Transkript aus…"}
                </Typography>
              </Stack>
            )}

            {hasResult && (suggestedOccasion || suggestedParticipants.length > 0) && (
              <Alert severity="info" icon={<AutoAwesomeIcon />} sx={{ mt: 2 }}>
                <Typography variant="subtitle2" fontWeight={600}>
                  KI-Vorschlag zu Anlass &amp; Teilnehmenden
                </Typography>
                {suggestedOccasion && (
                  <Typography variant="body2" sx={{ mt: 0.5 }}>
                    <strong>Anlass:</strong> {suggestedOccasion}
                  </Typography>
                )}
                {suggestedParticipants.length > 0 && (
                  <Typography variant="body2" sx={{ mt: 0.25 }}>
                    <strong>Teilnehmende:</strong>{" "}
                    {suggestedParticipants
                      .map((person) =>
                        person.role?.trim()
                          ? `${person.name} (${person.role.trim()})`
                          : person.name
                      )
                      .join(", ")}
                  </Typography>
                )}
                <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
                  Leere Felder in der Notiz wurden damit befüllt; manuelle Eingaben bleiben
                  unverändert.
                </Typography>
              </Alert>
            )}

            {hasResult && (
              <Box sx={{ mt: 2 }}>
                <Stack
                  direction={{ xs: "column", sm: "row" }}
                  spacing={0.5}
                  alignItems={{ xs: "flex-start", sm: "baseline" }}
                  justifyContent="space-between"
                  useFlexGap
                >
                  <Typography variant="subtitle2" fontWeight={600}>
                    Dossier
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    Aufgaben entstehen erst nach deiner Bestätigung auf der Vorschlagsseite; alle
                    Einheiten sind im Destillat korrigierbar.
                  </Typography>
                </Stack>
                <Stack
                  spacing={2}
                  sx={{ p: { xs: 1.25, sm: 1.5 }, mt: 1, border: 1, borderColor: "divider", borderRadius: 2 }}
                >
                  <Box>
                    <Typography variant="subtitle2" fontWeight={600} sx={{ mb: 0.75 }}>
                      Kurzfassung
                    </Typography>
                    {evaluation.summary?.trim() ? (
                      <Typography
                        variant="body2"
                        sx={{ lineHeight: 1.7, whiteSpace: "pre-wrap" }}
                      >
                        {evaluation.summary.trim()}
                      </Typography>
                    ) : (
                      <Typography variant="body2" color="text.secondary">
                        Keine Kurzfassung erzeugt.
                      </Typography>
                    )}
                  </Box>
                  {renderDossierSection(
                    "Entscheidungen",
                    dossier.decisions,
                    "Keine Entscheidungen erkannt."
                  )}
                  {renderDossierSection(
                    "Offene Punkte",
                    dossier.openQuestions,
                    "Keine offenen Punkte erkannt."
                  )}
                  {renderDossierSection(
                    "To-dos",
                    dossier.actionItems,
                    "Keine To-do-Vorschläge erkannt.",
                    {
                      action: (
                        <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap>
                          {taskSuggestionPending > 0 && (
                            <Chip
                              size="small"
                              color="warning"
                              label={`${taskSuggestionPending} offen`}
                            />
                          )}
                          <Button
                            size="small"
                            variant="outlined"
                            component={RouterLink}
                            to="/task-suggestions"
                          >
                            Aufgaben-Vorschläge ansehen
                          </Button>
                        </Stack>
                      ),
                      hint: "Vorschläge werden auf der Vorschlagsseite geprüft und übernommen; Aufgaben entstehen erst nach deiner Bestätigung.",
                    }
                  )}
                </Stack>
              </Box>
            )}

            {hasResult && (
              <Accordion
                variant="outlined"
                disableGutters
                defaultExpanded
                sx={{ mt: 2, "&::before": { display: "none" } }}
              >
                <AccordionSummary
                  expandIcon={<ExpandMoreIcon />}
                  aria-controls="mitschnitt-destillat-content"
                  id="mitschnitt-destillat-header"
                >
                  <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                    <Typography variant="subtitle2" fontWeight={600}>
                      Destillat
                    </Typography>
                    <Chip
                      size="small"
                      variant="outlined"
                      label={`${units.length} ${units.length === 1 ? "Einheit" : "Einheiten"}`}
                    />
                    <Typography variant="caption" color="text.secondary">
                      sichtbar &amp; korrigierbar
                    </Typography>
                  </Stack>
                </AccordionSummary>
                <AccordionDetails>
                  {units.length === 0 ? (
                    <Typography variant="body2" color="text.secondary">
                      Das Destillat enthält noch keine Einheiten.
                    </Typography>
                  ) : (
                    <Stack spacing={1}>
                      {units.map((unit) => (
                        <MitschnittUnitEditor
                          key={unit.id}
                          noteId={noteId}
                          unit={unit}
                          onUpdated={handleUnitUpdated}
                          onOpenSource={(quote) => setSourceDialog({ quote })}
                        />
                      ))}
                    </Stack>
                  )}
                </AccordionDetails>
              </Accordion>
            )}
          </Box>
        )}
      </Paper>

      <KnowledgeSourceDialog
        open={sourceDialog !== null}
        noteId={noteId}
        quote={sourceDialog?.quote ?? null}
        onClose={() => setSourceDialog(null)}
      />
    </>
  );
}
