import { useEffect, useRef, useState } from "react";
import { Link as RouterLink, useLocation } from "react-router-dom";
import {
  Box, Typography, Paper, Stack, Switch, FormControlLabel, Button,
  TextField, MenuItem, Alert, Divider, Link, Chip, Radio, RadioGroup,
} from "@mui/material";
import { CheckCircleOutline as CheckCircleOutlineIcon } from "@mui/icons-material";
import { useAuth } from "../context/AuthContext";
import { useNotify } from "../context/NotifyContext";
import { VaultMigrationSection } from "../components/vault/VaultMigrationSection";
import { AudioSettingsSection } from "../components/settings/AudioSettingsSection";
import { AiModelSelector } from "../components/settings/AiModelSelector";
import { EntityRecognitionSection } from "../components/settings/EntityRecognitionSection";
import { KnowledgeSettingsSection } from "../components/settings/KnowledgeSettingsSection";
import { ReflectionPresetsSection } from "../components/settings/ReflectionPresetsSection";
import {
  updateDefaultPrivate, updateHabitConfirm, updateTranscriptionLanguage,
  saveAiKey, setAiProvider, clearAiKey, updatePomodoroSettings,
  type AiProvider, type PomodoroSettings,
} from "../api/authApi";
import { playChime, unlockAudio } from "../pomodoro/chime";

const POMODORO_FIELDS: { key: Exclude<keyof PomodoroSettings, "sound">; label: string; min: number; max: number }[] = [
  { key: "workMinutes", label: "Fokus (Min)", min: 1, max: 180 },
  { key: "shortBreakMinutes", label: "Kurze Pause (Min)", min: 1, max: 60 },
  { key: "longBreakMinutes", label: "Lange Pause (Min)", min: 1, max: 120 },
  { key: "longBreakEvery", label: "Lange Pause nach … Pomodoros", min: 2, max: 12 },
];

/** Pomodoro-Längen und Ton – gelten für Timer und Planungs-Hinweise. */
function PomodoroSettingsSection() {
  const { user, login } = useAuth();
  const notify = useNotify();
  const [draft, setDraft] = useState<PomodoroSettings | null>(user?.pomodoroSettings ?? null);
  useEffect(() => { if (user) setDraft(user.pomodoroSettings); }, [user?.pomodoroSettings]);
  if (!user || !draft) return null;

  const valid = POMODORO_FIELDS.every((f) => Number.isInteger(draft[f.key]) && draft[f.key] >= f.min && draft[f.key] <= f.max);
  const dirty = JSON.stringify(draft) !== JSON.stringify(user.pomodoroSettings);
  const weeklyPomodoros = Object.values(user.capacity ?? {}).reduce((sum, v) => sum + v, 0);
  const weeklyMinutes = weeklyPomodoros * (valid ? draft.workMinutes : user.pomodoroSettings.workMinutes);

  const save = async () => {
    try {
      login(await updatePomodoroSettings(draft));
      notify("Pomodoro-Einstellungen gespeichert");
    } catch {
      notify("Einstellungen konnten nicht gespeichert werden", "error");
    }
  };

  return (
    <Paper sx={{ p: 3, mb: 3 }} variant="outlined">
      <Typography variant="h6" gutterBottom>Pomodoro</Typography>
      <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "1fr 1fr", sm: "repeat(4, 1fr)" }, mb: 2 }}>
        {POMODORO_FIELDS.map((f) => (
          <TextField
            key={f.key} size="small" type="number" label={f.label} value={draft[f.key]}
            inputProps={{ min: f.min, max: f.max, inputMode: "numeric" }}
            onChange={(e) => setDraft({ ...draft, [f.key]: Number(e.target.value) })}
            error={!(draft[f.key] >= f.min && draft[f.key] <= f.max)}
          />
        ))}
      </Box>
      <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
        <FormControlLabel
          control={<Switch checked={draft.sound} onChange={(e) => setDraft({ ...draft, sound: e.target.checked })} />}
          label="Klingelton am Ende"
        />
        <Button size="small" onClick={() => { unlockAudio(); playChime(); }}>Ton testen</Button>
        <Box sx={{ flex: 1 }} />
        <Button variant="contained" onClick={save} disabled={!valid || !dirty}>Speichern</Button>
      </Stack>
      <Typography variant="body2" mt={1}>
        Tagesbudget:{" "}
        {weeklyPomodoros > 0
          ? `${weeklyPomodoros} Pomodoros / Woche ≈ ${Math.floor(weeklyMinutes / 60)}:${String(weeklyMinutes % 60).padStart(2, "0")} h Fokuszeit`
          : "noch nicht festgelegt"}
        {" · "}<Link component={RouterLink} to="/profile">im Profil anpassen</Link>
      </Typography>
      <Typography variant="body2" color="text.secondary" mt={1}>
        Den Timer startest du in jeder Aufgabe („Pomodoro starten“) oder oben über das Uhr-Symbol.
        Auf dem Handy klingelt er nur, solange TaskMaster geöffnet ist.
      </Typography>
    </Paper>
  );
}

