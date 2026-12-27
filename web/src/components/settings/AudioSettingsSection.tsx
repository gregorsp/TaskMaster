import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Divider,
  FormControlLabel,
  Paper,
  Radio,
  RadioGroup,
  Stack,
  Switch,
  TextField,
  Typography,
} from "@mui/material";
import { useAuth } from "../../context/AuthContext";
import { useNotify } from "../../context/NotifyContext";
import {
  getAudioSettings,
  updateAudioSettings,
  type AudioBackend,
  type AudioSettings,
  type AudioSettingsResponse,
} from "../../api/audioSettingsApi";

const BACKENDS: AudioBackend[] = ["saia", "local", "parakeet"];
const DEFAULT_LOCAL_MODEL = "whisper-1";
const MAX_LOCAL_ENDPOINT_LENGTH = 300;
const MAX_LOCAL_MODEL_LENGTH = 120;
const MAX_PROMPT_LENGTH = 500;
const LOAD_ERROR_FALLBACK = "Audio-Einstellungen konnten nicht geladen werden.";
const SAVE_ERROR_FALLBACK = "Audio-Einstellungen konnten nicht gespeichert werden.";

const ERROR_MESSAGES: Record<string, string> = {
  AI_KEY_MISSING: "Für SAIA Whisper zuerst unter „KI“ einen GWDG-API-Schlüssel hinterlegen.",
  AUDIO_LOCAL_ENDPOINT_REQUIRED: "Für den lokalen Sidecar ist kein Endpunkt konfiguriert.",
  AUDIO_LOCAL_ENDPOINT_INVALID: "Der lokale Endpunkt ist ungültig.",
  AUDIO_PARAKEET_DISABLED: "Parakeet ist nicht aktiviert.",
  AUDIO_BACKEND_INVALID: "Das gewählte Audio-Backend ist ungültig.",
  AUDIO_PROMPT_TOO_LONG: "Der Vokabular-Prompt darf höchstens 500 Zeichen lang sein.",
};

interface BackendInfo {
  title: string;
  description: string;
}

const BACKEND_INFO: Record<AudioBackend, BackendInfo> = {
  saia: {
    title: "GWDG SAIA Whisper (Cloud)",
    description:
      "Standard, sobald ein GWDG-API-Schlüssel hinterlegt ist. Audiodaten werden an die GWDG Academic Cloud übertragen. Modelle whisper-large-v3 mit Fallback whisper-large-v2; optional Diarisierung.",
  },
  local: {
    title: "Lokaler Sidecar (OpenAI-kompatibel)",
    description:
      "Nur im lokalen Netz; keine Cloud-Weitergabe, kein Fallback. Endpunkt z. B. http://127.0.0.1:8000/v1 oder http://sidecar:8000/v1.",
  },
  parakeet: {
    title: "Parakeet (lokal, bestehendes Verfahren)",
    description:
      "Standardmäßig inaktiv; nur Ogg/WebM, läuft im Browser bzw. nächtlichen Server-Lauf. Für andere Formate (M4A/MP3/WAV/FLAC) ungeeignet.",
  },
};

interface AudioSettingsDraft {
  backend: AudioBackend;
  localEndpoint: string;
  localModel: string;
  diarize: boolean;
  parakeetEnabled: boolean;
  prompt: string;
}

interface ApiErrorBody {
  response?: { data?: { error?: { code?: string; message?: string } } };
}

/** Fehlermeldung aus der einheitlichen API-Antwort `{ error: { code, message } }` lesen. */
function getApiErrorMessage(err: unknown, fallback: string): string {
  const apiError = (err as ApiErrorBody | null | undefined)?.response?.data?.error;
  const message = typeof apiError?.message === "string" ? apiError.message.trim() : "";
  if (message) return message;
  const code = typeof apiError?.code === "string" ? apiError.code : "";
  return ERROR_MESSAGES[code] ?? fallback;
}

