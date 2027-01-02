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
import {
  frontmatterText,
  getSavedPresetChipLabel,
  getSavedPresetKindLabel,
  getSavedReflectionPhase,
  getSavedReflectionPreset,
  SAVED_REFLECTION_PHASE_LABELS,
} from "./reflectionMeta";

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
 * Dialog für eine gespeicherte Reflexion: zeigt Metadaten (Phase, Gesprächsstil,
 * Anbieter, Modell, Datum) und den gespeicherten Markdown-Body
 * (`## Frage`, `## Analyse` bzw. `## Antwort`, `## Quellen`).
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
  const frontmatter = detail?.frontmatter;
  const phase = getSavedReflectionPhase(frontmatter);
  const phaseLabel = SAVED_REFLECTION_PHASE_LABELS[phase];
  const presetInfo = getSavedReflectionPreset(frontmatter, phase);
  const presetChipLabel = getSavedPresetChipLabel(presetInfo);
  const presetKindLabel = getSavedPresetKindLabel(presetInfo.kind);
  const provenanceLine = [presetKindLabel, presetInfo.version ? `Version ${presetInfo.version}` : null]
    .filter(Boolean)
    .join(" · ");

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
              sx={{ mb: provenanceLine ? 0.75 : 2 }}
            >
              <Chip
                size="small"
                color={phase === "analysis" ? "primary" : "default"}
                variant={phase === "analysis" ? "filled" : "outlined"}
                label={phaseLabel}
              />
              {presetChipLabel && (
                <Chip size="small" variant="outlined" color="secondary" label={presetChipLabel} />
              )}
              {providerText && <Chip size="small" variant="outlined" label={providerText} />}
              {model && <Chip size="small" variant="outlined" label={model} />}
              {dateLabel && (
                <Typography variant="caption" color="text.secondary">
                  {dateLabel}
                </Typography>
              )}
            </Stack>
            {provenanceLine && (
              <Typography
                variant="caption"
                color="text.secondary"
                display="block"
                sx={{ mb: 2, overflowWrap: "anywhere" }}
              >
                {provenanceLine}
              </Typography>
            )}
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
