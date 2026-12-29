import { useEffect, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  Paper,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { Edit as EditIcon, Event as EventIcon } from "@mui/icons-material";
import {
  updateDistillateUnit,
  type DistilledUnit,
  type MitschnittView,
} from "../../api/knowledgeApi";
import { getApiErrorMessage } from "../../api/apiError";
import { useNotify } from "../../context/NotifyContext";
import { formatDay } from "../../utils/format";
import {
  UNIT_TYPE_COLORS,
  UNIT_TYPE_LABELS,
  formatAnchorLabel,
  isValidDateInput,
} from "./mitschnittUtils";

interface Props {
  noteId: string;
  unit: DistilledUnit;
  onUpdated: (view: MitschnittView) => void;
  onOpenSource: (quote: string | null) => void;
}

/**
 * Eine Destillat-Einheit in der Mitschnitt-Ansicht: zeigt Typ, Aussage, Beleg
 * und Anker und erlaubt das direkte Korrigieren von Text sowie bei To-dos von
 * Verantwortlichkeit und Frist über `updateDistillateUnit`.
 */
export function MitschnittUnitEditor({ noteId, unit, onUpdated, onOpenSource }: Props) {
  const notify = useNotify();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(unit.text);
  const [owner, setOwner] = useState(unit.owner ?? "");
  const [dueDate, setDueDate] = useState(unit.dueDate ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Außerhalb des Editiermodus folgen die Entwürfe dem Serverstand; während des
  // Editierens bleiben Eingaben unangetastet (z. B. bei einem Poll-Refresh).
  useEffect(() => {
    if (editing) return;
    setText(unit.text);
    setOwner(unit.owner ?? "");
    setDueDate(unit.dueDate ?? "");
  }, [unit, editing]);

  const isActionItem = unit.type === "action_item";
  const quote = unit.quote?.trim() ?? "";
  const anchorLabel = formatAnchorLabel(unit.anchor);
  const dueDateInvalid =
    isActionItem && dueDate.trim().length > 0 && !isValidDateInput(dueDate);

  const startEdit = () => {
    setText(unit.text);
    setOwner(unit.owner ?? "");
    setDueDate(unit.dueDate ?? "");
    setError(null);
    setEditing(true);
  };

  const cancelEdit = () => {
    if (saving) return;
    setError(null);
    setEditing(false);
  };

  const save = async () => {
    if (saving) return;
    const trimmedText = text.trim();
    if (!trimmedText) {
      setError("Die Aussage darf nicht leer sein.");
      return;
    }
    if (dueDateInvalid) {
      setError("Die Frist ist kein gültiges Datum (TT.MM.JJJJ).");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const patch: {
        text: string;
        owner?: string | null;
        dueDate?: string | null;
      } = { text: trimmedText };
      if (isActionItem) {
        patch.owner = owner.trim() || null;
        patch.dueDate = dueDate.trim() || null;
      }
      const next = await updateDistillateUnit(noteId, unit.id, patch);
      onUpdated(next);
      setEditing(false);
      notify("Destillat-Einheit gespeichert");
    } catch (err) {
      const message = getApiErrorMessage(err, "Änderung konnte nicht gespeichert werden.");
      setError(message);
      notify(message, "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Paper variant="outlined" sx={{ p: 1.5 }}>
      {editing ? (
        <Stack spacing={1}>
          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
            <Chip
              size="small"
              color={UNIT_TYPE_COLORS[unit.type]}
              label={UNIT_TYPE_LABELS[unit.type]}
            />
            {unit.userEdited && <Chip size="small" variant="outlined" label="bearbeitet" />}
            <Typography variant="caption" color="text.secondary">
              Korrektur wird direkt im Destillat gespeichert
            </Typography>
          </Stack>
          <TextField
            autoFocus
            fullWidth
            multiline
            minRows={2}
            size="small"
            label="Aussage"
            value={text}
            onChange={(event) => setText(event.target.value)}
            disabled={saving}
            error={!text.trim()}
            helperText={!text.trim() ? "Die Aussage darf nicht leer sein." : undefined}
            inputProps={{ maxLength: 4000 }}
          />
          {isActionItem && (
            <Box
              sx={{ display: "grid", gap: 1, gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" } }}
            >
              <TextField
                size="small"
                label="Verantwortlich (optional)"
                value={owner}
                onChange={(event) => setOwner(event.target.value)}
                disabled={saving}
                inputProps={{ maxLength: 120 }}
              />
              <TextField
                size="small"
                label="Frist (optional)"
                type="date"
                value={dueDate}
                onChange={(event) => setDueDate(event.target.value)}
                disabled={saving}
                InputLabelProps={{ shrink: true }}
                error={dueDateInvalid}
                helperText={dueDateInvalid ? "Ungültiges Datum." : undefined}
              />
            </Box>
          )}
          {error && <Alert severity="error">{error}</Alert>}
          <Stack direction="row" spacing={1} justifyContent="flex-end">
            <Button size="small" onClick={cancelEdit} disabled={saving}>
              Abbrechen
            </Button>
            <Button
              size="small"
              variant="contained"
              onClick={() => void save()}
              loading={saving}
              disabled={saving || !text.trim() || dueDateInvalid}
            >
              Speichern
            </Button>
          </Stack>
        </Stack>
      ) : (
        <Stack spacing={0.75}>
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            flexWrap="wrap"
            useFlexGap
            rowGap={0.5}
          >
            <Chip
              size="small"
              color={UNIT_TYPE_COLORS[unit.type]}
              label={UNIT_TYPE_LABELS[unit.type]}
            />
            {anchorLabel && (
              <Typography variant="caption" color="text.secondary">
                {anchorLabel}
              </Typography>
            )}
            {unit.userEdited && <Chip size="small" variant="outlined" label="bearbeitet" />}
            <Box sx={{ flex: 1 }} />
            <Button
              size="small"
              startIcon={<EditIcon />}
              onClick={startEdit}
              aria-label={`${UNIT_TYPE_LABELS[unit.type]} bearbeiten`}
            >
              Bearbeiten
            </Button>
          </Stack>
          <Typography variant="body2" sx={{ lineHeight: 1.65, whiteSpace: "pre-wrap" }}>
            {unit.text}
          </Typography>
          {isActionItem && (unit.owner?.trim() || unit.dueDate?.trim()) && (
            <Stack direction="row" spacing={0.75} flexWrap="wrap" useFlexGap>
              {unit.owner?.trim() && (
                <Chip
                  size="small"
                  variant="outlined"
                  label={`Verantwortlich: ${unit.owner.trim()}`}
                />
              )}
              {unit.dueDate?.trim() && (
                <Chip
                  size="small"
                  variant="outlined"
                  icon={<EventIcon />}
                  label={`Fällig: ${formatDay(unit.dueDate.trim())}`}
                />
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
                onClick={() => onOpenSource(quote)}
                sx={{ mt: 0.25, minWidth: 0 }}
              >
                Quelle anzeigen
              </Button>
            </Box>
          )}
        </Stack>
      )}
    </Paper>
  );
}
