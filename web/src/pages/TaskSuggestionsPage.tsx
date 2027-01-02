import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link as RouterLink } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Link as MuiLink,
  Paper,
  Skeleton,
  Stack,
  Typography,
} from "@mui/material";
import {
  ArrowBack as ArrowBackIcon,
  OpenInNew as OpenInNewIcon,
  Refresh as RefreshIcon,
  TaskAlt as TaskAltIcon,
} from "@mui/icons-material";
import {
  acceptTaskSuggestion,
  listTaskSuggestions,
  rejectTaskSuggestion,
  retryFailedTaskSuggestions,
  type TaskSuggestion,
  type TaskSuggestionList,
  type TaskSuggestionPayload,
} from "../api/knowledgeApi";
import { listCategories, type Category } from "../api/categoriesApi";
import { listContexts, type TaskContext } from "../api/contextsApi";
import type { CreateTaskInput } from "../api/tasksApi";
import { getApiErrorMessage } from "../api/apiError";
import { useNotify } from "../context/NotifyContext";
import { useActivity } from "../context/ActivityContext";
import { BusyArea } from "../components/common/BusyArea";
import { Markdown } from "../components/common/Markdown";
import { TaskForm, type TaskFormPrefill } from "../components/tasks/TaskForm";
import { STATUS_LABELS } from "../components/tasks/gtd";
import { formatDateTime, formatDay } from "../utils/format";
import {
  TaskSuggestionCommentDialog,
  TaskSuggestionUpdateDialog,
} from "../components/suggestions/TaskSuggestionDialogs";
import {
  QuoteBlock,
  SOURCE_TYPE_LABELS,
  TargetTaskBox,
  getSuggestionChip,
  markdownCompactSx,
  suggestionTargetTitle,
} from "../components/suggestions/suggestionShared";

const POLL_INTERVAL_MS = 12_000;
const ALL_RETRY_KEY = "__all__";

interface SuggestionSourceGroup {
  sourceKey: string;
  sourceType: TaskSuggestion["sourceType"];
  sourceTitle: string;
  sourceDate: string | null;
  sourcePath: string | null;
  items: TaskSuggestion[];
}

/** KI-Felder eines create_task-Vorschlags als lesbare Chips (IDs → Namen). */
function buildFieldChips(
  payload: TaskSuggestionPayload,
  categoryNames: Map<string, string>,
  contextNames: Map<string, string>
): string[] {
  const fields: string[] = [];
  const dueDate = payload.dueDate?.trim();
  if (dueDate) fields.push(`Frist: ${formatDay(dueDate)}`);
  if (payload.isImportant === true) fields.push("Wichtig");
  const plannedDate = payload.plannedDate?.trim();
  if (plannedDate) fields.push(`Geplant für: ${formatDay(plannedDate)}`);
  if (payload.status) {
    fields.push(`GTD-Status: ${STATUS_LABELS[payload.status] ?? payload.status}`);
  }
  const categoryLabels = (payload.categoryIds ?? []).map((id) => categoryNames.get(id) ?? id);
  if (categoryLabels.length > 0) {
    fields.push(
      `${categoryLabels.length === 1 ? "Kategorie" : "Kategorien"}: ${categoryLabels.join(", ")}`
    );
  }
  const contextLabels = (payload.contextIds ?? []).map((id) => contextNames.get(id) ?? id);
  if (contextLabels.length > 0) {
    fields.push(
      `${contextLabels.length === 1 ? "Kontext" : "Kontexte"}: ${contextLabels.join(", ")}`
    );
  }
  if (typeof payload.pomodoros === "number") fields.push(`Pomodoros: ${payload.pomodoros}`);
  if (typeof payload.pomodoroMinutes === "number") {
    fields.push(`Pomodoro-Dauer: ${payload.pomodoroMinutes} Min`);
  }
  return fields;
}