const AI_PROVIDER_ORDER: AiProvider[] = ["gwdg", "gemini", "deepseek"];

const AI_PROVIDER_INFO: Record<AiProvider, {
  name: string;
  shortName: string;
  keyPlaceholder: string;
  keyHelp: string;
  summary: string;
  external: boolean;
}> = {
  gwdg: {
    name: "GWDG Academic Cloud (SAIA)",
    shortName: "GWDG",
    keyPlaceholder: "SAIA-API-Schlüssel",
    keyHelp: "Schlüssel aus dem SAIA-Dashboard der GWDG.",
    summary: "Verwendet ausschließlich die freigegebenen internen Modelle der GWDG (kein Arcana/saia-rag).",
    external: false,
  },
  gemini: {
    name: "Google Gemini",
    shortName: "Google Gemini",
    keyPlaceholder: "AIza… / AQ.…",
    keyHelp: "API-Schlüssel aus Google AI Studio.",
    summary: "Bei Nutzung werden Prompt-Inhalte an Google übertragen.",
    external: true,
  },
  deepseek: {
    name: "DeepSeek",
    shortName: "DeepSeek",
    keyPlaceholder: "sk-…",
    keyHelp: "API-Schlüssel aus der DeepSeek-Plattform.",
    summary: "Bei Nutzung werden Prompt-Inhalte an DeepSeek übertragen.",
    external: true,
  },
};

const LEGACY_AI_KEY_STORAGE_KEYS = [
  "taskmaster_ai_api_key",
  "taskmaster_gemini_key",
  "taskmaster_deepseek_key",
] as const;
const LEGACY_AI_PROVIDER_STORAGE_KEY = "taskmaster_ai_provider";
const LEGACY_AI_STORAGE_KEYS = [...LEGACY_AI_KEY_STORAGE_KEYS, LEGACY_AI_PROVIDER_STORAGE_KEY];

type PendingAiAction = { provider: AiProvider; action: "save" | "remove" | "default" };

interface ApiErrorBody {
  response?: { data?: { error?: { code?: string; message?: string } } };
}

/** Servermeldung übernehmen; bei fehlendem Schlüssel um die Handlungsanweisung ergänzen. */
function getApiErrorMessage(err: unknown, fallback: string): string {
  const apiError = (err as ApiErrorBody | null | undefined)?.response?.data?.error;
  if (!apiError) return fallback;
  if (apiError.code === "AI_KEY_MISSING") {
    return `${apiError.message ?? "Kein API-Schlüssel hinterlegt."} Bitte speichere zuerst einen Schlüssel.`;
  }
  return apiError.message || fallback;
}

/** Ordnet alte, noch im Browser liegende Schlüssel einem Anbieter zu (Präfix hat Vorrang). */
function detectLegacyAiProvider(key: string, storedProvider: string | null): AiProvider {
  if (key.startsWith("AIza") || key.startsWith("AQ.")) return "gemini";
  if (key.startsWith("sk-")) return "deepseek";
  if (storedProvider === "gwdg" || storedProvider === "gemini" || storedProvider === "deepseek") {
    return storedProvider;
  }
  return "deepseek";
}

