import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import { Check as CheckIcon, Close as CloseIcon } from "@mui/icons-material";
import {
  confirmAgentProposal,
  getAgentApiErrorMessage,
  rejectAgentProposal,
  type AgentActionType,
  type AgentProposal,
  type AgentProposalAction,
  type AgentProposalChange,
  type AgentProposalResult,
  type AgentProposalStatus,
} from "../../api/agentApi";
import { useNotify } from "../../context/NotifyContext";

export interface ProposalCardProps {
  proposal: AgentProposal;
  /** Wird nach Bestätigen/Ablehnen (auch nach Fehlern) aufgerufen, damit die Seite neu lädt. */
  onChanged: () => void | Promise<void>;
}

type StatusChipColor = "default" | "primary" | "secondary" | "error" | "info" | "success" | "warning";

const STATUS_META: Record<AgentProposalStatus, { label: string; color: StatusChipColor }> = {
  pending: { label: "Offen", color: "warning" },
  confirmed: { label: "Bestätigt", color: "success" },
  rejected: { label: "Abgelehnt", color: "default" },
  expired: { label: "Abgelaufen", color: "default" },
  conflict: { label: "Konflikt", color: "error" },
};

const ACTION_TYPE_LABELS: Record<AgentActionType, string> = {
  create_task: "Neue Aufgabe",
  update_task: "Aufgabe ändern",
  schedule_task: "Planen",
  complete_task: "Abschließen",
};

/** Deutsche Anzeige der GTD-Statuswerte im Vorher/Nachher-Vergleich. */
const TASK_STATUS_LABELS: Record<string, string> = {
  next: "Nächster Schritt",
  waiting: "Warten auf",
  someday: "Irgendwann",
};

const CHANGE_VALUE_SX = {
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  wordBreak: "break-word",
  maxHeight: 220,
  overflowY: "auto",
} as const;

function createIdempotencyKey(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // Ältere Browser/unsichere Kontexte: unten auf Zufallszeichenkette ausweichen.
  }
  const randomPart = Math.random().toString(36).slice(2, 12);
  const secondPart = Math.random().toString(36).slice(2, 12);
  return `agent-${Date.now().toString(36)}-${randomPart}${secondPart}`;
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return "–";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
}

/** Formatiert einen Änderungswert für die Anzeige (Ja/Nein, Status, Datum, null → „–“). */
function formatChangeValue(field: string, value: AgentProposalChange["before"]): string {
  if (value === null || value === undefined) return "–";
  if (typeof value === "boolean") return value ? "Ja" : "Nein";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "–";
  if (field === "status") return TASK_STATUS_LABELS[value] ?? value;
  if (field === "dueAt") {
    if (value.trim() === "") return "–";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
  }
  if (field === "plannedDate") return value.trim() === "" ? "–" : value;
  return value.trim() === "" ? "–" : value;
}

function ChangeList({ changes }: { changes: AgentProposalChange[] }) {
  return (
    <Box sx={{ mt: 1.25 }}>
      {changes.map((change, index) => {
        const before = formatChangeValue(change.field, change.before);
        const after = formatChangeValue(change.field, change.after);
        return (
          <Box key={`${change.field}-${index}`} sx={{ mt: index === 0 ? 0 : 1.5 }}>
            <Typography
              variant="caption"
              color="text.secondary"
              fontWeight={700}
              display="block"
              sx={{ mb: 0.5, overflowWrap: "anywhere" }}
            >
              {change.label || change.field}
            </Typography>
            <Stack direction={{ xs: "column", md: "row" }} spacing={1} alignItems="stretch">
              <Box
                sx={{
                  flex: 1,
                  minWidth: 0,
                  p: 1,
                  borderRadius: 1,
                  border: 1,
                  borderColor: "divider",
                  bgcolor: "background.paper",
                }}
              >
                <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.25 }}>
                  Vorher
                </Typography>
                <Typography variant="body2" component="div" sx={CHANGE_VALUE_SX}>
                  {before}
                </Typography>
              </Box>
              <Box
                sx={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                  color: "text.secondary",
                }}
              >
                <Box
                  component="span"
                  aria-hidden="true"
                  sx={{
                    display: "inline-block",
                    lineHeight: 1,
                    transform: { xs: "rotate(90deg)", md: "none" },
                  }}
                >
                  →
                </Box>
              </Box>
              <Box
                sx={{
                  flex: 1,
                  minWidth: 0,
                  p: 1,
                  borderRadius: 1,
                  border: 1,
                  borderColor: "success.main",
                  bgcolor: "background.paper",
                }}
              >
                <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.25 }}>
                  Nachher
                </Typography>
                <Typography variant="body2" component="div" sx={CHANGE_VALUE_SX}>
                  {after}
                </Typography>
              </Box>
            </Stack>
          </Box>
        );
      })}
    </Box>
  );
}