/** Antwort defensiv normalisieren und fehlende Werte mit sinnvollen Defaults füllen. */
function normalizeResponse(raw: AudioSettingsResponse | null | undefined): AudioSettingsResponse {
  const hasGwdgKey = Boolean(raw?.hasGwdgKey);
  const rawSettings = raw?.settings as Partial<AudioSettings> | undefined;
  const backend: AudioBackend =
    rawSettings?.backend && BACKENDS.includes(rawSettings.backend)
      ? rawSettings.backend
      : hasGwdgKey
        ? "saia"
        : "parakeet";
  return {
    settings: {
      backend,
      localEndpoint:
        typeof rawSettings?.localEndpoint === "string" ? rawSettings.localEndpoint : null,
      localModel:
        typeof rawSettings?.localModel === "string" && rawSettings.localModel.trim()
          ? rawSettings.localModel
          : DEFAULT_LOCAL_MODEL,
      diarize: typeof rawSettings?.diarize === "boolean" ? rawSettings.diarize : true,
      parakeetEnabled:
        typeof rawSettings?.parakeetEnabled === "boolean" ? rawSettings.parakeetEnabled : false,
      prompt: typeof rawSettings?.prompt === "string" ? rawSettings.prompt : null,
    },
    hasGwdgKey,
    availableBackends: Array.isArray(raw?.availableBackends)
      ? raw.availableBackends.filter((candidate): candidate is AudioBackend =>
          BACKENDS.includes(candidate)
        )
      : [],
  };
}

function toDraft(settings: AudioSettings): AudioSettingsDraft {
  return {
    backend: settings.backend,
    localEndpoint: settings.localEndpoint ?? "",
    localModel: settings.localModel?.trim() || DEFAULT_LOCAL_MODEL,
    diarize: settings.diarize,
    parakeetEnabled: settings.parakeetEnabled,
    prompt: settings.prompt ?? "",
  };
}

/** Vollständiger PUT-Body: leere Texte werden zu null, das Modell fällt auf whisper-1 zurück. */
function toPayload(draft: AudioSettingsDraft): AudioSettings {
  const localEndpoint = draft.localEndpoint.trim();
  const prompt = draft.prompt.trim();
  return {
    backend: draft.backend,
    localEndpoint: localEndpoint.length > 0 ? localEndpoint : null,
    localModel: draft.localModel.trim() || DEFAULT_LOCAL_MODEL,
    diarize: draft.diarize,
    parakeetEnabled: draft.parakeetEnabled,
    prompt: prompt.length > 0 ? prompt : null,
  };
}

/**
 * Einstellungen für Audio-Backend, lokalen Sidecar, Diarisierung und Vokabular-Prompt.
 * Die Einstellungen gelten für neue Aufnahmen und werden ausschließlich serverseitig gespeichert.
 */
