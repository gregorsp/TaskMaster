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
import { WikiInfoButton } from "./WikiInfoPopover";

interface KnowledgeStatusBarProps {
  status: KnowledgeStatus | null;
  loading: boolean;
  error: string | null;
  actionError: string | null;
  syncing: boolean;
  buildingAll: boolean;
  /** Bereich ist belegt (lokal oder auf einem anderen Gerät) – Aktionen deaktivieren. */
  busy?: boolean;
  /**
   * `compact`: schmale Leiste über dem Inhalt (Status-Chip, Kurzzähler, Aktionen,
   * Details hinter `(i)`). `detailed`: Karte in der Info-Seitenleiste bzw. im
   * Seiteninfo-Popover mit ausführlichen Zählern und Erklärung.
   */
  variant?: "compact" | "detailed";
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

function statusHasRunningWork(status: KnowledgeStatus): boolean {
  return (
    status.pending > 0 ||
    status.running > 0 ||
    (status.jobs?.pending ?? 0) > 0 ||
    (status.jobs?.running ?? 0) > 0
  );
}

/**
 * Ausführliche Zähler und Erklärung der Wissensbasis: im kompakten `(i)`-Popover
 * und in der ausführlichen Sidebar-Variante identisch verwendet.
 */
function KnowledgeDetailsBody({
  status,
  loading,
  error,
}: {
  status: KnowledgeStatus | null;
  loading: boolean;
  error: string | null;
}) {
  return (
    <Stack spacing={1}>
      {status ? (
        <>
          <Typography variant="body2" color="text.secondary" component="p" sx={{ m: 0, lineHeight: 1.65 }}>
            Destillate:{" "}
            <Box component="strong" sx={{ color: "text.primary" }}>
              {status.distilled}
            </Box>{" "}
            von {status.sourcesEligible} auswertbaren Quellen
            {status.sourcesTotal !== status.sourcesEligible
              ? ` (${status.sourcesTotal} Quellen gesamt)`
              : ""}{" "}
            · {status.pending} ausstehend · {status.running} läuft · {status.failed} fehlgeschlagen ·{" "}
            {status.stale} veraltet
          </Typography>
          <Typography variant="body2" color="text.secondary" component="p" sx={{ m: 0, lineHeight: 1.65 }}>
            KI-Wissensseiten: {status.wikiGenerated} von {status.entityPages} Entitätsseiten erzeugt
            {status.wikiStale > 0 ? ` · ${status.wikiStale} veraltet` : ""}
          </Typography>
          <Typography variant="body2" color="text.secondary" component="p" sx={{ m: 0, lineHeight: 1.65 }}>
            KI-Aufträge: {status.jobs?.running ?? 0} laufend · {status.jobs?.pending ?? 0} wartend
          </Typography>
        </>
      ) : loading ? (
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          role="status"
          aria-live="polite"
          sx={{ color: "text.secondary" }}
        >
          <CircularProgress size={16} />
          <Typography variant="body2">Wissensbasis-Status wird geladen…</Typography>
        </Stack>
      ) : (
        <Typography variant="body2" color="text.secondary" component="p" sx={{ m: 0 }}>
          Kein Status verfügbar{error ? `: ${error}` : "."}
        </Typography>
      )}
      <Typography variant="caption" color="text.secondary" component="p" sx={{ m: 0, lineHeight: 1.6 }}>
        Destillate sind die belegte Grundlage für KI-Wissensseiten und den Wissensgraphen.
        „Wissensbasis aktualisieren“ wertet neue oder geänderte Quellen mit KI aus; „Alle
        KI-Seiten aktualisieren“ erzeugt bzw. aktualisiert die KI-Wissensseiten aller
        Entitätsseiten. Der deterministische Wiki-Compiler bleibt davon unabhängig.
      </Typography>
    </Stack>
  );
}

/**
 * Zustand der Wissensbasis (Destillate, KI-Wissensseiten, KI-Aufträge).
 *
 * - `compact`: Status-Chip + Kurzzähler + Aktionen; ausführliche Zähler und
 *   Erklärung stecken hinter dem `(i)`-Button.
 * - `detailed`: dieselben Informationen ausführlich in der Info-Seitenleiste
 *   bzw. im mobilen Seiteninfo-Popover.
 *
 * Die Aktionen sind die einzigen Wissensbasis-Aktionen der Seite: „Wissensbasis
 * aktualisieren“ (Destillate) und „Alle KI-Seiten aktualisieren“ (KI-Seiten aller
 * Entitätsseiten). Der deterministische Wiki-Compiler bleibt davon unberührt.
 */
export function KnowledgeStatusBar({
  status,
  loading,
  error,
  actionError,
  syncing,
  buildingAll,
  busy = false,
  variant = "compact",
  onRefresh,
  onSync,
  onBuildAll,
  onDismissActionError,
}: KnowledgeStatusBarProps) {
  const detailed = variant === "detailed";
  const statusChip = status ? getStatusChipView(status) : null;
  const showBusyChip = busy && !(status && statusHasRunningWork(status));
  const jobCounts =
    status && (status.jobs?.running ?? 0) + (status.jobs?.pending ?? 0) > 0
      ? `KI-Aufträge: ${status.jobs?.running ?? 0} laufend · ${status.jobs?.pending ?? 0} wartend`
      : null;
  const actionsDisabled = loading || busy || syncing || buildingAll;

  const titleRow = (
    <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap>
      <Typography
        variant="subtitle2"
        component={detailed ? "h3" : "h2"}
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
      {showBusyChip && (
        <Chip
          size="small"
          color="info"
          variant="outlined"
          icon={<CircularProgress size={12} color="inherit" />}
          label="Wird verarbeitet"
        />
      )}
      {!detailed && jobCounts && <Chip size="small" variant="outlined" label={jobCounts} />}
    </Stack>
  );

  const actions = (
    <Stack
      direction="row"
      spacing={0.75}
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
        disabled={actionsDisabled}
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
        disabled={actionsDisabled || (status ? status.entityPages === 0 : false)}
        title="KI-Wissensseiten für alle Entitätsseiten erzeugen bzw. aktualisieren"
      >
        Alle KI-Seiten aktualisieren
      </Button>
    </Stack>
  );

  const errors = (
    <>
      {error && (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={onRefresh} disabled={loading || busy}>
              Erneut versuchen
            </Button>
          }
        >
          {error}
        </Alert>
      )}
      {actionError && (
        <Alert severity="error" onClose={onDismissActionError}>
          {actionError}
        </Alert>
      )}
    </>
  );