function ActionBlock({
  action,
  selectable,
  selected,
  disabled,
  onToggle,
}: {
  action: AgentProposalAction;
  selectable: boolean;
  selected: boolean;
  disabled: boolean;
  onToggle: (index: number) => void;
}) {
  const taskTitle = action.taskTitle?.trim() ?? "";
  const showTaskTitle = taskTitle.length > 0 && !action.summary.includes(taskTitle);

  return (
    <Box
      sx={{
        p: { xs: 1.25, sm: 1.5 },
        border: 1,
        borderColor: "divider",
        borderRadius: 2,
        bgcolor: "action.hover",
      }}
    >
      <Stack direction="row" spacing={1} alignItems="flex-start">
        {selectable && (
          <Checkbox
            size="small"
            checked={selected}
            disabled={disabled}
            onChange={() => onToggle(action.index)}
            inputProps={{ "aria-label": `Aktion auswählen: ${action.summary}` }}
            sx={{ p: 0.5, mt: -0.5, flexShrink: 0 }}
          />
        )}
        <Box sx={{ flexGrow: 1, minWidth: 0 }}>
          <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mb: 0.75 }}>
            <Chip
              size="small"
              variant="outlined"
              label={ACTION_TYPE_LABELS[action.type] ?? action.type}
              sx={{ height: 22 }}
            />
            {showTaskTitle && (
              <Typography variant="body2" fontWeight={600} sx={{ overflowWrap: "anywhere" }}>
                {taskTitle}
              </Typography>
            )}
          </Stack>
          <Typography
            variant="body2"
            sx={{ fontWeight: 500, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
          >
            {action.summary}
          </Typography>
          {action.effects.length > 0 && (
            <Box component="ul" sx={{ m: 0, mt: 0.75, pl: 2, listStyle: "disc" }}>
              {action.effects.map((effect, index) => (
                <Typography
                  key={index}
                  component="li"
                  variant="caption"
                  color="text.secondary"
                  sx={{ display: "list-item", overflowWrap: "anywhere" }}
                >
                  {effect}
                </Typography>
              ))}
            </Box>
          )}
          {action.changes.length > 0 && <ChangeList changes={action.changes} />}
        </Box>
      </Stack>
    </Box>
  );
}

function ProposalResultSummary({ result }: { result: AgentProposalResult | null }) {
  if (!result) {
    return (
      <>
        <Typography variant="body2" fontWeight={600}>
          Übernommen.
        </Typography>
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
          Aufgabenliste und Planung aktualisieren sich beim nächsten Öffnen.
        </Typography>
      </>
    );
  }

  const appliedCount = result.appliedActionIndexes.length;
  return (
    <>
      <Typography variant="body2" fontWeight={600}>
        {appliedCount === 0
          ? "Keine Aktionen übernommen"
          : `${appliedCount} Aktion${appliedCount === 1 ? "" : "en"} übernommen`}
      </Typography>
      {result.createdTasks.length > 0 && (
        <Box sx={{ mt: 1 }}>
          <Typography variant="caption" color="text.secondary" fontWeight={600} display="block">
            Neue Aufgaben
          </Typography>
          <Box component="ul" sx={{ m: 0, pl: 2.25, listStyle: "disc" }}>
            {result.createdTasks.map((task) => (
              <Typography
                key={`created-${task.actionIndex}-${task.id}`}
                component="li"
                variant="body2"
                sx={{ display: "list-item", overflowWrap: "anywhere" }}
              >
                {task.title}
              </Typography>
            ))}
          </Box>
        </Box>
      )}
      {result.updatedTasks.length > 0 && (
        <Box sx={{ mt: 1 }}>
          <Typography variant="caption" color="text.secondary" fontWeight={600} display="block">
            Aktualisierte Aufgaben
          </Typography>
          <Box component="ul" sx={{ m: 0, pl: 2.25, listStyle: "disc" }}>
            {result.updatedTasks.map((task) => (
              <Typography
                key={`updated-${task.actionIndex}-${task.id}`}
                component="li"
                variant="body2"
                sx={{ display: "list-item", overflowWrap: "anywhere" }}
              >
                {task.title}
                {task.nextDueAt ? ` – nächste Fälligkeit: ${formatDateTime(task.nextDueAt)}` : ""}
              </Typography>
            ))}
          </Box>
        </Box>
      )}
      <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
        Aufgabenliste und Planung aktualisieren sich beim nächsten Öffnen.
      </Typography>
    </>
  );
}

