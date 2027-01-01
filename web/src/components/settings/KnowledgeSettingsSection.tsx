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
  Link,
  Paper,
  Stack,
  Switch,
  Typography,
} from "@mui/material";
import {
  getKnowledgeSettings,
  getKnowledgeStatus,
  updateKnowledgeSettings,
  type KnowledgeSettings,
  type KnowledgeStatus,
} from "../../api/knowledgeApi";
import { getEntitySnapshot, type EntitySnapshot } from "../../api/entitiesApi";
import { AI_PROVIDER_LABELS } from "../../api/aiModelsApi";
import { getApiErrorMessage } from "../../api/apiError";
import { useNotify } from "../../context/NotifyContext";

type SettingKey = "autoEvaluateMitschnitte" | "autoMaintainWiki" | "includeLocalOnly";

const LOAD_ERROR_FALLBACK = "Wissens-Einstellungen konnten nicht geladen werden.";
const SAVE_ERROR_FALLBACK = "Einstellung konnte nicht gespeichert werden.";
const STATUS_POLL_INTERVAL_MS = 3000;

/**
 * Einstellungen für die Wissens-KI:
 * - `autoEvaluateMitschnitte` ist der allgemeine Verarbeitungs-Schalter für alle
 *   Quellen (Notizen, Meditationen, Tagebuch, Vault) inkl. To-do-Vorschlägen.
 *   Beim Einschalten wird der Bestand nachgeholt; davor informiert ein Dialog
 *   über den Umfang.
 * - `autoMaintainWiki` aktiviert die Entitäts-KI, pflegt KI-Wissensseiten und
 *   kompiliert das Wiki gebündelt.
 * - `includeLocalOnly` ist das ausdrückliche Opt-in für lokal-only Quellen und
 *   mit der Entitäts-KI geteilt. Es gibt kein lokales Text-LLM; lokale
 *   Transkripte gehen nur mit diesem Opt-in an die Cloud-KI.
 *
 * Ist mindestens ein Automatik-Schalter aktiv, wird der Status (ausstehende/
 * laufende Quellen) alle ~3 s abgefragt, solange Arbeit aussteht. Fehler dieser
 * Komfortabfrage stören nicht. Aufgaben werden nie automatisch angelegt oder
 * geändert.
 */
