import { useEffect, useState, type ReactNode } from "react";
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
  IconButton,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import { Close as CloseIcon } from "@mui/icons-material";
import { getKnowledgeSource, type KnowledgeSourceView } from "../../api/knowledgeApi";
import { getApiErrorMessage } from "../../api/apiError";
import { formatDay } from "../../utils/format";

interface Props {
  open: boolean;
  noteId: string;
  /** Zitat, das in der Quelle hervorgehoben werden soll (optional). */
  quote: string | null;
  onClose: () => void;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Sucht das Zitat; Leerraum-/Zeilenumbrüche dürfen abweichen. */
function buildQuotePattern(quote: string): RegExp | null {
  const tokens = quote.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  return new RegExp(tokens.map(escapeRegExp).join("\\s+"), "g");
}

function renderHighlightedText(
  text: string,
  quote: string | null
): { nodes: ReactNode; found: boolean } {
  const pattern = quote ? buildQuotePattern(quote) : null;
  if (!pattern) return { nodes: text, found: false };

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let found = false;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    const matched = match[0];
    if (matched.length === 0) {
      pattern.lastIndex += 1;
      continue;
    }
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));
    nodes.push(
      <Box
        component="mark"
        key={`mark-${match.index}-${nodes.length}`}
        sx={{
          bgcolor: "warning.light",
          color: "warning.contrastText",
          px: 0.25,
          borderRadius: 0.5,
        }}
      >
        {matched}
      </Box>
    );
    lastIndex = match.index + matched.length;
    found = true;
  }

  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return { nodes, found };
}

/**
 * Einfacher Quelltext-Dialog für den aktuellen Mitschnitt: lädt die kanonische
 * Quelle `note:<noteId>` über die Wissens-API und hebt das übergebene Zitat
 * (z. B. den Beleg einer Destillat-Einheit) im Text hervor.
 */
export function KnowledgeSourceDialog({ open, noteId, quote, onClose }: Props) {
  const [source, setSource] = useState<KnowledgeSourceView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSource(null);
    getKnowledgeSource(`note:${noteId}`)
      .then((data) => {
        if (!cancelled) setSource(data);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(getApiErrorMessage(err, "Quelle konnte nicht geladen werden."));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, noteId, retryToken]);

  const trimmedQuote = quote?.trim() ?? "";
  const highlighted =
    source && source.text ? renderHighlightedText(source.text, trimmedQuote || null) : null;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullWidth
      maxWidth="md"
      aria-labelledby="mitschnitt-source-dialog-title"
    >
      <DialogTitle id="mitschnitt-source-dialog-title" sx={{ pb: 1 }}>
        <Stack direction="row" spacing={1} alignItems="center" justifyContent="space-between">
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="h6" noWrap>
              {source?.title || "Quelle"}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              Quelltext zum Mitschnitt
            </Typography>
          </Box>
          <IconButton onClick={onClose} aria-label="Quelle schließen">
            <CloseIcon />
          </IconButton>
        </Stack>
      </DialogTitle>
      <DialogContent dividers>
        {loading && (
          <Stack direction="row" spacing={1.5} alignItems="center">
            <CircularProgress size={18} />
            <Typography variant="body2" color="text.secondary">
              Quelle wird geladen…
            </Typography>
          </Stack>
        )}
        {error && (
          <Alert
            severity="error"
            action={
              <Button
                color="inherit"
                size="small"
                onClick={() => setRetryToken((value) => value + 1)}
              >
                Erneut versuchen
              </Button>
            }
          >
            {error}
          </Alert>
        )}
        {source && (
          <Stack spacing={1.5}>
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              flexWrap="wrap"
              useFlexGap
            >
              <Chip
                size="small"
                variant="outlined"
                label={source.isTranscript ? "Transkript" : source.kind}
              />
              {source.date && (
                <Typography variant="caption" color="text.secondary">
                  {formatDay(source.date)}
                </Typography>
              )}
              {source.segments.length > 0 && (
                <Typography variant="caption" color="text.secondary">
                  {source.segments.length}{" "}
                  {source.segments.length === 1 ? "Segment" : "Segmente"}
                </Typography>
              )}
              {source.segments.some((segment) => segment.speaker?.trim()) && (
                <Typography variant="caption" color="text.secondary">
                  mit Sprecherkennzeichnung
                </Typography>
              )}
            </Stack>
            {trimmedQuote && highlighted && !highlighted.found && (
              <Alert severity="warning" variant="outlined">
                Das Zitat konnte im Quelltext nicht hervorgehoben werden: „{trimmedQuote}“
              </Alert>
            )}
            <Paper
              variant="outlined"
              sx={{ p: 2, maxHeight: "55vh", overflowY: "auto", bgcolor: "action.hover" }}
            >
              {source.text ? (
                <Typography
                  component="div"
                  variant="body2"
                  sx={{ whiteSpace: "pre-wrap", wordBreak: "break-word", lineHeight: 1.8 }}
                >
                  {highlighted?.nodes}
                </Typography>
              ) : (
                <Typography variant="body2" color="text.secondary">
                  Die Quelle enthält keinen Text.
                </Typography>
              )}
            </Paper>
            {trimmedQuote && highlighted?.found && (
              <Typography variant="caption" color="text.secondary">
                Die zitierte Passage ist hervorgehoben.
              </Typography>
            )}
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Schließen</Button>
      </DialogActions>
    </Dialog>
  );
}
