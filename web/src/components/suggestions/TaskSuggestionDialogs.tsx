import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Paper,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { ArrowForward as ArrowForwardIcon } from "@mui/icons-material";
import {
  acceptTaskSuggestion,
  type AcceptTaskSuggestionUpdate,
  type TaskSuggestion,
} from "../../api/knowledgeApi";
import { getTask, type TaskWithRelations } from "../../api/tasksApi";
import { getApiErrorMessage } from "../../api/apiError";
import { Markdown } from "../common/Markdown";
import { formatDay } from "../../utils/format";
import {
  QuoteBlock,
  TargetTaskBox,
  isValidDateInput,
  joinDescription,
  markdownCompactSx,
  suggestionTargetTitle,
  toDateInputValue,
} from "./suggestionShared";

interface SuggestionDialogProps {
  suggestion: TaskSuggestion;
  onClose: () => void;
  /** Wird nach erfolgreicher Übernahme aufgerufen (Dialog schließen, Erfolg melden, Liste laden). */
  onAccepted: () => void;
  /** Wird nach einem Fehler aufgerufen, damit die Liste den Serverstand nachlädt. */
  onReload: () => void;
}

function DiffBox({ label, text }: { label: string; text: string }) {
  return (
    <Paper variant="outlined" sx={{ p: 1.5, minWidth: 0, bgcolor: "action.hover" }}>
      <Typography variant="caption" color="text.secondary" fontWeight={700} display="block" sx={{ mb: 0.5 }}>
        {label}
      </Typography>
      {text.trim() ? (
        <Markdown color="text.primary" sx={markdownCompactSx}>
          {text}
        </Markdown>
      ) : (
        <Typography variant="body2" color="text.secondary">
          Keine Beschreibung vorhanden.
        </Typography>
      )}
    </Paper>
  );
}

/**
 * „Übernehmen…“ für update_task: lädt die Zielaufgabe für einen Vorher/Nachher-Vergleich
 * und übernimmt editierbaren Ergänzungstext sowie optional eine neue Frist.
 */
