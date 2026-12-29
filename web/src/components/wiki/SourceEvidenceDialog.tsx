import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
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
  Stack,
  Typography,
} from "@mui/material";
import {
  OpenInNew as OpenInNewIcon,
  Refresh as RefreshIcon,
} from "@mui/icons-material";
import { alpha, useTheme } from "@mui/material/styles";
import {
  getKnowledgeSource,
  type KnowledgeAnchor,
  type KnowledgeSourceView,
} from "../../api/knowledgeApi";
import { formatDay } from "../../utils/format";
import { HighlightedText, highlightMarkSx } from "./HighlightedText";
import {
  formatClock,
  getKnowledgeApiErrorMessage,
  knowledgeSourceKindLabel,
  quoteForTranscriptSegment,
} from "./knowledgeShared";

/**
 * Gemeinsames Ziel für Beleg-Dialoge: funktioniert für Zitate einer
 * KI-Wissensseite (`KnowledgeCitation`) und für Graph-Evidenz (`GraphEvidence`).
 */
export interface EvidenceTarget {
  sourceKey: string;
  sourceTitle?: string | null;
  sourceDate?: string | null;
  sourceKind?: string | null;
  quote: string;
  anchor?: KnowledgeAnchor | null;
  noteId?: string | null;
}

interface SourceEvidenceDialogProps {
  target: EvidenceTarget;
  onClose: () => void;
}

/**
 * Beleg-Dialog: lädt die vollständige Quelle nach und zeigt Titel, Datum und
 * das Zitat hervorgehoben. Bei Transkripten werden die Segmente mit Zeit und
 * Sprecher:in angezeigt; passende Segmente sind markiert. Für Notizen gibt es
 * einen direkten Sprung in die Notizansicht.
 */
