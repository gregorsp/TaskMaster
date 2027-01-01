import { useCallback, useEffect, useRef, useState } from "react";
import { Link as RouterLink } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Divider,
  FormControl,
  FormControlLabel,
  FormHelperText,
  InputLabel,
  LinearProgress,
  Link,
  MenuItem,
  Paper,
  Select,
  Stack,
  Switch,
  TextField,
  Typography,
  type AlertColor,
} from "@mui/material";
import {
  PlayArrow as PlayArrowIcon,
  Refresh as RefreshIcon,
  Replay as ReplayIcon,
  Stop as StopIcon,
} from "@mui/icons-material";
import {
  cancelEntityAnalysis,
  continueEntityAnalysis,
  getEntityApiErrorMessage,
  getEntitySnapshot,
  reanalyzeAllEntities,
  retryFailedEntitySources,
  updateEntitySettings,
  type EntityAnalysisPauseReason,
  type EntitySnapshot,
} from "../../api/entitiesApi";
import {
  AI_PROVIDER_LABELS,
  type AiProvider,
} from "../../api/aiModelsApi";
import { getKnowledgeSettings } from "../../api/knowledgeApi";
import { useNotify } from "../../context/NotifyContext";
import { formatDateTime } from "../../utils/format";

const POLL_INTERVAL_MS = 3000;
const PROVIDERS: readonly AiProvider[] = ["gwdg", "gemini", "deepseek"];
const EXTERNAL_PROVIDERS: ReadonlyArray<"gemini" | "deepseek"> = ["gemini", "deepseek"];
const LOAD_ERROR_FALLBACK = "Status der Entitätserkennung konnte nicht geladen werden.";

const STATE_LABELS: Record<EntitySnapshot["analysis"]["state"], string> = {
  idle: "Bereit",
  running: "Läuft",
  paused: "Pausiert",
  completed: "Abgeschlossen",
};

const PAUSE_LABELS: Record<EntityAnalysisPauseReason, string> = {
  cancelled: "abgebrochen",
  budget: "Tagesbudget erreicht",
  provider: "Anbieter nicht verfügbar",
  model: "Modell nicht verfügbar",
  key_missing: "Schlüssel fehlt",
  error: "Fehler",
};

const ANALYSIS_MODE_LABELS: Record<NonNullable<EntitySnapshot["analysis"]["mode"]>, string> = {
  backfill: "Erstanalyse",
  reanalyze: "Neu-Analyse",
  incremental: "Folgeanalyse",
};

const THRESHOLD_FIELD_ERROR = "Ganze Zahl zwischen 1 und 100.";

function providerName(provider: AiProvider): string {
  return AI_PROVIDER_LABELS[provider] ?? provider;
}

function parseThreshold(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const numeric = Number(trimmed);
  return Number.isInteger(numeric) && numeric >= 1 && numeric <= 100 ? numeric : null;
}

interface EntityRecognitionSectionProps {
  /** Ändert sich z. B. nach einer Modellwahl im KI-Abschnitt; lädt den Status neu. */
  refreshSignal?: number;
}

/**
 * Einstellungen der KI-Entitätserkennung (Phase 8, Opt-in): Aktivierung mit
 * Bestätigung, Anbieter und externe Freigabe, Datenumfang, Schwellen sowie
 * Status/Fortschritt mit Abbruch, Fortsetzen und erneutem Analysieren.
 *
 * Die Analyse nutzt bewusst das globale Modell des Analyse-Anbieters; hier
 * gibt es keinen eigenen Modellschalter.
 */
