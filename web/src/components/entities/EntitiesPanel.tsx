import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link as RouterLink, useSearchParams } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  LinearProgress,
  Paper,
  Skeleton,
  Stack,
  Typography,
  type AlertColor,
} from "@mui/material";
import {
  Add as AddIcon,
  InfoOutlined as InfoIcon,
  PlayArrow as PlayArrowIcon,
  Refresh as RefreshIcon,
  Replay as ReplayIcon,
  Stop as StopIcon,
} from "@mui/icons-material";
import {
  ENTITY_TYPES,
  ENTITY_TYPE_LABELS,
  ENTITY_TYPE_PLURALS,
  answerEntityQuestion,
  cancelEntityAnalysis,
  changeEntityType,
  continueEntityAnalysis,
  createManualEntity,
  getEntityApiErrorMessage,
  getEntitySnapshot,
  ignoreEntity,
  mergeEntities,
  removeEntity,
  renameEntity,
  retryFailedEntitySources,
  saveEntityQuestionNote,
  splitEntity,
  unignoreEntry,
  type EffectiveEntityView,
  type EntityAnalysisPauseReason,
  type EntityQuestionAnswer,
  type EntityQuestionDto,
  type EntitySnapshot,
  type EntityType,
  type IgnoredEntry,
  type ManualEntityInput,
  type MergeEntityInput,
  type SplitEntityInput,
} from "../../api/entitiesApi";
import { AI_PROVIDER_LABELS } from "../../api/aiModelsApi";
import { useActivity } from "../../context/ActivityContext";
import { useNotify } from "../../context/NotifyContext";
import { formatDateTime } from "../../utils/format";
import { BusyArea } from "../common/BusyArea";
import { EntityCard } from "./EntityCard";
import { QuestionCard } from "./QuestionCard";
import {
  ChangeEntityTypeDialog,
  ManualEntityDialog,
  MergeEntityDialog,
  RemoveEntityDialog,
  RenameEntityDialog,
  SplitEntityDialog,
} from "./EntityDialogs";
import {
  buildExplicitLabelSet,
  normalizeEntityLabel,
  sortEntitiesByConfidence,
  sortQuestionsByConfidence,
} from "./entitiesShared";

const POLL_INTERVAL_MS = 3000;
const PAGE_SIZE = 30;
const LOAD_ERROR_FALLBACK = "Entitäten konnten nicht geladen werden.";

type EntityFilter = "all" | EntityType | "questions" | "vague" | "ignored";

const STATE_LABELS: Record<EntitySnapshot["analysis"]["state"], string> = {
  idle: "Bereit",
  running: "Läuft",
  paused: "Pausiert",
  completed: "Abgeschlossen",
};

const PAUSE_REASON_LABELS: Record<EntityAnalysisPauseReason, string> = {
  cancelled: "Abgebrochen",
  budget: "Tagesbudget erreicht",
  provider: "Anbieter nicht verfügbar",
  model: "Modell nicht verfügbar",
  key_missing: "Schlüssel fehlt",
  error: "Fehler",
};

const ANALYSIS_MODE_LABELS: Record<NonNullable<EntitySnapshot["analysis"]["mode"]>, string> = {
  backfill: "Erstanalyse",
  reanalyze: "Neu-Analyse",
  incremental: "Folgeanalyse",
};

type EntityDialogState =
  | { kind: "rename" | "changeType" | "merge" | "split" | "remove"; entity: EffectiveEntityView }
  | null;

function answerSuccessMessage(
  question: EntityQuestionDto,
  answer: EntityQuestionAnswer
): string {
  switch (answer.action) {
    case "merge":
      return "Frage beantwortet: zusammengeführt.";
    case "separate":
      return "Frage beantwortet: als getrennt markiert.";
    case "type":
      return `Als ${ENTITY_TYPE_LABELS[answer.type]} übernommen.`;
    case "accept":
      return `Kandidat als ${ENTITY_TYPE_LABELS[question.type]} übernommen.`;
    case "ignore":
      return "Als ignoriert markiert – in der Ignoriert-Liste aufhebbar.";
    case "later":
      return "Zurückgestellt – die Karte bleibt offen.";
    default:
      return "Frage beantwortet.";
  }
}

interface EmptyStateProps {
  title: string;
  description: string;
}

function EmptyState({ title, description }: EmptyStateProps) {
  return (
    <Paper
      variant="outlined"
      sx={{
        p: { xs: 2.5, sm: 3.5 },
        textAlign: "center",
        borderRadius: 2,
        borderStyle: "dashed",
      }}
    >
      <Typography variant="subtitle1" fontWeight={600}>
        {title}
      </Typography>
      <Typography
        variant="body2"
        color="text.secondary"
        sx={{ mt: 0.75, maxWidth: 560, mx: "auto", lineHeight: 1.65 }}
      >
        {description}
      </Typography>
    </Paper>
  );
}

/** Lokaler Lade-Platzhalter der Entitätenliste (kein leeres Vollbild-Spinner). */
function EntityListSkeleton() {
  return (
    <Stack spacing={1.5} aria-hidden="true">
      {[0, 1, 2].map((index) => (
        <Paper key={index} variant="outlined" sx={{ p: { xs: 1.75, sm: 2 }, borderRadius: 2 }}>
          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
            <Skeleton variant="text" width={180} height={30} />
            <Skeleton variant="rounded" width={74} height={24} />
            <Skeleton variant="rounded" width={92} height={24} />
          </Stack>
          <Skeleton variant="text" width="70%" sx={{ mt: 0.75 }} />
          <Skeleton variant="text" width="45%" />
          <Stack direction="row" spacing={1} sx={{ mt: 1 }}>
            <Skeleton variant="rounded" width={92} height={32} />
            <Skeleton variant="rounded" width={112} height={32} />
            <Skeleton variant="rounded" width={84} height={32} />
          </Stack>
        </Paper>
      ))}
    </Stack>
  );
}

interface SummaryTileProps {
  label: string;
  value: string;
  hint: string | null;
}

