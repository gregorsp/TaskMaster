import { useEffect, useState } from "react";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import {
  Add as AddIcon,
  DeleteOutline as DeleteOutlineIcon,
} from "@mui/icons-material";

export interface ReflectionPresetEditorValues {
  name: string;
  shortDescription: string;
  methodPrompt: string;
  exampleQuestions: string[];
}

interface ReflectionPresetEditorDialogProps {
  open: boolean;
  title: string;
  submitLabel: string;
  /** Hinweis z. B. bei persönlicher Überschreibung oder Duplizieren. */
  notice?: string | null;
  initial: ReflectionPresetEditorValues;
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (values: ReflectionPresetEditorValues) => void;
}

const MAX_NAME = 60;
const MIN_NAME = 2;
const MAX_DESCRIPTION = 160;
const MAX_PROMPT = 2000;
const MAX_EXAMPLES = 3;
const MAX_EXAMPLE_LENGTH = 300;

/**
 * Editor für eigene Gesprächsstile sowie für persönliche Überschreibungen
 * mitgelieferter Stile. Grenzen wie serverseitig: Name 2–60, Kurzbeschreibung
 * 1–160, Stil-Prompt 1–2000, 0–3 Beispiel-Fragen mit je 1–300 Zeichen.
 */
export function ReflectionPresetEditorDialog({
  open,
  title,
  submitLabel,
  notice,
  initial,
  saving,
  error,
  onClose,
  onSubmit,
}: ReflectionPresetEditorDialogProps) {
  const [values, setValues] = useState<ReflectionPresetEditorValues>(() => ({
    ...initial,
    exampleQuestions: [...initial.exampleQuestions],
  }));
  const [attempted, setAttempted] = useState(false);

  useEffect(() => {
    if (!open) return;
    setValues({
      ...initial,
      exampleQuestions: initial.exampleQuestions.slice(0, MAX_EXAMPLES),
    });
    setAttempted(false);
    // `initial` ist ein stabiler Zustand des Aufrufers und wechselt nur beim
    // Öffnen eines anderen Stils; es soll nicht bei jedem Render zurücksetzen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initial]);

  const nameLength = values.name.trim().length;
  const descriptionLength = values.shortDescription.trim().length;
  const promptLength = values.methodPrompt.trim().length;
  const exampleLengths = values.exampleQuestions.map((item) => item.trim().length);
  const filledExamples = values.exampleQuestions
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  const nameError =
    nameLength < MIN_NAME
      ? `Bitte mindestens ${MIN_NAME} Zeichen eingeben.`
      : nameLength > MAX_NAME
        ? `Höchstens ${MAX_NAME} Zeichen.`
        : null;
  const descriptionError =
    descriptionLength < 1
      ? "Bitte eine Kurzbeschreibung eingeben."
      : descriptionLength > MAX_DESCRIPTION
        ? `Höchstens ${MAX_DESCRIPTION} Zeichen.`
        : null;
  const promptError =
    promptLength < 1
      ? "Bitte einen Stil-Prompt eingeben."
      : promptLength > MAX_PROMPT
        ? `Höchstens ${MAX_PROMPT} Zeichen.`
        : null;
  const exampleErrors = exampleLengths.map((length) =>
    length > MAX_EXAMPLE_LENGTH ? `Höchstens ${MAX_EXAMPLE_LENGTH} Zeichen.` : null
  );
  const valid =
    !nameError &&
    !descriptionError &&
    !promptError &&
    exampleErrors.every((entry) => entry === null) &&
    filledExamples.length <= MAX_EXAMPLES;

  const showNameError = Boolean(nameError) && (attempted || nameLength > MAX_NAME);
  const showDescriptionError =
    Boolean(descriptionError) && (attempted || descriptionLength > MAX_DESCRIPTION);
  const showPromptError = Boolean(promptError) && (attempted || promptLength > MAX_PROMPT);

  const handleSubmit = () => {
    setAttempted(true);
    if (saving || !valid) return;
    onSubmit({
      name: values.name.trim(),
      shortDescription: values.shortDescription.trim(),
      methodPrompt: values.methodPrompt.trim(),
      exampleQuestions: filledExamples,
    });
  };

  const addExample = () => {
    if (values.exampleQuestions.length >= MAX_EXAMPLES) return;
    setValues((current) => ({
      ...current,
      exampleQuestions: [...current.exampleQuestions, ""],
    }));
  };

  const removeExample = (index: number) => {
    setValues((current) => ({
      ...current,
      exampleQuestions: current.exampleQuestions.filter((_, position) => position !== index),
    }));
  };

  const updateExample = (index: number, value: string) => {
    setValues((current) => ({
      ...current,
      exampleQuestions: current.exampleQuestions.map((item, position) =>
        position === index ? value : item
      ),
    }));
  };

  return (
    <Dialog
      open={open}
      onClose={saving ? undefined : onClose}
      fullWidth
      maxWidth="sm"
      scroll="paper"
      aria-labelledby="reflection-preset-editor-title"
    >
      <DialogTitle
        id="reflection-preset-editor-title"
        sx={{ fontWeight: 700, pr: 6, overflowWrap: "anywhere" }}
      >
        {title}
      </DialogTitle>
      <DialogContent dividers>
        {notice && (
          <Alert severity="info" sx={{ mb: 2 }}>
            {notice}
          </Alert>
        )}
        {error && (
          <Alert severity="error" sx={{ mb: 2 }}>
            {error}
          </Alert>
        )}
        <Stack spacing={2.25}>
          <TextField
            label="Name"
            required
            fullWidth
            size="small"
            value={values.name}
            onChange={(event) => setValues((current) => ({ ...current, name: event.target.value }))}
            disabled={saving}
            error={showNameError}
            helperText={showNameError ? nameError : `${nameLength} / ${MAX_NAME} Zeichen`}
            autoFocus
          />
          <TextField
            label="Kurzbeschreibung"
            required
            fullWidth
            multiline
            minRows={2}
            maxRows={4}
            size="small"
            value={values.shortDescription}
            onChange={(event) =>
              setValues((current) => ({ ...current, shortDescription: event.target.value }))
            }
            disabled={saving}
            error={showDescriptionError}
            helperText={
              showDescriptionError
                ? descriptionError
                : `${descriptionLength} / ${MAX_DESCRIPTION} Zeichen · erscheint im Gespräch unter dem Stilnamen`
            }
          />
          <TextField
            label="Stil-Prompt"
            required
            fullWidth
            multiline
            minRows={7}
            maxRows={16}
            value={values.methodPrompt}
            onChange={(event) =>
              setValues((current) => ({ ...current, methodPrompt: event.target.value }))
            }
            disabled={saving}
            error={showPromptError}
            helperText={
              showPromptError ? promptError : `${promptLength} / ${MAX_PROMPT} Zeichen`
            }
            slotProps={{ htmlInput: { spellCheck: false } }}
          />
          <Box>
            <Stack direction="row" justifyContent="space-between" alignItems="baseline" spacing={1}>
              <Typography variant="subtitle2">Beispiel-Fragen (0–3)</Typography>
              <Typography variant="caption" color="text.secondary">
                optional · max. {MAX_EXAMPLE_LENGTH} Zeichen je Frage
              </Typography>
            </Stack>
            <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.25 }}>
              Werden im Gespräch als anklickbare Vorschläge angezeigt und nie automatisch gesendet.
            </Typography>
            {values.exampleQuestions.map((example, index) => {
              const length = exampleLengths[index] ?? 0;
              const exampleError = exampleErrors[index];
              return (
                <Stack
                  key={index}
                  direction="row"
                  spacing={1}
                  alignItems="flex-start"
                  sx={{ mt: 1 }}
                >
                  <TextField
                    fullWidth
                    multiline
                    maxRows={3}
                    size="small"
                    label={`Beispiel-Frage ${index + 1}`}
                    value={example}
                    onChange={(event) => updateExample(index, event.target.value)}
                    disabled={saving}
                    error={Boolean(exampleError)}
                    helperText={
                      exampleError ? exampleError : `${length} / ${MAX_EXAMPLE_LENGTH} Zeichen`
                    }
                  />
                  <IconButton
                    size="small"
                    color="error"
                    aria-label={`Beispiel-Frage ${index + 1} entfernen`}
                    onClick={() => removeExample(index)}
                    disabled={saving}
                    sx={{ mt: 0.5 }}
                  >
                    <DeleteOutlineIcon fontSize="small" />
                  </IconButton>
                </Stack>
              );
            })}
            <Button
              size="small"
              variant="outlined"
              startIcon={<AddIcon />}
              onClick={addExample}
              disabled={saving || values.exampleQuestions.length >= MAX_EXAMPLES}
              sx={{ mt: 1 }}
            >
              Beispiel-Frage hinzufügen
            </Button>
          </Box>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>
          Abbrechen
        </Button>
        <Button
          variant="contained"
          onClick={handleSubmit}
          disabled={saving}
          startIcon={saving ? <CircularProgress size={16} color="inherit" /> : undefined}
        >
          {saving ? "Speichern…" : submitLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