export function SettingsPage() {
  const { user, login } = useAuth();
  const notify = useNotify();
  const location = useLocation();
  const [defaultPrivate, setDefaultPrivate] = useState(user?.defaultPrivate ?? true);
  const [keyDrafts, setKeyDrafts] = useState<Record<AiProvider, string>>({ gwdg: "", gemini: "", deepseek: "" });
  const [pendingAiAction, setPendingAiAction] = useState<PendingAiAction | null>(null);
  const [autoTranscribe, setAutoTranscribe] = useState(() => localStorage.getItem("taskmaster.autoTranscribe") === "true");
  // Erhöht sich nach Modell- oder Schlüsseländerungen, damit der Entitäts-Status den
  // wirksamen Anbieter und Modellnamen sofort neu lädt (ohne automatische Neuanalyse).
  const [entityRefreshSignal, setEntityRefreshSignal] = useState(0);
  const migrated = useRef(false);

  const bumpEntityRefresh = () => setEntityRefreshSignal((value) => value + 1);

  useEffect(() => {
    if (user) setDefaultPrivate(user.defaultPrivate);
  }, [user?.defaultPrivate]);

  // Deeplinks wie /settings#entity-recognition oder /settings#ai-settings scrollen zum Abschnitt.
  useEffect(() => {
    if (!location.hash) return;
    const id = location.hash.slice(1);
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [location.hash]);

  // Einmaliger Umzug: noch im Browser liegende Alt-Schlüssel wandern auf den Server.
  useEffect(() => {
    if (!user || migrated.current) return;
    migrated.current = true;

    const legacyKeys = LEGACY_AI_KEY_STORAGE_KEYS
      .map((storageKey) => localStorage.getItem(storageKey)?.trim() ?? "")
      .filter((value) => value.length > 0);
    const legacyProvider = localStorage.getItem(LEGACY_AI_PROVIDER_STORAGE_KEY);
    const removeLegacyKeys = () =>
      LEGACY_AI_STORAGE_KEYS.forEach((storageKey) => localStorage.removeItem(storageKey));

    if (legacyKeys.length === 0) {
      if (legacyProvider !== null) removeLegacyKeys();
      return;
    }
    if (user.hasAiKey || Object.values(user.aiKeys).some(Boolean)) {
      removeLegacyKeys();
      return;
    }

    const key = legacyKeys.find((value) => value.startsWith("AIza") || value.startsWith("AQ."))
      || legacyKeys.find((value) => value.startsWith("sk-"))
      || legacyKeys[0];
    const provider = detectLegacyAiProvider(key, legacyProvider);
    saveAiKey(provider, key)
      .then((updated) => {
        login(updated);
        removeLegacyKeys();
        notify(`KI-Schlüssel für ${AI_PROVIDER_INFO[provider].name} aus dem Browser übernommen`);
      })
      .catch(() => {});
  }, [user, login, notify]);

  if (!user) return null;

  const handleDefaultPrivate = async (value: boolean) => {
    setDefaultPrivate(value);
    try {
      const updated = await updateDefaultPrivate(value);
      login(updated);
    } catch {
      setDefaultPrivate(!value);
      notify("Einstellung konnte nicht gespeichert werden", "error");
    }
  };

  const handleHabitConfirm = async (value: boolean) => {
    try {
      login(await updateHabitConfirm(value));
    } catch {
      notify("Einstellung konnte nicht gespeichert werden", "error");
    }
  };

  const handleLanguage = async (value: "de" | "en" | "auto") => {
    try {
      login(await updateTranscriptionLanguage(value));
    } catch {
      notify("Einstellung konnte nicht gespeichert werden", "error");
    }
  };

  const handleSaveAiKey = async (provider: AiProvider) => {
    const key = keyDrafts[provider].trim();
    if (!key || pendingAiAction) return;
    const providerInfo = AI_PROVIDER_INFO[provider];
    const hadKey = user.aiKeys[provider];
    const wasDefault = user.aiProvider === provider;
    setPendingAiAction({ provider, action: "save" });
    try {
      const updated = await saveAiKey(provider, key);
      login(updated);
      bumpEntityRefresh();
      setKeyDrafts((drafts) => ({ ...drafts, [provider]: "" }));
      const defaultNote = wasDefault ? "" : " und als Standardanbieter gesetzt";
      notify(`Schlüssel für ${providerInfo.name} ${hadKey ? "aktualisiert" : "gespeichert"}${defaultNote}`);
    } catch (err) {
      notify(
        getApiErrorMessage(err, `Schlüssel für ${providerInfo.name} konnte nicht gespeichert werden`),
        "error"
      );
    } finally {
      setPendingAiAction(null);
    }
  };

  const handleRemoveAiKey = async (provider: AiProvider) => {
    if (pendingAiAction) return;
    const providerInfo = AI_PROVIDER_INFO[provider];
    const wasDefault = user.aiProvider === provider;
    setPendingAiAction({ provider, action: "remove" });
    try {
      const updated = await clearAiKey(provider);
      login(updated);
      bumpEntityRefresh();
      setKeyDrafts((drafts) => ({ ...drafts, [provider]: "" }));
      const defaultNote = wasDefault && updated.aiProvider !== provider ? " – Standardanbieter zurückgesetzt" : "";
      notify(`Schlüssel für ${providerInfo.name} entfernt${defaultNote}`);
    } catch (err) {
      notify(
        getApiErrorMessage(err, `Schlüssel für ${providerInfo.name} konnte nicht entfernt werden`),
        "error"
      );
    } finally {
      setPendingAiAction(null);
    }
  };

  const handleSetDefaultAiProvider = async (provider: AiProvider) => {
    if (pendingAiAction || provider === user.aiProvider) return;
    const providerInfo = AI_PROVIDER_INFO[provider];
    if (!user.aiKeys[provider]) {
      notify(`Für ${providerInfo.name} ist kein Schlüssel hinterlegt. Bitte speichere zuerst einen Schlüssel.`, "warning");
      return;
    }
    setPendingAiAction({ provider, action: "default" });
    try {
      const updated = await setAiProvider(provider);
      login(updated);
      notify(`Standardanbieter: ${providerInfo.name}`);
    } catch (err) {
      notify(
        getApiErrorMessage(err, `Standardanbieter konnte nicht auf ${providerInfo.name} gesetzt werden`),
        "error"
      );
    } finally {
      setPendingAiAction(null);
    }
  };

  const storedAiProviders = AI_PROVIDER_ORDER.filter((provider) => user.aiKeys[provider]);
  const storedAiSummary = storedAiProviders.map((provider) => AI_PROVIDER_INFO[provider].name).join(", ");
  const activeAiDefault = user.aiProvider && user.aiKeys[user.aiProvider] ? user.aiProvider : null;
  const missingKeyAiDefault = user.aiProvider && !user.aiKeys[user.aiProvider] ? user.aiProvider : null;

  return (
    <Box maxWidth={760} mx="auto">
      <Typography variant="h4" mb={2}>Einstellungen</Typography>

      <Paper sx={{ p: 3, mb: 3 }} variant="outlined">
        <Typography variant="h6" gutterBottom>Allgemein</Typography>
        <FormControlLabel
          control={<Switch checked={defaultPrivate} onChange={(e) => handleDefaultPrivate(e.target.checked)} />}
          label="Neue Aufgaben standardmäßig privat"
        />
        <Typography variant="body2" color="text.secondary">
          Gilt für Formular, Quick-Add und API. Unteraufgaben erben die Privatheit ihrer Elternaufgabe.
          Stammdaten, Avatar und Passwort findest du im{" "}
          <Link component={RouterLink} to="/profile">Profil</Link>.
        </Typography>
      </Paper>

      <Paper
        id="ai-settings"
        sx={{ p: 3, mb: 3, scrollMarginTop: "84px" }}
        variant="outlined"
      >
        <Typography variant="h6" gutterBottom>KI</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          Jeder Nutzer hinterlegt seine eigenen API-Schlüssel. Sie werden verschlüsselt auf dem Server
          gespeichert, nie an den Browser zurückgegeben und nicht im Browser abgelegt. Der Standardanbieter
          gilt für alle KI-Funktionen. Für jeden Anbieter mit Schlüssel wählst du unten das globale
          Textmodell und ein Tool-Modell für den Task-Agent.
        </Typography>
        {storedAiProviders.length === 0 ? (
          <Alert severity="info" sx={{ mb: 2 }}>
            Noch kein Schlüssel hinterlegt. Ohne Schlüssel stehen KI-Funktionen wie „KI-GTD“ und der
            Mindmap-Generator nicht zur Verfügung.
          </Alert>
        ) : (
          <Alert severity="success" sx={{ mb: 2 }}>
            Schlüssel hinterlegt: {storedAiSummary}. Standardanbieter:{" "}
            {activeAiDefault ? AI_PROVIDER_INFO[activeAiDefault].name : "noch nicht gewählt"}.
          </Alert>
        )}
        {missingKeyAiDefault && (
          <Alert severity="warning" sx={{ mb: 2 }}>
            Für den Standardanbieter {AI_PROVIDER_INFO[missingKeyAiDefault].name} ist kein Schlüssel
            hinterlegt. Bitte wähle einen Anbieter mit hinterlegtem Schlüssel als Standard.
          </Alert>
        )}
        <Alert severity="warning" variant="outlined" sx={{ mb: 2 }}>
          <strong>Externe Anbieter:</strong> Wenn du Google Gemini oder DeepSeek als Standard wählst,
          verlassen die Prompt-Inhalte dein Homelab und werden an Google bzw. DeepSeek übertragen.
        </Alert>
        <Alert severity="info" variant="outlined" sx={{ mb: 2 }}>
          <strong>Modellwahl:</strong> Das globale Modell gilt für die Task-KI und den
          Mindmap-Generator, die Reflexion sowie die KI-Entitätserkennung. Solange du nichts
          auswählst, bleiben für Task-KI und Reflexion die bisherigen Aufgabenregeln aktiv; die
          Entitätserkennung nutzt die Empfehlung. Der Task-Agent nutzt dagegen das Tool-Modell.
          Die Entitätserkennung hat keinen eigenen Modellschalter – sie verwendet das globale
          Modell ihres Analyse-Anbieters. Es gibt keinen stillen Fallback:
          Ist ein gespeichertes Modell nicht mehr verfügbar, musst du neu wählen. Eine
          Modelländerung startet keine automatische Neuanalyse.
        </Alert>
        <RadioGroup
          aria-label="Standardanbieter für KI-Funktionen"
          name="ai-default-provider"
          value={user.aiProvider ?? ""}
          onChange={(event) => {
            const provider = event.target.value as AiProvider;
            if (provider !== user.aiProvider) void handleSetDefaultAiProvider(provider);
          }}
          sx={{ gap: 2 }}
        >
          {AI_PROVIDER_ORDER.map((provider) => {
            const providerInfo = AI_PROVIDER_INFO[provider];
            const hasKey = user.aiKeys[provider];
            const isDefault = user.aiProvider === provider;
            const draft = keyDrafts[provider];
            const busy = pendingAiAction !== null;
            const saving = pendingAiAction?.provider === provider && pendingAiAction.action === "save";
            const removing = pendingAiAction?.provider === provider && pendingAiAction.action === "remove";

            return (
              <Paper
                key={provider}
                variant="outlined"
                sx={{ p: 2, borderColor: isDefault ? "primary.main" : "divider" }}
              >
                <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mb: 1 }}>
                  <Typography variant="subtitle1" fontWeight={600}>{providerInfo.name}</Typography>
                  <Chip
                    size="small"
                    variant="outlined"
                    color={providerInfo.external ? "warning" : "info"}
                    label={providerInfo.external ? "Externer Anbieter" : "Interne Modelle"}
                  />
                  {hasKey ? (
                    <Chip
                      size="small"
                      color="success"
                      icon={<CheckCircleOutlineIcon />}
                      label="Schlüssel hinterlegt"
                    />
                  ) : (
                    <Chip size="small" variant="outlined" label="Kein Schlüssel" />
                  )}
                </Stack>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                  {providerInfo.summary}
                </Typography>
                <FormControlLabel
                  value={provider}
                  control={
                    <Radio
                      size="small"
                      inputProps={{ "aria-label": `${providerInfo.name} als Standardanbieter verwenden` }}
                    />
                  }
                  label="Standardanbieter"
                  disabled={!hasKey || busy}
                />
                {!hasKey && (
                  <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
                    Speichere zuerst einen Schlüssel, um diesen Anbieter als Standard zu wählen.
                  </Typography>
                )}
                <TextField
                  id={`ai-key-${provider}`}
                  fullWidth
                  size="small"
                  type="password"
                  label={`API-Schlüssel (${providerInfo.shortName})`}
                  placeholder={providerInfo.keyPlaceholder}
                  value={draft}
                  onChange={(event) => setKeyDrafts((drafts) => ({ ...drafts, [provider]: event.target.value }))}
                  disabled={busy}
                  autoComplete="off"
                  helperText={providerInfo.keyHelp}
                  slotProps={{ htmlInput: { spellCheck: false } }}
                  sx={{ mt: 1 }}
                />
                <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ mt: 1.5 }}>
                  <Button
                    variant="contained"
                    size="small"
                    onClick={() => { void handleSaveAiKey(provider); }}
                    disabled={busy || !draft.trim()}
                    aria-label={
                      hasKey
                        ? `Schlüssel für ${providerInfo.name} ersetzen`
                        : `Schlüssel für ${providerInfo.name} speichern`
                    }
                  >
                    {saving ? "Speichern…" : hasKey ? "Schlüssel ersetzen" : "Schlüssel speichern"}
                  </Button>
                  {hasKey && (
                    <Button
                      color="error"
                      size="small"
                      onClick={() => { void handleRemoveAiKey(provider); }}
                      disabled={busy}
                      aria-label={`Schlüssel für ${providerInfo.name} entfernen`}
                    >
                      {removing ? "Entfernen…" : "Schlüssel entfernen"}
                    </Button>
                  )}
                </Stack>
                <AiModelSelector
                  provider={provider}
                  providerName={providerInfo.name}
                  hasKey={hasKey}
                  onPreferencesChanged={bumpEntityRefresh}
                />
              </Paper>
            );
          })}
        </RadioGroup>
      </Paper>

      <ReflectionPresetsSection />

      <EntityRecognitionSection refreshSignal={entityRefreshSignal} />

      <KnowledgeSettingsSection />

      <AudioSettingsSection />

      <VaultMigrationSection />

      <PomodoroSettingsSection />

      <Paper sx={{ p: 3 }} variant="outlined">
        <Typography variant="h6" gutterBottom>Verhalten</Typography>
        <Stack spacing={2}>
          <FormControlLabel
            control={<Switch checked={user.confirmHabitCompletion} onChange={(e) => handleHabitConfirm(e.target.checked)} />}
            label="Habit-Erledigung bestätigen lassen"
          />
          <TextField
            select size="small" label="Transkriptionssprache"
            value={user.transcriptionLanguage}
            onChange={(e) => handleLanguage(e.target.value as "de" | "en" | "auto")}
            sx={{ maxWidth: 260 }}
          >
            <MenuItem value="de">Deutsch</MenuItem>
            <MenuItem value="en">Englisch</MenuItem>
            <MenuItem value="auto">Automatisch</MenuItem>
          </TextField>
          <Box>
            <FormControlLabel
              control={<Switch checked={autoTranscribe} onChange={(e) => { setAutoTranscribe(e.target.checked); localStorage.setItem("taskmaster.autoTranscribe", String(e.target.checked)); }} />}
              label="Neue Aufnahmen automatisch transkribieren"
            />
            <Typography variant="caption" color="text.secondary" display="block">
              Diese Einstellung gilt nur für dieses Gerät.
            </Typography>
          </Box>
        </Stack>
        <Divider sx={{ my: 2 }} />
        <Link component={RouterLink} to="/audio">Audio-Übersicht öffnen</Link>
      </Paper>
    </Box>
  );
}