export function AudioSettingsSection() {
  const notify = useNotify();
  const { user } = useAuth();

  const [serverResponse, setServerResponse] = useState<AudioSettingsResponse | null>(null);
  const [draft, setDraft] = useState<AudioSettingsDraft | null>(null);
  const [hasGwdgKey, setHasGwdgKey] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const loadingRef = useRef(false);
  const requestIdRef = useRef(0);
  const serverLoadedRef = useRef(false);
  const previousUserRef = useRef(user);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Eine Änderung des GWDG-Schlüssels im KI-Abschnitt wirkt sofort auf die SAIA-Auswahl,
  // ohne die Audio-Einstellungen oder einen ungespeicherten Entwurf zu verwerfen.
  useEffect(() => {
    if (previousUserRef.current === user) return;
    previousUserRef.current = user;
    if (!serverLoadedRef.current) return;
    setHasGwdgKey(Boolean(user?.aiKeys?.gwdg));
  }, [user]);

  const loadSettings = useCallback(async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setLoading(true);
    try {
      const next = normalizeResponse(await getAudioSettings());
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      serverLoadedRef.current = true;
      setServerResponse(next);
      setDraft(toDraft(next.settings));
      setHasGwdgKey(next.hasGwdgKey);
      setSaveError(null);
      setLoadError(null);
    } catch (err) {
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      setLoadError(getApiErrorMessage(err, LOAD_ERROR_FALLBACK));
    } finally {
      loadingRef.current = false;
      if (mountedRef.current && requestId === requestIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const savedDraft = useMemo(
    () => (serverResponse ? toDraft(serverResponse.settings) : null),
    [serverResponse]
  );
  const payload = useMemo(() => (draft ? toPayload(draft) : null), [draft]);
  const dirty = useMemo(
    () =>
      payload !== null &&
      savedDraft !== null &&
      JSON.stringify(payload) !== JSON.stringify(toPayload(savedDraft)),
    [payload, savedDraft]
  );

  const updateDraft = (patch: Partial<AudioSettingsDraft>) => {
    if (saving) return;
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const handleBackendChange = (nextBackend: AudioBackend) => {
    if (!BACKENDS.includes(nextBackend)) return;
    setDraft((prev) => {
      if (!prev || saving) return prev;
      if (nextBackend === "saia" && !hasGwdgKey) return prev;
      if (nextBackend === "parakeet" && !prev.parakeetEnabled) return prev;
      return { ...prev, backend: nextBackend };
    });
  };

  const handleParakeetToggle = (enabled: boolean) => {
    if (!draft || saving) return;
    if (!enabled && draft.backend === "parakeet") {
      const fallbackBackend: AudioBackend = hasGwdgKey ? "saia" : "local";
      setDraft({ ...draft, parakeetEnabled: false, backend: fallbackBackend });
      notify(
        `Parakeet deaktiviert – Backend auf „${BACKEND_INFO[fallbackBackend].title}“ umgestellt.`,
        "info"
      );
      return;
    }
    setDraft({ ...draft, parakeetEnabled: enabled });
  };

  const handleSave = async () => {
    if (!draft || !serverResponse || saving || !dirty) return;
    setSaving(true);
    setSaveError(null);
    try {
      const next = normalizeResponse(await updateAudioSettings(toPayload(draft)));
      if (!mountedRef.current) return;
      serverLoadedRef.current = true;
      setServerResponse(next);
      setDraft(toDraft(next.settings));
      setHasGwdgKey(next.hasGwdgKey);
      setSaveError(null);
      notify("Audio-Einstellungen gespeichert", "success");
    } catch (err) {
      if (!mountedRef.current) return;
      const message = getApiErrorMessage(err, SAVE_ERROR_FALLBACK);
      setSaveError(message);
      notify(message, "error");
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleReset = () => {
    if (!serverResponse || !draft || saving) return;
    setDraft(toDraft(serverResponse.settings));
    setSaveError(null);
  };

  const saiaUnavailable = Boolean(draft && draft.backend === "saia" && !hasGwdgKey);
  const parakeetInactiveSelected = Boolean(
    draft && draft.backend === "parakeet" && !draft.parakeetEnabled
  );
  const localEndpointMissing = Boolean(
    draft && draft.backend === "local" && !draft.localEndpoint.trim()
  );
  const promptTooLong = Boolean(draft && draft.prompt.trim().length > MAX_PROMPT_LENGTH);

  return (
    <Paper
      component="section"
      aria-labelledby="audio-settings-title"
      sx={{ p: 3, mb: 3 }}
      variant="outlined"
    >
      <Typography id="audio-settings-title" variant="h6" gutterBottom>
        Audio &amp; Transkription
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Die Backend-Wahl gilt für neue Aufnahmen. Jeder Nutzer nutzt eigene Schlüssel und Endpunkte.
        GWDG SAIA Whisper überträgt die Audiodaten an die GWDG Academic Cloud; der lokale Sidecar
        bleibt im eigenen Netz. „Nur lokal“ ist pro Aufnahme ein harter Deckel, den der Server
        durchsetzt. Pro Aufnahme kann das Backend später gewechselt werden; bestehende
        Parakeet-Aufnahmen bleiben lesbar.
      </Typography>
      <Alert severity="info" variant="outlined" sx={{ mb: 2 }}>
        Audiodateien und Transkripte bleiben im eigenen Vault; nur bei SAIA wird die zur
        Transkription vorbereitete Audiodatei an GWDG übertragen. Bei lokalem Sidecar/Parakeet
        verlässt nichts das Homelab.
      </Alert>

      {loadError && !serverResponse ? (
        <Alert
          severity="error"
          action={
            <Button
              color="inherit"
              size="small"
              onClick={() => {
                void loadSettings();
              }}
              loading={loading}
              disabled={loading}
            >
              Erneut versuchen
            </Button>
          }
        >
          {loadError}
        </Alert>
      ) : !serverResponse && loading ? (
        <Stack direction="row" spacing={1.5} alignItems="center">
          <CircularProgress size={18} aria-label="Audio-Einstellungen werden geladen" />
          <Typography variant="body2" color="text.secondary">
            Audio-Einstellungen werden geladen …
          </Typography>
        </Stack>
      ) : serverResponse && draft ? (
        <Box aria-busy={saving}>
          <Typography variant="subtitle1" fontWeight={600} sx={{ mb: 1.5 }}>
            Backend für neue Aufnahmen
          </Typography>

          {saiaUnavailable && (
            <Alert severity="warning" sx={{ mb: 1.5 }}>
              SAIA Whisper ist als Backend eingestellt, aber es ist kein GWDG-API-Schlüssel
              hinterlegt. Bitte unter „KI“ einen Schlüssel hinterlegen oder ein anderes Backend
              wählen; sonst lässt sich die Einstellung nicht speichern.
            </Alert>
          )}
          {parakeetInactiveSelected && (
            <Alert severity="warning" sx={{ mb: 1.5 }}>
              Parakeet ist als Backend eingestellt, aber nicht aktiviert. Aktiviere „Parakeet
              aktivieren“ oder wähle ein anderes Backend, bevor du speicherst.
            </Alert>
          )}

          <RadioGroup
            aria-label="Audio-Backend für neue Aufnahmen"
            name="audio-backend"
            value={draft.backend}
            onChange={(event) => handleBackendChange(event.target.value as AudioBackend)}
            sx={{ gap: 2 }}
          >
            {BACKENDS.map((backend) => {
              const info = BACKEND_INFO[backend];
              const selected = draft.backend === backend;
              const disabled =
                saving ||
                (backend === "saia" && !hasGwdgKey) ||
                (backend === "parakeet" && !draft.parakeetEnabled);
              const descriptionId = `audio-backend-${backend}-description`;
              const hintId = `audio-backend-${backend}-hint`;
              const hint =
                backend === "saia" && !hasGwdgKey
                  ? "Für SAIA Whisper zuerst unter „KI“ einen GWDG-API-Schlüssel hinterlegen."
                  : backend === "parakeet" && !draft.parakeetEnabled
                    ? "Standardmäßig inaktiv. Aktiviere Parakeet, um dieses Backend auszuwählen."
                    : null;

              return (
                <Paper
                  key={backend}
                  variant="outlined"
                  sx={{ p: 2, borderColor: selected ? "primary.main" : "divider" }}
                >
                  <FormControlLabel
                    value={backend}
                    control={
                      <Radio
                        size="small"
                        inputProps={{
                          "aria-label": `${info.title} als Audio-Backend verwenden`,
                          "aria-describedby": hint
                            ? `${descriptionId} ${hintId}`
                            : descriptionId,
                        }}
                      />
                    }
                    label={
                      <Typography variant="subtitle1" component="span" fontWeight={600}>
                        {info.title}
                      </Typography>
                    }
                    disabled={disabled}
                    sx={{ mb: 0.5 }}
                  />
                  <Typography id={descriptionId} variant="body2" color="text.secondary">
                    {info.description}
                  </Typography>

                  {backend === "saia" && hint && (
                    <Typography
                      id={hintId}
                      variant="caption"
                      color="text.secondary"
                      display="block"
                      sx={{ mt: 0.75 }}
                    >
                      {hint}
                    </Typography>
                  )}

                  {backend === "local" && selected && (
                    <Stack spacing={2} sx={{ mt: 2 }}>
                      {localEndpointMissing && (
                        <Alert severity="warning" variant="outlined">
                          Für den lokalen Sidecar ist noch kein Endpunkt hinterlegt. Bitte trage eine
                          Endpunkt-URL ein.
                        </Alert>
                      )}
                      <TextField
                        id="audio-local-endpoint"
                        label="Endpunkt-URL"
                        placeholder="http://127.0.0.1:8000/v1"
                        value={draft.localEndpoint}
                        onChange={(event) => updateDraft({ localEndpoint: event.target.value })}
                        disabled={saving}
                        fullWidth
                        size="small"
                        autoComplete="off"
                        inputProps={{
                          maxLength: MAX_LOCAL_ENDPOINT_LENGTH,
                          spellCheck: false,
                        }}
                        helperText="Nur http/https, localhost/private LAN-Adressen oder kurze Docker-Servicenamen; keine Zugangsdaten/Query-Parameter."
                      />
                      <TextField
                        id="audio-local-model"
                        label="Modell"
                        placeholder={DEFAULT_LOCAL_MODEL}
                        value={draft.localModel}
                        onChange={(event) => updateDraft({ localModel: event.target.value })}
                        disabled={saving}
                        fullWidth
                        size="small"
                        autoComplete="off"
                        inputProps={{
                          maxLength: MAX_LOCAL_MODEL_LENGTH,
                          spellCheck: false,
                        }}
                        helperText="OpenAI-kompatibler Modellname des Sidecars; Standard: whisper-1."
                        sx={{ maxWidth: { sm: 360 } }}
                      />
                    </Stack>
                  )}

                  {backend === "parakeet" && (
                    <Box sx={{ mt: 1.25 }}>
                      <FormControlLabel
                        control={
                          <Switch
                            checked={draft.parakeetEnabled}
                            onChange={(event) => handleParakeetToggle(event.target.checked)}
                            disabled={saving}
                          />
                        }
                        label="Parakeet aktivieren"
                      />
                      {hint && (
                        <Typography
                          id={hintId}
                          variant="caption"
                          color="text.secondary"
                          display="block"
                        >
                          {hint}
                        </Typography>
                      )}
                    </Box>
                  )}
                </Paper>
              );
            })}
          </RadioGroup>

          <Divider sx={{ my: 2.5 }} />

          <Typography variant="subtitle1" fontWeight={600} gutterBottom>
            Transkription
          </Typography>
          <FormControlLabel
            control={
              <Switch
                checked={draft.diarize}
                onChange={(event) => updateDraft({ diarize: event.target.checked })}
                disabled={saving}
              />
            }
            label="Sprechertrennung (Diarization) für SAIA"
          />
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 2 }}>
            Kennzeichnet Sprecher in Segmenten; Qualität wird nicht garantiert. Nur bei SAIA
            wirksam.
          </Typography>

          <TextField
            id="audio-vocabulary-prompt"
            label="Vokabular-Prompt (optional)"
            value={draft.prompt}
            onChange={(event) => updateDraft({ prompt: event.target.value })}
            disabled={saving}
            fullWidth
            multiline
            minRows={2}
            maxRows={3}
            error={promptTooLong}
            inputProps={{ maxLength: MAX_PROMPT_LENGTH }}
            helperText={
              <Box
                component="span"
                sx={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  gap: 1.5,
                }}
              >
                <Box component="span">
                  {promptTooLong
                    ? `Der Vokabular-Prompt darf höchstens ${MAX_PROMPT_LENGTH} Zeichen lang sein.`
                    : "Freigegebene Namen/Begriffe zur besseren Schreibweise, z. B. „TaskMaster, Academic Cloud, Notizbuch“. Max. 500 Zeichen; wird an das gewählte Backend gesendet."}
                </Box>
                <Box
                  component="span"
                  sx={{ whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}
                >
                  {draft.prompt.length}/{MAX_PROMPT_LENGTH}
                </Box>
              </Box>
            }
          />

          {saveError && (
            <Alert severity="error" sx={{ mt: 2 }} onClose={() => setSaveError(null)}>
              {saveError}
            </Alert>
          )}

          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            flexWrap="wrap"
            useFlexGap
            sx={{ mt: 2.5 }}
          >
            <Button
              variant="contained"
              onClick={() => {
                void handleSave();
              }}
              loading={saving}
              disabled={saving || !dirty}
              aria-label="Audio-Einstellungen speichern"
            >
              Speichern
            </Button>
            <Button
              variant="outlined"
              onClick={handleReset}
              disabled={saving || !dirty}
              aria-label="Änderungen an den Audio-Einstellungen verwerfen"
            >
              Verwerfen
            </Button>
            {dirty && !saving && (
              <Typography variant="caption" color="text.secondary">
                Ungespeicherte Änderungen
              </Typography>
            )}
          </Stack>
        </Box>
      ) : null}
    </Paper>
  );
}