export function KnowledgeSettingsSection() {
  const notify = useNotify();
  const [settings, setSettings] = useState<KnowledgeSettings | null>(null);
  const [status, setStatus] = useState<KnowledgeStatus | null>(null);
  const [entitySnapshot, setEntitySnapshot] = useState<EntitySnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<SettingKey | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmCount, setConfirmCount] = useState<number | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const next = await getKnowledgeSettings();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setSettings(next);
      setLoadError(null);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError(getApiErrorMessage(err, LOAD_ERROR_FALLBACK));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Der Lokal-only-Schalter ist mit der Entitäts-KI geteilt, der Wiki-Schalter
  // wirkt auf deren Aktivierung. Änderungen im Abschnitt „KI-Entitätserkennung“
  // spiegeln sich hier ohne Neuladen wider.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ source?: string }>).detail;
      if (detail?.source === "knowledge") return;
      void load();
    };
    window.addEventListener("taskmaster:knowledge-settings-changed", handler);
    return () => window.removeEventListener("taskmaster:knowledge-settings-changed", handler);
  }, [load]);

  const automationActive = Boolean(
    settings && (settings.autoEvaluateMitschnitte || settings.autoMaintainWiki)
  );

  // Für den Wiki-Pause-Hinweis zählt der Anbieter/Key der Entitäts-KI, nicht
  // nur der Standardanbieter der Wissens-Auswertung. Die Abfrage ist Komfort:
  // schlägt sie fehl, bleibt der bisherige Stand erhalten.
  useEffect(() => {
    if (!settings?.autoMaintainWiki) {
      setEntitySnapshot(null);
      return;
    }
    let cancelled = false;
    void getEntitySnapshot()
      .then((snap) => {
        if (!cancelled && mountedRef.current) setEntitySnapshot(snap);
      })
      .catch(() => {
        // Hinweis ist nur Komfort; der Wiki-Schalter funktioniert unabhängig davon.
      });
    return () => {
      cancelled = true;
    };
  }, [settings?.autoMaintainWiki, settings?.aiProvider, settings?.hasAiKey]);

  // Fortschritt: solange mindestens ein Automatik-Schalter aktiv ist, sofort
  // abfragen und alle ~3 s nachfassen, solange Quellen oder Jobs ausstehen.
  // Ohne ausstehende/running-Arbeit wird das Intervall beendet. Fehler werden
  // still ignoriert (kein Fehlerbanner, keine Toasts).
  useEffect(() => {
    if (!automationActive) return;
    let cancelled = false;
    let timer: number | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const tick = async () => {
      try {
        const next = await getKnowledgeStatus();
        if (cancelled || !mountedRef.current) return;
        setStatus(next);
        const hasWork =
          next.pending > 0 ||
          next.running > 0 ||
          next.jobs.pending > 0 ||
          next.jobs.running > 0;
        if (!hasWork) stopTimer();
      } catch {
        // Statusabfrage ist Komfort: still weiterversuchen, solange Automatik aktiv ist.
      }
    };
    void tick();
    timer = window.setInterval(() => {
      void tick();
    }, STATUS_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      stopTimer();
    };
  }, [automationActive, settings?.autoEvaluateMitschnitte, settings?.autoMaintainWiki]);

  const saveToggle = async (key: SettingKey, checked: boolean) => {
    try {
      const next = await updateKnowledgeSettings({ [key]: checked });
      if (!mountedRef.current) return;
      setSettings(next);
      if (key === "autoEvaluateMitschnitte") {
        notify(
          checked
            ? "Automatische Auswertung eingeschaltet – der Bestand wird nachgeholt und To-do-Vorschläge werden erstellt. Aufgaben entstehen erst nach deiner Bestätigung."
            : "Automatische Auswertung neuer Quellen ausgeschaltet.",
          checked ? "success" : "info"
        );
      } else if (key === "autoMaintainWiki") {
        notify(
          checked
            ? "KI-Wiki-Automatik eingeschaltet – Entitäts-KI, KI-Seiten und Wiki werden im Hintergrund gepflegt; die Schwellen bleiben unverändert."
            : "KI-Wiki-Automatik ausgeschaltet.",
          checked ? "success" : "info"
        );
      } else {
        notify(
          checked
            ? "Lokal-only Quellen werden in die KI-Auswertung einbezogen."
            : "Lokal-only Quellen werden von der KI-Auswertung ausgeschlossen.",
          checked ? "warning" : "info"
        );
      }
      // Entitäts-KI-Abschnitt über geänderte geteilte Werte/Wiki-Automatik informieren.
      window.dispatchEvent(
        new CustomEvent("taskmaster:knowledge-settings-changed", {
          detail: { source: "knowledge" },
        })
      );
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getApiErrorMessage(err, SAVE_ERROR_FALLBACK);
      setActionError(message);
      notify(message, "error");
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const requestAutoEvaluateEnable = async () => {
    if (!settings || busy !== null) return;
    setBusy("autoEvaluateMitschnitte");
    setActionError(null);
    let current: KnowledgeStatus | null = null;
    try {
      current = await getKnowledgeStatus();
    } catch {
      // Bestandsabfrage ist nur der Hinweis vor dem Einschalten; Fehler blockieren nicht.
    }
    if (!mountedRef.current) return;
    if (current) {
      setStatus(current);
      // Ausstehend sind unverarbeitete/zurückgebliebene Quellen; lokal-only
      // ausgeschlossene Quellen werden nicht mitgezählt und nicht als "wird
      // ausgewertet" angekündigt.
      const eligibleOutstanding = Math.max(0, current.sourcesEligible - current.distilled);
      const outstanding = Math.max(current.pending, eligibleOutstanding);
      if (outstanding > 0) {
        setBusy(null);
        setConfirmCount(outstanding);
        return;
      }
    }
    await saveToggle("autoEvaluateMitschnitte", true);
  };

  const confirmAutoEvaluateEnable = async () => {
    if (busy !== null) return;
    setConfirmCount(null);
    setBusy("autoEvaluateMitschnitte");
    setActionError(null);
    await saveToggle("autoEvaluateMitschnitte", true);
  };

  const cancelAutoEvaluateEnable = () => {
    if (busy !== null) return;
    setConfirmCount(null);
  };

  const toggle = async (key: SettingKey, checked: boolean) => {
    if (!settings || busy !== null) return;
    if (key === "autoEvaluateMitschnitte" && checked) {
      await requestAutoEvaluateEnable();
      return;
    }
    setBusy(key);
    setActionError(null);
    await saveToggle(key, checked);
  };

  const providerName = settings?.aiProvider
    ? AI_PROVIDER_LABELS[settings.aiProvider] ?? settings.aiProvider
    : "den konfigurierten KI-Anbieter";

  const knowledgePaused = Boolean(settings && (!settings.aiProvider || !settings.hasAiKey));
  const autoEvaluateActive = Boolean(settings?.autoEvaluateMitschnitte);
  const autoMaintainWikiActive = Boolean(settings?.autoMaintainWiki);

  const pauseReasons: string[] = [];
  if (knowledgePaused && (autoEvaluateActive || autoMaintainWikiActive)) {
    pauseReasons.push(
      autoEvaluateActive && !autoMaintainWikiActive
        ? "kein KI-Schlüssel/Anbieter"
        : "kein KI-Schlüssel/Anbieter für die Wissens-KI"
    );
  }
  if (autoMaintainWikiActive && entitySnapshot && !entitySnapshot.providerHasKey) {
    const entityProviderLabel = entitySnapshot?.effectiveProvider
      ? AI_PROVIDER_LABELS[entitySnapshot.effectiveProvider] ?? entitySnapshot.effectiveProvider
      : null;
    pauseReasons.push(
      entityProviderLabel
        ? `kein Schlüssel für die Entitäts-KI (${entityProviderLabel})`
        : "kein Schlüssel/Anbieter für die Entitäts-KI"
    );
  }
  const pauseReason = pauseReasons.join(" und ");
  const automationPaused = pauseReasons.length > 0;

  const statusHasWork = Boolean(
    status &&
      (status.pending > 0 ||
        status.running > 0 ||
        status.jobs.pending > 0 ||
        status.jobs.running > 0)
  );
  const statusProgress =
    status && status.sourcesEligible > 0
      ? Math.max(0, Math.min(100, Math.round((status.distilled / status.sourcesEligible) * 100)))
      : 100;

  return (
    <Paper
      component="section"
      id="knowledge-settings"
      aria-labelledby="knowledge-settings-title"
      variant="outlined"
      sx={{ p: { xs: 2, sm: 3 }, mb: 3, scrollMarginTop: "84px" }}
    >
      <Typography id="knowledge-settings-title" variant="h6">
        Wissen &amp; Mitschnitte
      </Typography>
      <Typography
        variant="body2"
        color="text.secondary"
        sx={{ mt: 0.75, mb: 2, maxWidth: 660, lineHeight: 1.6 }}
      >
        Die Wissens-KI wertet Notizen (Text und Audio, inkl. Mitschnitte), Meditationen,
        Tagebuch-Einträge/-Antworten und Vault-Dokumente aus. Daraus entstehen Destillate,
        To-do-Vorschläge und bei Mitschnitten ein Dossier mit Kurzfassung, Entscheidungen,
        offenen Punkten und To-do-Vorschlägen. Aufgaben werden nie automatisch angelegt oder
        geändert – Vorschläge prüfst und übernimmst du auf der Vorschlagsseite.
      </Typography>

      {loading && !settings && (
        <Stack direction="row" spacing={1.5} alignItems="center">
          <CircularProgress size={18} />
          <Typography variant="body2" color="text.secondary">
            Einstellungen werden geladen…
          </Typography>
        </Stack>
      )}

      {loadError && !settings && (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => void load()} disabled={loading}>
              Erneut versuchen
            </Button>
          }
        >
          {loadError}
        </Alert>
      )}

      {settings && (
        <Box>
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            flexWrap="wrap"
            useFlexGap
            sx={{ mb: 1.5 }}
          >
            <Typography variant="body2">
              KI-Auswertung: <strong>{settings.aiProvider ? providerName : "Standardanbieter"}</strong>
            </Typography>
            <Chip
              size="small"
              variant="outlined"
              color={settings.hasAiKey ? "success" : "default"}
              label={settings.hasAiKey ? "Schlüssel hinterlegt" : "Kein Schlüssel"}
            />
          </Stack>

          {knowledgePaused && !automationPaused && (
            <Alert
              severity="warning"
              sx={{ mb: 2 }}
              action={
                <Button color="inherit" size="small" href="#ai-settings">
                  Zum KI-Schlüssel
                </Button>
              }
            >
              {settings.aiProvider
                ? "Für die KI-Auswertung ist kein Schlüssel hinterlegt."
                : "Es ist kein KI-Anbieter konfiguriert."}{" "}
              Automatische und manuelle Auswertungen können erst starten, wenn unter „KI“
              Anbieter und Schlüssel hinterlegt sind.
            </Alert>
          )}

          {automationPaused && (
            <Alert
              severity="warning"
              sx={{ mb: 2 }}
              action={
                <Button color="inherit" size="small" href="#ai-settings">
                  Zum KI-Schlüssel
                </Button>
              }
            >
              <strong>Automatik pausiert:</strong> {pauseReason} – sie läuft automatisch an,
              sobald Schlüssel/Anbieter vorhanden sind.{" "}
              {autoMaintainWikiActive && (
                <Link href="#entity-recognition" underline="hover">
                  Zur Entitäts-KI
                </Link>
              )}
            </Alert>
          )}

          {actionError && (
            <Alert severity="error" sx={{ mb: 2 }} onClose={() => setActionError(null)}>
              {actionError}
            </Alert>
          )}

          <FormControlLabel
            control={
              <Switch
                checked={settings.autoEvaluateMitschnitte}
                onChange={(event) => void toggle("autoEvaluateMitschnitte", event.target.checked)}
                disabled={busy !== null}
                inputProps={{
                  "aria-label":
                    "Neue Notizen, Meditationen, Tagebuch und Vault automatisch auswerten inklusive To-do-Vorschlägen",
                }}
              />
            }
            label="Neue Notizen, Meditationen, Tagebuch & Vault automatisch auswerten (inkl. To-do-Vorschläge)"
          />
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 2 }}>
            Standardmäßig aus. Die Automatik gilt für alle Quellen: Text- und Audio-Notizen
            (Mitschnitte nach abgeschlossener Transkription), Meditationen, Tagebuch-Einträge und
            -Antworten sowie Vault-Dokumente. Letztere und der Bestand werden über einen
            periodischen Abgleich erfasst. Beim Einschalten wird der Bestand nachgeholt: Fehlende
            oder veraltete Destillate werden ausgewertet und für erkannte Action-Items einmalig
            To-do-Vorschläge erstellt. Die Transkription selbst bleibt unabhängig. Aufgaben
            entstehen nie automatisch – Vorschläge prüfst du auf der Vorschlagsseite und
            übernimmst sie einzeln nach Bestätigung.
          </Typography>

          <FormControlLabel
            control={
              <Switch
                checked={settings.autoMaintainWiki}
                onChange={(event) => void toggle("autoMaintainWiki", event.target.checked)}
                disabled={busy !== null}
                inputProps={{
                  "aria-label":
                    "KI-Wiki automatisch pflegen – Entitäts-KI, KI-Seiten und Wiki kompilieren",
                }}
              />
            }
            label="KI-Wiki automatisch pflegen (Entitäts-KI, KI-Seiten, Wiki kompilieren)"
          />
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
            Standardmäßig aus. Aktiviert die Entitäts-KI auf allen Quellen (die Schwellen bleiben
            unverändert, Standard 80/40), erzeugt und aktualisiert betroffene KI-Wissensseiten und
            kompiliert das deterministische Wiki gebündelt nach den Läufen.
            Beim Einschalten wird der Bestand nachgeholt. Fehlt ein Anbieter oder Schlüssel für
            die Entitäts-KI, pausiert die Automatik sichtbar und läuft automatisch an, sobald die
            Voraussetzungen da sind. Beide Schalter zusammen ergeben die Vollautomatik:{" "}
            <Link href="#entity-recognition" underline="hover">
              Einstellungen der Entitäts-KI
            </Link>
            .
          </Typography>

          {automationActive && (
            <Box
              sx={{
                p: 1.5,
                mb: 2,
                border: 1,
                borderColor: "divider",
                borderRadius: 2,
              }}
            >
              <Typography variant="subtitle2" fontWeight={600}>
                Automatik-Fortschritt
              </Typography>
              {status ? (
                <>
                  <LinearProgress
                    variant={statusHasWork ? "indeterminate" : "determinate"}
                    value={statusProgress}
                    aria-label="Fortschritt der Automatik"
                    sx={{ mt: 1, height: 6, borderRadius: 3 }}
                  />
                  <Typography
                    variant="body2"
                    sx={{ mt: 1, fontVariantNumeric: "tabular-nums" }}
                  >
                    Automatik: {status.pending} ausstehend, {status.running} laufend,{" "}
                    {status.failed} fehlgeschlagen
                    {status.jobs.pending > 0 || status.jobs.running > 0
                      ? ` · Warteschlange: ${status.jobs.pending} wartend, ${status.jobs.running} laufend`
                      : ""}
                  </Typography>
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    display="block"
                    sx={{ mt: 0.5 }}
                  >
                    Quellen: {status.distilled} von {status.sourcesEligible} ausgewertet
                    {status.stale > 0 ? ` · ${status.stale} veraltet` : ""}
                    {status.localOnlyExcluded > 0
                      ? ` · ${status.localOnlyExcluded} lokal-only ausgeschlossen (insgesamt ${status.sourcesTotal})`
                      : ""}
                    {settings.autoMaintainWiki
                      ? ` · KI-Seiten: ${status.wikiGenerated}${
                          status.wikiStale > 0 ? ` (${status.wikiStale} veraltet)` : ""
                        }`
                      : ""}
                  </Typography>
                </>
              ) : (
                <>
                  <LinearProgress
                    aria-label="Automatik-Status wird geladen"
                    sx={{ mt: 1, height: 6, borderRadius: 3 }}
                  />
                  <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.75 }}>
                    Automatik-Status wird geladen… Fehler bei der Statusabfrage werden still
                    ignoriert.
                  </Typography>
                </>
              )}
            </Box>
          )}

          <Divider sx={{ my: 2 }} />

          <FormControlLabel
            control={
              <Switch
                checked={settings.includeLocalOnly}
                onChange={(event) => void toggle("includeLocalOnly", event.target.checked)}
                disabled={busy !== null}
                inputProps={{
                  "aria-label": "Lokal-only Quellen in KI-Auswertung einbeziehen",
                }}
              />
            }
            label="Lokal-only Quellen in KI-Auswertung einbeziehen"
          />
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1.5 }}>
            Standardmäßig aus: Transkripte von Aufnahmen mit der Kennzeichnung „Nur lokal“ bleiben
            von der KI-Auswertung ausgeschlossen. Der Schalter ist mit der Entitäts-KI geteilt und
            gilt auch für die Entitätserkennung.
          </Typography>
          <Alert severity="warning" variant="outlined">
            <strong>Datenschutz:</strong> Mit dem Einschalten werden auch lokal-only Transkripte an
            den Cloud-KI-Anbieter übertragen und verlassen damit dein Homelab. Es gibt kein lokales
            Text-LLM; die Transkription bleibt unabhängig davon lokal möglich.
          </Alert>
          {settings.includeLocalOnly && (
            <Alert severity="warning" sx={{ mt: 1 }}>
              Lokal-only Transkripte werden jetzt zur KI-Auswertung an {providerName} übertragen.
            </Alert>
          )}

          {loadError && (
            <Alert
              severity="warning"
              sx={{ mt: 2 }}
              action={
                <Button color="inherit" size="small" onClick={() => void load()} disabled={loading}>
                  Erneut versuchen
                </Button>
              }
            >
              Aktualisierung fehlgeschlagen: {loadError}
            </Alert>
          )}

          {settings.includeLocalOnly && (
            <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1.5 }}>
              Hinweis: Der Schalter „Lokal-only Quellen einbeziehen“ im Abschnitt
              „KI-Entitätserkennung“ steuert denselben Wert.{" "}
              <Link href="#entity-recognition" underline="hover">
                Zur Entitätserkennung
              </Link>
            </Typography>
          )}
        </Box>
      )}

      <Dialog
        open={confirmCount !== null}
        onClose={cancelAutoEvaluateEnable}
        fullWidth
        maxWidth="sm"
        aria-labelledby="knowledge-backfill-dialog-title"
      >
        <DialogTitle id="knowledge-backfill-dialog-title">
          Automatische Auswertung einschalten?
        </DialogTitle>
        <DialogContent>
          <DialogContentText>
            {confirmCount === 1
              ? "1 Quelle wird automatisch ausgewertet – das kann viele KI-Aufrufe auslösen und dauert. Fortfahren?"
              : `${confirmCount ?? 0} Quellen werden automatisch ausgewertet – das kann viele KI-Aufrufe auslösen und dauert. Fortfahren?`}
          </DialogContentText>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
            Beim Einschalten wird der Bestand nachgeholt: Fehlende oder veraltete Destillate werden
            ausgewertet und To-do-Vorschläge einmalig abgeglichen. Neue Quellen werden danach
            automatisch verarbeitet; Vault-Dokumente über den periodischen Abgleich. Aufgaben
            werden weiterhin nie automatisch angelegt oder geändert.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={cancelAutoEvaluateEnable} disabled={busy === "autoEvaluateMitschnitte"}>
            Abbrechen
          </Button>
          <Button
            variant="contained"
            onClick={() => void confirmAutoEvaluateEnable()}
            loading={busy === "autoEvaluateMitschnitte"}
            disabled={busy !== null}
          >
            Fortfahren
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
}
