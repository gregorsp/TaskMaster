import { useCallback, useEffect, useRef, useState } from "react";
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
  FormControlLabel,
  LinearProgress,
  Paper,
  Radio,
  RadioGroup,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
} from "@mui/material";
import { useNotify } from "../../context/NotifyContext";
import {
  abortVaultMigration,
  cleanupVaultLegacy,
  getVaultMigrationStatus,
  getVaultStatus,
  rebuildVaultIndex,
  startVaultMigration,
  updateVaultMigrationMode,
  verifyVault,
  type VaultCleanupResult,
  type VaultMigrationMode,
  type VaultMigrationStatus,
  type VaultStatus,
  type VaultVerifyResult,
} from "../../api/vaultApi";

const POLL_INTERVAL_MS = 750;
const STATUS_FALLBACK = "Vault-Status konnte nicht geladen werden.";

interface ApiErrorInfo {
  status?: number;
  code?: string;
  message: string;
}

/** Fehlermeldung aus der einheitlichen API-Antwort `{ error: { code, message } }` lesen. */
function parseApiError(err: unknown, fallback: string): ApiErrorInfo {
  const response = (
    err as
      | { response?: { status?: number; data?: { error?: { code?: string; message?: string } } } }
      | null
      | undefined
  )?.response;
  const apiError = response?.data?.error;
  return {
    status: response?.status,
    code: apiError?.code,
    message: apiError?.message?.trim() || fallback,
  };
}

function countLabel(value: number, singular: string, plural: string): string {
  return `${value} ${value === 1 ? singular : plural}`;
}

function describeIndex(index: VaultStatus["index"] | undefined): string {
  const documents = index?.documents ?? 0;
  let modes: string;
  if (index?.ftsEnabled && index?.vectorEnabled) modes = "FTS5 + Vektor verfügbar";
  else if (index?.ftsEnabled) modes = "nur FTS5";
  else if (index?.vectorEnabled) modes = "Vektor verfügbar (FTS5 aus)";
  else modes = "weder FTS5 noch Vektor verfügbar";
  return `Index: ${documents} Dokumente · ${modes}${index?.exists ? "" : " · nicht aufgebaut"}`;
}

function describeCleanup(result: VaultCleanupResult | null | undefined): string {
  const deleted = result?.deleted;
  const cleaned = result?.cleaned ?? 0;
  const skipped = result?.skippedWithRecordings ?? 0;
  const skippedUnverified = result?.skippedUnverified ?? 0;
  const parts = [
    countLabel(deleted?.notes ?? 0, "Notiz", "Notizen"),
    countLabel(deleted?.journalEntries ?? 0, "Tagebucheintrag", "Tagebucheinträge"),
    countLabel(deleted?.journalAnswers ?? 0, "Tagebuch-Antwort", "Tagebuch-Antworten"),
    countLabel(deleted?.meditationSessions ?? 0, "Meditation", "Meditationen"),
    countLabel(deleted?.meditationComments ?? 0, "Kommentar", "Kommentare"),
  ];
  const skippedNote =
    skipped > 0
      ? ` ${countLabel(skipped, "Eintrag", "Einträge")} mit Aufnahmen ${skipped === 1 ? "blieb" : "blieben"} erhalten.`
      : "";
  const unverifiedNote =
    skippedUnverified > 0
      ? ` ${countLabel(skippedUnverified, "Eintrag", "Einträge")} ${skippedUnverified === 1 ? "wurde" : "wurden"} wegen fehlgeschlagener Integritätsprüfung nicht gelöscht.`
      : "";
  return `${countLabel(cleaned, "Eintrag", "Einträge")} bereinigt (${parts.join(", ")}).${skippedNote}${unverifiedNote}`;
}

/**
 * Einstellungen für den privaten Vault: Status, Integritätsprüfung und das
 * Migrationszentrum für den Umzug der Alt-Daten in den Vault.
 */
