import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import { Refresh as RefreshIcon } from "@mui/icons-material";
import {
  acceptCorrection,
  listCorrections,
  rejectCorrection,
  type AiWikiPageView,
  type CorrectionAudit,
} from "../../api/knowledgeApi";
import { useNotify } from "../../context/NotifyContext";
import { formatDateTime } from "../../utils/format";
import {
  CORRECTION_MODE_LABELS,
  CORRECTION_STATUS_LABELS,
  getKnowledgeApiErrorMessage,
  sortCorrectionsByNewest,
  upsertCorrection,
} from "./knowledgeShared";

interface CorrectionHistoryDialogProps {
  pagePath: string;
  onClose: () => void;
  onAccepted: (correction: CorrectionAudit, page: AiWikiPageView) => void;
  onRejected: (correction: CorrectionAudit) => void;
}

function statusColor(status: CorrectionAudit["status"]): "warning" | "success" | "default" {
  switch (status) {
    case "accepted":
      return "success";
    case "proposed":
      return "warning";
    default:
      return "default";
  }
}

/**
 * Korrekturhistorie einer KI-Wissensseite mit Status, Feedback, altem/neuem
 * Text und Zeitstempeln. Noch offene Vorschläge lassen sich hier ebenfalls
 * übernehmen oder ablehnen.
 */
