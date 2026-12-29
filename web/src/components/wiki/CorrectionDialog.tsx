import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Paper,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import {
  acceptCorrection,
  proposeCorrection,
  rejectCorrection,
  type AiBlock,
  type AiWikiPageView,
  type CorrectionAudit,
} from "../../api/knowledgeApi";
import { useNotify } from "../../context/NotifyContext";
import { getKnowledgeApiErrorMessage, truncateText } from "./knowledgeShared";

interface CorrectionDialogProps {
  pagePath: string;
  mode: "replace" | "add";
  block: AiBlock | null;
  selectedText: string | null;
  onClose: () => void;
  onAccepted: (correction: CorrectionAudit, page: AiWikiPageView) => void;
  onRejected: (correction: CorrectionAudit) => void;
}

/**
 * Korrektur-Workflow in zwei Schritten:
 * 1. Feedback bzw. neuer Fakt eingeben → `proposeCorrection` (die KI formuliert
 *    einen Vorschlag, übernimmt aber nichts automatisch).
 * 2. Vorschlag mit altem/neuem Text und Erklärung prüfen → „Übernehmen“ oder
 *    „Ablehnen“. Schließen im Vorschlagszustand verwirft den Vorschlag.
 */
export function CorrectionDialog({
  pagePath,
  mode,
  block,
  selectedText,
  onClose,
  onAccepted,
  onRejected,
}: CorrectionDialogProps) {
  const notify = useNotify();
  const [feedback, setFeedback] = useState("");
  const [userEvidence, setUserEvidence] = useState("");
  const [phase, setPhase] = useState<"edit" | "proposed">("edit");
  const [correction, setCorrection] = useState<CorrectionAudit | null>(null);
  const [busy, setBusy] = useState<"propose" | "accept" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const trimmedFeedback = feedback.trim();
  const trimmedEvidence = userEvidence.trim();
  const trimmedSelection = selectedText?.trim() ?? "";
  const replaceReady = mode !== "replace" || (Boolean(block) && trimmedSelection.length > 0);
  const canSubmit = !busy && trimmedFeedback.length > 0 && replaceReady;

  const handlePropose = async () => {
    if (busyRef.current || !canSubmit) return;
    busyRef.current = true;
    setBusy("propose");
    setError(null);
    try {
      const result =
        mode === "replace"
          ? await proposeCorrection({
              pagePath,
              mode: "replace",
              blockId: block?.id,
              selectedText: trimmedSelection,
              feedback: trimmedFeedback,
            })
          : await proposeCorrection({
              pagePath,
              mode: "add",
              feedback: trimmedFeedback,
              ...(trimmedEvidence ? { userEvidence: trimmedEvidence } : {}),
            });
      if (!mountedRef.current) return;
      setCorrection(result.correction);
      setPhase("proposed");
      notify("Korrekturvorschlag erstellt – bitte prüfen und übernehmen oder ablehnen.", "info");
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getKnowledgeApiErrorMessage(
        err,
        mode === "replace"
          ? "Der Korrekturvorschlag konnte nicht erstellt werden."
          : "Der neue Fakt konnte nicht vorgeschlagen werden."
      );
      setError(message);
      notify(message, "error");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleAccept = async () => {
    if (!correction || busyRef.current) return;
    busyRef.current = true;
    setBusy("accept");
    setError(null);
    try {
      const result = await acceptCorrection(correction.id);
      if (!mountedRef.current) return;
      onAccepted(result.correction, result.page);
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getKnowledgeApiErrorMessage(err, "Die Korrektur konnte nicht übernommen werden.");
      setError(message);
      notify(message, "error");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleReject = async () => {
    if (!correction || busyRef.current) return;
    busyRef.current = true;
    setBusy("reject");
    setError(null);
    try {
      const result = await rejectCorrection(correction.id);
      if (!mountedRef.current) return;
      onRejected(result.correction);
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getKnowledgeApiErrorMessage(err, "Der Korrekturvorschlag konnte nicht abgelehnt werden.");
      setError(message);
      notify(message, "error");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleClose = () => {
    if (busyRef.current) return;
    if (phase === "proposed" && correction) {
      void handleReject();
      return;
    }
    onClose();
  };

  return (
    <Dialog
      open
      fullWidth
      maxWidth="md"
      onClose={handleClose}
      aria-labelledby="correction-dialog-title"
    >
      <DialogTitle id="correction-dialog-title">
        {mode === "replace" ? "Aussage korrigieren" : "Fakt ergänzen"}
      </DialogTitle>
      <DialogContent dividers>
        {phase === "edit" ? (
          <>
            <DialogContentText variant="body2" sx={{ lineHeight: 1.65 }}>
              {mode === "replace"
                ? "Beschreibe, was an der markierten Aussage falsch ist und was stattdessen gelten soll. Die KI formuliert daraus einen Korrekturvorschlag – übernommen wird erst nach deiner Bestätigung."
                : "Beschreibe den Fakt, der auf der KI-Wissensseite ergänzt werden soll. Optional kannst du einen Belegtext angeben. Die KI formuliert daraus einen Vorschlag – übernommen wird erst nach deiner Bestätigung."}
            </DialogContentText>

            {mode === "replace" && (
              <Box sx={{ mt: 1.5 }}>
                <Typography
                  variant="caption"
                  color="text.secondary"
                  component="div"
                  sx={{ mb: 0.5 }}
                >
                  Markierter Text
                </Typography>
                <Paper
                  variant="outlined"
                  sx={{
                    p: 1.25,
                    borderRadius: 1.5,
                    borderLeft: "3px solid",
                    borderLeftColor: "warning.main",
                    bgcolor: "action.hover",
                  }}
                >
                  <Typography
                    variant="body2"
                    component="div"
                    sx={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.6 }}
                  >
                    „{trimmedSelection || "–"}“
                  </Typography>
                </Paper>
                {block && (
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    component="div"
                    sx={{ mt: 0.75, overflowWrap: "anywhere", lineHeight: 1.5 }}
                  >
                    Aussage-Block: {block.label ? `„${block.label}“ · ` : ""}
                    {truncateText(block.text, 160)}
                  </Typography>
                )}
              </Box>
            )}

            <TextField
              autoFocus
              fullWidth
              multiline
              minRows={3}
              margin="normal"
              label={
                mode === "replace"
                  ? "Was ist falsch / was soll stattdessen gelten?"
                  : "Welcher Fakt soll ergänzt werden?"
              }
              placeholder={
                mode === "replace"
                  ? "z. B. Das Treffen fand nicht am Montag, sondern am Dienstag statt."
                  : "z. B. Die Zusammenarbeit begann bereits 2019."
              }
              value={feedback}
              onChange={(event) => setFeedback(event.target.value)}
              disabled={busy !== null}
              helperText={
                trimmedFeedback.length === 0
                  ? "Pflichtfeld – beschreibe die Korrektur bzw. den neuen Fakt."
                  : "Deine Angabe wird als Feedback gespeichert; die KI formuliert daraus den Vorschlag."
              }
              sx={{ mt: 1.5 }}
            />

            {mode === "add" && (
              <TextField
                fullWidth
                multiline
                minRows={2}
                margin="normal"
                label="Beleg / Quelle (optional, Text)"
                placeholder="Optional: wörtlicher Beleg oder Beschreibung der Quelle"
                value={userEvidence}
                onChange={(event) => setUserEvidence(event.target.value)}
                disabled={busy !== null}
                helperText="Wird als Nutzerbeleg gespeichert und bei der Formulierung berücksichtigt. Deine Rohquellen bleiben unverändert."
                sx={{ mt: 2 }}
              />
            )}

            {mode === "replace" && !replaceReady && (
              <Alert severity="warning" sx={{ mt: 1.5 }}>
                Die Textauswahl ist nicht mehr verfügbar. Bitte schließe den Dialog und markiere
                den Text erneut.
              </Alert>
            )}
            {error && (
              <Alert severity="error" sx={{ mt: 1.5 }} onClose={() => setError(null)}>
                {error}
              </Alert>
            )}
          </>
        ) : correction ? (
          <>
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              flexWrap="wrap"
              useFlexGap
              sx={{ mb: 1.5 }}
            >
              <Chip
                size="small"
                color="info"
                variant="outlined"
                label="Vorschlag – noch nicht übernommen"
              />
              <Chip
                size="small"
                variant="outlined"
                label={mode === "replace" ? "Text ersetzen" : "Fakt ergänzen"}
              />
            </Stack>

            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: { xs: "1fr", sm: mode === "replace" ? "1fr 1fr" : "1fr" },
                gap: 1.5,
                alignItems: "stretch",
              }}
            >
              {mode === "replace" && (
                <Paper variant="outlined" sx={{ p: 1.5, borderRadius: 1.5, minWidth: 0 }}>
                  <Typography variant="caption" color="text.secondary" component="div" fontWeight={700}>
                    Bisher
                  </Typography>
                  <Typography
                    variant="body2"
                    component="div"
                    sx={{
                      mt: 0.75,
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                      lineHeight: 1.65,
                      color: "text.secondary",
                    }}
                  >
                    {correction.originalText || block?.text || "–"}
                  </Typography>
                </Paper>
              )}
              <Paper
                variant="outlined"
                sx={{
                  p: 1.5,
                  borderRadius: 1.5,
                  minWidth: 0,
                  borderColor: "primary.main",
                  bgcolor: "action.hover",
                }}
              >
                <Typography variant="caption" color="primary.main" component="div" fontWeight={700}>
                  {mode === "add" ? "Neuer Fakt (Vorschlag)" : "Vorschlag"}
                </Typography>
                <Typography
                  variant="body2"
                  component="div"
                  sx={{
                    mt: 0.75,
                    whiteSpace: "pre-wrap",
                    overflowWrap: "anywhere",
                    lineHeight: 1.65,
                    fontWeight: 500,
                  }}
                >
                  {correction.proposedText || "–"}
                </Typography>
              </Paper>
            </Box>

            {mode === "replace" && correction.selectedText && (
              <Typography
                variant="caption"
                color="text.secondary"
                component="div"
                sx={{ mt: 1.25, overflowWrap: "anywhere", lineHeight: 1.55 }}
              >
                Markiert war: „{correction.selectedText}“
              </Typography>
            )}
            {mode === "add" && (
              <Box sx={{ mt: 1.5 }}>
                <Typography variant="caption" color="text.secondary" component="div" fontWeight={700}>
                  Deine Angabe
                </Typography>
                <Typography
                  variant="body2"
                  component="div"
                  sx={{ mt: 0.35, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.6 }}
                >
                  {correction.feedback}
                </Typography>
              </Box>
            )}

            <Box sx={{ mt: 2 }}>
              <Typography variant="subtitle2" component="h3" fontWeight={700}>
                Erklärung der KI
              </Typography>
              <Typography
                variant="body2"
                color="text.secondary"
                component="div"
                sx={{
                  mt: 0.5,
                  whiteSpace: "pre-wrap",
                  overflowWrap: "anywhere",
                  lineHeight: 1.65,
                }}
              >
                {correction.explanation?.trim() || "Keine Erklärung übermittelt."}
              </Typography>
            </Box>

            {correction.userEvidence?.trim() && (
              <Box sx={{ mt: 1.5 }}>
                <Typography variant="subtitle2" component="h3" fontWeight={700}>
                  Dein Beleg
                </Typography>
                <Typography
                  variant="body2"
                  color="text.secondary"
                  component="div"
                  sx={{ mt: 0.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.65 }}
                >
                  {correction.userEvidence.trim()}
                </Typography>
              </Box>
            )}

            <Alert severity="info" sx={{ mt: 2 }}>
              Bitte prüfe den Vorschlag inhaltlich. „Übernehmen“ aktualisiert die KI-Wissensseite
              und speichert die Korrektur dauerhaft in der Historie; „Ablehnen“ verwirft den
              Vorschlag. Deine Rohquellen werden nicht verändert.
            </Alert>

            {error && (
              <Alert severity="error" sx={{ mt: 1.5 }} onClose={() => setError(null)}>
                {error}
              </Alert>
            )}
          </>
        ) : null}
      </DialogContent>
      <DialogActions>
        {phase === "edit" ? (
          <>
            <Button onClick={onClose} disabled={busy !== null}>
              Abbrechen
            </Button>
            <Button
              variant="contained"
              onClick={() => void handlePropose()}
              loading={busy === "propose"}
              disabled={!canSubmit || busy !== null}
            >
              {mode === "replace" ? "Korrektur vorschlagen" : "Vorschlag erstellen"}
            </Button>
          </>
        ) : (
          <>
            <Button onClick={handleClose} disabled={busy !== null}>
              Abbrechen
            </Button>
            <Button
              color="error"
              variant="outlined"
              onClick={() => void handleReject()}
              loading={busy === "reject"}
              disabled={busy !== null}
            >
              Ablehnen
            </Button>
            <Button
              variant="contained"
              color="success"
              onClick={() => void handleAccept()}
              loading={busy === "accept"}
              disabled={busy !== null}
            >
              Übernehmen
            </Button>
          </>
        )}
      </DialogActions>
    </Dialog>
  );
}
