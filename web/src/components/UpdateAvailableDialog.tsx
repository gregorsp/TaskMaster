import {
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
} from "@mui/material";
import RefreshIcon from "@mui/icons-material/Refresh";
import { usePwaUpdate } from "../pwa/usePwaUpdate";

/**
 * Globaler Hinweis auf ein neues Frontend-Build.
 *
 * Sobald der neue Service Worker im Prompt-Modus wartet (`needRefresh`), fragt
 * der Dialog, ob die Seite neu geladen werden soll. "Später" blendet ihn aus,
 * "Jetzt neu laden" aktiviert den neuen Service Worker und lädt die Seite neu.
 * Wird in `main.tsx` innerhalb von Theme- und Notify-Provider gemountet und ist
 * damit auf jeder Seite (auch Login) verfügbar.
 */
export function UpdateAvailableDialog() {
  const { needRefresh, reloading, dismiss, reload } = usePwaUpdate();

  return (
    <Dialog
      open={needRefresh}
      onClose={() => {
        if (!reloading) dismiss();
      }}
      aria-labelledby="update-available-dialog-title"
      aria-describedby="update-available-dialog-description"
      maxWidth="xs"
      fullWidth
    >
      <DialogTitle id="update-available-dialog-title">Update verfügbar</DialogTitle>
      <DialogContent>
        <DialogContentText id="update-available-dialog-description">
          Eine neue Version von TaskMaster ist verfügbar. Lade die Seite neu, um die
          Änderungen zu übernehmen.
        </DialogContentText>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={dismiss} disabled={reloading} color="inherit">
          Später
        </Button>
        <Button
          onClick={reload}
          disabled={reloading}
          variant="contained"
          aria-busy={reloading}
          startIcon={
            reloading ? (
              <CircularProgress size={16} color="inherit" aria-hidden />
            ) : (
              <RefreshIcon />
            )
          }
        >
          Jetzt neu laden
        </Button>
      </DialogActions>
    </Dialog>
  );
}