export function TaskSuggestionUpdateDialog({
  suggestion,
  onClose,
  onAccepted,
  onReload,
}: SuggestionDialogProps) {
  const [task, setTask] = useState<TaskWithRelations | null>(null);
  const [loadingTask, setLoadingTask] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [appendText, setAppendText] = useState(suggestion.payload.descriptionAppend ?? "");
  const [dueEnabled, setDueEnabled] = useState(Boolean(suggestion.payload.dueDate));
  const [dueDate, setDueDate] = useState(() => toDateInputValue(suggestion.payload.dueDate));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const requestRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
    };
  }, []);

  const loadTask = useCallback(async () => {
    const taskId = suggestion.targetTaskId;
    if (!taskId) {
      setTask(null);
      setLoadingTask(false);
      setLoadError("Die Zielaufgabe ist nicht verfügbar.");
      return;
    }
    const requestId = ++requestRef.current;
    setLoadingTask(true);
    setLoadError(null);
    try {
      const next = await getTask(taskId);
      if (!mountedRef.current || requestId !== requestRef.current) return;
      setTask(next);
    } catch (err) {
      if (!mountedRef.current || requestId !== requestRef.current) return;
      setLoadError(
        getApiErrorMessage(err, "Die Zielaufgabe konnte nicht geladen werden.")
      );
    } finally {
      if (mountedRef.current && requestId === requestRef.current) {
        setLoadingTask(false);
      }
    }
  }, [suggestion.targetTaskId]);

  useEffect(() => {
    void loadTask();
  }, [loadTask]);

  const close = () => {
    if (saving) return;
    onClose();
  };

  const append = appendText.trim();
  const oldDescription = task?.description ?? "";
  const newDescription = joinDescription(task?.description, appendText);
  const oldDueLabel = task?.dueAt ? formatDay(task.dueAt) : "Keine Frist";
  const newDueLabel = dueEnabled
    ? dueDate.trim()
      ? formatDay(dueDate)
      : "Kein Datum gewählt"
    : oldDueLabel;
  const dueDateInvalid = dueEnabled && dueDate.trim().length > 0 && !isValidDateInput(dueDate);

  const save = async () => {
    if (!task || saving || loadingTask || loadError) return;
    setError(null);

    // Immer mitsenden (auch leer): Der Server fällt bei fehlendem Feld auf den
    // ursprünglichen KI-Text zurück; ein bewusst geleertes Feld muss das verhindern.
    const body: AcceptTaskSuggestionUpdate = { descriptionAppend: append };
    if (dueEnabled) {
      if (!isValidDateInput(dueDate)) {
        setError(
          "Bitte ein gültiges Fälligkeitsdatum wählen oder die Option „Frist setzen/ändern“ deaktivieren."
        );
        return;
      }
      body.dueAt = new Date(dueDate).toISOString();
    }
    if (!append && body.dueAt === undefined) {
      setError("Bitte einen Ergänzungstext eingeben oder eine Frist setzen.");
      return;
    }

    setSaving(true);
    try {
      await acceptTaskSuggestion(suggestion.id, body);
      if (!mountedRef.current) return;
      onAccepted();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(
        getApiErrorMessage(err, "Der Vorschlag konnte nicht übernommen werden.")
      );
      try {
        onReload();
      } catch {
        // Der Fehler am Vorschlag bleibt sichtbar, auch wenn das Neuladen scheitert.
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={close}
      maxWidth="sm"
      fullWidth
      aria-labelledby="task-suggestion-update-title"
    >
      <DialogTitle id="task-suggestion-update-title">Aufgabe ergänzen</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2}>
          <TargetTaskBox title={task?.title ?? suggestionTargetTitle(suggestion)} />
          <QuoteBlock quote={suggestion.unitQuote} />

          {loadingTask && (
            <Stack direction="row" spacing={1} alignItems="center" role="status">
              <CircularProgress size={16} />
              <Typography variant="caption" color="text.secondary">
                Zielaufgabe wird geladen…
              </Typography>
            </Stack>
          )}

          {loadError && (
            <Alert
              severity="error"
              action={
                suggestion.targetTaskId ? (
                  <Button
                    color="inherit"
                    size="small"
                    onClick={() => void loadTask()}
                    disabled={loadingTask}
                  >
                    Erneut versuchen
                  </Button>
                ) : undefined
              }
            >
              {loadError}
            </Alert>
          )}

          {task && (
            <>
              <TextField
                label="Ergänzungstext"
                value={appendText}
                onChange={(event) => {
                  setAppendText(event.target.value);
                  setError(null);
                }}
                multiline
                minRows={4}
                fullWidth
                disabled={saving}
                helperText="Wird an die bestehende Beschreibung angehängt; leer lassen, wenn nur die Frist geändert werden soll."
              />

              <Box>
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={dueEnabled}
                      onChange={(event) => {
                        setDueEnabled(event.target.checked);
                        setError(null);
                      }}
                      disabled={saving}
                    />
                  }
                  label="Frist setzen/ändern"
                />
                <TextField
                  label="Neue Frist"
                  type="date"
                  value={dueDate}
                  onChange={(event) => {
                    setDueDate(event.target.value);
                    setError(null);
                  }}
                  InputLabelProps={{ shrink: true }}
                  fullWidth
                  disabled={!dueEnabled || saving}
                  error={dueDateInvalid}
                  helperText={
                    !dueEnabled
                      ? "Die bestehende Frist bleibt unverändert."
                      : !dueDate.trim()
                        ? "Bitte ein Datum wählen oder die Option deaktivieren."
                        : "Wird als neue Frist der Aufgabe gesetzt."
                  }
                  sx={{ mt: 1 }}
                />
              </Box>

              <Box>
                <Typography variant="subtitle2" fontWeight={600} sx={{ mb: 1 }}>
                  Beschreibung – Vorher/Nachher
                </Typography>
                <Box
                  sx={{
                    display: "grid",
                    gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" },
                    gap: 1.5,
                  }}
                >
                  <DiffBox label="Vorher" text={oldDescription} />
                  <DiffBox label="Nachher (mit Ergänzung)" text={newDescription} />
                </Box>
              </Box>

              <Box>
                <Typography variant="subtitle2" fontWeight={600} sx={{ mb: 0.75 }}>
                  Frist
                </Typography>
                <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                  <Chip size="small" variant="outlined" label={`Vorher: ${oldDueLabel}`} />
                  <ArrowForwardIcon fontSize="small" color="disabled" />
                  <Chip
                    size="small"
                    variant="outlined"
                    color={dueEnabled ? "info" : "default"}
                    label={`Nachher: ${newDueLabel}`}
                  />
                </Stack>
              </Box>
            </>
          )}

          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={saving}>
          Abbrechen
        </Button>
        <Button
          variant="contained"
          onClick={() => void save()}
          loading={saving}
          disabled={!task || loadingTask || Boolean(loadError) || saving}
        >
          Übernehmen
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/**
 * „Übernehmen…“ für comment_task: kompakter Dialog mit editierbarem Kommentar.
 */
export function TaskSuggestionCommentDialog({
  suggestion,
  onClose,
  onAccepted,
  onReload,
}: SuggestionDialogProps) {
  const [comment, setComment] = useState(suggestion.payload.comment ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const close = () => {
    if (saving) return;
    onClose();
  };

  const save = async () => {
    const trimmed = comment.trim();
    if (!trimmed) {
      setError("Bitte einen Kommentar eingeben.");
      return;
    }
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await acceptTaskSuggestion(suggestion.id, { comment: trimmed });
      if (!mountedRef.current) return;
      onAccepted();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(
        getApiErrorMessage(err, "Der Kommentar konnte nicht übernommen werden.")
      );
      try {
        onReload();
      } catch {
        // Der Fehler bleibt sichtbar, auch wenn das Neuladen scheitert.
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={close}
      maxWidth="sm"
      fullWidth
      aria-labelledby="task-suggestion-comment-title"
    >
      <DialogTitle id="task-suggestion-comment-title">Aufgabe kommentieren</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2}>
          <TargetTaskBox title={suggestionTargetTitle(suggestion)} />
          <QuoteBlock quote={suggestion.unitQuote} />
          <TextField
            autoFocus
            label="Kommentar"
            value={comment}
            onChange={(event) => {
              setComment(event.target.value);
              setError(null);
            }}
            multiline
            minRows={4}
            fullWidth
            required
            disabled={saving}
            helperText="Wird als Kommentar zur Zielaufgabe gespeichert."
          />
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={saving}>
          Abbrechen
        </Button>
        <Button
          variant="contained"
          onClick={() => void save()}
          loading={saving}
          disabled={!comment.trim() || saving}
        >
          Übernehmen
        </Button>
      </DialogActions>
    </Dialog>
  );
}
