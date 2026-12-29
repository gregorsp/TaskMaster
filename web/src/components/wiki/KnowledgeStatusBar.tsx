import type { ReactElement } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  IconButton,
  Paper,
  Stack,
  Tooltip,
  Typography,
} from "@mui/material";
import {
  AutoAwesome as AutoAwesomeIcon,
  CheckCircleOutline as CheckCircleIcon,
  HourglassEmpty as QueueIcon,
  InfoOutlined as InfoIcon,
  Refresh as RefreshIcon,
  Sync as SyncIcon,
  WarningAmber as WarningIcon,
} from "@mui/icons-material";
import type { KnowledgeStatus } from "../../api/knowledgeApi";

interface KnowledgeStatusBarProps {
  status: KnowledgeStatus | null;
  loading: boolean;
  error: string | null;
  actionError: string | null;
  syncing: boolean;
  buildingAll: boolean;
  onRefresh: () => void;
  onSync: () => void;
  onBuildAll: () => void;
  onDismissActionError: () => void;
}

interface StatusChipView {
  label: string;
  color: "success" | "info" | "warning" | "error" | "default";
  icon: ReactElement;
}

function getStatusChipView(status: KnowledgeStatus): StatusChipView {
  const jobsRunning = status.jobs?.running ?? 0;
  const jobsPending = status.jobs?.pending ?? 0;
  if (jobsRunning > 0 || status.running > 0) {
    return {
      label: "KI arbeitet",
      color: "info",
      icon: <CircularProgress size={12} color="inherit" />,
    };
  }
  if (jobsPending > 0 || status.pending > 0) {
    return { label: "In Warteschlange", color: "info", icon: <QueueIcon /> };
  }
  if (status.failed > 0) {
    return { label: "Mit Fehlern", color: "warning", icon: <WarningIcon /> };
  }
  if (status.stale > 0 || status.wikiStale > 0) {
    return { label: "Veraltet", color: "warning", icon: <WarningIcon /> };
  }
  if (status.entityPages > 0 && status.wikiGenerated < status.entityPages) {
    return { label: "KI-Seiten ausstehend", color: "info", icon: <AutoAwesomeIcon /> };
  }
  if (status.sourcesEligible === 0) {
    return { label: "Keine auswertbaren Quellen", color: "default", icon: <InfoIcon /> };
  }
  if (status.distilled < status.sourcesEligible) {
    return { label: "Teilweise ausgewertet", color: "warning", icon: <WarningIcon /> };
  }
  return { label: "Aktuell", color: "success", icon: <CheckCircleIcon /> };
}

/**
 * Kompakte, globale Leiste für den Zustand der Wissensbasis: Destillate,
 * KI-Wissensseiten und laufende KI-Aufträge. Hier sitzen außerdem
 * „Wissensbasis aktualisieren“ (Destillate) und „Alle KI-Seiten aktualisieren“
 * (KI-Wissensseiten aller Entitätsseiten). Der deterministische Wiki-Compiler
 * bleibt davon unberührt.
 */
