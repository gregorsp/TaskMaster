import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  Typography,
} from "@mui/material";

interface ReflectionPromptDialogProps {
  open: boolean;
  presetName: string;
  prompt: string | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onRetry: () => void;
}

/**
 * Schreibgeschützte Vorschau des wirksamen Chat-Prompts eines Gesprächsstils
 * (Methoden- und Quellenblock, wie vom Server zusammengesetzt).
 */
export function ReflectionPromptDialog({
  open,
  presetName,
  prompt,
  loading,
  error,
  onClose,
  onRetry,
}: ReflectionPromptDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullWidth
      maxWidth="md"
      scroll="paper"
      aria-labelledby="reflection-preset-prompt-title"
    >
      <DialogTitle id="reflection-preset-prompt-title" sx={{ fontWeight: 700, pr: 6, overflowWrap: "anywhere" }}>
        Prompt – {presetName}
      </DialogTitle>
      <DialogContent dividers>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
          Wirksamer Prompt dieses Gesprächsstils, wie ihn die Reflexion verwendet (inkl. Methoden- und
          Quellenblock). Die Ansicht ist schreibgeschützt.
        </Typography>
        {error && (
          <Alert
            severity="error"
            sx={{ mb: 1.5 }}
            action={
              <Button color="inherit" size="small" onClick={onRetry} disabled={loading}>
                Erneut versuchen
              </Button>
            }
          >
            {error}
          </Alert>
        )}
        {loading && !prompt ? (
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            role="status"
            aria-live="polite"
            sx={{ py: 3, color: "text.secondary" }}
          >
            <CircularProgress size={18} />
            <Typography variant="body2">Prompt wird geladen…</Typography>
          </Stack>
        ) : prompt ? (
          <Box
            component="pre"
            aria-label={`Prompt für ${presetName}`}
            tabIndex={0}
            sx={{
              m: 0,
              p: 2,
              bgcolor: "action.hover",
              border: 1,
              borderColor: "divider",
              borderRadius: 1.5,
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
              fontSize: "0.8rem",
              lineHeight: 1.6,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              maxHeight: "60vh",
              overflowY: "auto",
            }}
          >
            {prompt}
          </Box>
        ) : !error && !loading ? (
          <Typography variant="body2" color="text.secondary">
            Für diesen Stil wurde kein Prompt zurückgeliefert.
          </Typography>
        ) : null}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Schließen</Button>
      </DialogActions>
    </Dialog>
  );
}