/** Fallback-Beschreibung, falls der Server keine mitgeliefert hat (Beleg + Quelle). */
function fallbackDescription(suggestion: TaskSuggestion): string {
  const parts: string[] = [];
  const quote = suggestion.unitQuote?.trim();
  if (quote) parts.push(`Beleg: „${quote}“`);
  const sourceTitle = suggestion.sourceTitle?.trim();
  if (sourceTitle) {
    parts.push(
      suggestion.sourcePath
        ? `Quelle: [${sourceTitle}](${suggestion.sourcePath})`
        : `Quelle: ${sourceTitle}`
    );
  }
  return parts.join("\n\n");
}

/** Prefill für den bestehenden TaskForm-Dialog aus einem create_task-Vorschlag. */
function buildCreatePrefill(suggestion: TaskSuggestion): TaskFormPrefill {
  const payload = suggestion.payload;
  const description = payload.description?.trim()
    ? payload.description
    : fallbackDescription(suggestion);
  return {
    title: payload.title?.trim() || suggestion.unitText.trim() || "Neue Aufgabe",
    description,
    dueDate: payload.dueDate ?? null,
    plannedDate: payload.plannedDate ?? null,
    isImportant: payload.isImportant,
    status: payload.status ?? null,
    categoryIds: payload.categoryIds,
    contextIds: payload.contextIds,
    pomodoros: payload.pomodoros ?? null,
    pomodoroMinutes: payload.pomodoroMinutes ?? null,
  };
}

function FieldChips({ labels }: { labels: string[] }) {
  if (labels.length === 0) return null;
  return (
    <Stack direction="row" spacing={0.75} flexWrap="wrap" useFlexGap>
      {labels.map((label, index) => (
        <Chip key={`${label}-${index}`} size="small" variant="outlined" label={label} />
      ))}
    </Stack>
  );
}

/** Gekürzte Markdown-Vorschau (z. B. Beschreibung, Ergänzungstext, Kommentar). */
function PreviewBox({ label, text }: { label: string; text: string }) {
  return (
    <Box>
      <Typography variant="caption" color="text.secondary" fontWeight={600} display="block" sx={{ mb: 0.5 }}>
        {label}
      </Typography>
      <Box
        sx={{
          maxHeight: 148,
          overflow: "hidden",
          px: 1.25,
          py: 1,
          border: 1,
          borderColor: "divider",
          borderRadius: 1,
          bgcolor: "background.paper",
        }}
      >
        <Markdown color="text.primary" sx={markdownCompactSx}>
          {text}
        </Markdown>
      </Box>
    </Box>
  );
}

function Rationale({ text }: { text: string | null | undefined }) {
  const value = text?.trim() ?? "";
  if (!value) return null;
  return (
    <Typography variant="caption" color="text.secondary" display="block" sx={{ lineHeight: 1.55, overflowWrap: "anywhere" }}>
      <strong>Begründung:</strong> {value}
    </Typography>
  );
}

/** Verantwortlich-Angabe aus der Quelle bleibt reiner Hinweis (Zuweisung: du). */
function OwnerHint({ owner }: { owner: string | null | undefined }) {
  const value = owner?.trim() ?? "";
  if (!value) return null;
  return (
    <Typography variant="caption" color="text.secondary" display="block" sx={{ overflowWrap: "anywhere" }}>
      <strong>Verantwortlich laut Quelle (Hinweis):</strong> {value} – die Aufgabe wird dir
      zugewiesen.
    </Typography>
  );
}

/** Lokaler Lade-Platzhalter, solange die erste Vorschlagsliste geladen wird. */
function SuggestionsSkeleton() {
  return (
    <Stack spacing={2} aria-hidden="true">
      {[0, 1, 2].map((index) => (
        <Paper key={index} variant="outlined" sx={{ p: { xs: 1.5, sm: 2 }, borderRadius: 2 }}>
          <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1.25 }}>
            <Skeleton variant="rounded" width={72} height={24} />
            <Skeleton variant="text" width="38%" height={28} />
          </Stack>
          <Skeleton variant="text" width="80%" />
          <Skeleton variant="text" width="55%" />
          <Skeleton variant="rounded" height={56} sx={{ mt: 1 }} />
        </Paper>
      ))}
    </Stack>
  );
}