export function KnowledgeStatusBar({
  status,
  loading,
  error,
  actionError,
  syncing,
  buildingAll,
  onRefresh,
  onSync,
  onBuildAll,
  onDismissActionError,
}: KnowledgeStatusBarProps) {
  const busy = syncing || buildingAll;
  const statusChip = status ? getStatusChipView(status) : null;

  return (
    <Paper
      variant="outlined"
      component="section"
      aria-label="Wissensbasis"
      sx={{ p: { xs: 1.5, sm: 2 }, borderRadius: 2, mb: 2 }}
    >
      <Stack
        direction={{ xs: "column", md: "row" }}
        spacing={1.5}
        justifyContent="space-between"
        alignItems={{ xs: "flex-start", md: "center" }}
        useFlexGap
      >
        <Box sx={{ minWidth: 0 }}>
          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
            <Typography
              variant="subtitle2"
              component="h2"
              sx={{ fontWeight: 700, display: "flex", alignItems: "center", gap: 0.75 }}
            >
              <AutoAwesomeIcon sx={{ fontSize: 18, color: "primary.main" }} />
              Wissensbasis
            </Typography>
            {statusChip && (
              <Chip
                size="small"
                color={statusChip.color}
                variant="outlined"
                icon={statusChip.icon}
                label={statusChip.label}
              />
            )}
            {status && ((status.jobs?.running ?? 0) > 0 || (status.jobs?.pending ?? 0) > 0) && (
              <Chip
                size="small"
                variant="outlined"
                label={`KI-Aufträge: ${status.jobs?.running ?? 0} laufend · ${status.jobs?.pending ?? 0} wartend`}
              />
            )}
          </Stack>
          {status && (
            <>
              <Typography
                variant="caption"
                color="text.secondary"
                component="div"
                sx={{ mt: 0.75, lineHeight: 1.6 }}
              >
                Destillate:{" "}
                <Box component="strong" sx={{ color: "text.primary" }}>
                  {status.distilled}
                </Box>{" "}
                von {status.sourcesEligible} auswertbaren Quellen
                {status.sourcesTotal !== status.sourcesEligible
                  ? ` (${status.sourcesTotal} Quellen gesamt)`
                  : ""}{" "}
                · {status.pending} ausstehend · {status.running} läuft · {status.failed}{" "}
                fehlgeschlagen · {status.stale} veraltet
              </Typography>
              <Typography
                variant="caption"
                color="text.secondary"
                component="div"
                sx={{ mt: 0.25, lineHeight: 1.6 }}
              >
                KI-Wissensseiten: {status.wikiGenerated} von {status.entityPages} Entitätsseiten
                erzeugt
                {status.wikiStale > 0 ? ` · ${status.wikiStale} veraltet` : ""}
                {status.localOnlyExcluded > 0
                  ? ` · ${status.localOnlyExcluded} lokal-only ausgeschlossen`
                  : ""}
              </Typography>
            </>
          )}
          {!status && loading && (
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              role="status"
              aria-live="polite"
              sx={{ mt: 1, color: "text.secondary" }}
            >
              <CircularProgress size={16} />
              <Typography variant="caption">Wissensbasis-Status wird geladen…</Typography>
            </Stack>
          )}
          {!status && !loading && !error && (
            <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.75 }}>
              Kein Status verfügbar.
            </Typography>
          )}
        </Box>

        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ flexShrink: 0 }}
        >
          <Tooltip title="Status der Wissensbasis neu laden">
            <span>
              <IconButton
                size="small"
                onClick={onRefresh}
                disabled={loading || busy}
                aria-label="Wissensbasis-Status aktualisieren"
              >
                {loading ? <CircularProgress size={16} /> : <RefreshIcon fontSize="small" />}
              </IconButton>
            </span>
          </Tooltip>
          <Button
            size="small"
            variant="contained"
            startIcon={<SyncIcon />}
            onClick={onSync}
            loading={syncing}
            disabled={loading || busy}
            title="Neue oder geänderte Quellen mit KI destillieren (Grundlage für KI-Wissensseiten und Graph)"
          >
            Wissensbasis aktualisieren
          </Button>
          <Button
            size="small"
            variant="outlined"
            startIcon={<AutoAwesomeIcon />}
            onClick={onBuildAll}
            loading={buildingAll}
            disabled={loading || busy || (status ? status.entityPages === 0 : false)}
            title="KI-Wissensseiten für alle Entitätsseiten erzeugen bzw. aktualisieren"
          >
            Alle KI-Seiten aktualisieren
          </Button>
        </Stack>
      </Stack>

      {error && (
        <Alert
          severity="error"
          sx={{ mt: 1.5 }}
          action={
            <Button color="inherit" size="small" onClick={onRefresh} disabled={loading}>
              Erneut versuchen
            </Button>
          }
        >
          {error}
        </Alert>
      )}
      {actionError && (
        <Alert severity="error" sx={{ mt: 1.5 }} onClose={onDismissActionError}>
          {actionError}
        </Alert>
      )}

      <Typography
        variant="caption"
        color="text.secondary"
        component="p"
        sx={{ mt: 1.25, lineHeight: 1.55, display: "flex", gap: 0.5, alignItems: "flex-start" }}
      >
        <InfoIcon sx={{ fontSize: 14, mt: 0.25, flexShrink: 0 }} />
        <span>
          Destillate sind die belegte Grundlage für KI-Wissensseiten und den Wissensgraphen.
          „Wissensbasis aktualisieren“ wertet neue oder geänderte Quellen mit KI aus; „Alle
          KI-Seiten aktualisieren“ erzeugt bzw. aktualisiert die KI-Wissensseiten aller
          Entitätsseiten. Der deterministische Wiki-Compiler bleibt davon unabhängig.
        </span>
      </Typography>
    </Paper>
  );
}