export function CorrectionHistoryDialog({
  pagePath,
  onClose,
  onAccepted,
  onRejected,
}: CorrectionHistoryDialogProps) {
  const notify = useNotify();
  const [items, setItems] = useState<CorrectionAudit[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ id: string; action: "accept" | "reject" } | null>(null);

  const mountedRef = useRef(true);
  const requestRef = useRef(0);
  const busyRef = useRef(false);

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const list = await listCorrections(pagePath);
      if (!mountedRef.current || requestId !== requestRef.current) return;
      setItems(sortCorrectionsByNewest(list));
    } catch (err) {
      if (!mountedRef.current || requestId !== requestRef.current) return;
      setError(
        getKnowledgeApiErrorMessage(err, "Die Korrekturhistorie konnte nicht geladen werden.")
      );
    } finally {
      if (mountedRef.current && requestId === requestRef.current) setLoading(false);
    }
  }, [pagePath]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
    };
  }, [load]);

  const handleAccept = async (item: CorrectionAudit) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy({ id: item.id, action: "accept" });
    setActionError(null);
    try {
      const result = await acceptCorrection(item.id);
      if (!mountedRef.current) return;
      setItems((prev) => sortCorrectionsByNewest(upsertCorrection(prev, result.correction)));
      onAccepted(result.correction, result.page);
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getKnowledgeApiErrorMessage(
        err,
        "Die Korrektur konnte nicht übernommen werden."
      );
      setActionError(message);
      notify(message, "error");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleReject = async (item: CorrectionAudit) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy({ id: item.id, action: "reject" });
    setActionError(null);
    try {
      const result = await rejectCorrection(item.id);
      if (!mountedRef.current) return;
      setItems((prev) => sortCorrectionsByNewest(upsertCorrection(prev, result.correction)));
      onRejected(result.correction);
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getKnowledgeApiErrorMessage(
        err,
        "Der Korrekturvorschlag konnte nicht abgelehnt werden."
      );
      setActionError(message);
      notify(message, "error");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  };

  const closeDialog = () => {
    if (busyRef.current) return;
    onClose();
  };

  return (
    <Dialog
      open
      fullWidth
      maxWidth="md"
      onClose={closeDialog}
      scroll="paper"
      aria-labelledby="correction-history-title"
    >
      <DialogTitle id="correction-history-title">Korrekturhistorie</DialogTitle>
      <DialogContent dividers>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1.75, lineHeight: 1.65 }}>
          Alle Korrekturvorschläge zu dieser KI-Wissensseite mit Status, Feedback sowie altem und
          neuem Text. Übernommene Nutzerkorrekturen bleiben bei künftigen Neugenerierungen
          berücksichtigt; deine Rohquellen werden nie verändert.
        </Typography>

        {loading ? (
          <Box
            role="status"
            aria-live="polite"
            sx={{ display: "flex", alignItems: "center", gap: 1.25, py: 2, color: "text.secondary" }}
          >
            <CircularProgress size={20} />
            <Typography variant="body2">Korrekturhistorie wird geladen…</Typography>
          </Box>
        ) : error ? (
          <Alert
            severity="error"
            action={
              <Button
                color="inherit"
                size="small"
                startIcon={<RefreshIcon />}
                onClick={() => void load()}
              >
                Erneut versuchen
              </Button>
            }
          >
            {error}
          </Alert>
        ) : items.length === 0 ? (
          <Paper
            variant="outlined"
            sx={{
              p: 2.5,
              textAlign: "center",
              borderRadius: 2,
              borderStyle: "dashed",
            }}
          >
            <Typography variant="subtitle2" fontWeight={700}>
              Noch keine Korrekturen
            </Typography>
            <Typography
              variant="body2"
              color="text.secondary"
              sx={{ mt: 0.75, maxWidth: 520, mx: "auto", lineHeight: 1.65 }}
            >
              Markiere Text auf der KI-Wissensseite und wähle „Als falsch melden“ oder ergänze
              über „Fakt ergänzen“ einen neuen Fakt. Vorschläge erscheinen hier mit Status und
              Verlauf.
            </Typography>
          </Paper>
        ) : (
          <>
            {actionError && (
              <Alert severity="error" sx={{ mb: 1.5 }} onClose={() => setActionError(null)}>
                {actionError}
              </Alert>
            )}
            <Stack spacing={1.5}>
              {items.map((item) => {
                const itemBusy = busy?.id === item.id ? busy.action : null;
                const anyBusy = busy !== null;
                return (
                  <Paper
                    key={item.id}
                    variant="outlined"
                    component="article"
                    aria-label={`Korrektur ${CORRECTION_STATUS_LABELS[item.status]} vom ${formatDateTime(item.createdAt)}`}
                    sx={{ p: { xs: 1.5, sm: 1.75 }, borderRadius: 2, minWidth: 0 }}
                  >
                    <Stack
                      direction="row"
                      spacing={0.75}
                      alignItems="center"
                      flexWrap="wrap"
                      useFlexGap
                    >
                      <Chip
                        size="small"
                        color={statusColor(item.status)}
                        variant={item.status === "proposed" ? "filled" : "outlined"}
                        label={CORRECTION_STATUS_LABELS[item.status]}
                      />
                      <Chip size="small" variant="outlined" label={CORRECTION_MODE_LABELS[item.mode]} />
                      <Typography variant="caption" color="text.secondary" component="span">
                        Vorgeschlagen am {formatDateTime(item.createdAt)}
                      </Typography>
                      {item.resolvedAt && (
                        <Typography variant="caption" color="text.secondary" component="span">
                          · Entschieden am {formatDateTime(item.resolvedAt)}
                        </Typography>
                      )}
                    </Stack>

                    {item.mode === "replace" && item.selectedText && (
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        component="div"
                        sx={{ mt: 1, overflowWrap: "anywhere", lineHeight: 1.55 }}
                      >
                        Markiert war: „{item.selectedText}“
                      </Typography>
                    )}

                    <Box sx={{ mt: 1 }}>
                      <Typography variant="caption" color="text.secondary" component="div" fontWeight={700}>
                        Feedback
                      </Typography>
                      <Typography
                        variant="body2"
                        component="div"
                        sx={{ mt: 0.25, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.6 }}
                      >
                        {item.feedback}
                      </Typography>
                    </Box>

                    <Box
                      sx={{
                        display: "grid",
                        gridTemplateColumns: {
                          xs: "1fr",
                          sm: item.mode === "replace" ? "1fr 1fr" : "1fr",
                        },
                        gap: 1.25,
                        mt: 1.25,
                      }}
                    >
                      {item.mode === "replace" && (
                        <Box
                          sx={{
                            p: 1.25,
                            borderRadius: 1.5,
                            border: 1,
                            borderColor: "divider",
                            bgcolor: "action.hover",
                            minWidth: 0,
                          }}
                        >
                          <Typography variant="caption" color="text.secondary" component="div" fontWeight={700}>
                            Bisher
                          </Typography>
                          <Typography
                            variant="body2"
                            component="div"
                            sx={{
                              mt: 0.5,
                              whiteSpace: "pre-wrap",
                              overflowWrap: "anywhere",
                              lineHeight: 1.6,
                              color: "text.secondary",
                            }}
                          >
                            {item.originalText || "–"}
                          </Typography>
                        </Box>
                      )}
                      <Box
                        sx={{
                          p: 1.25,
                          borderRadius: 1.5,
                          border: 1,
                          borderColor: item.status === "accepted" ? "success.main" : "divider",
                          minWidth: 0,
                        }}
                      >
                        <Typography
                          variant="caption"
                          component="div"
                          fontWeight={700}
                          color={item.status === "accepted" ? "success.main" : "text.secondary"}
                        >
                          {item.mode === "add"
                            ? "Neuer Fakt (Vorschlag)"
                            : item.status === "accepted"
                              ? "Übernommen"
                              : "Vorschlag"}
                        </Typography>
                        <Typography
                          variant="body2"
                          component="div"
                          sx={{
                            mt: 0.5,
                            whiteSpace: "pre-wrap",
                            overflowWrap: "anywhere",
                            lineHeight: 1.6,
                            fontWeight: item.status === "accepted" ? 500 : 400,
                          }}
                        >
                          {item.proposedText || "–"}
                        </Typography>
                      </Box>
                    </Box>

                    {item.explanation?.trim() && (
                      <Box sx={{ mt: 1.25 }}>
                        <Typography variant="caption" color="text.secondary" component="div" fontWeight={700}>
                          Erklärung der KI
                        </Typography>
                        <Typography
                          variant="body2"
                          color="text.secondary"
                          component="div"
                          sx={{ mt: 0.25, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.6 }}
                        >
                          {item.explanation.trim()}
                        </Typography>
                      </Box>
                    )}

                    {item.userEvidence?.trim() && (
                      <Box sx={{ mt: 1.25 }}>
                        <Typography variant="caption" color="text.secondary" component="div" fontWeight={700}>
                          Nutzerbeleg
                        </Typography>
                        <Typography
                          variant="body2"
                          color="text.secondary"
                          component="div"
                          sx={{ mt: 0.25, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.6 }}
                        >
                          {item.userEvidence.trim()}
                        </Typography>
                      </Box>
                    )}

                    {item.sourceGeneratedAt && (
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        component="div"
                        sx={{ mt: 1 }}
                      >
                        Bezogen auf die KI-Seite vom {formatDateTime(item.sourceGeneratedAt)}
                      </Typography>
                    )}

                    {item.status === "proposed" && (
                      <>
                        <Divider sx={{ my: 1.25 }} />
                        <Stack direction="row" spacing={1} justifyContent="flex-end" flexWrap="wrap" useFlexGap>
                          <Button
                            size="small"
                            variant="outlined"
                            color="error"
                            onClick={() => void handleReject(item)}
                            loading={itemBusy === "reject"}
                            disabled={anyBusy}
                          >
                            Ablehnen
                          </Button>
                          <Button
                            size="small"
                            variant="contained"
                            color="success"
                            onClick={() => void handleAccept(item)}
                            loading={itemBusy === "accept"}
                            disabled={anyBusy}
                          >
                            Übernehmen
                          </Button>
                        </Stack>
                      </>
                    )}
                  </Paper>
                );
              })}
            </Stack>
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={closeDialog} disabled={busy !== null}>
          Schließen
        </Button>
      </DialogActions>
    </Dialog>
  );
}
