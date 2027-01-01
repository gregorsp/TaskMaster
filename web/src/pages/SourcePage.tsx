import { useCallback, useEffect, useState } from "react";
import { Link as RouterLink, useNavigate, useSearchParams } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import {
  ArrowBack as ArrowBackIcon,
  Refresh as RefreshIcon,
  Source as SourceIcon,
} from "@mui/icons-material";
import { getKnowledgeSource, type KnowledgeSourceView } from "../api/knowledgeApi";
import { Markdown } from "../components/common/Markdown";
import {
  formatClock,
  getKnowledgeApiErrorMessage,
} from "../components/wiki/knowledgeShared";
import { formatDay } from "../utils/format";

const SOURCE_TYPE_LABELS: Record<string, string> = {
  note: "Notiz",
  journal_entry: "Tagebucheintrag",
  journal_answer: "Tagebuch-Antwort",
  meditation: "Meditation",
  vault: "Vault-Dokument",
};

function sourceTypeLabel(sourceType: string): string {
  return SOURCE_TYPE_LABELS[sourceType] ?? sourceType;
}

/**
 * Schreibgeschützte Quellenansicht (`/source?key=<sourceKey>`), z. B. für den
 * Quellverweis in To-do-Vorschlägen oder KI-Wiki-Belegen. Lädt die kanonische
 * Quelle über die Wissens-API und zeigt Titel, Typ, Datum, Inhalt (Markdown)
 * sowie – falls vorhanden – die Transkript-Segmente mit Zeit und Sprecher.
 */
export function SourcePage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const sourceKey = (searchParams.get("key") ?? "").trim();
  const [source, setSource] = useState<KnowledgeSourceView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const goBack = useCallback(() => {
    if (window.history.length > 1) navigate(-1);
    else navigate("/wiki");
  }, [navigate]);

  useEffect(() => {
    if (!sourceKey) {
      setSource(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSource(null);
    getKnowledgeSource(sourceKey)
      .then((data) => {
        if (!cancelled) setSource(data);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(getKnowledgeApiErrorMessage(err, "Quelle konnte nicht geladen werden."));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sourceKey, reloadToken]);

  const segments = source?.segments ?? [];

  return (
    <Box sx={{ maxWidth: 960, mx: "auto" }}>
      <Stack
        direction={{ xs: "column", sm: "row" }}
        spacing={1}
        alignItems={{ xs: "flex-start", sm: "center" }}
        justifyContent="space-between"
        flexWrap="wrap"
        useFlexGap
        sx={{ mb: 2 }}
      >
        <Stack direction="row" spacing={1} alignItems="center">
          <SourceIcon color="primary" fontSize="large" />
          <Typography variant="h4" component="h1">
            Quelle
          </Typography>
        </Stack>
        <Button
          variant="outlined"
          size="small"
          startIcon={<ArrowBackIcon />}
          onClick={goBack}
        >
          Zurück
        </Button>
      </Stack>

      {!sourceKey && (
        <Alert
          severity="warning"
          action={
            <Button color="inherit" size="small" component={RouterLink} to="/wiki">
              Zum Wiki
            </Button>
          }
        >
          Kein Quellschlüssel angegeben. Die Quellenansicht erwartet einen Link wie{" "}
          <code>/source?key=note:…</code>.
        </Alert>
      )}

      {sourceKey && loading && (
        <Stack direction="row" spacing={1.5} alignItems="center" sx={{ py: 3 }}>
          <CircularProgress size={20} aria-label="Quelle wird geladen" />
          <Typography variant="body2" color="text.secondary">
            Quelle wird geladen…
          </Typography>
        </Stack>
      )}

      {sourceKey && !loading && error && (
        <Alert
          severity="error"
          action={
            <Button
              color="inherit"
              size="small"
              startIcon={<RefreshIcon />}
              onClick={() => setReloadToken((value) => value + 1)}
            >
              Erneut versuchen
            </Button>
          }
        >
          {error}
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
            Der Quellschlüssel lautet:{" "}
            <Box
              component="span"
              sx={{
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
                overflowWrap: "anywhere",
              }}
            >
              {sourceKey}
            </Box>
          </Typography>
        </Alert>
      )}

      {source && (
        <Stack spacing={2}>
          <Box>
            <Typography variant="h5" component="h2" sx={{ overflowWrap: "anywhere" }}>
              {source.title || "Ohne Titel"}
            </Typography>
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              flexWrap="wrap"
              useFlexGap
              sx={{ mt: 1 }}
            >
              <Chip
                size="small"
                color="primary"
                variant="outlined"
                label={sourceTypeLabel(source.sourceType)}
              />
              {source.isTranscript && (
                <Chip size="small" variant="outlined" label="Transkript" />
              )}
              {source.date && (
                <Typography variant="caption" color="text.secondary">
                  {formatDay(source.date)}
                </Typography>
              )}
              {segments.length > 0 && (
                <Typography variant="caption" color="text.secondary">
                  {segments.length} {segments.length === 1 ? "Segment" : "Segmente"}
                </Typography>
              )}
              <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                schreibgeschützt
              </Typography>
            </Stack>
          </Box>

          <Paper variant="outlined" sx={{ p: { xs: 1.5, sm: 2.5 }, borderRadius: 2 }}>
            <Typography variant="subtitle2" fontWeight={600} sx={{ mb: 1 }}>
              Inhalt
            </Typography>
            {source.text?.trim() ? (
              <Markdown color="text.primary">{source.text}</Markdown>
            ) : (
              <Typography variant="body2" color="text.secondary">
                Die Quelle enthält keinen Text.
              </Typography>
            )}
          </Paper>

          {segments.length > 0 && (
            <>
              <Divider />
              <Box>
                <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1 }}>
                  Segmente ({segments.length})
                </Typography>
                <Stack spacing={1}>
                  {segments.map((segment, index) => (
                    <Paper
                      key={`${segment.recordingId}-${segment.idx}-${index}`}
                      variant="outlined"
                      sx={{ p: 1.25, borderRadius: 1.5 }}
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
                      </Stack>
                      <Typography
                        variant="body2"
                        component="p"
                        sx={{
                          m: 0,
                          whiteSpace: "pre-wrap",
                          overflowWrap: "anywhere",
                          lineHeight: 1.65,
                        }}
                      >
                        {segment.text}
                      </Typography>
                    </Paper>
                  ))}
                </Stack>
              </Box>
            </>
          )}

          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
            <Button
              variant="outlined"
              size="small"
              startIcon={<ArrowBackIcon />}
              onClick={goBack}
            >
              Zurück
            </Button>
            <Button
              variant="text"
              size="small"
              component={RouterLink}
              to="/wiki"
            >
              Zum Wiki
            </Button>
          </Stack>
        </Stack>
      )}
    </Box>
  );
}