interface SuggestionCardProps {
  suggestion: TaskSuggestion;
  categoryNames: Map<string, string>;
  contextNames: Map<string, string>;
  rejecting: boolean;
  actionsDisabled: boolean;
  onAccept: (suggestion: TaskSuggestion) => void;
  onReject: (suggestion: TaskSuggestion) => void;
}

function SuggestionCard({
  suggestion,
  categoryNames,
  contextNames,
  rejecting,
  actionsDisabled,
  onAccept,
  onReject,
}: SuggestionCardProps) {
  const payload = suggestion.payload;
  const chip = getSuggestionChip(suggestion);
  const isInfo = suggestion.action === "no_action" || suggestion.status === "info";
  const canAct = !isInfo && suggestion.status === "pending";

  const actionButtons = canAct ? (
    <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap justifyContent="flex-end">
      <Button
        size="small"
        variant="contained"
        onClick={() => onAccept(suggestion)}
        disabled={actionsDisabled}
      >
        Übernehmen…
      </Button>
      <Button
        size="small"
        variant="outlined"
        color="error"
        onClick={() => onReject(suggestion)}
        loading={rejecting}
        disabled={actionsDisabled}
      >
        Verwerfen
      </Button>
    </Stack>
  ) : null;

  let body: React.ReactNode;
  if (isInfo) {
    const unitText = suggestion.unitText?.trim() ?? "";
    const target = suggestion.targetTaskTitle?.trim() ?? "";
    body = (
      <>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
          <Chip size="small" color={chip.color} label={chip.label} />
        </Stack>
        {(target || suggestion.targetTaskId) && (
          <TargetTaskBox title={suggestionTargetTitle(suggestion)} />
        )}
        {unitText && (
          <Typography
            variant="body2"
            sx={{ lineHeight: 1.65, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
          >
            {unitText}
          </Typography>
        )}
        <QuoteBlock quote={suggestion.unitQuote} />
        <OwnerHint owner={suggestion.unitOwner} />
        <Rationale text={suggestion.rationale} />
      </>
    );
  } else if (suggestion.action === "create_task") {
    const title = payload.title?.trim() || suggestion.unitText.trim() || "Ohne Titel";
    const description = payload.description?.trim() ?? "";
    const fieldChips = buildFieldChips(payload, categoryNames, contextNames);
    body = (
      <>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
          <Chip size="small" color={chip.color} label={chip.label} />
        </Stack>
        <Typography
          variant="subtitle1"
          fontWeight={600}
          sx={{ lineHeight: 1.4, overflowWrap: "anywhere" }}
        >
          {title}
        </Typography>
        <QuoteBlock quote={suggestion.unitQuote} />
        <OwnerHint owner={suggestion.unitOwner} />
        <FieldChips labels={fieldChips} />
        {description && <PreviewBox label="Beschreibung (gekürzte Vorschau)" text={description} />}
        <Rationale text={suggestion.rationale} />
        {actionButtons}
      </>
    );
  } else if (suggestion.action === "update_task") {
    const append = payload.descriptionAppend?.trim() ?? "";
    const dueDate = payload.dueDate?.trim() ?? "";
    body = (
      <>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
          <Chip size="small" color={chip.color} label={chip.label} />
        </Stack>
        <TargetTaskBox title={suggestionTargetTitle(suggestion)} />
        <QuoteBlock quote={suggestion.unitQuote} />
        <OwnerHint owner={suggestion.unitOwner} />
        {append ? (
          <PreviewBox label="Ergänzungstext (Vorschau)" text={append} />
        ) : (
          <Typography variant="body2" color="text.secondary">
            Keine Textänderung vorgeschlagen.
          </Typography>
        )}
        {dueDate && (
          <Stack direction="row" spacing={0.75} flexWrap="wrap" useFlexGap>
            <Chip size="small" variant="outlined" label={`Neue Frist: ${formatDay(dueDate)}`} />
          </Stack>
        )}
        <Rationale text={suggestion.rationale} />
        {actionButtons}
      </>
    );
  } else {
    // comment_task
    const comment = payload.comment?.trim() ?? "";
    body = (
      <>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
          <Chip size="small" color={chip.color} label={chip.label} />
        </Stack>
        <TargetTaskBox title={suggestionTargetTitle(suggestion)} />
        <QuoteBlock quote={suggestion.unitQuote} />
        <OwnerHint owner={suggestion.unitOwner} />
        {comment ? (
          <PreviewBox label="Kommentar (Vorschau)" text={comment} />
        ) : (
          <Typography variant="body2" color="text.secondary">
            Kein Kommentar vorgeschlagen.
          </Typography>
        )}
        <Rationale text={suggestion.rationale} />
        {actionButtons}
      </>
    );
  }

  return (
    <Paper variant="outlined" sx={{ p: { xs: 1.5, sm: 2 }, borderRadius: 2 }}>
      <Stack spacing={1.25}>{body}</Stack>
    </Paper>
  );
}

/**
 * Phase-10-Seite: Aufgaben-Vorschläge aus der Wissens-KI, nach Quelle gruppiert.
 * Die KI legt nie automatisch Aufgaben an; „Übernehmen…“ öffnet für create_task den
 * vorhandenen TaskForm-Dialog vorbefüllt, für update/comment einen kompakten Dialog.
 */
export function TaskSuggestionsPage() {
  const notify = useNotify();
  const {
    activities,
    isAreaBusy,
    lastCompletedAt,
    refresh: refreshActivity,
  } = useActivity();
  const activityBusy = isAreaBusy("suggestions");
  const suggestionsActivity =
    activities.find((activity) => activity.area === "suggestions") ?? null;
  const [list, setList] = useState<TaskSuggestionList | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [contexts, setContexts] = useState<TaskContext[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [createSuggestion, setCreateSuggestion] = useState<TaskSuggestion | null>(null);
  const [updateSuggestion, setUpdateSuggestion] = useState<TaskSuggestion | null>(null);
  const [commentSuggestion, setCommentSuggestion] = useState<TaskSuggestion | null>(null);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const rejectingRef = useRef(false);
  const retryingRef = useRef(false);
  const busyRef = useRef(false);
  const wasActivityBusyRef = useRef(activityBusy);
  const previousCompletedAtRef = useRef<string | null>(lastCompletedAt);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(async (kind: "initial" | "silent" | "manual" = "silent") => {
    const requestId = ++requestSeqRef.current;
    if (kind === "initial") setLoading(true);
    if (kind === "manual") setRefreshing(true);
    try {
      const next = await listTaskSuggestions();
      if (!mountedRef.current || requestId !== requestSeqRef.current) return;
      setList(next);
      setLoadError(null);
    } catch (err) {
      if (!mountedRef.current || requestId !== requestSeqRef.current) return;
      setLoadError(
        getApiErrorMessage(err, "Aufgaben-Vorschläge konnten nicht geladen werden.")
      );
    } finally {
      if (mountedRef.current) {
        if (kind === "initial") setLoading(false);
        if (kind === "manual") setRefreshing(false);
      }
    }
  }, []);

  const reloadList = useCallback(() => {
    void load("silent");
  }, [load]);

  useEffect(() => {
    void load("initial");
  }, [load]);

  // Polling alle ~12 s sowie beim Zurückkehren in Tab/Fenster oder nach Reconnect.
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") void load("silent");
    };
    const interval = window.setInterval(refresh, POLL_INTERVAL_MS);
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);

  // Cross-Device: Endet die Vorschlags-Verarbeitung (oder wurde sie zwischen
  // zwei Abfragen abgeschlossen), die Liste still nachladen, damit auf einem
  // anderen Gerät erzeugte Vorschläge erscheinen. Ein gemeinsamer Durchlauf
  // verhindert doppelte Abfragen, wenn Busy-Ende und `lastCompletedAt`
  // zusammenfallen.
  useEffect(() => {
    const wasBusy = wasActivityBusyRef.current;
    const previousCompletedAt = previousCompletedAtRef.current;
    wasActivityBusyRef.current = activityBusy;
    previousCompletedAtRef.current = lastCompletedAt;
    if (wasBusy && !activityBusy) {
      void load("silent");
      return;
    }
    if (lastCompletedAt && lastCompletedAt !== previousCompletedAt && !activityBusy) {
      void load("silent");
    }
  }, [activityBusy, lastCompletedAt, load]);

  // Übernahme-Dialoge liegen außerhalb der BusyArea und wären während einer
  // (auch fremden) Verarbeitung sonst weiter bedienbar. Wird der Bereich belegt,
  // schließen wir offene Dialoge; lokale Übernahmen lösen selbst keine
  // Suggestions-Aktivität aus, sodass dadurch kein laufender Vorgang abbricht.
  useEffect(() => {
    if (!activityBusy) return;
    setCreateSuggestion(null);
    setUpdateSuggestion(null);
    setCommentSuggestion(null);
  }, [activityBusy]);

  // Kategorien/Kontexte für die Anzeige der KI-Felder (IDs → Namen).
  useEffect(() => {
    let cancelled = false;
    listCategories()
      .then((items) => {
        if (!cancelled) setCategories(items);
      })
      .catch(() => {});
    listContexts()
      .then((items) => {
        if (!cancelled) setContexts(items);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const categoryNames = useMemo(
    () => new Map(categories.map((category) => [category.id, category.name])),
    [categories]
  );
  const contextNames = useMemo(
    () => new Map(contexts.map((context) => [context.id, context.name])),
    [contexts]
  );

  // Server sortiert bereits (neueste Quelle zuerst); Map hält die Reihenfolge des
  // ersten Auftretens je sourceKey, die Karten innerhalb der Quelle bleiben in Serverreihenfolge.
  const groups = useMemo<SuggestionSourceGroup[]>(() => {
    const bySource = new Map<string, SuggestionSourceGroup>();
    for (const item of list?.items ?? []) {
      const existing = bySource.get(item.sourceKey);
      if (existing) {
        existing.items.push(item);
        continue;
      }
      bySource.set(item.sourceKey, {
        sourceKey: item.sourceKey,
        sourceType: item.sourceType,
        sourceTitle: item.sourceTitle,
        sourceDate: item.sourceDate,
        sourcePath: item.sourcePath,
        items: [item],
      });
    }
    return Array.from(bySource.values());
  }, [list]);

  const handleAccept = useCallback((suggestion: TaskSuggestion) => {
    if (busyRef.current) return;
    if (suggestion.action === "create_task") setCreateSuggestion(suggestion);
    else if (suggestion.action === "update_task") setUpdateSuggestion(suggestion);
    else if (suggestion.action === "comment_task") setCommentSuggestion(suggestion);
  }, []);

  const handleReject = useCallback(
    async (suggestion: TaskSuggestion) => {
      if (rejectingRef.current || busyRef.current) return;
      rejectingRef.current = true;
      setRejectingId(suggestion.id);
      setActionError(null);
      try {
        await rejectTaskSuggestion(suggestion.id);
        if (!mountedRef.current) return;
        notify("Vorschlag verworfen", "info");
        await load("silent");
      } catch (err) {
        if (!mountedRef.current) return;
        const message = getApiErrorMessage(
          err,
          "Der Vorschlag konnte nicht verworfen werden."
        );
        setActionError(message);
        notify(message, "error");
        await load("silent");
      } finally {
        rejectingRef.current = false;
        if (mountedRef.current) setRejectingId(null);
      }
    },
    [load, notify]
  );

  const handleRetry = useCallback(
    async (sourceKey?: string) => {
      const key = sourceKey ?? ALL_RETRY_KEY;
      if (retryingRef.current || busyRef.current) return;
      retryingRef.current = true;
      setRetrying(key);
      setActionError(null);
      try {
        const result = await retryFailedTaskSuggestions(sourceKey);
        if (!mountedRef.current) return;
        notify(
          result.queued > 0
            ? `Erneuter Abgleich wurde eingereiht${result.queued > 1 ? ` (${result.queued})` : ""}.`
            : "Kein neuer Abgleich nötig – der Stand ist aktuell oder bereits eingereiht.",
          result.queued > 0 ? "success" : "info"
        );
        // Der Server leitet den Suggestions-Busy-Status aus den neu
        // eingereihten Knowledge-Jobs ab; sofort nachfragen, statt bis zum
        // nächsten Activity-Poll zu warten.
        void refreshActivity();
        await load("silent");
      } catch (err) {
        if (!mountedRef.current) return;
        const message = getApiErrorMessage(
          err,
          "Der erneute Abgleich konnte nicht gestartet werden."
        );
        setActionError(message);
        notify(message, "error");
        await load("silent");
      } finally {
        retryingRef.current = false;
        if (mountedRef.current) setRetrying(null);
      }
    },
    [load, notify, refreshActivity]
  );

  const handleSubmitCreateSuggestion = useCallback(
    async (input: CreateTaskInput) => {
      if (!createSuggestion) return;
      if (busyRef.current) {
        throw new Error(
          "Die Vorschläge werden gerade verarbeitet. Bitte warte, bis der Vorgang abgeschlossen ist."
        );
      }
      await acceptTaskSuggestion(createSuggestion.id, {
        fields: input as unknown as Record<string, unknown>,
      });
    },
    [createSuggestion]
  );

  const handleCreateAccepted = useCallback(() => {
    setCreateSuggestion(null);
    void load("silent");
  }, [load]);

  const handleUpdateAccepted = useCallback(() => {
    setUpdateSuggestion(null);
    notify("Aufgabe ergänzt");
    void load("silent");
  }, [load, notify]);

  const handleCommentAccepted = useCallback(() => {
    setCommentSuggestion(null);
    notify("Kommentar hinzugefügt");
    void load("silent");
  }, [load, notify]);

  const initialLoading = loading && !list;
  const showLoadErrorOnly = !loading && !list && Boolean(loadError);

  // Lokale Lade-/Aktionszustände und die (auch geräteübergreifende)
  // Verarbeitung im Bereich „suggestions“ sperren und dimmen die Liste, statt
  // einen globalen Overlay zu zeigen.
  const busy = Boolean(
    initialLoading ||
      loading ||
      refreshing ||
      retrying !== null ||
      rejectingId !== null ||
      activityBusy
  );
  busyRef.current = busy;
  const busyLabel = loading
    ? "Vorschläge werden geladen …"
    : refreshing
      ? "Wird aktualisiert …"
      : retrying !== null
        ? "Erneut versuchen …"
        : rejectingId !== null
          ? "Vorschlag wird verworfen …"
          : activityBusy
            ? suggestionsActivity?.label ?? "To-do-Vorschläge werden erzeugt …"
            : undefined;

  return (
    <Box sx={{ maxWidth: 1080, mx: "auto" }}>
      <MuiLink
        component={RouterLink}
        to="/"
        underline="hover"
        sx={{ display: "inline-flex", alignItems: "center", gap: 0.5, mb: 1.5, fontSize: "0.875rem" }}
      >
        <ArrowBackIcon fontSize="small" />
        Zur Aufgabenliste
      </MuiLink>

      <Stack
        direction={{ xs: "column", sm: "row" }}
        spacing={1.5}
        justifyContent="space-between"
        alignItems={{ xs: "flex-start", sm: "flex-start" }}
        useFlexGap
        sx={{ mb: 2 }}
      >
        <Box sx={{ minWidth: 0 }}>
          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
            <Typography variant="h4" fontWeight={600}>
              Aufgaben-Vorschläge
            </Typography>
            {list && (
              <Chip
                size="small"
                color={list.pendingCount > 0 ? "warning" : "default"}
                label={`${list.pendingCount} offen`}
              />
            )}
            {list && list.infoCount > 0 && (
              <Chip
                size="small"
                variant="outlined"
                label={`${list.infoCount} ${list.infoCount === 1 ? "Hinweis" : "Hinweise"}`}
              />
            )}
          </Stack>
          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ mt: 0.75, maxWidth: 720, lineHeight: 1.6 }}
          >
            Die KI legt nie automatisch Aufgaben an – du entscheidest, was übernommen wird.
            Vorschläge entstehen aus Notizen, Meditationen, Tagebuch und Vault-Dokumenten.
          </Typography>
        </Box>
        <Button
          variant="outlined"
          size="small"
          startIcon={
            refreshing ? <CircularProgress size={14} color="inherit" /> : <RefreshIcon />
          }
          onClick={() => void load("manual")}
          disabled={busy}
          sx={{ flexShrink: 0 }}
        >
          Aktualisieren
        </Button>
      </Stack>

      {actionError && (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setActionError(null)}>
          {actionError}
        </Alert>
      )}

      {loadError && list && (
        <Alert
          severity="warning"
          sx={{ mb: 2 }}
          action={
            <Button
              color="inherit"
              size="small"
              onClick={() => void load("manual")}
              disabled={busy}
            >
              Erneut versuchen
            </Button>
          }
        >
          Aktualisierung fehlgeschlagen: {loadError}
        </Alert>
      )}

      <BusyArea busy={busy} label={busyLabel} block>
        {initialLoading && <SuggestionsSkeleton />}

        {showLoadErrorOnly && (
          <Alert
            severity="error"
            action={
              <Button
                color="inherit"
                size="small"
                onClick={() => void load("initial")}
                disabled={busy}
              >
                Erneut versuchen
              </Button>
            }
          >
            {loadError}
          </Alert>
        )}

        {list && (
          <>
            {list.failed.length > 0 && (
              <Box
                component="section"
                aria-labelledby="task-suggestion-failures-heading"
                sx={{ mb: 3 }}
              >
                <Stack
                  direction="row"
                  spacing={1}
                  alignItems="center"
                  justifyContent="space-between"
                  flexWrap="wrap"
                  useFlexGap
                  sx={{ mb: 1 }}
                >
                  <Typography id="task-suggestion-failures-heading" variant="subtitle1" fontWeight={600}>
                    Fehler beim Abgleich
                  </Typography>
                  {list.failed.length > 1 && (
                    <Button
                      size="small"
                      variant="outlined"
                      color="error"
                      onClick={() => void handleRetry()}
                      loading={retrying === ALL_RETRY_KEY}
                      disabled={busy}
                    >
                      Alle erneut versuchen
                    </Button>
                  )}
                </Stack>
                <Stack spacing={1}>
                  {list.failed.map((failure) => (
                    <Alert
                      key={failure.sourceKey}
                      severity="error"
                      variant="outlined"
                      action={
                        <Button
                          color="inherit"
                          size="small"
                          onClick={() => void handleRetry(failure.sourceKey)}
                          loading={retrying === failure.sourceKey}
                          disabled={busy}
                        >
                          Erneut versuchen
                        </Button>
                      }
                    >
                      <Typography variant="subtitle2" fontWeight={600} component="div" sx={{ overflowWrap: "anywhere" }}>
                        {failure.sourceTitle?.trim() || failure.sourceKey}
                      </Typography>
                      <Typography variant="body2" component="div" sx={{ mt: 0.25, overflowWrap: "anywhere" }}>
                        {failure.error}
                      </Typography>
                      {(failure.sourceDate || failure.failedAt) && (
                        <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.5 }}>
                          {[
                            failure.sourceDate ? formatDay(failure.sourceDate) : null,
                            failure.failedAt ? `Stand ${formatDateTime(failure.failedAt)}` : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </Typography>
                      )}
                    </Alert>
                  ))}
                </Stack>
              </Box>
            )}

            {groups.length === 0 ? (
              <Paper variant="outlined" sx={{ p: { xs: 3, sm: 5 }, textAlign: "center", borderRadius: 2 }}>
                <TaskAltIcon sx={{ fontSize: 40, color: "text.secondary" }} />
                <Typography variant="h6" sx={{ mt: 1 }}>
                  Keine offenen Aufgaben-Vorschläge
                </Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75, maxWidth: 560, mx: "auto", lineHeight: 1.6 }}>
                  Sobald die KI aus Notizen, Meditationen, Tagebuch oder Vault neue To-dos erkennt,
                  erscheinen sie hier zur Entscheidung.
                </Typography>
              </Paper>
            ) : (
              <Stack spacing={3}>
                {groups.map((group) => (
                  <Paper
                    key={group.sourceKey}
                    component="section"
                    variant="outlined"
                    aria-label={`Vorschläge aus ${group.sourceTitle?.trim() || group.sourceKey}`}
                    sx={{ p: { xs: 1.5, sm: 2 }, borderRadius: 2 }}
                  >
                    <Stack
                      direction="row"
                      spacing={1}
                      alignItems="center"
                      flexWrap="wrap"
                      useFlexGap
                      sx={{ mb: 1.25 }}
                    >
                      <Chip
                        size="small"
                        variant="outlined"
                        label={SOURCE_TYPE_LABELS[group.sourceType] ?? group.sourceType}
                      />
                      <Typography
                        variant="subtitle1"
                        fontWeight={600}
                        component="h2"
                        sx={{ minWidth: 0, overflowWrap: "anywhere" }}
                      >
                        {group.sourceTitle?.trim() || "Ohne Titel"}
                      </Typography>
                      {group.sourceDate && (
                        <Typography variant="caption" color="text.secondary">
                          {formatDay(group.sourceDate)}
                        </Typography>
                      )}
                      {group.sourcePath && (
                        <MuiLink
                          component={RouterLink}
                          to={group.sourcePath}
                          underline="hover"
                          sx={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 0.5,
                            ml: { sm: "auto" },
                            fontSize: "0.8125rem",
                          }}
                        >
                          Quelle öffnen
                          <OpenInNewIcon sx={{ fontSize: 16 }} />
                        </MuiLink>
                      )}
                    </Stack>
                    <Stack spacing={1.25}>
                      {group.items.map((suggestion) => (
                        <SuggestionCard
                          key={suggestion.id}
                          suggestion={suggestion}
                          categoryNames={categoryNames}
                          contextNames={contextNames}
                          rejecting={rejectingId === suggestion.id}
                          actionsDisabled={busy}
                          onAccept={handleAccept}
                          onReject={(item) => void handleReject(item)}
                        />
                      ))}
                    </Stack>
                  </Paper>
                ))}
              </Stack>
            )}
          </>
        )}
      </BusyArea>

      {createSuggestion && (
        <TaskForm
          key={createSuggestion.id}
          open
          task={null}
          prefill={buildCreatePrefill(createSuggestion)}
          dialogTitle="Aufgabe aus Vorschlag anlegen"
          submitLabel="Aufgabe anlegen"
          successMessage="Aufgabe angelegt"
          onClose={() => setCreateSuggestion(null)}
          onCreated={handleCreateAccepted}
          onSubmitOverride={handleSubmitCreateSuggestion}
          onSubmitError={reloadList}
        />
      )}

      {updateSuggestion && (
        <TaskSuggestionUpdateDialog
          key={updateSuggestion.id}
          suggestion={updateSuggestion}
          onClose={() => setUpdateSuggestion(null)}
          onAccepted={handleUpdateAccepted}
          onReload={reloadList}
        />
      )}

      {commentSuggestion && (
        <TaskSuggestionCommentDialog
          key={commentSuggestion.id}
          suggestion={commentSuggestion}
          onClose={() => setCommentSuggestion(null)}
          onAccepted={handleCommentAccepted}
          onReload={reloadList}
        />
      )}
    </Box>
  );
}