  if (detailed) {
    return (
      <Paper
        variant="outlined"
        component="section"
        aria-label="Wissensbasis"
        sx={{ p: { xs: 1.75, sm: 2 }, borderRadius: 2, minWidth: 0 }}
      >
        <Stack spacing={1.25}>
          {titleRow}
          <KnowledgeDetailsBody status={status} loading={loading} error={error} />
          {actions}
          {errors}
        </Stack>
      </Paper>
    );
  }

  return (
    <Paper
      variant="outlined"
      component="section"
      aria-label="Wissensbasis"
      sx={{ p: { xs: 1.25, sm: 1.5 }, borderRadius: 2, mb: 2, minWidth: 0 }}
    >
      <Stack
        direction={{ xs: "column", md: "row" }}
        spacing={1}
        justifyContent="space-between"
        alignItems={{ xs: "stretch", md: "center" }}
        useFlexGap
      >
        <Box sx={{ minWidth: 0, flex: 1 }}>
          {titleRow}
          {status && (
            <Typography
              variant="caption"
              color="text.secondary"
              component="div"
              sx={{ mt: 0.5, lineHeight: 1.55 }}
            >
              Destillate{" "}
              <Box component="strong" sx={{ color: "text.primary" }}>
                {status.distilled}
              </Box>
              /{status.sourcesEligible} · KI-Seiten{" "}
              <Box component="strong" sx={{ color: "text.primary" }}>
                {status.wikiGenerated}
              </Box>
              /{status.entityPages}
              {status.failed > 0 ? ` · ${status.failed} fehlgeschlagen` : ""}
              {status.stale > 0 || status.wikiStale > 0 ? " · veraltet" : ""}
            </Typography>
          )}
          {!status && loading && (
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              role="status"
              aria-live="polite"
              sx={{ mt: 0.75, color: "text.secondary" }}
            >
              <CircularProgress size={14} />
              <Typography variant="caption">Wissensbasis-Status wird geladen…</Typography>
            </Stack>
          )}
          {!status && !loading && !error && (
            <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.5 }}>
              Kein Status verfügbar.
            </Typography>
          )}
        </Box>
        <Stack
          direction="row"
          spacing={0.5}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ flexShrink: 0 }}
        >
          <WikiInfoButton label="Details zur Wissensbasis" paperWidth={440}>
            <Stack spacing={1}>
              <Typography
                variant="subtitle2"
                component="h3"
                sx={{ fontWeight: 700, display: "flex", alignItems: "center", gap: 0.75 }}
              >
                <AutoAwesomeIcon sx={{ fontSize: 18, color: "primary.main" }} />
                Wissensbasis
              </Typography>
              <KnowledgeDetailsBody status={status} loading={loading} error={error} />
            </Stack>
          </WikiInfoButton>
          {actions}
        </Stack>
      </Stack>
      {(error || actionError) && <Box sx={{ mt: 1.25 }}>{errors}</Box>}
    </Paper>
  );
}