export function VaultMigrationSection() {
  const notify = useNotify();

  const [status, setStatus] = useState<VaultMigrationStatus | null>(null);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [modeSaving, setModeSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [rebuildingIndex, setRebuildingIndex] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<VaultVerifyResult | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [cleaningUp, setCleaningUp] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<VaultCleanupResult | null>(null);

  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** Lädt Vault-Status und Migrationsstatus gemeinsam (Initialanzeige, Refresh, nach Aktionen). */
  const refreshAll = useCallback(async () => {
    const [migrationResult, vaultResult] = await Promise.allSettled([
      getVaultMigrationStatus(),
      getVaultStatus(),
    ]);
    if (!mountedRef.current) return;

    let firstError: unknown = null;
    if (migrationResult.status === "fulfilled") {
      setStatus(migrationResult.value);
    } else {
      firstError = migrationResult.reason;
    }
    if (vaultResult.status === "fulfilled") {
      setVaultStatus(vaultResult.value);
    } else if (firstError === null) {
      firstError = vaultResult.reason;
    }
    if (firstError !== null) {
      setLoadError(parseApiError(firstError, STATUS_FALLBACK).message);
    } else {
      setLoadError(null);
    }
    setLoading(false);
  }, []);

  /** Während eines Laufs wird nur der Migrationsstatus abgefragt; nach dem Ende auch der Vault-Status. */
  const refreshMigrationForPoll = useCallback(async () => {
    try {
      const migration = await getVaultMigrationStatus();
      if (!mountedRef.current) return;
      setStatus(migration);
      setLoadError(null);
      if (migration?.running) return;

      // Der Lauf ist beendet: Einträge, Index und Git-Kennzahlen nachziehen.
      try {
        const vault = await getVaultStatus();
        if (mountedRef.current) setVaultStatus(vault);
      } catch (err) {
        if (mountedRef.current) {
          setLoadError(parseApiError(err, STATUS_FALLBACK).message);
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setLoadError(
        parseApiError(err, "Migrationsstatus konnte nicht aktualisiert werden.").message
      );
    }
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const running = Boolean(status?.running);

  // Solange ein Lauf aktiv ist (auch direkt nach dem Start), alle 750 ms nachfragen.
  // Rekursives setTimeout statt setInterval, damit sich langsame Antworten nicht überholen.
  useEffect(() => {
    if (!running) return;

    let cancelled = false;
    let timer: number | undefined;

    const tick = async () => {
      if (cancelled) return;
      await refreshMigrationForPoll();
      if (cancelled) return;
      timer = window.setTimeout(() => {
        void tick();
      }, POLL_INTERVAL_MS);
    };

    timer = window.setTimeout(() => {
      void tick();
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [running, refreshMigrationForPoll]);

  const run = status?.run ?? null;
  const domains = status?.domains ?? [];
  const totals = status?.totals;
  const totalCount = totals?.total ?? 0;
  const inVaultCount = totals?.inVault ?? 0;
  const remainingCount = totals?.remaining ?? 0;
  const errorCount = totals?.errors ?? 0;
  const cleanedCount = totals?.cleaned ?? 0;
  const deferredCount = totals?.deferred ?? 0;
  const migratable = Math.max(0, remainingCount - deferredCount);
  const cleanable = Math.max(0, inVaultCount - cleanedCount);
  const mode: VaultMigrationMode = status?.mode === "auto" ? "auto" : "manual";
  const recordingsTotal = status?.recordings?.total ?? 0;
  const recordingsMigrated = status?.recordings?.migrated ?? 0;
  const recordingsRemaining = status?.recordings?.remaining ?? 0;
  const canStartMigration = migratable > 0 || recordingsRemaining > 0;

  const activeRun = running ? run : null;
  const activeProcessed = activeRun?.processed ?? 0;
  const activeTotal = activeRun?.total ?? 0;
  const activeMigrated = activeRun?.migrated ?? 0;
  const activeSkipped = activeRun?.skipped ?? 0;
  const activeFailed = activeRun?.failed ?? 0;
  const progressValue =
    activeTotal > 0 ? Math.min(100, Math.max(0, (activeProcessed / activeTotal) * 100)) : 0;

  const loadingAny = loading || refreshing;

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await refreshAll();
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  };

  const handleModeChange = async (nextMode: VaultMigrationMode) => {
    if (modeSaving || nextMode === mode) return;
    setModeSaving(true);
    try {
      const saved = await updateVaultMigrationMode(nextMode);
      if (!mountedRef.current) return;
      const savedMode: VaultMigrationMode =
        saved?.mode === "auto" || saved?.mode === "manual" ? saved.mode : nextMode;
      setStatus((prev) => (prev ? { ...prev, mode: savedMode } : prev));
      notify(
        savedMode === "auto"
          ? "Migrationsmodus gespeichert: automatisch im Hintergrund"
          : "Migrationsmodus gespeichert: nur auf Klick",
        "success"
      );
      await refreshAll();
    } catch (err) {
      if (!mountedRef.current) return;
      notify(
        parseApiError(err, "Migrationsmodus konnte nicht gespeichert werden.").message,
        "error"
      );
    } finally {
      if (mountedRef.current) setModeSaving(false);
    }
  };

  const handleStart = async () => {
    if (starting || running || !canStartMigration || cleaningUp || modeSaving) return;
    setStarting(true);
    try {
      const result = await startVaultMigration();
      if (!mountedRef.current) return;
      const startedRun = result?.run ?? null;
      // Sofort auf „läuft“ setzen, damit das Polling auch dann startet, wenn der
      // erste Statusabruf den Lauf noch nicht als laufend meldet.
      setStatus((prev) => (prev ? { ...prev, running: true, run: startedRun ?? prev.run } : prev));
      if (!status) await refreshAll();
      notify("Migration gestartet", "success");
    } catch (err) {
      if (!mountedRef.current) return;
      const apiError = parseApiError(err, "Migration konnte nicht gestartet werden.");
      if (apiError.status === 409) {
        // Es läuft bereits ein Lauf: Status nachziehen und weiter pollen, bis er endet.
        setStatus((prev) => (prev ? { ...prev, running: true } : prev));
        notify("Eine Migration läuft bereits.", "info");
        await refreshAll();
      } else {
        notify(apiError.message, "error");
      }
    } finally {
      if (mountedRef.current) setStarting(false);
    }
  };

  const handleAbort = async () => {
    if (aborting) return;
    setAborting(true);
    try {
      const result = await abortVaultMigration();
      if (!mountedRef.current) return;
      if (result?.aborted === false) {
        notify("Es läuft derzeit keine Migration.", "info");
      } else {
        notify("Abbruch angefordert – bereits migrierte Einträge bleiben im Vault.", "info");
      }
      // Das Polling läuft weiter, bis der Status nicht mehr „running“ meldet.
    } catch (err) {
      if (!mountedRef.current) return;
      notify(parseApiError(err, "Migration konnte nicht abgebrochen werden.").message, "error");
    } finally {
      if (mountedRef.current) setAborting(false);
    }
  };

  const handleRebuildIndex = async () => {
    if (rebuildingIndex || loading || refreshing) return;
    setRebuildingIndex(true);
    try {
      const result = await rebuildVaultIndex();
      if (!mountedRef.current) return;
      const documents = result?.documents ?? 0;
      const modes = result?.vectorEnabled ? "FTS5 + Vektor" : "nur FTS5";
      notify(`Suchindex neu aufgebaut: ${documents} Dokumente (${modes})`, "success");
      await refreshAll();
    } catch (err) {
      if (!mountedRef.current) return;
      notify(
        parseApiError(err, "Suchindex konnte nicht neu aufgebaut werden.").message,
        "error"
      );
    } finally {
      if (mountedRef.current) setRebuildingIndex(false);
    }
  };

  const handleVerify = async () => {
    if (verifying || loading || refreshing) return;
    setVerifying(true);
    setVerifyResult(null);
    try {
      const result = await verifyVault();
      if (!mountedRef.current) return;
      setVerifyResult(result ?? null);
      if (result?.ok) {
        notify(`Integrität geprüft: ${result?.checked ?? 0} Einträge in Ordnung.`, "success");
      } else {
        notify("Integritätsprüfung hat Abweichungen oder fehlende Dateien gefunden.", "warning");
      }
    } catch (err) {
      if (!mountedRef.current) return;
      notify(parseApiError(err, "Integrität konnte nicht geprüft werden.").message, "error");
    } finally {
      if (mountedRef.current) setVerifying(false);
    }
  };

  const handleCleanup = async () => {
    if (cleaningUp || running || cleanable <= 0 || modeSaving) return;
    setCleanupOpen(false);
    setCleanupResult(null);
    setCleaningUp(true);
    try {
      const result = await cleanupVaultLegacy();
      if (!mountedRef.current) return;
      setCleanupResult(result ?? null);
      const cleaned = result?.cleaned ?? 0;
      notify(
        cleaned > 0
          ? `Altbestand gelöscht: ${countLabel(cleaned, "Eintrag", "Einträge")} bereinigt`
          : "Kein Altbestand zum Löschen gefunden",
        cleaned > 0 ? "success" : "info"
      );
      await refreshAll();
    } catch (err) {
      if (!mountedRef.current) return;
      const apiError = parseApiError(err, "Altbestand konnte nicht gelöscht werden.");
      notify(apiError.message, "error");
      if (apiError.status === 409) await refreshAll();
    } finally {
      if (mountedRef.current) setCleaningUp(false);
    }
  };

  const runFailedCount = run?.failed ?? 0;

  return (
    <Paper id="vault-migration" sx={{ p: 3, mb: 3, scrollMarginTop: "84px" }} variant="outlined">
      <Typography variant="h6" gutterBottom>
        Privater Vault
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Dein persönlicher Vault ist ausschließlich für dich als angemeldeten Nutzer sichtbar: Es gibt
        keinen Admin-Zugriff, und der normale Login genügt. Die Rohdaten sind unveränderlich
        (Write-once, SHA-256). Wiki und Reviews sind Git-versioniert; der Suchindex bleibt lokal und
        lässt sich jederzeit aus den Dateien neu aufbauen.
      </Typography>

      {loadError && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {loadError}
        </Alert>
      )}

      <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mb: 1.5 }}>
        {vaultStatus ? (
          <>
            <Chip
              size="small"
              variant="outlined"
              label={`Einträge im Vault: ${vaultStatus.entries ?? 0}`}
            />
            <Chip size="small" variant="outlined" label={describeIndex(vaultStatus.index)} />
            <Chip
              size="small"
              variant="outlined"
              label={`Git-Commits: ${vaultStatus.git?.commits ?? 0}`}
            />
          </>
        ) : loadingAny ? (
          <>
            <CircularProgress size={16} aria-label="Vault-Status wird geladen" />
            <Typography variant="body2" color="text.secondary">
              Vault-Status wird geladen …
            </Typography>
          </>
        ) : (
          <Typography variant="body2" color="text.secondary">
            Vault-Status nicht verfügbar.
          </Typography>
        )}
      </Stack>

      <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ mb: 2 }}>
        <Button
          size="small"
          variant="outlined"
          onClick={() => {
            void handleRefresh();
          }}
          loading={refreshing}
          disabled={loading || refreshing}
        >
          Status aktualisieren
        </Button>
        <Button
          size="small"
          variant="outlined"
          onClick={() => {
            void handleRebuildIndex();
          }}
          loading={rebuildingIndex}
          disabled={loading || refreshing || rebuildingIndex}
        >
          Index neu aufbauen
        </Button>
        <Button
          size="small"
          variant="outlined"
          onClick={() => {
            void handleVerify();
          }}
          loading={verifying}
          disabled={loading || refreshing || verifying}
        >
          Integrität prüfen
        </Button>
      </Stack>

      {verifyResult && (
        <Alert
          severity={verifyResult.ok ? "success" : "error"}
          sx={{ mb: 2 }}
          onClose={() => setVerifyResult(null)}
        >
          {verifyResult.ok
            ? `Integrität geprüft: ${verifyResult.checked ?? 0} Einträge in Ordnung.`
            : `Integrität geprüft: ${verifyResult.checked ?? 0} Einträge – ${
                verifyResult.mismatches?.length ?? 0
              } Abweichungen, ${verifyResult.missing?.length ?? 0} fehlende Dateien.`}
        </Alert>
      )}

      <Divider sx={{ my: 2 }} />

      <Typography variant="subtitle1" fontWeight={600} gutterBottom>
        Migrationszentrum
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Die Migration kopiert Alt-Daten aus Notizen, Tagebuch und Meditation in unveränderliche
        Vault-Dateien. Alt-Daten werden nach verifizierter Migration aus den alten Ansichten
        ausgeblendet und können erst danach in einem bewussten zweiten Schritt endgültig gelöscht
        werden. Standard ist „Nur auf Klick (empfohlen)“; bei „Automatisch im Hintergrund“ läuft die
        Migration für dich im Hintergrund – auch für neu erstellte Alt-Daten.
      </Typography>

      {loadingAny && !status ? (
        <Stack direction="row" spacing={1} alignItems="center">
          <CircularProgress size={18} aria-label="Migrationsstatus wird geladen" />
          <Typography variant="body2" color="text.secondary">
            Migrationsstatus wird geladen …
          </Typography>
        </Stack>
      ) : !status ? (
        <Typography variant="body2" color="text.secondary">
          Migrationsstatus nicht verfügbar. Bitte aktualisiere den Status.
        </Typography>
      ) : (
        <>
          <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 0.5 }}>
            <Typography variant="subtitle2">Migrationsmodus</Typography>
            {modeSaving && (
              <>
                <CircularProgress size={14} aria-label="Einstellung wird gespeichert" />
                <Typography variant="caption" color="text.secondary">
                  wird gespeichert …
                </Typography>
              </>
            )}
          </Stack>
          <RadioGroup
            aria-label="Migrationsmodus"
            name="vault-migration-mode"
            value={mode}
            onChange={(event) => {
              const nextMode = event.target.value;
              if (nextMode === "manual" || nextMode === "auto") void handleModeChange(nextMode);
            }}
            sx={{ mb: 2 }}
          >
            <FormControlLabel
              value="manual"
              control={<Radio size="small" />}
              label="Nur auf Klick (empfohlen)"
              disabled={modeSaving}
            />
            <FormControlLabel
              value="auto"
              control={<Radio size="small" />}
              label="Automatisch im Hintergrund"
              disabled={modeSaving}
            />
          </RadioGroup>

          <TableContainer
            sx={{ mb: 2, border: "1px solid", borderColor: "divider", borderRadius: 1 }}
          >
            <Table size="small" aria-label="Migrationsfortschritt nach Domäne">
              <TableHead>
                <TableRow>
                  <TableCell>Domäne</TableCell>
                  <TableCell align="right">Gesamt</TableCell>
                  <TableCell align="right">Im Vault</TableCell>
                  <TableCell align="right">Noch in Alt-DB</TableCell>
                  <TableCell align="right">Fehler</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {domains.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} align="center" sx={{ color: "text.secondary" }}>
                      Keine Domänen gemeldet.
                    </TableCell>
                  </TableRow>
                ) : (
                  domains.map((domain, domainIndex) => {
                    const domainDeferred = domain.deferred ?? 0;
                    const domainErrors = domain.errors ?? 0;
                    return (
                      <TableRow key={domain.domain ?? `domain-${domainIndex}`}>
                        <TableCell>{domain.label || domain.domain || "Unbekannt"}</TableCell>
                        <TableCell align="right">{domain.total ?? 0}</TableCell>
                        <TableCell align="right">{domain.inVault ?? 0}</TableCell>
                        <TableCell align="right">
                          {domain.remaining ?? 0}
                          {domainDeferred > 0 && (
                            <Typography variant="caption" color="text.secondary" display="block">
                               davon {domainDeferred} mit Aufnahmen
                            </Typography>
                          )}
                        </TableCell>
                        <TableCell
                          align="right"
                          sx={domainErrors > 0 ? { color: "error.main" } : undefined}
                        >
                          {domainErrors}
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
                <TableRow sx={{ bgcolor: "action.hover", "& td": { fontWeight: 600 } }}>
                  <TableCell>Gesamt</TableCell>
                  <TableCell align="right">{totalCount}</TableCell>
                  <TableCell align="right">{inVaultCount}</TableCell>
                  <TableCell align="right">
                    {remainingCount}
                    {deferredCount > 0 && (
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        display="block"
                        sx={{ fontWeight: 400 }}
                      >
                         davon {deferredCount} mit Aufnahmen
                      </Typography>
                    )}
                  </TableCell>
                  <TableCell
                    align="right"
                    sx={errorCount > 0 ? { color: "error.main" } : undefined}
                  >
                    {errorCount}
                  </TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </TableContainer>

          {deferredCount > 0 && (
            <Alert severity="info" sx={{ mb: 2 }}>
              {countLabel(deferredCount, "Eintrag", "Einträge")} mit Aufnahmen (Audio){" "}
              {deferredCount === 1 ? "wird" : "werden"} beim nächsten Migrationslauf zusammen mit{" "}
              {deferredCount === 1 ? "seinem Original und Transkript" : "ihren Originalen und Transkripten"}{" "}
              write-once in den Vault überführt.
              {recordingsTotal > 0 && (
                <>
                  {" "}
                  Aufnahmen: {recordingsMigrated} von {recordingsTotal} im Vault, {recordingsRemaining}{" "}
                  noch ausstehend.
                </>
              )}
            </Alert>
          )}

          {deferredCount === 0 && recordingsRemaining > 0 && (
            <Alert severity="info" sx={{ mb: 2 }}>
              {countLabel(recordingsRemaining, "Aufnahme", "Aufnahmen")}{" "}
              {recordingsRemaining === 1 ? "liegt" : "liegen"} noch im Altbestand. Der nächste
              Migrationslauf überführt{" "}
              {recordingsRemaining === 1 ? "Original und Transkript" : "Originale und Transkripte"}{" "}
              write-once in den Vault.
            </Alert>
          )}

          {running && (
            <Box sx={{ mb: 2 }}>
              <LinearProgress
                variant="determinate"
                value={progressValue}
                aria-label="Migrationsfortschritt"
                sx={{ mb: 1, borderRadius: 1 }}
              />
              <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                <Typography variant="body2">
                  Migriere… {activeProcessed} von {activeTotal} ({activeMigrated} neu, {activeSkipped}{" "}
                  bereits vorhanden, {activeFailed} Fehler)
                </Typography>
                <Button
                  size="small"
                  variant="outlined"
                  color="warning"
                  onClick={() => {
                    void handleAbort();
                  }}
                  loading={aborting}
                  disabled={aborting}
                >
                  Abbrechen
                </Button>
              </Stack>
            </Box>
          )}

          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ mb: 1 }}>
            <Button
              variant="contained"
              onClick={() => {
                void handleStart();
              }}
              loading={starting}
              disabled={running || !canStartMigration || starting || cleaningUp || modeSaving}
            >
              Jetzt in den Vault migrieren
            </Button>
            <Button
              variant="outlined"
              color="error"
              onClick={() => setCleanupOpen(true)}
              loading={cleaningUp}
              disabled={running || cleanable <= 0 || cleaningUp || starting || modeSaving}
            >
              Altbestand endgültig löschen
            </Button>
          </Stack>

          {!running && migratable <= 0 && recordingsRemaining <= 0 && (
            <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
              Es gibt derzeit nichts zu migrieren.
            </Typography>
          )}
          {!running && cleanable <= 0 && (
            <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
              {inVaultCount > 0
                ? "Der bereits migrierte Altbestand ist vollständig bereinigt."
                : "Altbestand kann erst nach einer verifizierten Migration gelöscht werden."}
            </Typography>
          )}

          {cleanupResult && (
            <Alert
              severity={(cleanupResult.cleaned ?? 0) > 0 ? "success" : "info"}
              sx={{ mb: 2 }}
              onClose={() => setCleanupResult(null)}
            >
              Altbestand gelöscht: {describeCleanup(cleanupResult)}
            </Alert>
          )}

          {!running && run && (
            <Stack spacing={1} sx={{ mb: 2 }}>
              {run.status === "done" && (
                <Alert severity="success">
                  Migration abgeschlossen: {run.migrated ?? 0} neu migriert, {run.skipped ?? 0} bereits
                  vorhanden, {run.failed ?? 0} Fehler.
                  {(run.audioMigrated ?? 0) > 0 || (run.audioFailed ?? 0) > 0
                    ? ` Aufnahmen: ${run.audioMigrated ?? 0} migriert, ${run.audioFailed ?? 0} fehlgeschlagen.`
                    : ""}
                </Alert>
              )}
              {run.status === "aborted" && (
                <Alert severity="warning">
                  Migration abgebrochen – bereits migrierte Einträge bleiben im Vault, der Rest kann
                  fortgesetzt werden.
                </Alert>
              )}
              {run.status === "failed" && (
                <Alert severity="error">
                  Migration fehlgeschlagen: {run.error?.trim() || "Unbekannter Fehler."}
                </Alert>
              )}
              {runFailedCount > 0 && (
                <Alert severity="warning">
                  {countLabel(runFailedCount, "Eintrag", "Einträge")}{" "}
                  {runFailedCount === 1 ? "konnte" : "konnten"} nicht migriert werden und{" "}
                  {runFailedCount === 1 ? "bleibt" : "bleiben"} im Altbestand.
                </Alert>
              )}
            </Stack>
          )}
        </>
      )}

      <Dialog
        open={cleanupOpen}
        onClose={() => {
          if (!cleaningUp) setCleanupOpen(false);
        }}
        aria-labelledby="vault-cleanup-dialog-title"
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle id="vault-cleanup-dialog-title">Altbestand endgültig löschen?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Dabei werden die alt-DB-Kopien der bereits migrierten Einträge endgültig gelöscht (Notizen,
            Tagebucheinträge/-antworten, Meditationen samt Kommentaren). Die Vault-Dateien bleiben
            unverändert. Einträge mit Aufnahmen bleiben bis zur Audio-Migration erhalten. Dieser
            Schritt ist nicht rückgängig zu machen.
          </DialogContentText>
          {cleanable > 0 && (
            <DialogContentText sx={{ mt: 1.5 }}>
              Betroffen sind aktuell {countLabel(cleanable, "Eintrag", "Einträge")}.
            </DialogContentText>
          )}
          {running && (
            <Alert severity="info" sx={{ mt: 1.5 }}>
              Eine Migration läuft gerade – Löschen ist erst nach ihrem Ende möglich.
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setCleanupOpen(false)} disabled={cleaningUp} autoFocus>
            Abbrechen
          </Button>
          <Button
            color="error"
            variant="contained"
            onClick={() => {
              void handleCleanup();
            }}
            disabled={cleaningUp || running || cleanable <= 0 || modeSaving}
            loading={cleaningUp}
          >
            Endgültig löschen
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
}
