import { useEffect, useState } from "react";
import {
  Alert,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Paper,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { AddTask as AddTaskIcon } from "@mui/icons-material";
import type { DistilledUnit } from "../../api/knowledgeApi";
import { createTask } from "../../api/tasksApi";
import { getApiErrorMessage } from "../../api/apiError";
import { useAuth } from "../../context/AuthContext";
import { useNotify } from "../../context/NotifyContext";
import { formatDay } from "../../utils/format";
import { dateInputToIso, formatAnchorLabel, isValidDateInput } from "./mitschnittUtils";

const TITLE_MAX_LENGTH = 500;
const DESCRIPTION_MAX_LENGTH = 5000;

interface Props {
  open: boolean;
  unit: DistilledUnit | null;
  noteTitle?: string;
  onClose: () => void;
  onCreated: (unitId: string) => void;
}

function buildDescription(unit: DistilledUnit, noteTitle?: string): string {
  const parts: string[] = [];
  const quote = unit.quote?.trim() ?? "";
  if (quote) parts.push(`Beleg: „${quote}“`);
  const sourceLabel = noteTitle?.trim()
    ? `Quelle: Mitschnitt „${noteTitle.trim()}“`
    : "Quelle: Mitschnitt";
  const anchorLabel = formatAnchorLabel(unit.anchor);
  parts.push(anchorLabel ? `${sourceLabel} (${anchorLabel})` : sourceLabel);
  return parts.join("\n\n").slice(0, DESCRIPTION_MAX_LENGTH);
}

/**
 * Bestätigungsdialog für „Als Aufgabe anlegen“: schlägt Titel, Beschreibung
 * (mit Beleg und Quelle) und Frist aus dem To-do-Vorschlag vor. Erst der
 * ausdrückliche Klick auf „Als Aufgabe anlegen“ ruft `createTask` auf – die KI
 * legt nie automatisch Aufgaben an.
 */
export function MitschnittTaskDialog({ open, unit, noteTitle, onClose, onCreated }: Props) {
  const { user } = useAuth();
  const notify = useNotify();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !unit) return;
    setTitle((unit.text ?? "").trim().slice(0, TITLE_MAX_LENGTH));
    setDescription(buildDescription(unit, noteTitle));
    setDueDate(unit.dueDate && isValidDateInput(unit.dueDate) ? unit.dueDate.trim() : "");
    setError(null);
    setSaving(false);
  }, [open, unit, noteTitle]);

  const dueDateInvalid = dueDate.trim().length > 0 && !isValidDateInput(dueDate);
  const titleValid = title.trim().length > 0;

  const close = () => {
    if (saving) return;
    onClose();
  };

  const confirm = async () => {
    if (!unit || saving) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError("Bitte einen Titel für die Aufgabe eingeben.");
      return;
    }
    if (dueDateInvalid) {
      setError("Das Fälligkeitsdatum ist ungültig. Bitte ein gültiges Datum wählen oder das Feld leeren.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const dueAt = dueDate.trim() ? dateInputToIso(dueDate) : undefined;
      const trimmedDescription = description.trim();
      const task = await createTask({
        title: trimmedTitle.slice(0, TITLE_MAX_LENGTH),
        description: trimmedDescription
          ? trimmedDescription.slice(0, DESCRIPTION_MAX_LENGTH)
          : undefined,
        ...(dueAt ? { dueAt } : {}),
        isPrivate: user?.defaultPrivate ?? true,
        ...(user ? { assigneeIds: [user.id] } : {}),
      });
      notify(`Aufgabe „${task.title}“ angelegt`);
      onCreated(unit.id);
      onClose();
    } catch (err) {
      const message = getApiErrorMessage(err, "Aufgabe konnte nicht angelegt werden.");
      setError(message);
      notify(message, "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      fullWidth
      maxWidth="sm"
      aria-labelledby="mitschnitt-task-dialog-title"
    >
      <DialogTitle id="mitschnitt-task-dialog-title">To-do als Aufgabe anlegen?</DialogTitle>
      <DialogContent>
        {unit && (
          <Stack spacing={2} sx={{ mt: 1 }}>
            <Alert severity="info" variant="outlined">
              Die KI legt nie automatisch Aufgaben an. Erst mit „Als Aufgabe anlegen“ wird eine
              Aufgabe in TaskMaster erstellt.
            </Alert>
            <Paper variant="outlined" sx={{ p: 1.5, bgcolor: "action.hover" }}>
              <Typography variant="caption" color="text.secondary" display="block">
                Vorschlag aus dem Destillat
              </Typography>
              <Typography variant="body2" sx={{ mt: 0.5, lineHeight: 1.6 }}>
                {unit.text}
              </Typography>
              {unit.quote?.trim() && (
                <Typography
                  variant="body2"
                  color="text.secondary"
                  sx={{ mt: 1, fontStyle: "italic", lineHeight: 1.6 }}
                >
                  „{unit.quote.trim()}“
                </Typography>
              )}
              <Stack
                direction="row"
                spacing={0.75}
                alignItems="center"
                flexWrap="wrap"
                useFlexGap
                sx={{ mt: 1 }}
              >
                {unit.owner?.trim() && (
                  <Chip
                    size="small"
                    variant="outlined"
                    label={`Vorschlag Verantwortlich: ${unit.owner.trim()}`}
                  />
                )}
                {unit.dueDate?.trim() && (
                  <Chip
                    size="small"
                    variant="outlined"
                    label={`Vorschlag Frist: ${formatDay(unit.dueDate.trim())}`}
                  />
                )}
              </Stack>
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
                Zugewiesen an dich
                {user?.displayName ? ` (${user.displayName})` : ""}
                {user?.defaultPrivate === false ? " · öffentlich" : " · privat"} nach deiner
                Standardeinstellung. Beleg und Quelle sind in der Beschreibung vorbefüllt.
              </Typography>
            </Paper>
            <TextField
              autoFocus
              fullWidth
              required
              label="Titel"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              disabled={saving}
              error={!titleValid}
              helperText={!titleValid ? "Titel darf nicht leer sein." : undefined}
              inputProps={{ maxLength: TITLE_MAX_LENGTH }}
            />
            <TextField
              fullWidth
              multiline
              minRows={4}
              maxRows={8}
              label="Beschreibung (optional)"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              disabled={saving}
              helperText="Beleg, Quelle und Zeit-/Sprecher-Anker sind vorbefüllt und können angepasst werden."
              inputProps={{ maxLength: DESCRIPTION_MAX_LENGTH }}
            />
            <TextField
              fullWidth
              label="Fälligkeit (optional)"
              type="date"
              value={dueDate}
              onChange={(event) => setDueDate(event.target.value)}
              disabled={saving}
              InputLabelProps={{ shrink: true }}
              error={dueDateInvalid}
              helperText={
                dueDateInvalid
                  ? "Ungültiges Datum – bitte leer lassen oder ein gültiges Datum wählen."
                  : "Wird nur übernommen, wenn ein gültiges Datum gesetzt ist."
              }
            />
            {error && <Alert severity="error">{error}</Alert>}
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={saving}>
          Abbrechen
        </Button>
        <Button
          variant="contained"
          startIcon={<AddTaskIcon />}
          onClick={() => void confirm()}
          loading={saving}
          disabled={!unit || saving || !titleValid || dueDateInvalid}
        >
          Als Aufgabe anlegen
        </Button>
      </DialogActions>
    </Dialog>
  );
}