function SummaryTile({ label, value, hint }: SummaryTileProps) {
  return (
    <Paper variant="outlined" sx={{ px: 1.75, py: 1.25, borderRadius: 2, minWidth: 0 }}>
      <Typography variant="caption" color="text.secondary" component="div">
        {label}
      </Typography>
      <Typography
        variant="h6"
        component="div"
        sx={{ fontWeight: 700, lineHeight: 1.35, overflowWrap: "anywhere" }}
      >
        {value}
      </Typography>
      {hint && (
        <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.25 }}>
          {hint}
        </Typography>
      )}
    </Paper>
  );
}

/**
 * Overview, Filter, Rückfrage-Karten, Entitätenliste und Ignorierliste der
 * KI-Entitätserkennung. Die eigentlichen Analyse-Einstellungen stehen in den
 * Einstellungen; hier werden nur die relevanten Aktionen (Abbrechen, Weiter,
 * fehlgeschlagene Quellen wiederholen) angeboten.
 */
export function EntitiesPanel() {
  const notify = useNotify();
  const { activities, isAreaBusy, lastCompletedAt } = useActivity();
  const [searchParams, setSearchParams] = useSearchParams();

  const activityBusy = isAreaBusy("entities");
  const entitiesActivity = activities.find((activity) => activity.area === "entities") ?? null;

  const [snapshot, setSnapshot] = useState<EntitySnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [filter, setFilter] = useState<EntityFilter>("all");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [dialog, setDialog] = useState<EntityDialogState>(null);
  const [manualOpen, setManualOpen] = useState(false);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const pollInFlightRef = useRef(false);
  const initialLoadStartedRef = useRef(false);
  const busyRef = useRef<string | null>(null);
  const activityBusyRef = useRef(activityBusy);
  activityBusyRef.current = activityBusy;
  const wasActivityBusyRef = useRef(false);
  const previousCompletedAtRef = useRef<string | null>(lastCompletedAt);
  const controlsDisabledRef = useRef(false);

  /* ------------------------------ Busy-Zustand ----------------------------- */

  const initialLoading = loading && snapshot === null;
  const localAnalysisRunning = Boolean(snapshot && snapshot.analysis.state === "running");
  // Lokale Aktion/Laden ODER eine (auch fremde) Aktivität im Bereich „entities“
  // (z. B. laufende Entitätsanalyse auf einem anderen Gerät). Der eigene
  // Snapshot kennt den laufenden Analysezustand bereits vor dem nächsten
  // Activity-Poll; das ist derselbe abgeleitete Zustand wie `isAreaBusy`.
  const areaBusy = Boolean(
    initialLoading || refreshing || busy !== null || activityBusy || localAnalysisRunning
  );
  /** Alle mutierenden Entitäts-/Fragen-Bedienelemente sperren, solange der Bereich belegt ist. */
  const controlsDisabled = areaBusy;
  controlsDisabledRef.current = controlsDisabled;
  const busyLabel =
    entitiesActivity?.label ??
    (initialLoading || refreshing
      ? "Entitäten werden geladen…"
      : busy !== null
        ? "Wird verarbeitet…"
        : activityBusy
          ? "Entitätsanalyse läuft…"
          : localAnalysisRunning && snapshot
            ? `Entitätsanalyse läuft (${snapshot.analysis.processed}/${snapshot.analysis.total})`
            : undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadSnapshot = useCallback(async (kind: "initial" | "manual" | "poll" | "activity") => {
    if (kind === "poll" && (pollInFlightRef.current || busyRef.current !== null)) return;
    if (kind === "activity" && busyRef.current !== null) return;
    if (kind === "initial" && initialLoadStartedRef.current) return;
    if (kind === "initial") initialLoadStartedRef.current = true;
    if (kind === "poll") pollInFlightRef.current = true;

    const seq = ++requestSeqRef.current;
    if (kind === "initial") setLoading(true);
    if (kind === "manual") setRefreshing(true);
    try {
      const next = await getEntitySnapshot();
      if (!mountedRef.current || seq <= appliedSeqRef.current) return;
      appliedSeqRef.current = seq;
      setSnapshot(next);
      setLoadError(null);
      setPollError(null);
    } catch (err) {
      if (!mountedRef.current || seq <= appliedSeqRef.current) return;
      const message = getEntityApiErrorMessage(err, LOAD_ERROR_FALLBACK);
      if (kind === "poll" || kind === "activity") setPollError(message);
      else setLoadError(message);
    } finally {
      if (kind === "poll") pollInFlightRef.current = false;
      if (mountedRef.current) {
        if (kind === "initial") setLoading(false);
        if (kind === "manual") setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadSnapshot("initial");
  }, [loadSnapshot]);

  const retryLoad = () => {
    initialLoadStartedRef.current = false;
    void loadSnapshot("initial");
  };

  // Polling nur, solange ein Lauf aktiv ist, eine Budgetpause automatisch
  // weiterläuft oder bei aktivierter Erkennung noch Quellen ausstehen. Ist die
  // Erkennung aus und nichts aktiv, wird nicht gepollt.
  const shouldPoll = Boolean(
    snapshot &&
      (snapshot.analysis.active ||
        snapshot.analysis.state === "running" ||
        (snapshot.analysis.state === "paused" && snapshot.analysis.pauseReason === "budget") ||
        (snapshot.settings.enabled && snapshot.summary.pending > 0))
  );

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => {
      void loadSnapshot("poll");
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [shouldPoll, loadSnapshot]);

  // Endet eine (auch fremde) Aktivität im Bereich „entities“, den Snapshot
  // still nachladen – die Liste zeigt dann die auf dem anderen Gerät
  // entstandenen Entitäten/Fragen, ohne den Inhalt zu leeren.
  useEffect(() => {
    const wasBusy = wasActivityBusyRef.current;
    const previousCompletedAt = previousCompletedAtRef.current;
    wasActivityBusyRef.current = activityBusy;
    previousCompletedAtRef.current = lastCompletedAt;
    if (wasBusy && !activityBusy) {
      void loadSnapshot("activity");
      return;
    }
    if (lastCompletedAt && lastCompletedAt !== previousCompletedAt && !activityBusy) {
      void loadSnapshot("activity");
    }
  }, [activityBusy, lastCompletedAt, loadSnapshot]);

  // Einstieg von der Entitäts-Wiki-Seite: `?tab=entitaeten&mergeEntity=<slug>
  // [&mergeType=<typ>]` öffnet den bestehenden Zusammenführen-Dialog für die
  // passende Entität. Die Parameter werden danach entfernt (replace), sodass
  // der Dialog bei einem Reload nicht erneut aufgeht und andere Parameter
  // (z. B. `tab=entitaeten`) erhalten bleiben.
  const mergeEntityParam = searchParams.get("mergeEntity");
  const mergeTypeParam = searchParams.get("mergeType");
  const clearMergeParams = useCallback(() => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete("mergeEntity");
        next.delete("mergeType");
        return next;
      },
      { replace: true }
    );
  }, [setSearchParams]);

  useEffect(() => {
    if (!snapshot || mergeEntityParam === null) return;
    if (busyRef.current !== null || controlsDisabled) return;
    const rawSlug = mergeEntityParam.trim();
    const slug = rawSlug.toLowerCase();
    const typeFilter =
      mergeTypeParam && (ENTITY_TYPES as readonly string[]).includes(mergeTypeParam)
        ? (mergeTypeParam as EntityType)
        : null;
    const ignoredEntityIds = new Set(
      snapshot.ignored.map((entry) => entry.entityId).filter((id): id is string => Boolean(id))
    );
    const candidates = snapshot.entities.filter(
      (entity) =>
        !ignoredEntityIds.has(entity.id) && (!typeFilter || entity.type === typeFilter)
    );
    const normalizedName = normalizeEntityLabel(rawSlug);
    const match =
      candidates.find((entity) => entity.slug === rawSlug) ??
      candidates.find((entity) => entity.slug.toLowerCase() === slug) ??
      (normalizedName
        ? candidates.find((entity) => normalizeEntityLabel(entity.name) === normalizedName)
        : undefined);
    // Parameter in jedem Fall verbrauchen – auch wenn keine Entität passt oder
    // sie ignoriert ist, damit kein toter Deep-Link zurückbleibt.
    clearMergeParams();
    if (!rawSlug || !match) return;
    setActionError(null);
    setDialog({ kind: "merge", entity: match });
  }, [snapshot, mergeEntityParam, mergeTypeParam, busy, activityBusy, controlsDisabled, clearMergeParams]);

  const runAction = useCallback(
    async (
      key: string,
      action: () => Promise<EntitySnapshot>,
      successMessage: string | ((next: EntitySnapshot) => string),
      severity: AlertColor = "success"
    ): Promise<EntitySnapshot | null> => {
      // Analyse-Steuerung (Abbrechen/Weiter/Retry) muss auch dann bedienbar
      // bleiben, wenn der Bereich wegen einer laufenden Analyse als „busy“
      // gilt; alle Entitäts-/Fragen-Mutationen sind dagegen gesperrt.
      if (busyRef.current !== null || (controlsDisabledRef.current && !key.startsWith("analysis:"))) {
        return null;
      }
      busyRef.current = key;
      setBusy(key);
      setActionError(null);
      try {
        const next = await action();
        if (!mountedRef.current) return null;
        appliedSeqRef.current = ++requestSeqRef.current;
        setSnapshot(next);
        setLoadError(null);
        setPollError(null);
        const message =
          typeof successMessage === "function" ? successMessage(next) : successMessage;
        if (message) notify(message, severity);
        return next;
      } catch (err) {
        if (!mountedRef.current) return null;
        const message = getEntityApiErrorMessage(err, "Aktion fehlgeschlagen.");
        setActionError(message);
        notify(message, "error");
        return null;
      } finally {
        busyRef.current = null;
        if (mountedRef.current) setBusy(null);
      }
    },
    [notify]
  );

  /* -------------------------------- Dialoge ------------------------------- */

  const openEntityDialog = (
    kind: "rename" | "changeType" | "merge" | "split" | "remove",
    entity: EffectiveEntityView
  ) => {
    if (busyRef.current !== null || controlsDisabledRef.current) return;
    setActionError(null);
    setDialog({ kind, entity });
  };

  const closeDialog = () => {
    if (busyRef.current !== null) return;
    setDialog(null);
    setActionError(null);
  };

  const openManualDialog = () => {
    if (busyRef.current !== null || controlsDisabledRef.current) return;
    setActionError(null);
    setManualOpen(true);
  };

  const closeManualDialog = () => {
    if (busyRef.current !== null) return;
    setManualOpen(false);
    setActionError(null);
  };

  const handleRenameSubmit = async (name: string) => {
    if (dialog?.kind !== "rename" || busyRef.current !== null) return;
    const entity = dialog.entity;
    const next = await runAction(
      "rename",
      () => renameEntity(entity.id, name),
      `Entität umbenannt in „${name}“.`
    );
    if (next) closeDialog();
  };

  const handleChangeTypeSubmit = async (type: EntityType) => {
    if (dialog?.kind !== "changeType" || busyRef.current !== null) return;
    const entity = dialog.entity;
    const next = await runAction(
      "changeType",
      () => changeEntityType(entity.id, type),
      `Typ geändert: ${ENTITY_TYPE_LABELS[type]}.`
    );
    if (next) closeDialog();
  };

  const handleMergeSubmit = async (input: MergeEntityInput) => {
    if (dialog?.kind !== "merge" || busyRef.current !== null) return;
    const entity = dialog.entity;
    const next = await runAction(
      "merge",
      () => mergeEntities(entity.id, input),
      `Zusammengeführt – „${input.name ?? entity.name}“ bleibt kanonisch.`
    );
    if (next) closeDialog();
  };

  const handleSplitSubmit = async (input: SplitEntityInput) => {
    if (dialog?.kind !== "split" || busyRef.current !== null) return;
    const entity = dialog.entity;
    const next = await runAction(
      "split",
      () => splitEntity(entity.id, input),
      "Entität getrennt – die abgetrennte Entität erscheint in der Liste."
    );
    if (next) closeDialog();
  };

  const handleRemoveConfirm = async () => {
    if (dialog?.kind !== "remove" || busyRef.current !== null) return;
    const entity = dialog.entity;
    const next = await runAction(
      "remove",
      () => removeEntity(entity.id),
      `Entität „${entity.name}“ entfernt.`
    );
    if (next) closeDialog();
  };

  const handleManualSubmit = async (input: ManualEntityInput) => {
    if (busyRef.current !== null) return;
    const next = await runAction(
      "manual",
      () => createManualEntity(input),
      `Manuelle Entität „${input.name}“ angelegt (keine KI-Erkennung).`
    );
    if (next) {
      setManualOpen(false);
      setActionError(null);
      setFilter("all");
      setVisibleCount(PAGE_SIZE);
    }
  };

  const handleIgnoreEntity = (entity: EffectiveEntityView) => {
    if (busyRef.current !== null) return;
    void runAction(
      "ignore",
      () => ignoreEntity(entity.id),
      `„${entity.name}“ ignoriert – in der Ignoriert-Liste aufhebbar.`,
      "info"
    );
  };

  const handleUnignore = (entry: IgnoredEntry) => {
    if (busyRef.current !== null) return;
    void runAction(
      `unignore:${entry.id}`,
      () => unignoreEntry(entry.id),
      `Ignorieren für „${entry.label}“ aufgehoben.`,
      "info"
    );
  };

  const handleAnswer = (question: EntityQuestionDto, answer: EntityQuestionAnswer) => {
    if (busyRef.current !== null) return;
    const actionKey = answer.action === "type" ? `type:${answer.type}` : answer.action;
    const key = `answer:${question.id}:${actionKey}`;
    void runAction(
      key,
      () => answerEntityQuestion(question.id, answer),
      answerSuccessMessage(question, answer),
      answer.action === "ignore" || answer.action === "later" ? "info" : "success"
    );
  };

  const handleSaveNote = (question: EntityQuestionDto, note: string) => {
    if (busyRef.current !== null) return;
    const trimmed = note.trim();
    const key = `note:${question.id}`;
    void runAction(
      key,
      () => saveEntityQuestionNote(question.id, trimmed),
      (next) => {
        if (!trimmed) return "Hinweis für die KI entfernt.";
        if (!next.settings.enabled) return "Hinweis gespeichert.";
        if (next.analysis.state === "running" || next.analysis.active) {
          return "Hinweis gespeichert – die betroffenen Quellen werden von der KI erneut geprüft.";
        }
        if (next.analysis.state === "paused") {
          return "Hinweis gespeichert – die KI berücksichtigt ihn, sobald die Analyse fortgesetzt wird.";
        }
        return "Hinweis gespeichert – die KI berücksichtigt ihn bei künftigen Analysen.";
      },
      "info"
    );
  };

  /* ------------------------------- Analyse -------------------------------- */

  const handleCancel = () => {
    if (!snapshot || busyRef.current !== null || snapshot.analysis.cancelRequested) return;
    const message = snapshot.analysis.active
      ? "Abbruch angefordert – die aktuelle Quelle wird noch abgeschlossen."
      : "Analyse abgebrochen – bereits Verarbeitetes bleibt erhalten.";
    void runAction("analysis:cancel", cancelEntityAnalysis, message, "info");
  };

  const handleContinue = () => {
    if (!snapshot || busyRef.current !== null) return;
    void runAction(
      "analysis:continue",
      continueEntityAnalysis,
      "Analyse wird fortgesetzt.",
      "info"
    );
  };

  const handleRetryFailed = () => {
    if (!snapshot || busyRef.current !== null) return;
    void runAction(
      "analysis:retry",
      retryFailedEntitySources,
      "Fehlgeschlagene Quellen werden erneut versucht.",
      "info"
    );
  };

  const explicitLabels = useMemo(
    () => buildExplicitLabelSet(snapshot?.entities ?? []),
    [snapshot?.entities]
  );

  const questionBusy = useMemo(() => {
    if (!busy) return null;
    if (busy.startsWith("note:")) {
      return { questionId: busy.slice("note:".length), action: "note" };
    }
    if (!busy.startsWith("answer:")) return null;
    const rest = busy.slice("answer:".length);
    const separator = rest.indexOf(":");
    if (separator < 0) return null;
    return {
      questionId: rest.slice(0, separator),
      action: rest.slice(separator + 1),
    };
  }, [busy]);

  const mergeCandidates = useMemo(() => {
    if (!snapshot || dialog?.kind !== "merge") return [];
    return sortEntitiesByConfidence(
      snapshot.entities.filter(
        (entity) => entity.type === dialog.entity.type && entity.id !== dialog.entity.id
      )
    );
  }, [snapshot, dialog]);

  /* --------------------------------- Render -------------------------------- */

  const renderContent = (snap: EntitySnapshot) => {
    const { settings, summary, analysis } = snap;
    const enabled = settings.enabled;
    const running = analysis.state === "running" || analysis.active;
    const paused = enabled && analysis.state === "paused";
    const pauseReason = paused ? analysis.pauseReason : null;
    const pauseLabel = pauseReason ? PAUSE_REASON_LABELS[pauseReason] : null;
    const resumeAfter = pauseReason === "budget" ? analysis.resumeAfter : null;
    const resumeDue = resumeAfter ? Date.parse(resumeAfter) <= Date.now() : false;
    const progress =
      analysis.total > 0
        ? Math.max(0, Math.min(100, Math.round((analysis.processed / analysis.total) * 100)))
        : 0;

    const statusText = !enabled
      ? "KI-Erkennung ausgeschaltet"
      : analysis.state === "paused" && pauseLabel
        ? `KI-Erkennung: pausiert – ${pauseLabel}`
        : `KI-Erkennung: ${STATE_LABELS[analysis.state]}`;
    const statusColor: "default" | "info" | "warning" | "success" = !enabled
      ? "default"
      : analysis.state === "running" || analysis.active
        ? "info"
        : analysis.state === "paused"
          ? "warning"
          : analysis.state === "completed"
            ? "success"
            : "default";

    const countsByType: Record<EntityType, number> = {
      person: 0,
      theme: 0,
      place: 0,
      organization: 0,
    };
    for (const entity of snap.entities) countsByType[entity.type] += 1;

    const filterDefs: Array<{ key: EntityFilter; label: string; count: number }> = [
      { key: "all", label: "Alle", count: summary.entities },
      ...ENTITY_TYPES.map((type) => ({
        key: type as EntityFilter,
        label: ENTITY_TYPE_PLURALS[type],
        count: countsByType[type],
      })),
      { key: "questions", label: "Offene Fragen", count: summary.openQuestions },
      { key: "vague", label: "Vage Kandidaten", count: summary.vagueCandidates },
      { key: "ignored", label: "Ignoriert", count: summary.ignored },
    ];

    const sortedEntities = sortEntitiesByConfidence(snap.entities);
    const sortedQuestions = sortQuestionsByConfidence(snap.questions);
    const typeFilter: EntityType | null = (ENTITY_TYPES as readonly string[]).includes(filter)
      ? (filter as EntityType)
      : null;
    const entityFilterActive =
      filter !== "questions" && filter !== "vague" && filter !== "ignored";
    const filteredEntities = entityFilterActive
      ? typeFilter
        ? sortedEntities.filter((entity) => entity.type === typeFilter)
        : sortedEntities
      : [];
    const questionsForView =
      filter === "vague"
        ? sortedQuestions.filter((question) => question.kind === "vague")
        : filter === "questions" || filter === "all"
          ? sortedQuestions
          : [];
    const showQuestionSection =
      filter === "questions" || filter === "vague" || (filter === "all" && sortedQuestions.length > 0);
    const showEntitySection =
      entityFilterActive &&
      (filteredEntities.length > 0 || filter !== "all" || questionsForView.length === 0);
    const visibleEntities = filteredEntities.slice(0, visibleCount);
    const remainingEntities = filteredEntities.length - visibleEntities.length;

    const entitySectionTitle = typeFilter ? ENTITY_TYPE_PLURALS[typeFilter] : "Entitäten";
    const questionSectionTitle = filter === "vague" ? "Vage Kandidaten" : "Offene Fragen";

    return (
      <Box>
        {loadError && (
          <Alert
            severity="error"
            sx={{ mb: 2 }}
            onClose={() => setLoadError(null)}
            action={
              <Button
                color="inherit"
                size="small"
                onClick={() => {
                  void loadSnapshot("manual");
                }}
                disabled={loading || refreshing}
              >
                Erneut versuchen
              </Button>
            }
          >
            {loadError}
          </Alert>
        )}
        {pollError && (
          <Alert
            severity="warning"
            sx={{ mb: 2 }}
            onClose={() => setPollError(null)}
            action={
              <Button
                color="inherit"
                size="small"
                onClick={() => {
                  void loadSnapshot("manual");
                }}
                disabled={loading || refreshing}
              >
                Erneut versuchen
              </Button>
            }
          >
            Aktualisierung fehlgeschlagen: {pollError}
          </Alert>
        )}
        {actionError && dialog === null && !manualOpen && (
          <Alert severity="error" sx={{ mb: 2 }} onClose={() => setActionError(null)}>
            {actionError}
          </Alert>
        )}

        {!enabled && (
          <Alert
            severity="info"
            sx={{ mb: 2 }}
            action={
              <Button
                component={RouterLink}
                to="/settings#entity-recognition"
                color="inherit"
                size="small"
              >
                Einstellungen
              </Button>
            }
          >
            <strong>KI-Entitätserkennung ist ausgeschaltet.</strong> Es werden keine Vault-Inhalte
            an einen KI-Anbieter gesendet. Explizite Marker und manuell angelegte bzw. bearbeitete
            Entitäten bleiben sichtbar; KI-erkannte Entitäten werden ausgeblendet. Aktiviere die
            Erkennung in den Einstellungen, um KI-Entitäten und offene Fragen zu erzeugen bzw. zu
            sehen.
          </Alert>
        )}
        {enabled && !snap.providerHasKey && (
          <Alert
            severity="warning"
            sx={{ mb: 2 }}
            action={
              <Button
                component={RouterLink}
                to="/settings#ai-settings"
                color="inherit"
                size="small"
              >
                KI-Schlüssel
              </Button>
            }
          >
            Für {AI_PROVIDER_LABELS[snap.effectiveProvider] ?? snap.effectiveProvider} ist kein
            Schlüssel hinterlegt – die Analyse pausiert mit Schlüssel-Hinweis, bis ein Schlüssel
            gespeichert ist.
          </Alert>
        )}

        <Box
          sx={{
            display: "grid",
            gridTemplateColumns: {
              xs: "repeat(2, minmax(0, 1fr))",
              sm: "repeat(2, minmax(0, 1fr))",
              md: "repeat(4, minmax(0, 1fr))",
            },
            gap: 1.25,
            mb: 2,
          }}
        >
          <SummaryTile
            label="Entitäten"
            value={String(summary.entities)}
            hint={`${summary.explicitEntities} explizit · ${summary.manualEntities} manuell · ${summary.aiEntities} KI`}
          />
          <SummaryTile
            label="Quellen analysiert"
            value={`${summary.analyzed} / ${summary.sourcesTotal}`}
            hint={
              [
                `${summary.pending} ausstehend`,
                summary.failed > 0 ? `${summary.failed} fehlgeschlagen` : null,
              ]
                .filter(Boolean)
                .join(" · ")
            }
          />
          <SummaryTile
            label="Offene Fragen"
            value={String(summary.openQuestions)}
            hint={
              summary.openQuestions > 0
                ? `${summary.mergeQuestions} Zusammenführung · ${summary.typeQuestions} Typ · ${summary.vagueCandidates} vage`
                : "Keine offenen Karten"
            }
          />
          <SummaryTile
            label="Ignoriert"
            value={String(summary.ignored)}
            hint="in der Ignoriert-Liste aufhebbar"
          />
        </Box>

        <Paper variant="outlined" sx={{ p: { xs: 1.75, sm: 2 }, borderRadius: 2, mb: 2 }}>
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            flexWrap="wrap"
            useFlexGap
          >
            <Chip size="small" color={statusColor} label={statusText} />
            {enabled && paused && pauseReason && pauseLabel && (
              <Chip size="small" color="warning" variant="outlined" label={pauseLabel} />
            )}
            <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
              Modell: {snap.analysisModel ?? "vom Anbieter festgelegt"}{" "}
              ({snap.analysisModelExplicit ? "eigene Wahl" : "Empfehlung / Standard"}) ·{" "}
              {AI_PROVIDER_LABELS[snap.effectiveProvider] ?? snap.effectiveProvider}
            </Typography>
            <Box sx={{ flex: 1 }} />
            <Button
              component={RouterLink}
              to="/settings#entity-recognition"
              size="small"
              variant="outlined"
            >
              Analyse steuern
            </Button>
          </Stack>

          {paused && pauseReason && (
            <Alert severity={pauseReason === "cancelled" ? "info" : "warning"} sx={{ mt: 1.5 }}>
              {analysis.error ?? analysis.lastError ?? pauseLabel}
              {resumeAfter && (
                <Typography variant="body2" sx={{ mt: 0.75 }}>
                  {resumeDue
                    ? "Die automatische Fortsetzung ist fällig und startet in Kürze."
                    : `Automatische Fortsetzung ab ${formatDateTime(resumeAfter)}.`}
                </Typography>
              )}
            </Alert>
          )}
          {enabled && analysis.state === "running" && analysis.cancelRequested && analysis.error && (
            <Alert severity="info" sx={{ mt: 1.5 }}>
              {analysis.error}
            </Alert>
          )}

          {analysis.total > 0 && (
            <Box sx={{ mt: 1.5 }}>
              <Stack
                direction="row"
                spacing={1}
                justifyContent="space-between"
                alignItems="baseline"
              >
                <Typography variant="body2">
                  Fortschritt: {analysis.processed} / {analysis.total} Quellen
                  {analysis.mode ? ` · ${ANALYSIS_MODE_LABELS[analysis.mode]}` : ""}
                </Typography>
                <Typography
                  variant="body2"
                  color="text.secondary"
                  sx={{ fontVariantNumeric: "tabular-nums" }}
                >
                  {progress} %
                </Typography>
              </Stack>
              <LinearProgress
                variant="determinate"
                value={progress}
                aria-label="Fortschritt der Entitätsanalyse"
                sx={{ mt: 0.75, height: 8, borderRadius: 4 }}
              />
              <Typography
                variant="caption"
                color="text.secondary"
                display="block"
                sx={{ mt: 0.5 }}
              >
                {analysis.failed} fehlgeschlagen · {analysis.queueRemaining} in der Warteschlange
                {analysis.currentPath ? " · aktuelle Quelle unten" : ""}
              </Typography>
              {analysis.currentPath && (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  component="div"
                  sx={{
                    mt: 0.35,
                    overflowWrap: "anywhere",
                  }}
                >
                  Aktuelle Quelle:{" "}
                  <Box
                    component="span"
                    sx={{
                      fontFamily:
                        "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
                    }}
                  >
                    {analysis.currentPath}
                  </Box>
                </Typography>
              )}
            </Box>
          )}

          {enabled && (
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              flexWrap="wrap"
              useFlexGap
              sx={{ mt: 1.5 }}
            >
              {running && (
                <Button
                  size="small"
                  variant="outlined"
                  color="warning"
                  startIcon={<StopIcon />}
                  onClick={handleCancel}
                  loading={busy === "analysis:cancel"}
                  disabled={busy !== null || analysis.cancelRequested}
                >
                  {analysis.cancelRequested ? "Abbruch angefordert…" : "Abbrechen"}
                </Button>
              )}
              {paused && (
                <Button
                  size="small"
                  variant="contained"
                  startIcon={<PlayArrowIcon />}
                  onClick={handleContinue}
                  loading={busy === "analysis:continue"}
                  disabled={busy !== null}
                >
                  Weiter
                </Button>
              )}
              {summary.failed > 0 && (
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<ReplayIcon />}
                  onClick={handleRetryFailed}
                  loading={busy === "analysis:retry"}
                  disabled={busy !== null}
                >
                  Fehlgeschlagene erneut versuchen
                </Button>
              )}
            </Stack>
          )}
        </Paper>

        <Typography
          variant="caption"
          color="text.secondary"
          component="p"
          sx={{ mb: 1.5, lineHeight: 1.55 }}
        >
          <InfoIcon sx={{ fontSize: 14, mr: 0.5, verticalAlign: "text-bottom" }} />
          Prozentwerte sind Selbsteinschätzung des Modells, nicht kalibriert. Explizite Marker
          (#Person, #Thema, #Ort, #Organisation, [[Name]]) und manuell angelegte Entitäten bleiben
          unabhängig von der KI-Erkennung sichtbar. Manuelle Änderungen werden im Wiki und in
          künftigen Zuordnungen berücksichtigt.
        </Typography>

        {/* Fragen-/Entitätsliste: bleibt sichtbar, wird bei lokaler oder
            fremder Aktivität aber abgedimmt und gesperrt. */}
        <BusyArea busy={areaBusy} label={busyLabel}>
        <Stack
          direction="row"
          spacing={1}
          flexWrap="wrap"
          useFlexGap
          sx={{ mb: 2 }}
          role="group"
          aria-label="Entitäten filtern"
        >
          {filterDefs.map((definition) => {
            const active = filter === definition.key;
            return (
              <Chip
                key={definition.key}
                label={`${definition.label} (${definition.count})`}
                onClick={() => {
                  if (controlsDisabledRef.current) return;
                  setFilter(definition.key);
                  setVisibleCount(PAGE_SIZE);
                  setActionError(null);
                }}
                disabled={controlsDisabled}
                color={active ? "primary" : "default"}
                variant={active ? "filled" : "outlined"}
              />
            );
          })}
        </Stack>

        {showQuestionSection && (
          <Box component="section" aria-labelledby="entity-questions-heading" sx={{ mb: 3 }}>
            <Stack
              direction={{ xs: "column", sm: "row" }}
              spacing={0.75}
              alignItems={{ xs: "flex-start", sm: "center" }}
              justifyContent="space-between"
              useFlexGap
              sx={{ mb: 1.25 }}
            >
              <Typography id="entity-questions-heading" variant="h6" component="h3">
                {questionSectionTitle} ({questionsForView.length})
              </Typography>
              <Typography variant="caption" color="text.secondary">
                Sortiert nach Konfidenz (absteigend) · Selbsteinschätzung des Modells, nicht
                kalibriert
              </Typography>
            </Stack>
            {questionsForView.length === 0 ? (
              <EmptyState
                title={
                  filter === "vague" ? "Keine vagen Kandidaten" : "Keine offenen Fragen"
                }
                description={
                  filter === "vague"
                    ? "Unsicher erkannte Kandidaten erscheinen hier, sobald die Analyse welche findet."
                    : "Aktuell warten keine Rückfragen auf deine Entscheidung. Neue Karten entstehen bei künftigen Analysen."
                }
              />
            ) : (
              <Stack spacing={1.5}>
                {questionsForView.map((question) => (
                  <QuestionCard
                    key={question.id}
                    question={question}
                    entities={snap.entities}
                    explicitLabels={explicitLabels}
                    actionsDisabled={controlsDisabled}
                    busyAction={
                      questionBusy?.questionId === question.id
                        ? questionBusy.action
                        : null
                    }
                    onAnswer={handleAnswer}
                    onSaveNote={handleSaveNote}
                  />
                ))}
              </Stack>
            )}
          </Box>
        )}

        {showEntitySection && (
          <Box component="section" aria-labelledby="entity-list-heading" sx={{ mb: 3 }}>
            <Stack
              direction={{ xs: "column", sm: "row" }}
              spacing={0.75}
              alignItems={{ xs: "flex-start", sm: "center" }}
              justifyContent="space-between"
              useFlexGap
              sx={{ mb: 1.25 }}
            >
              <Typography id="entity-list-heading" variant="h6" component="h3">
                {entitySectionTitle} ({filteredEntities.length})
              </Typography>
              <Typography variant="caption" color="text.secondary">
                Sortiert nach Konfidenz (absteigend) · alle Einträge, seitenweise geladen
              </Typography>
            </Stack>
            {visibleEntities.length === 0 ? (
              <EmptyState
                title={
                  typeFilter
                    ? `Keine ${ENTITY_TYPE_PLURALS[typeFilter]} vorhanden`
                    : enabled
                      ? "Noch keine Entitäten"
                      : "Keine Entitäten sichtbar"
                }
                description={
                  typeFilter
                    ? "In dieser Ansicht gibt es aktuell keine Einträge. Wechsle den Filter oder lege eine Entität manuell an."
                    : enabled
                      ? "Sobald die Analyse Quellen auswertet oder du eine Entität manuell anlegst, erscheinen sie hier. Ausstehende Quellen werden automatisch analysiert."
                      : "Die KI-Entitätserkennung ist ausgeschaltet. Explizite Marker und manuell angelegte Entitäten erscheinen hier, sobald es sie gibt – du kannst jederzeit manuell eine Entität hinzufügen."
                }
              />
            ) : (
              <>
                <Stack spacing={1.25}>
                  {visibleEntities.map((entity) => (
                    <EntityCard
                      key={entity.id}
                      entity={entity}
                      actionsDisabled={controlsDisabled}
                      onRename={(target) => openEntityDialog("rename", target)}
                      onChangeType={(target) => openEntityDialog("changeType", target)}
                      onMerge={(target) => openEntityDialog("merge", target)}
                      onSplit={(target) => openEntityDialog("split", target)}
                      onIgnore={handleIgnoreEntity}
                      onRemove={(target) => openEntityDialog("remove", target)}
                    />
                  ))}
                </Stack>
                {(remainingEntities > 0 || filteredEntities.length > PAGE_SIZE) && (
                  <Stack alignItems="center" spacing={0.75} sx={{ mt: 2 }}>
                    {remainingEntities > 0 ? (
                      <Button
                        variant="outlined"
                        onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
                      >
                        Mehr laden ({Math.min(PAGE_SIZE, remainingEntities)})
                      </Button>
                    ) : (
                      <Button
                        variant="text"
                        size="small"
                        onClick={() => setVisibleCount(PAGE_SIZE)}
                      >
                        Weniger anzeigen
                      </Button>
                    )}
                    <Typography variant="caption" color="text.secondary">
                      {visibleEntities.length} von {filteredEntities.length} Einträgen angezeigt
                    </Typography>
                  </Stack>
                )}
              </>
            )}
          </Box>
        )}

        {filter === "ignored" && (
          <Box component="section" aria-labelledby="entity-ignored-heading">
            <Stack
              direction={{ xs: "column", sm: "row" }}
              spacing={0.75}
              alignItems={{ xs: "flex-start", sm: "center" }}
              justifyContent="space-between"
              useFlexGap
              sx={{ mb: 1.25 }}
            >
              <Typography id="entity-ignored-heading" variant="h6" component="h3">
                Ignorierte Einträge ({snap.ignored.length})
              </Typography>
              <Typography variant="caption" color="text.secondary">
                Ignorierte Einträge werden bei der Analyse ausgeblendet · „Aufheben“ macht sie
                wieder sichtbar
              </Typography>
            </Stack>
            {snap.ignored.length === 0 ? (
              <EmptyState
                title="Keine ignorierten Einträge"
                description="Wenn du eine Entität oder eine Frage ignorierst, kannst du das hier wieder aufheben."
              />
            ) : (
              <Stack spacing={1}>
                {snap.ignored.map((entry) => {
                  const unignoreKey = `unignore:${entry.id}`;
                  return (
                    <Paper
                      key={entry.id}
                      variant="outlined"
                      sx={{ p: { xs: 1.5, sm: 1.75 }, borderRadius: 2 }}
                    >
                      <Stack
                        direction={{ xs: "column", sm: "row" }}
                        spacing={1}
                        alignItems={{ xs: "flex-start", sm: "center" }}
                        justifyContent="space-between"
                        useFlexGap
                      >
                        <Box sx={{ minWidth: 0 }}>
                          <Stack
                            direction="row"
                            spacing={0.75}
                            alignItems="center"
                            flexWrap="wrap"
                            useFlexGap
                          >
                            <Typography
                              variant="subtitle2"
                              fontWeight={600}
                              sx={{ overflowWrap: "anywhere" }}
                            >
                              {entry.label}
                            </Typography>
                            {entry.type && (
                              <Chip
                                size="small"
                                variant="outlined"
                                label={ENTITY_TYPE_LABELS[entry.type]}
                              />
                            )}
                          </Stack>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            display="block"
                            sx={{ mt: 0.25 }}
                          >
                            Ignoriert am {formatDateTime(entry.createdAt)}
                          </Typography>
                        </Box>
                        <Button
                          size="small"
                          variant="outlined"
                          onClick={() => handleUnignore(entry)}
                          loading={busy === unignoreKey}
                          disabled={controlsDisabled}
                          aria-label={`Ignorieren für ${entry.label} aufheben`}
                        >
                          Aufheben
                        </Button>
                      </Stack>
                    </Paper>
                  );
                })}
              </Stack>
            )}
          </Box>
        )}
        </BusyArea>
      </Box>
    );
  };

  return (
    <Box>
      <Stack
        direction={{ xs: "column", sm: "row" }}
        spacing={1.5}
        justifyContent="space-between"
        alignItems={{ xs: "flex-start", sm: "flex-start" }}
        useFlexGap
        sx={{ mb: 1 }}
      >
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="h5" component="h2" fontWeight={700}>
            Entitäten
          </Typography>
          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ mt: 0.75, maxWidth: 840, lineHeight: 1.65 }}
          >
            Entitäten bündeln Personen, Themen, Orte und Organisationen aus deinen Vault-Quellen.
            Die KI-Erkennung ist optional; explizite Marker und manuell angelegte Entitäten werden
            immer berücksichtigt. Offene Fragen und vage Kandidaten entscheidest du hier.
          </Typography>
        </Box>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ flexShrink: 0 }}
        >
          <Button
            size="small"
            variant="outlined"
            startIcon={
              refreshing ? <CircularProgress size={14} color="inherit" /> : <RefreshIcon />
            }
            onClick={() => {
              void loadSnapshot("manual");
            }}
            disabled={loading || refreshing || busy !== null}
            aria-label="Entitäten und Status aktualisieren"
          >
            Aktualisieren
          </Button>
          <Button
            size="small"
            variant="contained"
            startIcon={<AddIcon />}
            onClick={openManualDialog}
            disabled={controlsDisabled}
          >
            Manuell hinzufügen
          </Button>
        </Stack>
      </Stack>

      {!snapshot ? (
        // Erstes Laden: lokaler Ladebereich mit Skelett statt eines leeren
        // Vollbild-Spinners. Bei einem Fehler bleibt die Fehlermeldung mit
        // „Erneut versuchen“ sichtbar.
        <BusyArea busy={areaBusy} label={busyLabel} sx={{ mt: 0 }}>
          {loadError && !loading ? (
            <Alert
              severity="error"
              action={
                <Button
                  color="inherit"
                  size="small"
                  onClick={retryLoad}
                  loading={loading}
                  disabled={controlsDisabled || loading}
                >
                  Erneut versuchen
                </Button>
              }
            >
              {loadError}
            </Alert>
          ) : (
            <EntityListSkeleton />
          )}
        </BusyArea>
      ) : (
        renderContent(snapshot)
      )}

      {dialog?.kind === "rename" && (
        <RenameEntityDialog
          entity={dialog.entity}
          busy={busy === "rename" || activityBusy}
          error={actionError}
          onClose={closeDialog}
          onSubmit={(name) => {
            void handleRenameSubmit(name);
          }}
        />
      )}
      {dialog?.kind === "changeType" && (
        <ChangeEntityTypeDialog
          entity={dialog.entity}
          busy={busy === "changeType" || activityBusy}
          error={actionError}
          onClose={closeDialog}
          onSubmit={(type) => {
            void handleChangeTypeSubmit(type);
          }}
        />
      )}
      {dialog?.kind === "merge" && (
        <MergeEntityDialog
          entity={dialog.entity}
          candidates={mergeCandidates}
          busy={busy === "merge" || activityBusy}
          error={actionError}
          onClose={closeDialog}
          onSubmit={(input) => {
            void handleMergeSubmit(input);
          }}
        />
      )}
      {dialog?.kind === "split" && (
        <SplitEntityDialog
          entity={dialog.entity}
          busy={busy === "split" || activityBusy}
          error={actionError}
          onClose={closeDialog}
          onSubmit={(input) => {
            void handleSplitSubmit(input);
          }}
        />
      )}
      {dialog?.kind === "remove" && (
        <RemoveEntityDialog
          entity={dialog.entity}
          busy={busy === "remove" || activityBusy}
          error={actionError}
          onClose={closeDialog}
          onConfirm={() => {
            void handleRemoveConfirm();
          }}
        />
      )}
      {manualOpen && (
        <ManualEntityDialog
          busy={busy === "manual" || activityBusy}
          error={actionError}
          onClose={closeManualDialog}
          onSubmit={(input) => {
            void handleManualSubmit(input);
          }}
        />
      )}
    </Box>
  );
}