/**
 * Karte eines Agent-Vorschlags. Der Agent schreibt nie direkt: Erst „Bestätigen“
 * ruft den Confirm-Endpunkt auf; „Ablehnen“ verwirft den Vorschlag.
 */
export function ProposalCard({ proposal, onChanged }: ProposalCardProps) {
  const notify = useNotify();
  const [current, setCurrent] = useState<AgentProposal>(proposal);
  const [selected, setSelected] = useState<Set<number>>(
    () => new Set(proposal.actions.map((action) => action.index))
  );
  const [busyAction, setBusyAction] = useState<"confirm" | "reject" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const idempotencyKeyRef = useRef<string | null>(null);
  const busyRef = useRef(false);

  // Der Parent lädt nach Aktionen neu; die Serverantwort bleibt bis dahin sichtbar.
  useEffect(() => {
    setCurrent(proposal);
  }, [proposal]);

  // Auswahl nur beim Wechsel des Vorschlags zurücksetzen (nicht bei jedem Refetch),
  // damit eine Teilauswahl bei einem erneuten Klick erhalten bleibt.
  useEffect(() => {
    setSelected(new Set(proposal.actions.map((action) => action.index)));
    idempotencyKeyRef.current = null;
  }, [proposal.id]);

  useEffect(() => {
    if (current.status !== "pending") setActionError(null);
  }, [current.status]);

  const isPending = current.status === "pending";
  const busy = busyAction !== null;
  const confirming = busyAction === "confirm";
  const rejecting = busyAction === "reject";
  const selectedIndexes = current.actions
    .map((action) => action.index)
    .filter((index) => selected.has(index))
    .sort((a, b) => a - b);
  const selectedCount = selectedIndexes.length;
  const statusMeta = STATUS_META[current.status] ?? {
    label: String(current.status || "Unbekannt"),
    color: "default" as StatusChipColor,
  };

  const toggleAction = (index: number) => {
    if (busyRef.current) return;
    // Neue Auswahl = neuer Bestätigungsversuch mit neuem Idempotency-Key.
    idempotencyKeyRef.current = null;
    setActionError(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const handleConfirm = async () => {
    if (!isPending || busyRef.current) return;
    const actionIndexes = current.actions
      .map((action) => action.index)
      .filter((index) => selected.has(index))
      .sort((a, b) => a - b);
    if (actionIndexes.length === 0) return;

    busyRef.current = true;
    setBusyAction("confirm");
    setActionError(null);
    // Pro Bestätigungsversuch ein Schlüssel; ein Retry desselben Klicks nutzt ihn weiter.
    if (!idempotencyKeyRef.current) idempotencyKeyRef.current = createIdempotencyKey();
    const idempotencyKey = idempotencyKeyRef.current;

    try {
      const { proposal: updated, idempotent } = await confirmAgentProposal(current.id, {
        digest: current.digest,
        actionIndexes,
        idempotencyKey,
      });
      idempotencyKeyRef.current = null;
      setCurrent(updated);
      notify(
        idempotent
          ? "Dieser Vorschlag war bereits bestätigt."
          : "Vorschlag bestätigt – Aufgabenliste und Planung aktualisieren sich beim nächsten Öffnen.",
        idempotent ? "info" : "success"
      );
      void onChanged();
    } catch (err) {
      const message = getAgentApiErrorMessage(err, "Der Vorschlag konnte nicht bestätigt werden.");
      setActionError(message);
      notify(message, "error");
      // Der Server kann den Vorschlag bei einem Konflikt als veraltet/abgelaufen markiert haben.
      void onChanged();
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  };

  const handleReject = async () => {
    if (!isPending || busyRef.current) return;
    busyRef.current = true;
    setBusyAction("reject");
    setActionError(null);
    try {
      const { proposal: updated } = await rejectAgentProposal(current.id);
      setCurrent(updated);
      notify("Vorschlag abgelehnt – es wurden keine Änderungen übernommen.");
      void onChanged();
    } catch (err) {
      const message = getAgentApiErrorMessage(err, "Der Vorschlag konnte nicht abgelehnt werden.");
      setActionError(message);
      notify(message, "error");
      void onChanged();
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  };

  return (
    <Paper variant="outlined" sx={{ p: { xs: 1.5, sm: 2 }, borderRadius: 2 }}>
      <Stack
        direction="row"
        spacing={1}
        alignItems="flex-start"
        justifyContent="space-between"
        flexWrap="wrap"
        useFlexGap
      >
        <Typography
          variant="subtitle1"
          component="h3"
          sx={{ fontWeight: 700, flex: "1 1 220px", minWidth: 0, overflowWrap: "anywhere" }}
        >
          {current.title}
        </Typography>
        <Chip
          size="small"
          color={statusMeta.color}
          label={statusMeta.label}
          sx={{ fontWeight: 600, flexShrink: 0 }}
        />
      </Stack>
      <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.5, overflowWrap: "anywhere" }}>
        Gültig bis {formatDateTime(current.expiresAt)}
        {current.resolvedAt ? ` · Aufgelöst am ${formatDateTime(current.resolvedAt)}` : ""}
      </Typography>

      {isPending && (
        <Alert severity="info" variant="outlined" sx={{ mt: 1.5, py: 0.5 }}>
          Noch nicht übernommen – Aufgaben und Planung werden erst nach deiner Bestätigung geändert.
        </Alert>
      )}

      <Stack spacing={1.25} sx={{ mt: 1.5 }}>
        {current.actions.length === 0 ? (
          <Typography variant="body2" color="text.secondary">
            Dieser Vorschlag enthält keine Aktionen.
          </Typography>
        ) : (
          current.actions.map((action) => (
            <ActionBlock
              key={action.index}
              action={action}
              selectable={isPending}
              selected={selected.has(action.index)}
              disabled={busy}
              onToggle={toggleAction}
            />
          ))
        )}
      </Stack>

      {actionError && (
        <Alert severity="error" sx={{ mt: 1.5 }} onClose={() => setActionError(null)}>
          {actionError}
        </Alert>
      )}

      {current.status === "confirmed" && (
        <Alert severity="success" variant="outlined" sx={{ mt: 1.5 }}>
          <ProposalResultSummary result={current.result} />
        </Alert>
      )}
      {current.status === "rejected" && (
        <Alert severity="info" variant="outlined" sx={{ mt: 1.5 }}>
          {current.error?.trim() || "Der Vorschlag wurde abgelehnt – es wurden keine Änderungen übernommen."}
        </Alert>
      )}
      {current.status === "expired" && (
        <Alert severity="warning" variant="outlined" sx={{ mt: 1.5 }}>
          {current.error?.trim() ||
            "Der Vorschlag ist abgelaufen und kann nicht mehr bestätigt werden. Bitte erstelle im Chat einen neuen Vorschlag."}
        </Alert>
      )}
      {current.status === "conflict" && (
        <Alert severity="error" variant="outlined" sx={{ mt: 1.5 }}>
          {current.error?.trim() ||
            "Der Vorschlag kann nicht mehr angewendet werden, weil sich die Aufgaben inzwischen geändert haben. Bitte erstelle im Chat einen neuen Vorschlag."}
        </Alert>
      )}

      {isPending && (
        <>
          <Stack
            direction={{ xs: "column", sm: "row" }}
            spacing={1}
            justifyContent="flex-end"
            sx={{ mt: 2 }}
          >
            <Button
              variant="outlined"
              color="error"
              onClick={() => void handleReject()}
              disabled={busy}
              startIcon={rejecting ? <CircularProgress size={16} color="inherit" /> : <CloseIcon />}
            >
              Ablehnen
            </Button>
            <Button
              variant="contained"
              onClick={() => void handleConfirm()}
              disabled={busy || selectedCount === 0}
              startIcon={confirming ? <CircularProgress size={16} color="inherit" /> : <CheckIcon />}
            >
              Bestätigen ({selectedCount})
            </Button>
          </Stack>
          {selectedCount === 0 && current.actions.length > 0 && (
            <Typography
              variant="caption"
              color="text.secondary"
              display="block"
              sx={{ mt: 0.75, textAlign: { xs: "left", sm: "right" } }}
            >
              Wähle mindestens eine Aktion aus, um zu bestätigen.
            </Typography>
          )}
        </>
      )}
    </Paper>
  );
}
