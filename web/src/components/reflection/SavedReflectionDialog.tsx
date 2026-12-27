import {
  Alert,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  Typography,
} from "@mui/material";
import type { SavedReflectionDetail, SavedReflectionSummary } from "../../api/wikiApi";
import { formatDateTime, formatDay } from "../../utils/format";
import { ReflectionMarkdown } from "./ReflectionMarkdown";

interface SavedReflectionDialogProps {
  open: boolean;
  onClose: () => void;
  summary: SavedReflectionSummary | null;
  detail: SavedReflectionDetail | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  providerLabel: string | null;
}

function frontmatterText(
  frontmatter: Record<string, unknown> | undefined,
  key: string
): string | null {
  const value = frontmatter?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function formatReflectionDate(
  summary: SavedReflectionSummary | null,
  detail: SavedReflectionDetail | null
): string | null {
  const day = detail?.date ?? summary?.date ?? frontmatterText(detail?.frontmatter, "date");
  if (day) return formatDay(day);
  const created = detail?.createdAt ?? summary?.createdAt;
  return created ? formatDateTime(created) : null;
}

/**
 * Dialog für eine gespeicherte Reflexion: zeigt Metadaten (Anbieter, Modell, Datum)
 * und den gespeicherten Markdown-Body (`## Frage`, `## Antwort`, `## Quellen`).
 */
export function SavedReflectionDialog({
  open,
  onClose,
  summary,
  detail,
  loading,
  error,
  onRetry,
  providerLabel,
}: SavedReflectionDialogProps) {
  const title = detail?.title || summary?.title || "Reflexion";
  const providerRaw = frontmatterText(detail?.frontmatter, "provider");
  const providerText = providerLabel ?? providerRaw;
  const model = frontmatterText(detail?.frontmatter, "model");
  const dateLabel = formatReflectionDate(summary, detail);
  const body = detail?.body ?? "";

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullWidth
      maxWidth="md"
      scroll="paper"
      aria-labelledby="saved-reflection-dialog-title"
    >
      <DialogTitle
        id="saved-reflection-dialog-title"
        sx={{ fontWeight: 700, overflowWrap: "anywhere", pr: 6 }}
      >
        {title}
      </DialogTitle>
      <DialogContent dividers>
        {error && (
          <Alert
            severity="error"
            sx={{ mb: 2 }}
            action={
              <Button color="inherit" size="small" onClick={onRetry} disabled={loading}>
                Erneut versuchen
              </Button>
            }
          >
            {error}
          </Alert>
        )}

        {loading && !detail ? (
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            role="status"
            aria-live="polite"
            sx={{ py: 3, color: "text.secondary" }}
          >
            <CircularProgress size={20} />
            <Typography variant="body2">Reflexion wird geladen…</Typography>
          </Stack>
        ) : detail ? (
          <>
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              flexWrap="wrap"
              useFlexGap
              sx={{ mb: 2 }}
            >
              {providerText && <Chip size="small" variant="outlined" label={providerText} />}
              {model && <Chip size="small" variant="outlined" label={model} />}
              {dateLabel && (
                <Typography variant="caption" color="text.secondary">
                  {dateLabel}
                </Typography>
              )}
            </Stack>
            {body.trim() ? (
              <ReflectionMarkdown>{body}</ReflectionMarkdown>
            ) : (
              <Typography variant="body2" color="text.secondary">
                Diese Reflexion enthält keinen gespeicherten Text.
              </Typography>
            )}
          </>
        ) : !error ? (
          <Typography variant="body2" color="text.secondary">
            Diese Reflexion konnte nicht geladen werden.
          </Typography>
        ) : null}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Schließen</Button>
      </DialogActions>
    </Dialog>
  );
}