export function EntityRecognitionSection({ refreshSignal = 0 }: EntityRecognitionSectionProps) {
  const notify = useNotify();

  const [snapshot, setSnapshot] = useState<EntitySnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [thresholdDraft, setThresholdDraft] = useState<{ auto: string; question: string } | null>(
    null
  );

  const [enableDialogOpen, setEnableDialogOpen] = useState(false);
  const [unlockDialog, setUnlockDialog] = useState<{
    provider: "gemini" | "deepseek";
    next: boolean;
  } | null>(null);
  const [reanalyzeDialogOpen, setReanalyzeDialogOpen] = useState(false);
  /** „KI-Wiki automatisch pflegen“ aktiviert die Entitäts-KI wirksam (enabled || autoMaintainWiki). */
  const [wikiAutoMaintain, setWikiAutoMaintain] = useState(false);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const pollInFlightRef = useRef(false);
  const initialLoadStartedRef = useRef(false);
  const busyRef = useRef<string | null>(null);
  const lastServerThresholdsRef = useRef<{ auto: string; question: string } | null>(null);
  const refreshSignalRef = useRef(refreshSignal);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /**
   * Lädt den Wiki-Automatik-Schalter aus den Wissens-Einstellungen. Schlägt das
   * fehl, bleibt das bisherige Verhalten erhalten (nur explizit aktivierte
   * Entitäts-KI). Der Schalter wird nur als wirksamer Zustand gespiegelt; die
   * gespeicherte `enabled`-Einstellung bleibt unangetastet.
   */
  const loadKnowledgeSettings = useCallback(async () => {
    try {
      const knowledge = await getKnowledgeSettings();
      if (mountedRef.current) setWikiAutoMaintain(Boolean(knowledge.autoMaintainWiki));
    } catch {
      // Bei Fehlern bleibt das bisherige Verhalten erhalten.
    }
  }, []);

  useEffect(() => {
    void loadKnowledgeSettings();
  }, [loadKnowledgeSettings]);

  /**
   * Lädt den Snapshot. `poll` wird übersprungen, solange eine Aktion läuft oder
   * eine Abfrage offen ist; manuelle Aktualisierungen sind jederzeit erlaubt.
   */
  const loadSnapshot = useCallback(async (kind: "initial" | "manual" | "poll") => {
    if (kind === "poll" && (pollInFlightRef.current || busyRef.current !== null)) return;
    if (kind === "initial" && initialLoadStartedRef.current) return;
    if (kind === "initial") initialLoadStartedRef.current = true;
    if (kind === "poll") pollInFlightRef.current = true;

    const seq = ++requestSeqRef.current;
    if (kind === "initial") setLoading(true);
    if (kind === "manual") setRefreshing(true);
    try {
      const next = await getEntitySnapshot();
      if (!mountedRef.current || seq <= appliedSeqRef.current) return;
      appliedSeqRef.current = seq;
      setSnapshot(next);
      setLoadError(null);
      setPollError(null);
    } catch (err) {
      if (!mountedRef.current || seq <= appliedSeqRef.current) return;
      const message = getEntityApiErrorMessage(err, LOAD_ERROR_FALLBACK);
      if (kind === "poll") setPollError(message);
      else setLoadError(message);
    } finally {
      if (kind === "poll") pollInFlightRef.current = false;
      if (mountedRef.current) {
        if (kind === "initial") setLoading(false);
        if (kind === "manual") setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadSnapshot("initial");
  }, [loadSnapshot]);

  // Nach einer Modelländerung im KI-Abschnitt den wirksamen Modellnamen aktualisieren.
  useEffect(() => {
    if (refreshSignal === refreshSignalRef.current) return;
    refreshSignalRef.current = refreshSignal;
    void loadSnapshot("manual");
  }, [refreshSignal, loadSnapshot]);

  // Der Schalter „Lokal-only Quellen“ ist mit dem Abschnitt „Wissen & Mitschnitte“
  // geteilt; Änderungen dort spiegeln sich hier ohne Neuladen der Seite wider.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ source?: string }>).detail;
      if (detail?.source === "entity") return;
      void loadSnapshot("manual");
      void loadKnowledgeSettings();
    };
    window.addEventListener("taskmaster:knowledge-settings-changed", handler);
    return () => window.removeEventListener("taskmaster:knowledge-settings-changed", handler);
  }, [loadSnapshot, loadKnowledgeSettings]);

  const retryLoad = () => {
    initialLoadStartedRef.current = false;
    void loadSnapshot("initial");
  };

  // Polling: solange aktiviert bzw. ein Lauf aktiv ist oder eine Budgetpause
  // automatisch weiterlaufen wird. Ist alles aus und inaktiv, wird nicht gepollt.
  const shouldPoll = Boolean(
    snapshot &&
      (snapshot.settings.enabled ||
        wikiAutoMaintain ||
        snapshot.analysis.active ||
        snapshot.analysis.state === "running" ||
        (snapshot.analysis.state === "paused" && snapshot.analysis.pauseReason === "budget"))
  );

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => {
      void loadSnapshot("poll");
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [shouldPoll, loadSnapshot]);

  // Schwellen-Entwurf mit dem Server synchron halten, ohne laufende Eingaben zu überschreiben.
  const serverAuto = snapshot ? String(snapshot.settings.autoThreshold) : null;
  const serverQuestion = snapshot ? String(snapshot.settings.questionThreshold) : null;
  useEffect(() => {
    if (serverAuto === null || serverQuestion === null) return;
    const next = { auto: serverAuto, question: serverQuestion };
    const previous = lastServerThresholdsRef.current;
    setThresholdDraft((draft) => {
      if (draft === null) return next;
      const wasSynced =
        previous !== null && draft.auto === previous.auto && draft.question === previous.question;
      return wasSynced ? next : draft;
    });
    lastServerThresholdsRef.current = next;
  }, [serverAuto, serverQuestion]);

  /** Führt eine Aktion aus, übernimmt den zurückgelieferten Snapshot und meldet Fehler. */
  const runAction = useCallback(
    async (
      key: string,
      action: () => Promise<EntitySnapshot>,
      successMessage: string | ((next: EntitySnapshot) => string),
      severity: AlertColor = "success"
    ): Promise<EntitySnapshot | null> => {
      if (busyRef.current !== null) return null;
      busyRef.current = key;
      setBusy(key);
      setActionError(null);
      try {
        const next = await action();
        if (!mountedRef.current) return null;
        // Aktionen sind die neueste Wahrheit: laufende Abfragen mit älterer Sequenz werden verworfen.
        appliedSeqRef.current = ++requestSeqRef.current;
        setSnapshot(next);
        setLoadError(null);
        setPollError(null);
        const message =
          typeof successMessage === "function" ? successMessage(next) : successMessage;
        if (message) notify(message, severity);
        return next;
      } catch (err) {
        if (!mountedRef.current) return null;
        const message = getEntityApiErrorMessage(err, "Aktion fehlgeschlagen.");
        setActionError(message);
        notify(message, "error");
        return null;
      } finally {
        busyRef.current = null;
        if (mountedRef.current) setBusy(null);
      }
    },
    [notify]
  );

  /* ------------------------------ Aktivierung ------------------------------ */

  const openEnableDialog = () => {
    if (!snapshot || busyRef.current !== null) return;
    setActionError(null);
    setEnableDialogOpen(true);
  };

  const closeEnableDialog = () => {
    if (busyRef.current !== null) return;
    setEnableDialogOpen(false);
    setActionError(null);
  };

  const handleEnableToggle = (checked: boolean) => {
    if (!snapshot || busyRef.current !== null || wikiAutoMaintain) return;
    setActionError(null);
    if (checked) {
      setEnableDialogOpen(true);
      return;
    }
    const wasRunning = snapshot.analysis.state === "running" || snapshot.analysis.active;
    void runAction(
      "disable",
      () => updateEntitySettings({ enabled: false }),
      wasRunning
        ? "KI-Entitätserkennung ausgeschaltet – die laufende Analyse pausiert. Bereits Analysiertes bleibt erhalten."
        : "KI-Entitätserkennung ausgeschaltet. Es werden keine Quelleninhalte mehr an einen KI-Anbieter gesendet."
    );
  };

  const handleConfirmEnable = async () => {
    const next = await runAction(
      "enable",
      () => updateEntitySettings({ enabled: true }),
      "KI-Entitätserkennung aktiviert – die Analyse startet im Hintergrund."
    );
    if (next) setEnableDialogOpen(false);
  };

  /* --------------------------- Anbieter / Freigabe ------------------------- */

  const handleProviderChange = (nextProvider: AiProvider) => {
    if (!snapshot || busyRef.current !== null) return;
    if (nextProvider === snapshot.effectiveProvider) return;
    if (nextProvider !== "gwdg" && !snapshot.settings.externalProviders.includes(nextProvider)) {
      return;
    }
    void runAction(
      "provider",
      () => updateEntitySettings({ analysisProvider: nextProvider }),
      `Analyse-Anbieter: ${providerName(nextProvider)}.`,
      "info"
    );
  };

  const handleResetProvider = () => {
    if (!snapshot || busyRef.current !== null) return;
    void runAction(
      "provider",
      () => updateEntitySettings({ analysisProvider: "gwdg" }),
      "Analyse-Anbieter auf GWDG zurückgesetzt.",
      "info"
    );
  };

  const requestUnlock = (provider: "gemini" | "deepseek", next: boolean) => {
    if (!snapshot || busyRef.current !== null) return;
    setActionError(null);
    setUnlockDialog({ provider, next });
  };

  const closeUnlockDialog = () => {
    if (busyRef.current !== null) return;
    setUnlockDialog(null);
    setActionError(null);
  };

  const handleConfirmUnlock = async () => {
    if (!snapshot || !unlockDialog || busyRef.current !== null) return;
    const { provider, next: enabling } = unlockDialog;
    const current = new Set<"gemini" | "deepseek">(
      snapshot.settings.externalProviders.filter(
        (item): item is "gemini" | "deepseek" => item === "gemini" || item === "deepseek"
      )
    );
    if (enabling) current.add(provider);
    else current.delete(provider);
    const nextExternal = EXTERNAL_PROVIDERS.filter((item) => current.has(item));
    const wasSelected = snapshot.effectiveProvider === provider;
    const wasActive =
      snapshot.analysis.state === "running" ||
      snapshot.analysis.state === "paused" ||
      snapshot.analysis.active;
    const message = enabling
      ? `${providerName(provider)} für die Entitätserkennung freigeschaltet.`
      : wasSelected
        ? `Freigabe für ${providerName(provider)} entfernt – Analyse-Anbieter wechselt auf GWDG${snapshot.settings.enabled && wasActive ? " und die Analyse pausiert" : ""}.`
        : `Freigabe für ${providerName(provider)} entfernt.`;
    const next = await runAction(
      "unlock",
      () => updateEntitySettings({ externalProviders: nextExternal }),
      message,
      enabling ? "warning" : "info"
    );
    if (next) setUnlockDialog(null);
  };

  /* ------------------------------ Lokal-only ------------------------------- */

  const handleIncludeLocalOnly = async (checked: boolean) => {
    if (!snapshot || busyRef.current !== null) return;
    const next = await runAction(
      "localOnly",
      () => updateEntitySettings({ includeLocalOnly: checked }),
      checked
        ? "Lokal-only Quellen werden in Analyse und KI-Auswertung einbezogen."
        : "Lokal-only Quellen werden von Analyse und KI-Auswertung ausgeschlossen.",
      checked ? "warning" : "info"
    );
    if (next) {
      window.dispatchEvent(
        new CustomEvent("taskmaster:knowledge-settings-changed", { detail: { source: "entity" } })
      );
    }
  };

  /* ------------------------------- Schwellen ------------------------------- */

  const autoNumber = thresholdDraft ? parseThreshold(thresholdDraft.auto) : null;
  const questionNumber = thresholdDraft ? parseThreshold(thresholdDraft.question) : null;
  const autoValid = autoNumber !== null;
  const questionValid = questionNumber !== null;
  const orderValid = autoValid && questionValid && autoNumber! > questionNumber!;
  const thresholdsValid = autoValid && questionValid && orderValid;
  const thresholdsDirty = Boolean(
    snapshot &&
      thresholdDraft &&
      (autoNumber !== snapshot.settings.autoThreshold ||
        questionNumber !== snapshot.settings.questionThreshold)
  );
  const autoError = !autoValid
    ? THRESHOLD_FIELD_ERROR
    : questionValid && !orderValid
      ? "Muss größer als die Rückfrage-Schwelle sein."
      : null;
  const questionError = !questionValid ? THRESHOLD_FIELD_ERROR : null;

  const handleSaveThresholds = async () => {
    if (
      !snapshot ||
      busyRef.current !== null ||
      !thresholdsDirty ||
      !thresholdsValid ||
      autoNumber === null ||
      questionNumber === null
    ) {
      return;
    }
    const next = await runAction(
      "thresholds",
      () => updateEntitySettings({ autoThreshold: autoNumber, questionThreshold: questionNumber }),
      "Schwellen gespeichert – sie gelten nur für künftige Analysen; offene Karten bleiben."
    );
    if (next) {
      const synced = {
        auto: String(next.settings.autoThreshold),
        question: String(next.settings.questionThreshold),
      };
      lastServerThresholdsRef.current = synced;
      setThresholdDraft(synced);
    }
  };

  /* ------------------------------- Analyse -------------------------------- */

  const handleContinue = () => {
    if (!snapshot || busyRef.current !== null) return;
    void runAction(
      "continue",
      continueEntityAnalysis,
      "Analyse wird fortgesetzt – ausstehende und abgebrochene Quellen laufen weiter.",
      "info"
    );
  };

  const handleCancel = () => {
    if (!snapshot || busyRef.current !== null || snapshot.analysis.cancelRequested) return;
    const message = snapshot.analysis.active
      ? "Abbruch angefordert – die aktuelle Quelle wird noch abgeschlossen."
      : "Analyse abgebrochen – bereits Verarbeitetes bleibt erhalten.";
    void runAction("cancel", cancelEntityAnalysis, message, "info");
  };

  const handleRetryFailed = () => {
    if (!snapshot || busyRef.current !== null) return;
    void runAction(
      "retry",
      retryFailedEntitySources,
      "Fehlgeschlagene Quellen werden erneut versucht.",
      "info"
    );
  };

  const openReanalyzeDialog = () => {
    if (!snapshot || busyRef.current !== null) return;
    setActionError(null);
    setReanalyzeDialogOpen(true);
  };

  const closeReanalyzeDialog = () => {
    if (busyRef.current !== null) return;
    setReanalyzeDialogOpen(false);
    setActionError(null);
  };

  const handleReanalyze = async () => {
    if (!snapshot || busyRef.current !== null) return;
    const next = await runAction(
      "reanalyze",
      reanalyzeAllEntities,
      (result) =>
        result.analysis.state === "completed"
          ? "Neu-Analyse abgeschlossen – es waren keine Quellen einbezogen."
          : `Neu-Analyse gestartet: ${result.analysis.total} ${result.analysis.total === 1 ? "Quelle" : "Quellen"} in der Warteschlange.`,
      "info"
    );
    if (next) setReanalyzeDialogOpen(false);
  };

  /* --------------------------------- Render -------------------------------- */

  const headerEnabled = Boolean(wikiAutoMaintain || snapshot?.settings.enabled);

  const renderContent = (snap: EntitySnapshot) => {
    const { settings, summary, analysis, migration } = snap;
    const isEnabled = settings.enabled || wikiAutoMaintain;
    const running = analysis.state === "running" || analysis.active;
    const isPaused = isEnabled && analysis.state === "paused";
    const pauseReason = isPaused ? analysis.pauseReason : null;
    const pauseLabel = pauseReason ? PAUSE_LABELS[pauseReason] : null;
    const pauseMessage = isPaused
      ? analysis.error ?? analysis.lastError ?? pauseLabel ?? "Die Analyse ist pausiert."
      : null;
    const progress =
      analysis.total > 0
        ? Math.max(0, Math.min(100, Math.round((analysis.processed / analysis.total) * 100)))
        : 0;
    const resumeAfter = pauseReason === "budget" ? analysis.resumeAfter : null;
    const resumeDue = resumeAfter ? Date.parse(resumeAfter) <= Date.now() : false;
    const externalSelected = snap.effectiveProvider !== "gwdg";
    const selectValue: AiProvider =
      settings.analysisProvider === "gwdg" ||
      settings.externalProviders.includes(settings.analysisProvider)
        ? settings.analysisProvider
        : snap.effectiveProvider;
    const localExcluded = summary.localOnlyExcluded;
    const legacyRemaining = migration.pendingLegacy + migration.recordingsRemaining;
    const anyDialogOpen =
      enableDialogOpen || unlockDialog !== null || reanalyzeDialogOpen;

    const stateText = !isEnabled
      ? "Ausgeschaltet"
      : analysis.state === "paused" && pauseLabel
        ? `Pausiert – ${pauseLabel}`
        : STATE_LABELS[analysis.state];
    const stateColor: "default" | "info" | "warning" | "success" = !isEnabled
      ? "default"
      : analysis.state === "running" || analysis.active
        ? "info"
        : analysis.state === "paused"
          ? "warning"
          : analysis.state === "completed"
            ? "success"
            : "default";

    const pendingWord = summary.pending === 1 ? "Quelle" : "Quellen";
    const totalWord = summary.sourcesTotal === 1 ? "Quelle" : "Quellen";
    const failedWord = summary.failed === 1 ? "Quelle" : "Quellen";
    const legacyWord = legacyRemaining === 1 ? "Alt-Daten-Eintrag" : "Alt-Daten";

    const enableEffort =
      summary.sourcesTotal === 0
        ? "Es sind aktuell keine Quellen einbezogen. Beim Aktivieren wird zunächst nichts gesendet; neue Quellen werden künftig automatisch analysiert."
        : summary.pending > 0
          ? `${summary.sourcesTotal} ${totalWord} ${summary.sourcesTotal === 1 ? "ist" : "sind"} einbezogen, davon ${summary.pending} noch nicht analysiert. Für die ausstehenden Quellen fallen voraussichtlich etwa ${summary.pending} KI-Anfragen an (eine pro Quelle; Wiederholungen bei Fehlern nicht eingerechnet).`
          : `Alle ${summary.sourcesTotal} einbezogenen ${totalWord} ${summary.sourcesTotal === 1 ? "ist" : "sind"} bereits analysiert. Beim Aktivieren wird zunächst nichts gesendet; neue oder geänderte Quellen werden künftig automatisch analysiert.`;

    const currentModelLabel = snap.analysisModel ?? "vom Anbieter festgelegt";

    return (
      <Box sx={{ mt: 2 }} aria-busy={busy !== null}>
        {loadError && (
          <Alert
            severity="error"
            sx={{ mb: 1.5 }}
            onClose={() => setLoadError(null)}
            action={
              <Button
                color="inherit"
                size="small"
                onClick={() => {
                  void loadSnapshot("manual");
                }}
                disabled={loading || refreshing}
              >
                Erneut versuchen
              </Button>
            }
          >
            {loadError}
          </Alert>
        )}
        {pollError && (
          <Alert
            severity="warning"
            sx={{ mb: 1.5 }}
            onClose={() => setPollError(null)}
            action={
              <Button
                color="inherit"
                size="small"
                onClick={() => {
                  void loadSnapshot("manual");
                }}
                disabled={loading || refreshing}
              >
                Erneut versuchen
              </Button>
            }
          >
            Aktualisierung fehlgeschlagen: {pollError}
          </Alert>
        )}
        {actionError && !anyDialogOpen && (
          <Alert severity="error" sx={{ mb: 1.5 }} onClose={() => setActionError(null)}>
            {actionError}
          </Alert>
        )}

        {migration.hint && (
          <Alert
            severity="warning"
            sx={{ mb: 2 }}
            action={
              <Button color="inherit" size="small" href="#vault-migration">
                Migrationszentrum
              </Button>
            }
          >
            {migration.hint}
          </Alert>
        )}

        {!isEnabled && (
          <Alert severity="info" sx={{ mb: 2 }}>
            Die KI-Entitätserkennung ist ausgeschaltet. Es werden keine Quelleninhalte an einen
            KI-Anbieter gesendet. Explizite Marker und manuell angelegte Entitäten bleiben im Wiki
            sichtbar. Mit dem Schalter oben aktivierst du die Erkennung; vorher wird der Umfang
            bestätigt.
          </Alert>
        )}
        {wikiAutoMaintain && (
          <Alert severity="info" sx={{ mb: 2 }}>
            Die KI-Entitätserkennung ist durch „KI-Wiki automatisch pflegen“ aktiviert und läuft
            auf allen Quellen (Notizen, Meditationen, Tagebuch und Vault-Dokumente). Anbieter,
            Modell und Schwellen bleiben wie eingestellt; zum Beenden schaltest du die
            Wiki-Automatik in den Wissens-Einstellungen aus.
          </Alert>
        )}

        <Stack
          direction={{ xs: "column", sm: "row" }}
          spacing={0.75}
          alignItems={{ xs: "flex-start", sm: "center" }}
          flexWrap="wrap"
          useFlexGap
        >
          <Typography variant="body2">
            Aktives Modell: <strong>{currentModelLabel}</strong>{" "}
            <Chip
              size="small"
              variant="outlined"
              label={snap.analysisModelExplicit ? "eigene Wahl" : "Empfehlung / Standard"}
              sx={{ verticalAlign: "middle" }}
            />
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Anbieter: <strong>{providerName(snap.effectiveProvider)}</strong>
          </Typography>
          <Link href="#ai-settings" variant="body2" underline="hover">
            Globale Modellwahl oben
          </Link>
        </Stack>
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5, mb: 2 }}>
          Die Entitätserkennung nutzt das globale Modell des Analyse-Anbieters – hier gibt es
          keinen eigenen Modellschalter. Eine Modelländerung startet keine automatische Neuanalyse.{" "}
          <Link component={RouterLink} to="/wiki?tab=entitaeten" underline="hover">
            Zur Entitäten-Übersicht
          </Link>
        </Typography>

        <Box
          sx={{
            p: 2,
            border: 1,
            borderColor: "divider",
            borderRadius: 2,
            mb: 2.5,
          }}
        >
          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
            <Chip size="small" color={stateColor} label={stateText} />
            {isEnabled && isPaused && pauseReason && pauseLabel && (
              <Chip size="small" color="warning" variant="outlined" label={pauseLabel} />
            )}
            <Chip
              size="small"
              variant="outlined"
              label={`${summary.analyzed} von ${summary.sourcesTotal} Quellen analysiert`}
            />
            {summary.pending > 0 && (
              <Chip size="small" variant="outlined" label={`${summary.pending} ausstehend`} />
            )}
            {summary.failed > 0 && (
              <Chip
                size="small"
                color="error"
                variant="outlined"
                label={`${summary.failed} fehlgeschlagen`}
              />
            )}
            {localExcluded > 0 && (
              <Chip
                size="small"
                variant="outlined"
                label={`${localExcluded} lokal-only ausgeschlossen`}
              />
            )}
          </Stack>

          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.75 }}>
            {analysis.lastCompletedAt
              ? `Zuletzt abgeschlossen: ${formatDateTime(analysis.lastCompletedAt)}`
              : "Noch kein Lauf abgeschlossen."}
            {analysis.startedAt
              ? ` · Lauf gestartet: ${formatDateTime(analysis.startedAt)}`
              : ""}
          </Typography>

          {isPaused && pauseMessage && (
            <Alert
              severity={pauseReason === "cancelled" ? "info" : "warning"}
              sx={{ mt: 1.5 }}
            >
              {pauseMessage}
              {resumeAfter && (
                <Typography variant="body2" sx={{ mt: 0.75 }}>
                  {resumeDue
                    ? "Die automatische Fortsetzung ist fällig und startet in Kürze."
                    : `Automatische Fortsetzung ab ${formatDateTime(resumeAfter)}.`}
                </Typography>
              )}
            </Alert>
          )}
          {isEnabled && analysis.state === "running" && analysis.cancelRequested && analysis.error && (
            <Alert severity="info" sx={{ mt: 1.5 }}>
              {analysis.error}
            </Alert>
          )}

          {analysis.total > 0 && (
            <Box sx={{ mt: 2 }}>
              <Stack
                direction="row"
                spacing={1}
                justifyContent="space-between"
                alignItems="baseline"
              >
                <Typography variant="body2">
                  Fortschritt: {analysis.processed} / {analysis.total} Quellen
                </Typography>
                <Typography
                  variant="body2"
                  color="text.secondary"
                  sx={{ fontVariantNumeric: "tabular-nums" }}
                >
                  {progress} %
                </Typography>
              </Stack>
              <LinearProgress
                variant="determinate"
                value={progress}
                aria-label="Fortschritt der Entitätsanalyse"
                sx={{ mt: 1, height: 8, borderRadius: 4 }}
              />
              <Typography
                variant="caption"
                color="text.secondary"
                display="block"
                sx={{ mt: 0.75 }}
              >
                {analysis.failed} fehlgeschlagen · {analysis.queueRemaining} in der Warteschlange
                {analysis.mode ? ` · ${ANALYSIS_MODE_LABELS[analysis.mode]}` : ""}
              </Typography>
            </Box>
          )}

          {analysis.currentPath && (
            <Typography
              variant="caption"
              color="text.secondary"
              component="div"
              sx={{ mt: 1, overflowWrap: "anywhere" }}
            >
              Aktuelle Quelle:{" "}
              <Box component="span" sx={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" }}>
                {analysis.currentPath}
              </Box>
            </Typography>
          )}

          {isEnabled && (
            <>
              {!running && analysis.state !== "paused" && summary.pending > 0 && (
                <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
                  {summary.pending} ausstehende {pendingWord} werden automatisch analysiert.
                </Typography>
              )}
              <Stack
                direction="row"
                spacing={1}
                alignItems="center"
                flexWrap="wrap"
                useFlexGap
                sx={{ mt: 2 }}
              >
                {running && (
                  <Button
                    variant="outlined"
                    color="warning"
                    startIcon={<StopIcon />}
                    onClick={handleCancel}
                    loading={busy === "cancel"}
                    disabled={busy !== null || analysis.cancelRequested}
                  >
                    {analysis.cancelRequested ? "Abbruch angefordert…" : "Abbrechen"}
                  </Button>
                )}
                {isPaused && (
                  <Button
                    variant="contained"
                    startIcon={<PlayArrowIcon />}
                    onClick={handleContinue}
                    loading={busy === "continue"}
                    disabled={busy !== null}
                  >
                    Weiter
                  </Button>
                )}
                {summary.failed > 0 && (
                  <Button
                    variant="outlined"
                    startIcon={<ReplayIcon />}
                    onClick={handleRetryFailed}
                    loading={busy === "retry"}
                    disabled={busy !== null}
                  >
                    Fehlgeschlagene erneut versuchen
                  </Button>
                )}
                <Button
                  variant="outlined"
                  color="warning"
                  startIcon={<RefreshIcon />}
                  onClick={openReanalyzeDialog}
                  disabled={busy !== null || running || summary.sourcesTotal === 0}
                >
                  Alles neu analysieren
                </Button>
              </Stack>
            </>
          )}
        </Box>

        <Divider sx={{ my: 2.5 }} />

        <Typography variant="subtitle1" fontWeight={600} gutterBottom>
          Anbieter &amp; Datenumfang
        </Typography>
        <FormControl
          size="small"
          sx={{ minWidth: { xs: "100%", sm: 340 }, maxWidth: "100%" }}
          disabled={busy !== null || loading}
        >
          <InputLabel id="entity-provider-label">Anbieter für die Entitätserkennung</InputLabel>
          <Select
            labelId="entity-provider-label"
            id="entity-provider-select"
            label="Anbieter für die Entitätserkennung"
            value={selectValue}
            onChange={(event) => handleProviderChange(event.target.value as AiProvider)}
          >
            {PROVIDERS.map((provider) => {
              const locked =
                provider !== "gwdg" && !settings.externalProviders.includes(provider);
              return (
                <MenuItem key={provider} value={provider} disabled={locked}>
                  {providerName(provider)}
                  {locked ? " (gesperrt – zuerst freischalten)" : ""}
                </MenuItem>
              );
            })}
          </Select>
          <FormHelperText>
            Standard ist GWDG. Externe Anbieter sind gesperrt, bis du sie unten ausdrücklich
            freischaltest.
          </FormHelperText>
        </FormControl>

        {snap.providerFallback && (
          <Alert
            severity="warning"
            sx={{ mt: 1.5 }}
            action={
              <Button
                color="inherit"
                size="small"
                onClick={handleResetProvider}
                disabled={busy !== null}
              >
                Auf GWDG zurücksetzen
              </Button>
            }
          >
            Der gespeicherte Analyse-Anbieter ist nicht freigeschaltet; die Analyse verwendet
            GWDG. Wähle einen freigeschalteten Anbieter oder setze die Auswahl auf GWDG zurück.
          </Alert>
        )}

        {!snap.providerHasKey && (
          <Alert
            severity="warning"
            sx={{ mt: 1.5 }}
            action={
              <Button color="inherit" size="small" href="#ai-settings">
                Zum KI-Schlüssel
              </Button>
            }
          >
            Für {providerName(snap.effectiveProvider)} ist kein Schlüssel hinterlegt. Bitte
            speichere oben im Abschnitt „KI“ einen Schlüssel; ohne Schlüssel kann die Analyse
            nicht starten.
          </Alert>
        )}

        <Typography variant="subtitle2" fontWeight={600} sx={{ mt: 2.5, mb: 0.5 }}>
          Externe Anbieter freischalten
        </Typography>
        <Stack>
          {EXTERNAL_PROVIDERS.map((provider) => (
            <FormControlLabel
              key={provider}
              control={
                <Switch
                  checked={settings.externalProviders.includes(provider)}
                  onChange={(event) => requestUnlock(provider, event.target.checked)}
                  disabled={busy !== null}
                  inputProps={{
                    "aria-label": `${providerName(provider)} für die Entitätserkennung freischalten`,
                  }}
                />
              }
              label={`${providerName(provider)} freischalten`}
            />
          ))}
        </Stack>
        <Alert severity="warning" variant="outlined" sx={{ mt: 1 }}>
          <strong>Externe Freigabe:</strong> Wenn du Google Gemini oder DeepSeek freischaltest und
          auswählst, werden die einbezogenen Quelleninhalte zur Entitätserkennung an den jeweiligen
          Anbieter übertragen und verlassen dein Homelab. Die Freigabe gilt nur für die
          Entitätserkennung; dein Standardanbieter bleibt unverändert.
        </Alert>

        <Divider sx={{ my: 2.5 }} />

        <Typography variant="subtitle2" fontWeight={600} gutterBottom>
          Lokal-only Quellen
        </Typography>
        <FormControlLabel
          control={
            <Switch
              checked={settings.includeLocalOnly}
              onChange={(event) => {
                void handleIncludeLocalOnly(event.target.checked);
              }}
              disabled={busy !== null}
            />
          }
          label="Lokal-only Quellen einbeziehen"
        />
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
          Standardmäßig aus: Quellen mit der Kennzeichnung „nur lokal“ bleiben von der
          Entitätserkennung ausgeschlossen
          {localExcluded > 0
            ? ` (aktuell ${localExcluded} ${localExcluded === 1 ? "Quelle" : "Quellen"})`
            : ""}
          . Die Einstellung gilt auch für die Wissens-KI (Auswertung aller Quellen im Abschnitt
          „Wissen &amp; Mitschnitte“) – beide Schalter steuern denselben Wert.
        </Typography>
        <Alert severity="warning" variant="outlined">
          <strong>Datenschutz:</strong> Mit dem Einschalten werden auch lokal-only Inhalte an den
          Analyse-Anbieter übertragen. Diese Einstellung gilt für die Entitätserkennung und die
          Wissens-KI (Auswertung aller Quellen); die Audio-Privatsphäre-Grenze der Transkription bleibt
          unberührt.
        </Alert>
        {settings.includeLocalOnly &&
          (externalSelected ? (
            <Alert severity="warning" sx={{ mt: 1 }}>
              Lokal-only Quellen werden jetzt für Entitätserkennung und KI-Auswertung an{" "}
              {providerName(snap.effectiveProvider)} übertragen und verlassen damit dein Homelab.
            </Alert>
          ) : (
            <Alert severity="info" sx={{ mt: 1 }}>
              Lokal-only Quellen werden jetzt in Analyse und KI-Auswertung einbezogen und an die
              GWDG Academic Cloud (SAIA) übertragen.
            </Alert>
          ))}

        <Divider sx={{ my: 2.5 }} />

        <Typography variant="subtitle1" fontWeight={600} gutterBottom>
          Schwellen
        </Typography>
        <Box
          sx={{
            display: "grid",
            gap: 2,
            gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" },
          }}
        >
          <TextField
            id="entity-auto-threshold"
            label="Automatik-Schwelle (%)"
            type="number"
            size="small"
            value={thresholdDraft?.auto ?? ""}
            onChange={(event) =>
              setThresholdDraft((draft) => ({
                auto: event.target.value,
                question: draft?.question ?? String(snap.settings.questionThreshold),
              }))
            }
            disabled={busy !== null}
            error={Boolean(autoError)}
            helperText={
              autoError ?? "Ab diesem Konfidenzwert werden Entitäten automatisch übernommen."
            }
            inputProps={{ min: 1, max: 100, step: 1, inputMode: "numeric" }}
          />
          <TextField
            id="entity-question-threshold"
            label="Rückfrage-Schwelle (%)"
            type="number"
            size="small"
            value={thresholdDraft?.question ?? ""}
            onChange={(event) =>
              setThresholdDraft((draft) => ({
                auto: draft?.auto ?? String(snap.settings.autoThreshold),
                question: event.target.value,
              }))
            }
            disabled={busy !== null}
            error={Boolean(questionError)}
            helperText={
              questionError ??
              "Ab diesem Wert entstehen Rückfrage-Karten; darunter wird ein Kandidat verworfen."
            }
            inputProps={{ min: 1, max: 100, step: 1, inputMode: "numeric" }}
          />
        </Box>
        <Alert severity="info" variant="outlined" sx={{ mt: 1.5 }}>
          Gilt nur für künftige Analysen; offene Karten bleiben. Die Automatik-Schwelle muss größer
          als die Rückfrage-Schwelle sein (Standard: 80 / 40).
        </Alert>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ mt: 1.5 }}
        >
          <Button
            variant="contained"
            size="small"
            onClick={() => {
              void handleSaveThresholds();
            }}
            loading={busy === "thresholds"}
            disabled={busy !== null || !thresholdsDirty || !thresholdsValid}
          >
            Schwellen speichern
          </Button>
          {thresholdsDirty && (
            <Typography variant="caption" color="text.secondary">
              Ungespeicherte Änderungen
            </Typography>
          )}
        </Stack>

        {/* ----------------------------- Dialoge ----------------------------- */}

        <Dialog
          open={enableDialogOpen}
          onClose={closeEnableDialog}
          fullWidth
          maxWidth="sm"
          aria-labelledby="entity-enable-dialog-title"
        >
          <DialogTitle id="entity-enable-dialog-title">
            KI-Entitätserkennung aktivieren?
          </DialogTitle>
          <DialogContent>
            <DialogContentText>
              Mit dem Aktivieren werden Quelleninhalte zur Entitätserkennung an den
              Analyse-Anbieter übertragen.
            </DialogContentText>
            <Typography variant="body2" sx={{ mt: 1.5 }}>
              <strong>Anbieter:</strong> {providerName(snap.effectiveProvider)} ·{" "}
              <strong>Modell:</strong> {currentModelLabel}
            </Typography>

            <Alert severity="info" variant="outlined" sx={{ mt: 1.5 }}>
              <Typography variant="body2">
                <strong>Umfang:</strong> {enableEffort}
              </Typography>
              {summary.failed > 0 && (
                <Typography variant="body2" sx={{ mt: 0.75 }}>
                  {summary.failed} zuvor fehlgeschlagene {failedWord} werden nicht automatisch
                  erneut versucht; dafür gibt es den Button „Fehlgeschlagene erneut versuchen“.
                </Typography>
              )}
              {localExcluded > 0 && (
                <Typography variant="body2" sx={{ mt: 0.75 }}>
                  {localExcluded} lokal-only {localExcluded === 1 ? "Quelle bleibt" : "Quellen bleiben"}{" "}
                  ausgeschlossen (Schalter „Lokal-only Quellen einbeziehen“).
                </Typography>
              )}
              {legacyRemaining > 0 && (
                <Typography variant="body2" sx={{ mt: 0.75 }}>
                  {legacyRemaining} {legacyWord} sind noch nicht im Vault und werden nicht
                  berücksichtigt.
                </Typography>
              )}
              <Typography variant="body2" sx={{ mt: 0.75 }}>
                Die Analyse läuft im Hintergrund und kann bei vielen Quellen längere Zeit dauern.
                Tagesbudget und Drosselung des Servers begrenzen die Anfragen; bei erreichtem
                Budget pausiert sie und läuft automatisch weiter.
              </Typography>
            </Alert>

            <Alert severity={externalSelected ? "warning" : "info"} sx={{ mt: 1.5 }}>
              {externalSelected ? (
                <>
                  Der Anbieter {providerName(snap.effectiveProvider)} ist extern: Die ausgewählten
                  Quelleninhalte verlassen dein Homelab und werden an{" "}
                  {providerName(snap.effectiveProvider)} übertragen.
                </>
              ) : (
                <>
                  Die ausgewählten Quelleninhalte werden an{" "}
                  {providerName(snap.effectiveProvider)} übertragen.
                </>
              )}{" "}
              Mit dem Aktivieren stimmst du dieser Übertragung zu.
            </Alert>

            {!snap.providerHasKey && (
              <Alert
                severity="error"
                sx={{ mt: 1.5 }}
                action={
                  <Button color="inherit" size="small" href="#ai-settings">
                    Zum KI-Schlüssel
                  </Button>
                }
              >
                Für {providerName(snap.effectiveProvider)} ist kein Schlüssel hinterlegt. Bitte
                hinterlege zuerst oben im Abschnitt „KI“ einen Schlüssel; ohne Schlüssel kann die
                Erkennung nicht starten.
              </Alert>
            )}
            {actionError && (
              <Alert severity="error" sx={{ mt: 1.5 }} onClose={() => setActionError(null)}>
                {actionError}
              </Alert>
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={closeEnableDialog} disabled={busy === "enable"}>
              Abbrechen
            </Button>
            <Button
              variant="contained"
              onClick={() => {
                void handleConfirmEnable();
              }}
              loading={busy === "enable"}
              disabled={busy !== null || !snap.providerHasKey}
            >
              Aktivieren und starten
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={unlockDialog !== null}
          onClose={closeUnlockDialog}
          fullWidth
          maxWidth="sm"
          aria-labelledby="entity-unlock-dialog-title"
        >
          {unlockDialog && (
            <>
              <DialogTitle id="entity-unlock-dialog-title">
                {unlockDialog.next
                  ? `${providerName(unlockDialog.provider)} freischalten?`
                  : `Freigabe für ${providerName(unlockDialog.provider)} entfernen?`}
              </DialogTitle>
              <DialogContent>
                {unlockDialog.next ? (
                  <>
                    <Alert severity="warning" sx={{ mb: 1.5 }}>
                      Nach der Freischaltung und Auswahl werden die einbezogenen Quelleninhalte zur
                      Entitätserkennung an {providerName(unlockDialog.provider)} übertragen und
                      verlassen dein Homelab.
                    </Alert>
                    <Typography variant="body2" color="text.secondary">
                      Die Freigabe gilt nur für die Entitätserkennung. Dein Standardanbieter für
                      andere KI-Funktionen bleibt unverändert. Du kannst die Freigabe jederzeit
                      wieder entfernen.
                    </Typography>
                  </>
                ) : (
                  <>
                    <Typography variant="body2">
                      {providerName(unlockDialog.provider)} kann anschließend nicht mehr als
                      Analyse-Anbieter für die Entitätserkennung gewählt werden.
                    </Typography>
                    {snap.effectiveProvider === unlockDialog.provider && (
                      <Alert severity="warning" sx={{ mt: 1.5 }}>
                        {providerName(unlockDialog.provider)} ist aktuell als Analyse-Anbieter
                        gewählt. Die Auswahl wird auf GWDG zurückgesetzt
                        {snap.settings.enabled
                          ? "; eine laufende Analyse pausiert. Bereits analysierte Quellen bleiben erhalten."
                          : "."}
                      </Alert>
                    )}
                  </>
                )}
                {actionError && (
                  <Alert severity="error" sx={{ mt: 1.5 }} onClose={() => setActionError(null)}>
                    {actionError}
                  </Alert>
                )}
              </DialogContent>
              <DialogActions>
                <Button onClick={closeUnlockDialog} disabled={busy === "unlock"}>
                  Abbrechen
                </Button>
                <Button
                  variant="contained"
                  color="warning"
                  onClick={() => {
                    void handleConfirmUnlock();
                  }}
                  loading={busy === "unlock"}
                  disabled={busy !== null}
                >
                  {unlockDialog.next ? "Freischalten" : "Freigabe entfernen"}
                </Button>
              </DialogActions>
            </>
          )}
        </Dialog>

        <Dialog
          open={reanalyzeDialogOpen}
          onClose={closeReanalyzeDialog}
          fullWidth
          maxWidth="sm"
          aria-labelledby="entity-reanalyze-dialog-title"
        >
          <DialogTitle id="entity-reanalyze-dialog-title">Alles neu analysieren?</DialogTitle>
          <DialogContent>
            <DialogContentText>
              Alle {summary.sourcesTotal} einbezogenen {totalWord} werden erneut an{" "}
              {providerName(snap.effectiveProvider)} gesendet. Das sind voraussichtlich etwa{" "}
              {summary.sourcesTotal} KI-Anfragen und kann je nach Anzahl und Modell längere Zeit
              dauern.
            </DialogContentText>
            <Alert severity="info" sx={{ mt: 1.5 }}>
              Bestehende KI-Erwähnungen werden je Quelle neu ausgewertet; explizite Marker,
              manuelle Einträge, Merges, Umbenennungen, Trennungen, Ignorierungen und offene
              Fragen bleiben erhalten und werden um neue Vorkommen ergänzt. Tagesbudget und
              Drosselung gelten weiterhin; bei erreichtem Budget pausiert die Analyse und läuft
              automatisch weiter.
            </Alert>
            {localExcluded > 0 && (
              <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
                {localExcluded} lokal-only {localExcluded === 1 ? "Quelle bleibt" : "Quellen bleiben"}{" "}
                ausgeschlossen.
              </Typography>
            )}
            {actionError && (
              <Alert severity="error" sx={{ mt: 1.5 }} onClose={() => setActionError(null)}>
                {actionError}
              </Alert>
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={closeReanalyzeDialog} disabled={busy === "reanalyze"}>
              Abbrechen
            </Button>
            <Button
              variant="contained"
              color="warning"
              onClick={() => {
                void handleReanalyze();
              }}
              loading={busy === "reanalyze"}
              disabled={busy !== null || summary.sourcesTotal === 0}
            >
              Alles neu analysieren
            </Button>
          </DialogActions>
        </Dialog>
      </Box>
    );
  };

  return (
    <Paper
      component="section"
      id="entity-recognition"
      aria-labelledby="entity-recognition-title"
      variant="outlined"
      sx={{ p: { xs: 2, sm: 3 }, mb: 3, scrollMarginTop: "84px" }}
    >
      <Stack
        direction={{ xs: "column", sm: "row" }}
        spacing={1.5}
        justifyContent="space-between"
        alignItems={{ xs: "flex-start", sm: "flex-start" }}
        useFlexGap
      >
        <Box sx={{ minWidth: 0 }}>
          <Typography id="entity-recognition-title" variant="h6">
            KI-Entitätserkennung
          </Typography>
          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ mt: 0.75, maxWidth: 620, lineHeight: 1.6 }}
          >
            Optional und standardmäßig aus: TaskMaster lässt Personen, Themen, Orte und
            Organisationen aus deinen Quellen (Notizen, Meditationen, Tagebuch-Einträge/-Antworten
            und Vault-Dokumente) mit Konfidenzwerten extrahieren. Explizite Marker und manuell
            angelegte Entitäten funktionieren unabhängig davon. Ergebnisse erscheinen im Wiki
            unter „Entitäten“.
          </Typography>
        </Box>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ flexShrink: 0 }}
        >
          {snapshot && (
            <Button
              size="small"
              variant="outlined"
              startIcon={
                refreshing ? (
                  <CircularProgress size={14} color="inherit" />
                ) : (
                  <RefreshIcon />
                )
              }
              onClick={() => {
                void loadSnapshot("manual");
              }}
              disabled={loading || refreshing || busy !== null}
              aria-label="Status der Entitätserkennung aktualisieren"
            >
              Aktualisieren
            </Button>
          )}
          <FormControlLabel
            control={
              <Switch
                checked={headerEnabled}
                onChange={(event) => handleEnableToggle(event.target.checked)}
                disabled={wikiAutoMaintain || !snapshot || loading || busy !== null}
                inputProps={{ "aria-label": "KI-Entitätserkennung aktivieren" }}
              />
            }
            label={
              wikiAutoMaintain
                ? "Aktiviert (KI-Wiki-Automatik)"
                : headerEnabled
                  ? "Aktiviert"
                  : "Aktivieren"
            }
            sx={{ m: 0 }}
          />
        </Stack>
      </Stack>
      {wikiAutoMaintain && (
        <Typography
          variant="caption"
          color="text.secondary"
          display="block"
          sx={{ mt: 1, textAlign: { xs: "left", sm: "right" } }}
        >
          Wird durch „KI-Wiki automatisch pflegen“ aktiviert.{" "}
          <Link href="#knowledge-settings" underline="hover">
            Zu den Wissens-Einstellungen
          </Link>
        </Typography>
      )}

      {loading && !snapshot ? (
        <Stack direction="row" spacing={1.5} alignItems="center" sx={{ mt: 2 }}>
          <CircularProgress size={18} aria-label="Status der Entitätserkennung wird geladen" />
          <Typography variant="body2" color="text.secondary">
            Status der Entitätserkennung wird geladen…
          </Typography>
        </Stack>
      ) : !snapshot ? (
        loadError ? (
          <Alert
            severity="error"
            sx={{ mt: 2 }}
            action={
              <Button
                color="inherit"
                size="small"
                onClick={retryLoad}
                loading={loading}
                disabled={loading}
              >
                Erneut versuchen
              </Button>
            }
          >
            {loadError}
          </Alert>
        ) : null
      ) : (
        renderContent(snapshot)
      )}
    </Paper>
  );
}
