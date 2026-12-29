import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  FormControlLabel,
  Link,
  Paper,
  Stack,
  Switch,
  Typography,
} from "@mui/material";
import {
  getKnowledgeSettings,
  updateKnowledgeSettings,
  type KnowledgeSettings,
} from "../../api/knowledgeApi";
import { AI_PROVIDER_LABELS } from "../../api/aiModelsApi";
import { getApiErrorMessage } from "../../api/apiError";
import { useNotify } from "../../context/NotifyContext";

type SettingKey = "autoEvaluateMitschnitte" | "includeLocalOnly";

const LOAD_ERROR_FALLBACK = "Wissens-Einstellungen konnten nicht geladen werden.";
const SAVE_ERROR_FALLBACK = "Einstellung konnte nicht gespeichert werden.";

/**
 * Einstellungen für die Wissens-KI: automatische Auswertung neuer Mitschnitte
 * und das ausdrückliche Opt-in für lokal-only Quellen. Es gibt kein lokales
 * Text-LLM; lokale Transkripte gehen nur mit diesem Opt-in an die Cloud-KI.
 */
export function KnowledgeSettingsSection() {
  const notify = useNotify();
  const [settings, setSettings] = useState<KnowledgeSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<SettingKey | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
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

  // Der Lokal-only-Schalter ist mit der Entitäts-KI geteilt. Änderungen im
  // Abschnitt „KI-Entitätserkennung“ spiegeln sich hier ohne Neuladen wider.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ source?: string }>).detail;
      if (detail?.source === "knowledge") return;
      void load();
    };
    window.addEventListener("taskmaster:knowledge-settings-changed", handler);
    return () => window.removeEventListener("taskmaster:knowledge-settings-changed", handler);
  }, [load]);

  const toggle = async (key: SettingKey, checked: boolean) => {
    if (!settings || busy !== null) return;
    setBusy(key);
    setActionError(null);
    try {
      const next = await updateKnowledgeSettings({ [key]: checked });
      if (!mountedRef.current) return;
      setSettings(next);
      if (key === "autoEvaluateMitschnitte") {
        notify(
          checked
            ? "Neue Mitschnitte werden nach der Transkription automatisch KI-ausgewertet; vorhandene KI-Wissensseiten werden danach aktualisiert."
            : "Automatische KI-Auswertung neuer Mitschnitte ausgeschaltet.",
          checked ? "success" : "info"
        );
      } else {
        notify(
          checked
            ? "Lokal-only Quellen werden in die KI-Auswertung einbezogen."
            : "Lokal-only Quellen werden von der KI-Auswertung ausgeschlossen.",
          checked ? "warning" : "info"
        );
        // Entitäts-KI-Abschnitt über den geteilten Wert informieren.
        window.dispatchEvent(
          new CustomEvent("taskmaster:knowledge-settings-changed", {
            detail: { source: "knowledge" },
          })
        );
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getApiErrorMessage(err, SAVE_ERROR_FALLBACK);
      setActionError(message);
      notify(message, "error");
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const providerName = settings?.aiProvider
    ? AI_PROVIDER_LABELS[settings.aiProvider] ?? settings.aiProvider
    : "den konfigurierten KI-Anbieter";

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
        Mitschnitte sind Audio-Notizen mit der Markierung „Als Mitschnitt“. Die KI-Auswertung
        erstellt daraus ein Dossier mit Kurzfassung, Entscheidungen, offenen Punkten und
        To-do-Vorschlägen sowie ein sichtbares, korrigierbares Destillat. Aufgaben werden nie
        automatisch angelegt.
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

          {!settings.hasAiKey && (
            <Alert
              severity="warning"
              sx={{ mb: 2 }}
              action={
                <Button color="inherit" size="small" href="#ai-settings">
                  Zum KI-Schlüssel
                </Button>
              }
            >
              Für die KI-Auswertung ist kein Schlüssel hinterlegt. Automatische und manuelle
              Auswertungen können erst starten, wenn unter „KI“ ein Schlüssel gespeichert ist.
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
                inputProps={{ "aria-label": "Neue Mitschnitte automatisch auswerten und KI-Seiten aktualisieren" }}
              />
            }
            label="Neue Mitschnitte automatisch auswerten & KI-Seiten aktualisieren"
          />
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 2 }}>
            Standardmäßig aus. Die Automatik gilt nur für Notizen, die als Mitschnitt markiert sind
            (beim Erstellen oder nachträglich), und startet erst, wenn die Transkription
            abgeschlossen ist. Die Transkription selbst bleibt unabhängig davon. Manuell kannst du
            jeden Mitschnitt weiterhin über „KI auswerten“ auswerten. Im Automatikmodus werden
            außerdem bereits vorhandene KI-Wissensseiten betroffener Entitäten im Anschluss
            aktualisiert; neue Seiten erzeugst du weiterhin über „KI-Seite erzeugen“.
          </Typography>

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
    </Paper>
  );
}