export function SourceEvidenceDialog({ target, onClose }: SourceEvidenceDialogProps) {
  const navigate = useNavigate();
  const theme = useTheme();

  const [source, setSource] = useState<KnowledgeSourceView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const requestRef = useRef(0);

  const loadSource = useCallback(async () => {
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await getKnowledgeSource(target.sourceKey);
      if (!mountedRef.current || requestId !== requestRef.current) return;
      setSource(next);
    } catch (err) {
      if (!mountedRef.current || requestId !== requestRef.current) return;
      setError(getKnowledgeApiErrorMessage(err, "Die Quelle konnte nicht geladen werden."));
    } finally {
      if (mountedRef.current && requestId === requestRef.current) setLoading(false);
    }
  }, [target.sourceKey]);

  useEffect(() => {
    mountedRef.current = true;
    void loadSource();
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
    };
  }, [loadSource]);

  const anchor = target.anchor ?? null;
  const title = source?.title?.trim() || target.sourceTitle?.trim() || "Quelle";
  const date = source?.date ?? target.sourceDate ?? null;
  const kind = source?.kind ?? target.sourceKind ?? null;
  const noteId = source?.noteId ?? target.noteId ?? null;
  const hasSegments = Boolean(source?.segments && source.segments.length > 0);
  const showTranscript = Boolean(source && source.isTranscript && hasSegments);

  const segmentMatches = useMemo(() => {
    if (!source || !showTranscript) return [];
    const anchorIndexes = new Set(anchor?.segmentIdxs ?? []);
    const anchorStart = typeof anchor?.startMs === "number" ? anchor.startMs : null;
    const anchorEnd = typeof anchor?.endMs === "number" ? anchor.endMs : null;
    return source.segments.map((segment) => {
      const anchorIndexHit = anchorIndexes.has(segment.idx);
      const anchorRangeHit =
        anchorStart != null &&
        anchorEnd != null &&
        segment.startMs < anchorEnd &&
        segment.endMs > anchorStart;
      const quoteMatch = quoteForTranscriptSegment(segment.text, target.quote);
      const anchored = anchorIndexHit || anchorRangeHit;
      const highlightQuote = quoteMatch ?? (anchored ? segment.text : null);
      return {
        anchored,
        matched: anchored || quoteMatch != null,
        highlightQuote,
      };
    });
  }, [anchor, showTranscript, source, target.quote]);

  const openNote = () => {
    if (!noteId) return;
    onClose();
    navigate(`/notes?note=${encodeURIComponent(noteId)}`);
  };

  const anchorMeta = (() => {
    if (!anchor) return null;
    const parts: string[] = [];
    if (typeof anchor.startMs === "number") {
      parts.push(
        typeof anchor.endMs === "number"
          ? `${formatClock(anchor.startMs)} – ${formatClock(anchor.endMs)}`
          : `ab ${formatClock(anchor.startMs)}`
      );
    }
    if (anchor.speaker?.trim()) parts.push(anchor.speaker.trim());
    return parts.length > 0 ? parts.join(" · ") : null;
  })();

  return (
    <Dialog
      open
      onClose={onClose}
      fullWidth
      maxWidth="md"
      scroll="paper"
      aria-labelledby="source-evidence-title"
    >
      <DialogTitle id="source-evidence-title" sx={{ pb: 1 }}>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ pr: 1 }}
        >
          <Typography
            variant="h6"
            component="span"
            sx={{ overflowWrap: "anywhere", lineHeight: 1.35 }}
          >
            {title}
          </Typography>
          <Chip size="small" variant="outlined" label={knowledgeSourceKindLabel(kind)} />
          {date && <Chip size="small" variant="outlined" label={formatDay(date)} />}
        </Stack>
        <Typography
          variant="caption"
          color="text.secondary"
          component="div"
          sx={{ mt: 0.75, overflowWrap: "anywhere" }}
        >
          Beleg aus deiner Quelle – unverändert aus dem Vault gelesen.
        </Typography>
      </DialogTitle>

      <DialogContent dividers>
        <Box
          sx={{
            p: 1.5,
            mb: 2,
            borderRadius: 1.5,
            borderLeft: "4px solid",
            borderLeftColor: "warning.main",
            bgcolor: alpha(
              theme.palette.warning.main,
              theme.palette.mode === "dark" ? 0.14 : 0.1
            ),
          }}
        >
          <Typography
            variant="overline"
            color="text.secondary"
            component="div"
            sx={{ lineHeight: 1.4, letterSpacing: 0.6 }}
          >
            Belegzitat
          </Typography>
          <Typography
            variant="body2"
            component="p"
            sx={{
              m: 0,
              mt: 0.5,
              fontStyle: "italic",
              lineHeight: 1.7,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
            }}
          >
            „
            <Box component="mark" sx={highlightMarkSx(theme)}>
              {target.quote}
            </Box>
            “
          </Typography>
          {anchorMeta && (
            <Typography
              variant="caption"
              color="text.secondary"
              component="div"
              sx={{ mt: 0.75 }}
            >
              Belegstelle: {anchorMeta}
            </Typography>
          )}
        </Box>

        {loading ? (
          <Box
            role="status"
            aria-live="polite"
            sx={{ display: "flex", alignItems: "center", gap: 1.25, py: 2, color: "text.secondary" }}
          >
            <CircularProgress size={20} />
            <Typography variant="body2">Quelle wird geladen…</Typography>
          </Box>
        ) : error ? (
          <Alert
            severity="error"
            action={
              <Button
                color="inherit"
                size="small"
                startIcon={<RefreshIcon />}
                onClick={() => void loadSource()}
              >
                Erneut versuchen
              </Button>
            }
          >
            {error}
          </Alert>
        ) : !source ? (
          <Typography variant="body2" color="text.secondary">
            Keine Quellenansicht verfügbar.
          </Typography>
        ) : showTranscript ? (
          <Box>
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              justifyContent="space-between"
              flexWrap="wrap"
              useFlexGap
              sx={{ mb: 1.25 }}
            >
              <Typography variant="subtitle2" fontWeight={700}>
                Transkript ({source.segments.length}{" "}
                {source.segments.length === 1 ? "Segment" : "Segmente"})
              </Typography>
              <Typography variant="caption" color="text.secondary">
                Passende Segmente sind hervorgehoben.
              </Typography>
            </Stack>
            <Stack spacing={1}>
              {source.segments.map((segment, index) => {
                const match = segmentMatches[index];
                const matched = Boolean(match?.matched);
                return (
                  <Box
                    key={`${segment.recordingId}-${segment.idx}-${index}`}
                    data-evidence-match={matched ? "true" : undefined}
                    sx={{
                      p: 1.25,
                      borderRadius: 1.5,
                      border: 1,
                      borderColor: matched ? "warning.main" : "divider",
                      bgcolor: matched
                        ? alpha(theme.palette.warning.main, theme.palette.mode === "dark" ? 0.12 : 0.08)
                        : "transparent",
                    }}
                  >
                    <Stack
                      direction="row"
                      spacing={0.75}
                      alignItems="center"
                      flexWrap="wrap"
                      useFlexGap
                      sx={{ mb: 0.5 }}
                    >
                      <Typography
                        variant="caption"
                        sx={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}
                      >
                        {formatClock(segment.startMs)} – {formatClock(segment.endMs)}
                      </Typography>
                      <Chip
                        size="small"
                        variant="outlined"
                        label={segment.speaker?.trim() || "Sprecher:in unbekannt"}
                        sx={{ height: 20, fontSize: "0.68rem" }}
                      />
                      {matched && (
                        <Chip
                          size="small"
                          color="warning"
                          variant="outlined"
                          label="Belegstelle"
                          sx={{ height: 20, fontSize: "0.68rem" }}
                        />
                      )}
                    </Stack>
                    <Typography
                      variant="body2"
                      component="p"
                      sx={{ m: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.65 }}
                    >
                      {match?.highlightQuote ? (
                        <HighlightedText text={segment.text} quote={match.highlightQuote} />
                      ) : (
                        segment.text
                      )}
                    </Typography>
                  </Box>
                );
              })}
            </Stack>
          </Box>
        ) : (
          <Box>
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              justifyContent="space-between"
              flexWrap="wrap"
              useFlexGap
              sx={{ mb: 1 }}
            >
              <Typography variant="subtitle2" fontWeight={700}>
                Quelltext
              </Typography>
              <Typography variant="caption" color="text.secondary">
                {source.text.trim()
                  ? "Die Belegstelle ist im Text hervorgehoben."
                  : "Kein Quelltext verfügbar."}
              </Typography>
            </Stack>
            {source.text.trim() ? (
              <Typography
                variant="body2"
                component="div"
                sx={{
                  whiteSpace: "pre-wrap",
                  overflowWrap: "anywhere",
                  lineHeight: 1.7,
                }}
              >
                <HighlightedText text={source.text} quote={target.quote} />
              </Typography>
            ) : (
              <Typography variant="body2" color="text.secondary">
                Für diese Quelle ist kein Text gespeichert. Der Beleg oben bleibt als Zitat
                erhalten.
              </Typography>
            )}
            {source.isTranscript && !hasSegments && (
              <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 1.25 }}>
                Für dieses Transkript liegen keine Segmente mit Zeitangaben vor – der Text wird
                deshalb vollständig angezeigt.
              </Typography>
            )}
          </Box>
        )}

        <Typography
          variant="caption"
          color="text.secondary"
          component="div"
          sx={{
            mt: 2,
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
            overflowWrap: "anywhere",
            opacity: 0.85,
          }}
        >
          {target.sourceKey}
        </Typography>
      </DialogContent>

      <DialogActions>
        {noteId && (
          <Button
            variant="outlined"
            startIcon={<OpenInNewIcon />}
            onClick={openNote}
            sx={{ mr: "auto" }}
          >
            Notiz öffnen
          </Button>
        )}
        <Button onClick={onClose}>Schließen</Button>
      </DialogActions>
    </Dialog>
  );
}
