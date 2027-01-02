import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  FormControl,
  InputLabel,
  LinearProgress,
  Link,
  List,
  ListItemButton,
  MenuItem,
  Paper,
  Select,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import {
  CheckCircleOutline as SavedIcon,
  ChevronRight as ChevronRightIcon,
  Lock as LockIcon,
  Refresh as RefreshIcon,
  Send as SendIcon,
} from "@mui/icons-material";
import {
  analyzeReflection,
  chatWithReflection,
  getReflectionApiErrorMessage,
  getReflectionPresets,
  getSavedReflection,
  listSavedReflections,
  type ReflectionChatHistoryMessage,
  type ReflectionPresetList,
  type ReflectionPresetProvenance,
  type ReflectionPresetView,
  type ReflectionProvider,
  type ReflectionSource,
  type SavedReflectionDetail,
  type SavedReflectionSummary,
} from "../api/wikiApi";
import { DictateButton, type DictationStatus } from "../components/audio/DictateButton";
import { BusyArea } from "../components/common/BusyArea";
import { ReflectionMarkdown } from "../components/reflection/ReflectionMarkdown";
import { ReflectionPresetBadges } from "../components/reflection/ReflectionPresetBadges";
import { ReflectionSources } from "../components/reflection/ReflectionSources";
import { SavedReflectionDialog } from "../components/reflection/SavedReflectionDialog";
import {
  frontmatterText,
  getSavedPresetChipLabel,
  getSavedReflectionPhase,
  getSavedReflectionPreset,
  SAVED_REFLECTION_PHASE_LABELS,
} from "../components/reflection/reflectionMeta";
import { useActivity } from "../context/ActivityContext";
import { useAuth } from "../context/AuthContext";
import { formatDateTime, formatDay } from "../utils/format";

const PROVIDER_ORDER: ReflectionProvider[] = ["gwdg", "gemini", "deepseek"];

const PROVIDER_LABELS: Record<ReflectionProvider, string> = {
  gwdg: "GWDG Academic Cloud (SAIA)",
  gemini: "Google Gemini",
  deepseek: "DeepSeek",
};

function getProviderLabel(provider: string): string {
  return PROVIDER_LABELS[provider as ReflectionProvider] ?? provider;
}

function isExternalProvider(provider: ReflectionProvider): boolean {
  return provider === "gemini" || provider === "deepseek";
}

/** Nur die letzten 12 Nachrichten gehen als Verlauf mit; der Thread bleibt rein im Component-State. */
const MAX_HISTORY_MESSAGES = 12;
/** Serverseitige Obergrenze je Verlaufseintrag. */
const MAX_HISTORY_ENTRY_CHARS = 8000;
const MAX_MESSAGE_CHARS = 4000;

/** Sitzungskennung nach Servermuster `[A-Za-z0-9_-]{8,64}` (UUID oder Fallback). */
function generateSessionId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // Fallback unten
  }
  const randomPart = () => Math.random().toString(36).slice(2, 10);
  return `refl_${Date.now().toString(36)}_${randomPart()}${randomPart()}`.slice(0, 64);
}

function getSavedDateLabel(item: SavedReflectionSummary, detail?: SavedReflectionDetail): string {
  const day = item.date ?? detail?.date ?? frontmatterText(detail?.frontmatter, "date");
  if (day) return formatDay(day);
  const created = item.createdAt ?? detail?.createdAt;
  return created ? formatDateTime(created) : "–";
}

type ReflectionPhase = "analysis" | "chat";

interface ReflectionChatMessage {
  role: "user" | "assistant";
  phase: ReflectionPhase;
  content: string;
  provider?: ReflectionProvider;
  model?: string;
  sources?: ReflectionSource[];
  citedSourceIndexes?: number[];
  reflection?: { id: string; path: string; title: string } | null;
  saveError?: string | null;
  preset?: ReflectionPresetProvenance | null;
}

type FailedAttempt =
  | { kind: "analysis"; content: string }
  | { kind: "chat"; content: string; history: ReflectionChatHistoryMessage[] };

interface AnalysisContext {
  /** ID der gespeicherten Analyse; `null`, wenn das Speichern fehlschlug. */
  id: string | null;
  content: string;
  presetId: string;
}

interface ExternalDialogState {
  provider: ReflectionProvider;
  action: "select" | "send" | "retry";
}

function provenanceFromPreset(preset: ReflectionPresetView): ReflectionPresetProvenance {
  return {
    id: preset.id,
    name: preset.name,
    kind: preset.kind,
    version: preset.version,
    promptSha256: "",
    experimental: preset.experimental,
  };
}

/** Kürzt einen Verlaufseintrag auf die serverseitige Obergrenze (8000 Zeichen). */
function fitHistoryEntry(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length <= MAX_HISTORY_ENTRY_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_HISTORY_ENTRY_CHARS - 1)}…`;
}

/**
 * Baut den Chat-Verlauf für `/reflections/chat`.
 *
 * - Ist die Analyse gespeichert (`analysisId`), injiziert der Server sie selbst;
 *   dann gehen nur die Chat-Nachrichten mit.
 * - Ohne gespeicherte Analyse (Speicherfehler) wird der Analysetext als erste
 *   Assistant-Nachricht vorangestellt, damit der Kontext erhalten bleibt.
 *   Er wird dabei auf die serverseitige Längengrenze gekürzt und bleibt auch bei
 *   vielen Chat-Nachrichten der erste Eintrag.
 */
function buildChatHistory(
  messages: ReflectionChatMessage[],
  analysis: AnalysisContext | null
): ReflectionChatHistoryMessage[] {
  const chatMessages: ReflectionChatHistoryMessage[] = messages
    .filter((message) => message.phase === "chat")
    .map((message) => ({
      role: message.role,
      content: message.role === "assistant" ? fitHistoryEntry(message.content) : message.content,
    }))
    .filter((message) => message.content.length > 0);

  if (analysis?.id) {
    return chatMessages.slice(-MAX_HISTORY_MESSAGES);
  }

  const prefix: ReflectionChatHistoryMessage[] = [];
  if (analysis?.content.trim()) {
    prefix.push({ role: "assistant", content: fitHistoryEntry(analysis.content) });
  }
  const remaining = Math.max(0, MAX_HISTORY_MESSAGES - prefix.length);
  const recent = remaining > 0 ? chatMessages.slice(-remaining) : [];
  return [...prefix, ...recent];
}

function appendDictatedText(current: string, text: string): string {
  const addition = text.trim();
  if (!addition) return current;
  if (!current) return addition;
  return /\s$/.test(current) ? `${current}${addition}` : `${current} ${addition}`;
}

function ReflectionChatBubble({ message }: { message: ReflectionChatMessage }) {
  if (message.role === "user") {
    return (
      <Box
        data-reflection-message=""
        sx={{
          alignSelf: "flex-end",
          maxWidth: { xs: "92%", sm: "84%" },
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
          alignItems: "flex-end",
          gap: 0.25,
        }}
      >
        <Paper
          elevation={0}
          sx={{
            px: 1.75,
            py: 1.1,
            maxWidth: "100%",
            bgcolor: "primary.main",
            color: "primary.contrastText",
            borderRadius: 2,
            borderBottomRightRadius: 4,
          }}
        >
          <Typography
            variant="body2"
            component="div"
            sx={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
          >
            {message.content}
          </Typography>
        </Paper>
        <Typography variant="caption" color="text.secondary" sx={{ mx: 0.5 }}>
          {message.phase === "analysis" ? "Analyse-Frage" : "Chat"}
        </Typography>
      </Box>
    );
  }

  const providerLabel = message.provider ? getProviderLabel(message.provider) : null;
  const caption = [providerLabel, message.model ?? null].filter(Boolean).join(" · ");
  const sources = message.sources ?? [];
  const citedSourceIndexes = message.citedSourceIndexes ?? [];
  const reflection = message.reflection ?? null;
  const saveError = message.saveError ?? null;
  const preset = message.preset ?? null;
  const isAnalysis = message.phase === "analysis";
  const presetChipLabel = preset
    ? `Stil: ${preset.name}${preset.version ? ` · v${preset.version}` : ""}`
    : null;

  return (
    <Box
      data-reflection-message=""
      sx={{
        alignSelf: "flex-start",
        width: "100%",
        maxWidth: { xs: "100%", sm: isAnalysis ? "96%" : "92%" },
        minWidth: 0,
      }}
    >
      <Stack
        direction="row"
        spacing={0.75}
        useFlexGap
        flexWrap="wrap"
        alignItems="center"
        sx={{ mb: 0.5, mx: 0.5 }}
      >
        <Chip
          size="small"
          label={isAnalysis ? "Analyse" : "Chat"}
          color={isAnalysis ? "primary" : "default"}
          variant={isAnalysis ? "filled" : "outlined"}
          sx={{ height: 20, fontSize: "0.68rem", "& .MuiChip-label": { px: 0.75 } }}
        />
        {presetChipLabel && (
          <Chip
            size="small"
            variant="outlined"
            color="secondary"
            label={presetChipLabel}
            sx={{ height: 20, fontSize: "0.68rem", "& .MuiChip-label": { px: 0.75 } }}
          />
        )}
        {preset?.experimental && (
          <Chip
            size="small"
            variant="outlined"
            color="warning"
            label="Experimentell"
            sx={{ height: 20, fontSize: "0.68rem", "& .MuiChip-label": { px: 0.75 } }}
          />
        )}
      </Stack>
      <Paper
        elevation={0}
        sx={{
          px: 1.75,
          py: 1.25,
          maxWidth: "100%",
          bgcolor: "action.hover",
          color: "text.primary",
          border: 1,
          borderColor: "divider",
          borderRadius: 2,
          borderBottomLeftRadius: 4,
        }}
      >
        <ReflectionMarkdown compact>{message.content}</ReflectionMarkdown>
      </Paper>
      {caption && (
        <Typography
          variant="caption"
          color="text.secondary"
          display="block"
          sx={{ mt: 0.5, mx: 0.5, overflowWrap: "anywhere" }}
        >
          {caption}
        </Typography>
      )}
      <ReflectionSources sources={sources} citedSourceIndexes={citedSourceIndexes} />
      {reflection && (
        <Stack direction="row" spacing={0.5} alignItems="flex-start" sx={{ mt: 0.75, mx: 0.5 }}>
          <SavedIcon sx={{ fontSize: 15, color: "success.main", mt: "1px", flexShrink: 0 }} />
          <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
            Im Vault gespeichert:{" "}
            <Box
              component="span"
              sx={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" }}
            >
              {reflection.path}
            </Box>
          </Typography>
        </Stack>
      )}
      {!reflection && saveError && (
        <Alert severity="warning" sx={{ mt: 1, py: 0.25 }}>
          {saveError}
        </Alert>
      )}
      {!reflection && !saveError && (
        <Typography
          variant="caption"
          color="text.secondary"
          display="block"
          sx={{ mt: 0.75, mx: 0.5 }}
        >
          Nicht im Vault gespeichert.
        </Typography>
      )}
      {isAnalysis && !reflection && (
        <Typography
          variant="caption"
          color="text.secondary"
          display="block"
          sx={{ mt: 0.5, mx: 0.5, overflowWrap: "anywhere" }}
        >
          {saveError
            ? "Der Chat nutzt den Analysetext trotzdem als Gesprächskontext."
            : "Die Analyse bleibt als Kontext für dieses Gespräch erhalten."}
        </Typography>
      )}
    </Box>
  );
}

/**
 * Reflexion: erst ausführliche, strukturierte Analyse im gewählten Gesprächsstil,
 * danach Chat darüber. Der Stil wird pro Gespräch fixiert; der Standardstil kommt
 * aus den Einstellungen. Gesprächsinhalte bleiben im Tab; jede erfolgreiche
 * Analyse und Antwort wird als rohe Reflexion im Vault gespeichert.
 *
 * Es werden nur `/vault/...`-Endpunkte aufgerufen; der Task-Agent und Aufgaben
 * sind hier bewusst nicht erreichbar.
 */
export function ReflectionPage() {
  const { user } = useAuth();
  const { isAreaBusy, refresh: refreshActivity } = useActivity();

  const areaBusy = isAreaBusy("reflection");

  /* Anbieter: GWDG bevorzugt, falls ein Schlüssel vorhanden ist. */
  const availableProviders = useMemo(
    () => PROVIDER_ORDER.filter((provider) => Boolean(user?.aiKeys?.[provider])),
    [user]
  );
  const defaultProvider = useMemo<ReflectionProvider | null>(() => {
    if (availableProviders.includes("gwdg")) return "gwdg";
    const preferred = user?.aiProvider ?? null;
    if (preferred && availableProviders.includes(preferred)) return preferred;
    return availableProviders[0] ?? null;
  }, [user?.aiProvider, availableProviders]);

  const [providerChoice, setProviderChoice] = useState<ReflectionProvider | null>(null);
  const selectedProvider: ReflectionProvider | null =
    providerChoice && availableProviders.includes(providerChoice) ? providerChoice : defaultProvider;
  const providerLabel = selectedProvider ? getProviderLabel(selectedProvider) : null;
  const configMissing = selectedProvider === null;
  const externalProvider = selectedProvider ? isExternalProvider(selectedProvider) : false;
  /** Welcher externe Anbieter in dieser Sitzung bereits bestätigt wurde. */
  const confirmedExternalRef = useRef<ReflectionProvider | null>(null);
  const [externalDialog, setExternalDialog] = useState<ExternalDialogState | null>(null);
  const [externalDialogOpen, setExternalDialogOpen] = useState(false);

  /* Gesprächsstile */
  const [presetList, setPresetList] = useState<ReflectionPresetList | null>(null);
  const [presetsLoading, setPresetsLoading] = useState(true);
  const [presetsError, setPresetsError] = useState<string | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  /** Beim ersten Senden fixierter Stil (bleibt auch bei Listen-Reload stabil). */
  const [lockedPreset, setLockedPreset] = useState<ReflectionPresetView | null>(null);
  const presetsSeqRef = useRef(0);

  /* Gespräch */
  const [messages, setMessages] = useState<ReflectionChatMessage[]>([]);
  const [analysisContext, setAnalysisContext] = useState<AnalysisContext | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [requestKind, setRequestKind] = useState<ReflectionPhase | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [failedAttempt, setFailedAttempt] = useState<FailedAttempt | null>(null);
  const [sessionId, setSessionId] = useState<string>(() => generateSessionId());
  const sendingRef = useRef(false);
  const chatContainerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  /* Diktat */
  const [dictating, setDictating] = useState(false);
  const [dictationStatus, setDictationStatus] = useState<DictationStatus>("idle");

  /* Gespeicherte Reflexionen */
  const [savedReflections, setSavedReflections] = useState<SavedReflectionSummary[]>([]);
  const [savedDetails, setSavedDetails] = useState<Record<string, SavedReflectionDetail>>({});
  const [savedLoading, setSavedLoading] = useState(true);
  const [savedError, setSavedError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogSummary, setDialogSummary] = useState<SavedReflectionSummary | null>(null);
  const [dialogDetail, setDialogDetail] = useState<SavedReflectionDetail | null>(null);
  const [dialogLoading, setDialogLoading] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const savedRequestRef = useRef(0);
  const dialogRequestRef = useRef(0);

  const loadSavedReflections = useCallback(async () => {
    const requestId = ++savedRequestRef.current;
    setSavedLoading(true);
    setSavedError(null);
    try {
      const items = await listSavedReflections(10);
      if (!mountedRef.current || requestId !== savedRequestRef.current) return;
      setSavedReflections(items);

      // Anbieter/Modell/Phase/Stil stehen im Frontmatter – Details nachladen,
      // damit die Chips auch nach einem Neuladen sichtbar sind. Fehler hier
      // sind nicht blockierend.
      const fetched = await Promise.all(
        items.map(async (item) => {
          try {
            return [item.id, await getSavedReflection(item.id)] as const;
          } catch {
            return null;
          }
        })
      );
      if (!mountedRef.current || requestId !== savedRequestRef.current) return;
      const fresh: Record<string, SavedReflectionDetail> = {};
      for (const entry of fetched) {
        if (entry) fresh[entry[0]] = entry[1];
      }
      setSavedDetails((prev) => {
        const merged: Record<string, SavedReflectionDetail> = {};
        for (const item of items) {
          const detail = fresh[item.id] ?? prev[item.id];
          if (detail) merged[item.id] = detail;
        }
        return merged;
      });
    } catch (err) {
      if (!mountedRef.current || requestId !== savedRequestRef.current) return;
      setSavedError(
        getReflectionApiErrorMessage(err, "Gespeicherte Reflexionen konnten nicht geladen werden.")
      );
    } finally {
      if (mountedRef.current && requestId === savedRequestRef.current) {
        setSavedLoading(false);
      }
    }
  }, []);

  const loadPresets = useCallback(async (quiet = false) => {
    const seq = ++presetsSeqRef.current;
    if (!quiet) setPresetsLoading(true);
    setPresetsError(null);
    try {
      const next = await getReflectionPresets();
      if (!mountedRef.current || seq !== presetsSeqRef.current) return;
      setPresetList(next);
      setSelectedPresetId((current) =>
        current && next.presets.some((preset) => preset.id === current) ? current : null
      );
    } catch (err) {
      if (!mountedRef.current || seq !== presetsSeqRef.current) return;
      setPresetsError(
        getReflectionApiErrorMessage(err, "Gesprächsstile konnten nicht geladen werden.")
      );
    } finally {
      if (mountedRef.current && seq === presetsSeqRef.current) setPresetsLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadSavedReflections();
    void loadPresets();
    return () => {
      mountedRef.current = false;
      savedRequestRef.current += 1;
      dialogRequestRef.current += 1;
      presetsSeqRef.current += 1;
    };
  }, [loadSavedReflections, loadPresets]);

  // Nach dem Ende einer (auch fremden) Verarbeitung die gespeicherten
  // Reflexionen und – falls kein Gespräch läuft – den Standardstil auffrischen.
  const wasAreaBusyRef = useRef(false);
  useEffect(() => {
    if (areaBusy) {
      wasAreaBusyRef.current = true;
      return;
    }
    if (!wasAreaBusyRef.current) return;
    wasAreaBusyRef.current = false;
    void loadSavedReflections();
    void loadPresets(true);
  }, [areaBusy, loadSavedReflections, loadPresets]);

  useEffect(() => {
    const container = chatContainerRef.current;
    if (!container) return;
    const last = messages[messages.length - 1];
    // Eine ausführliche Analyse soll von oben lesbar sein statt ans Ende zu
    // springen; Chat-Antworten und eigene Nachrichten scrolled man ans Ende.
    if (!sending && last?.role === "assistant" && last.phase === "analysis") {
      const nodes = container.querySelectorAll<HTMLElement>("[data-reflection-message]");
      const target = nodes[nodes.length - 1];
      if (target) {
        const containerRect = container.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        container.scrollTop += targetRect.top - containerRect.top - 4;
        return;
      }
    }
    container.scrollTop = container.scrollHeight;
  }, [messages, sending]);

  // Wird der gewählte Anbieter außerhalb einer Bestätigung gewechselt (z. B.
  // Schlüssel entfernt), ist eine frühere externe Bestätigung nicht mehr gültig.
  useEffect(() => {
    if (confirmedExternalRef.current && selectedProvider !== confirmedExternalRef.current) {
      confirmedExternalRef.current = null;
    }
  }, [selectedProvider]);

  const defaultPreset = useMemo<ReflectionPresetView | null>(() => {
    if (!presetList) return null;
    return (
      presetList.presets.find((preset) => preset.id === presetList.defaultPresetId) ??
      presetList.presets.find((preset) => preset.isDefault) ??
      presetList.presets[0] ??
      null
    );
  }, [presetList]);

  const selectedPreset = useMemo<ReflectionPresetView | null>(() => {
    if (!presetList) return null;
    if (selectedPresetId) {
      const found = presetList.presets.find((preset) => preset.id === selectedPresetId);
      if (found) return found;
    }
    return defaultPreset;
  }, [presetList, selectedPresetId, defaultPreset]);

  const effectivePreset = lockedPreset ?? selectedPreset;
  const presetLocked = lockedPreset !== null;
  const presetOptions = useMemo(() => {
    const list = presetList?.presets ?? [];
    if (lockedPreset && !list.some((preset) => preset.id === lockedPreset.id)) {
      return [...list, lockedPreset];
    }
    return list;
  }, [presetList, lockedPreset]);

  const phase: ReflectionPhase = analysisContext ? "chat" : "analysis";
  const reflectionBusy = sending || areaBusy;
  const busyLabel = sending
    ? requestKind === "chat" || analysisContext
      ? "Reflexion denkt nach…"
      : "Analyse läuft…"
    : areaBusy
      ? "Reflexion wird auf einem anderen Gerät verarbeitet…"
      : undefined;

  const overLimit = input.length > MAX_MESSAGE_CHARS;

  const canSend =
    !sending &&
    !areaBusy &&
    !dictating &&
    !configMissing &&
    !overLimit &&
    input.trim().length > 0 &&
    Boolean(effectivePreset);

  const presetSelectorDisabled =
    presetLocked ||
    sending ||
    areaBusy ||
    dictating ||
    presetsLoading ||
    !presetList ||
    presetList.presets.length === 0;

  const providerSelectorDisabled =
    sending || areaBusy || dictating || availableProviders.length === 0;

  const hasConversation =
    messages.length > 0 ||
    analysisContext !== null ||
    chatError !== null ||
    failedAttempt !== null ||
    input.length > 0;
  const newConversationDisabled = sending || areaBusy || dictating || !hasConversation;

  const runAnalysis = async (
    content: string,
    provider: ReflectionProvider,
    preset: ReflectionPresetView
  ) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setRequestKind("analysis");
    setChatError(null);
    setFailedAttempt(null);
    setLockedPreset(preset);
    setSelectedPresetId(preset.id);
    setMessages((prev) => [...prev, { role: "user", phase: "analysis", content }]);
    setInput("");

    try {
      const response = await analyzeReflection({
        message: content,
        provider,
        sessionId,
        presetId: preset.id,
      });
      if (!mountedRef.current) return;

      const responsePreset = response.preset ?? provenanceFromPreset(preset);
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          phase: "analysis",
          content: response.analysis,
          provider: response.provider ?? provider,
          model: response.model ?? "",
          sources: Array.isArray(response.sources) ? response.sources : [],
          citedSourceIndexes: Array.isArray(response.citedSourceIndexes)
            ? response.citedSourceIndexes
            : [],
          reflection: response.reflection ?? null,
          saveError: response.saveError ?? null,
          preset: responsePreset,
        },
      ]);
      setAnalysisContext({
        id: response.reflection?.id ?? null,
        content: response.analysis,
        presetId: responsePreset.id,
      });
      if (response.sessionId) setSessionId(response.sessionId);
      setFailedAttempt(null);
      void loadSavedReflections();
    } catch (err) {
      if (!mountedRef.current) return;
      // Optimistische Nutzernachricht zurücknehmen; die Eingabe bleibt erhalten
      // und der Stil wird wieder wählbar, weil noch kein Gespräch läuft.
      setMessages((prev) => {
        if (prev.length === 0) return prev;
        const last = prev[prev.length - 1];
        if (last.role === "user" && last.phase === "analysis" && last.content === content) {
          return prev.slice(0, -1);
        }
        return prev;
      });
      setInput(content);
      setLockedPreset(null);
      setChatError(
        getReflectionApiErrorMessage(err, "Die Analyse ist fehlgeschlagen. Bitte versuche es erneut.")
      );
      setFailedAttempt({ kind: "analysis", content });
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) {
        setSending(false);
        setRequestKind(null);
        void refreshActivity();
      }
    }
  };

  const runChat = async (
    content: string,
    history: ReflectionChatHistoryMessage[],
    provider: ReflectionProvider,
    preset: ReflectionPresetView,
    context: AnalysisContext,
    appendUserMessage: boolean
  ) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setRequestKind("chat");
    setChatError(null);
    setFailedAttempt(null);
    if (appendUserMessage) {
      setMessages((prev) => [...prev, { role: "user", phase: "chat", content }]);
      setInput("");
    }

    try {
      const response = await chatWithReflection({
        message: content,
        history: history.slice(-MAX_HISTORY_MESSAGES),
        provider,
        sessionId,
        presetId: context.presetId || preset.id,
        ...(context.id ? { analysisId: context.id } : {}),
      });
      if (!mountedRef.current) return;

      const responsePreset = response.preset ?? provenanceFromPreset(preset);
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          phase: "chat",
          content: response.reply,
          provider: response.provider ?? provider,
          model: response.model ?? "",
          sources: Array.isArray(response.sources) ? response.sources : [],
          citedSourceIndexes: Array.isArray(response.citedSourceIndexes)
            ? response.citedSourceIndexes
            : [],
          reflection: response.reflection ?? null,
          saveError: response.saveError ?? null,
          preset: responsePreset,
        },
      ]);
      if (response.sessionId) setSessionId(response.sessionId);
      setFailedAttempt(null);
      void loadSavedReflections();
    } catch (err) {
      if (!mountedRef.current) return;
      // Die Nutzernachricht bleibt im Thread; der Fehler kann mit demselben
      // Versuch erneut gesendet werden.
      setChatError(
        getReflectionApiErrorMessage(err, "Die Anfrage ist fehlgeschlagen. Bitte versuche es erneut.")
      );
      setFailedAttempt({ kind: "chat", content, history });
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) {
        setSending(false);
        setRequestKind(null);
        void refreshActivity();
      }
    }
  };

  const submitInput = async (providerOverride?: ReflectionProvider) => {
    if (sendingRef.current || sending || areaBusy || dictating) return;
    const provider = providerOverride ?? selectedProvider;
    if (!provider) return;
    const content = input.trim();
    if (!content || input.length > MAX_MESSAGE_CHARS) return;
    if (!effectivePreset) return;
    if (isExternalProvider(provider) && confirmedExternalRef.current !== provider) {
      setExternalDialog({ provider, action: "send" });
      setExternalDialogOpen(true);
      return;
    }
    if (!analysisContext) {
      await runAnalysis(content, provider, effectivePreset);
    } else {
      const history = buildChatHistory(messages, analysisContext);
      await runChat(content, history, provider, effectivePreset, analysisContext, true);
    }
  };

  const handleSend = () => {
    if (sendingRef.current || sending || areaBusy || dictating) return;
    const provider = selectedProvider;
    if (!provider) return;
    const content = input.trim();
    if (!content || input.length > MAX_MESSAGE_CHARS) return;
    if (!effectivePreset) return;
    if (isExternalProvider(provider) && confirmedExternalRef.current !== provider) {
      setExternalDialog({ provider, action: "send" });
      setExternalDialogOpen(true);
      return;
    }
    void submitInput(provider);
  };

  const retryFailedAttempt = async (providerOverride?: ReflectionProvider) => {
    if (!failedAttempt || sendingRef.current || sending || areaBusy || dictating) return;
    const provider = providerOverride ?? selectedProvider;
    if (!provider) return;
    const preset = effectivePreset;
    if (!preset) return;
    if (isExternalProvider(provider) && confirmedExternalRef.current !== provider) {
      setExternalDialog({ provider, action: "retry" });
      setExternalDialogOpen(true);
      return;
    }
    if (failedAttempt.kind === "analysis") {
      await runAnalysis(failedAttempt.content, provider, preset);
    } else if (analysisContext) {
      await runChat(
        failedAttempt.content,
        failedAttempt.history,
        provider,
        preset,
        analysisContext,
        false
      );
    }
  };

  const handleRetry = () => {
    if (!failedAttempt || sendingRef.current || sending || areaBusy || dictating) return;
    void retryFailedAttempt();
  };

  const handleProviderSelect = (provider: ReflectionProvider) => {
    if (sending || areaBusy || dictating) return;
    if (isExternalProvider(provider) && confirmedExternalRef.current !== provider) {
      setExternalDialog({ provider, action: "select" });
      setExternalDialogOpen(true);
      return;
    }
    if (!isExternalProvider(provider)) confirmedExternalRef.current = null;
    setProviderChoice(provider);
  };

  const handleConfirmExternal = () => {
    const pendingDialog = externalDialog;
    if (!pendingDialog) return;
    const { provider, action } = pendingDialog;
    confirmedExternalRef.current = provider;
    setProviderChoice(provider);
    setExternalDialogOpen(false);
    if (action === "send") {
      void submitInput(provider);
    } else if (action === "retry") {
      void retryFailedAttempt(provider);
    }
  };

  const handlePresetChange = (presetId: string) => {
    if (presetLocked || sending || areaBusy || dictating) return;
    setSelectedPresetId(presetId);
  };

  const handleExampleQuestion = (question: string) => {
    if (sending || areaBusy || dictating || configMissing) return;
    if (failedAttempt?.kind === "analysis") {
      setFailedAttempt(null);
      setChatError(null);
    }
    setInput(question);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleDictationBusy = useCallback((busy: boolean) => {
    setDictating(busy);
  }, []);

  const handleDictationStatus = useCallback((status: DictationStatus) => {
    setDictationStatus(status);
    if (status === "idle") setDictating(false);
    else setDictating(true);
  }, []);

  const handleTranscript = useCallback((text: string) => {
    setInput((current) => appendDictatedText(current, text));
  }, []);

  const startNewConversation = () => {
    if (sendingRef.current || sending || areaBusy || dictating) return;
    setMessages([]);
    setAnalysisContext(null);
    setInput("");
    setChatError(null);
    setFailedAttempt(null);
    setLockedPreset(null);
    setSelectedPresetId(null);
    setSessionId(generateSessionId());
    // Standardstil frisch aus den Einstellungen übernehmen (falls geändert).
    void loadPresets(true);
  };

  const openReflection = async (item: SavedReflectionSummary, force = false) => {
    const requestId = ++dialogRequestRef.current;
    const cached = savedDetails[item.id] ?? null;
    setDialogOpen(true);
    setDialogSummary(item);
    setDialogError(null);
    setDialogDetail(cached);
    if (cached && !force) {
      setDialogLoading(false);
      return;
    }
    setDialogLoading(true);
    try {
      const detail = await getSavedReflection(item.id);
      if (!mountedRef.current || requestId !== dialogRequestRef.current) return;
      setDialogDetail(detail);
      setSavedDetails((prev) => ({ ...prev, [item.id]: detail }));
    } catch (err) {
      if (!mountedRef.current || requestId !== dialogRequestRef.current) return;
      setDialogError(
        getReflectionApiErrorMessage(err, "Die gespeicherte Reflexion konnte nicht geladen werden.")
      );
    } finally {
      if (mountedRef.current && requestId === dialogRequestRef.current) {
        setDialogLoading(false);
      }
    }
  };

  const closeDialog = () => {
    dialogRequestRef.current += 1;
    setDialogOpen(false);
    setDialogLoading(false);
    setDialogError(null);
  };

  const retryDialog = () => {
    if (dialogSummary) void openReflection(dialogSummary, true);
  };

  const dialogProviderRaw = frontmatterText(dialogDetail?.frontmatter, "provider");
  const dialogProviderLabel = dialogProviderRaw ? getProviderLabel(dialogProviderRaw) : null;

  const dictationStatusLabel =
    dictationStatus === "starting"
      ? "Mikrofon wird geprüft…"
      : dictationStatus === "recording"
        ? "Aufnahme läuft – Diktat mit dem Stopp-Symbol beenden. Senden ist gesperrt, bis der Text eingefügt ist."
        : dictationStatus === "transcribing"
          ? "Diktat wird lokal transkribiert… Senden ist gesperrt, bis der Text eingefügt ist."
          : null;

  const savedRefreshDisabled = savedLoading || sending || areaBusy;

  return (
    <Box sx={{ maxWidth: 1100, mx: "auto" }}>
      <Typography variant="h4" component="h1">
        Reflexion
      </Typography>
      <Typography
        variant="body2"
        color="text.secondary"
        sx={{ mt: 1, mb: 2, maxWidth: 860, lineHeight: 1.6 }}
      >
        Die Reflexion arbeitet ausschließlich mit deinen eigenen Vault-Auszügen; der Task-Agent und
        deine Aufgaben sind für sie nicht zugänglich. Wähle einen Gesprächsstil und beschreibe, was
        dich beschäftigt: Die Analyse erstellt eine ausführliche, strukturierte Ausarbeitung mit
        Quellen; anschließend kannst du darüber ins Gespräch kommen. Ausgewählte Vault-Auszüge und
        deine Nachrichten werden an den gewählten KI-Anbieter übertragen. Jede erfolgreiche Analyse
        und Antwort wird als rohe Reflexion in deinem Vault gespeichert.
      </Typography>

      {configMissing && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          Es ist noch kein KI-Anbieter mit hinterlegtem Schlüssel verfügbar.{" "}
          <Link component={RouterLink} to="/settings" underline="always">
            KI-Anbieter und Schlüssel in den Einstellungen hinterlegen
          </Link>
        </Alert>
      )}

      {externalProvider && providerLabel && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          <strong>Externer KI-Anbieter:</strong> Vault-Auszüge und deine Nachrichten werden an{" "}
          {providerLabel} übertragen.
        </Alert>
      )}

      {selectedProvider === "gwdg" && (
        <Alert severity="info" sx={{ mb: 2 }}>
          Ausgewählte Vault-Auszüge und deine Nachrichten werden für die Analyse und die Antwort an
          die GWDG Academic Cloud (SAIA) übertragen.
        </Alert>
      )}

      <Paper variant="outlined" sx={{ p: { xs: 1.5, sm: 2.5 }, mb: 3, borderRadius: 2 }}>
        <Stack
          direction={{ xs: "column", lg: "row" }}
          spacing={1.5}
          justifyContent="space-between"
          alignItems={{ xs: "stretch", lg: "center" }}
          sx={{ mb: 1.5 }}
        >
          <Box sx={{ minWidth: 0, flex: "1 1 260px" }}>
            <Typography variant="h6" component="h2">
              Analyse &amp; Gespräch
            </Typography>
            <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.25 }}>
              Die passenden Vault-Auszüge werden automatisch gesucht – du musst keine Quellen einfügen.
            </Typography>
          </Box>
          <Stack
            direction={{ xs: "column", sm: "row" }}
            spacing={1}
            useFlexGap
            flexWrap="wrap"
            alignItems={{ xs: "stretch", sm: "center" }}
            sx={{ flexShrink: 0 }}
          >
            <FormControl
              size="small"
              sx={{ minWidth: { xs: "100%", sm: 250 } }}
              disabled={presetSelectorDisabled}
            >
              <InputLabel id="reflection-preset-label">Gesprächsstil</InputLabel>
              <Select
                labelId="reflection-preset-label"
                id="reflection-preset-select"
                label="Gesprächsstil"
                value={effectivePreset?.id ?? ""}
                displayEmpty
                onChange={(event) => handlePresetChange(String(event.target.value))}
                renderValue={(value) => {
                  const found = presetOptions.find((preset) => preset.id === value);
                  if (found) return found.name;
                  if (presetsLoading) return "Wird geladen…";
                  return "Kein Stil verfügbar";
                }}
              >
                {presetOptions.length === 0 ? (
                  <MenuItem value="" disabled>
                    Kein Stil verfügbar
                  </MenuItem>
                ) : (
                  presetOptions.map((preset) => (
                    <MenuItem key={preset.id} value={preset.id}>
                      {preset.name}
                      {preset.kind === "custom" ? " (eigener Stil)" : ""}
                    </MenuItem>
                  ))
                )}
              </Select>
            </FormControl>
            <FormControl
              size="small"
              sx={{ minWidth: { xs: "100%", sm: 230 } }}
              disabled={providerSelectorDisabled}
            >
              <InputLabel id="reflection-provider-label">KI-Anbieter</InputLabel>
              <Select
                labelId="reflection-provider-label"
                id="reflection-provider-select"
                label="KI-Anbieter"
                value={selectedProvider ?? ""}
                displayEmpty
                onChange={(event) =>
                  handleProviderSelect(event.target.value as ReflectionProvider)
                }
                renderValue={(value) =>
                  value ? getProviderLabel(String(value)) : "Kein Anbieter mit Schlüssel"
                }
              >
                {availableProviders.length === 0 ? (
                  <MenuItem value="" disabled>
                    Kein Anbieter mit Schlüssel
                  </MenuItem>
                ) : (
                  availableProviders.map((provider) => (
                    <MenuItem key={provider} value={provider}>
                      {getProviderLabel(provider)}
                    </MenuItem>
                  ))
                )}
              </Select>
            </FormControl>
            <Button
              size="small"
              variant="outlined"
              onClick={startNewConversation}
              disabled={newConversationDisabled}
              sx={{ flexShrink: 0, minHeight: 40 }}
            >
              Neues Gespräch
            </Button>
          </Stack>
        </Stack>

        <Box
          sx={{
            mb: 2,
            p: { xs: 1.25, sm: 1.5 },
            border: 1,
            borderColor: "divider",
            borderRadius: 2,
            bgcolor: "background.paper",
          }}
        >
          {effectivePreset ? (
            <Stack spacing={1}>
              <Stack
                direction="row"
                spacing={1}
                useFlexGap
                flexWrap="wrap"
                alignItems="center"
                sx={{ rowGap: 0.75 }}
              >
                <Typography variant="subtitle2" component="h3" sx={{ fontWeight: 600 }}>
                  {effectivePreset.name}
                </Typography>
                <ReflectionPresetBadges
                  preset={effectivePreset}
                  showDefault={false}
                  showOverridden={false}
                />
              </Stack>
              {effectivePreset.shortDescription && (
                <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                  {effectivePreset.shortDescription}
                </Typography>
              )}
              {effectivePreset.exampleQuestions.length > 0 && (
                <Box>
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    display="block"
                    sx={{ mb: 0.5 }}
                  >
                    Beispielfragen – klicken füllt das Eingabefeld, sendet aber nicht:
                  </Typography>
                  <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap">
                    {effectivePreset.exampleQuestions.slice(0, 3).map((question, index) => (
                      <Chip
                        key={`${index}-${question}`}
                        size="small"
                        variant="outlined"
                        label={question}
                        onClick={() => handleExampleQuestion(question)}
                        disabled={sending || areaBusy || dictating || configMissing}
                        sx={{
                          maxWidth: "100%",
                          height: "auto",
                          "& .MuiChip-label": {
                            whiteSpace: "normal",
                            py: 0.5,
                            lineHeight: 1.4,
                            overflowWrap: "anywhere",
                          },
                        }}
                      />
                    ))}
                  </Stack>
                </Box>
              )}
            </Stack>
          ) : presetsLoading ? (
            <Stack direction="row" spacing={1} alignItems="center">
              <CircularProgress size={14} />
              <Typography variant="caption" color="text.secondary">
                Gesprächsstile werden geladen…
              </Typography>
            </Stack>
          ) : (
            <Typography variant="body2" color="text.secondary">
              Wähle einen Gesprächsstil, um die Analyse zu starten.
            </Typography>
          )}

          {presetLocked && (
            <Stack direction="row" spacing={0.75} alignItems="flex-start" sx={{ mt: 1 }}>
              <LockIcon sx={{ fontSize: 15, color: "text.secondary", mt: "2px", flexShrink: 0 }} />
              <Typography variant="caption" color="text.secondary">
                Der Gesprächsstil ist für dieses Gespräch fixiert. Für einen anderen Stil starte ein
                neues Gespräch.
              </Typography>
            </Stack>
          )}

          {presetsError && (
            <Alert
              severity={presetList ? "warning" : "error"}
              sx={{ mt: 1.5, py: 0.25 }}
              action={
                <Button
                  color="inherit"
                  size="small"
                  onClick={() => void loadPresets()}
                  disabled={presetsLoading || reflectionBusy || dictating}
                >
                  Erneut versuchen
                </Button>
              }
            >
              {presetList
                ? `Gesprächsstile konnten nicht aktualisiert werden: ${presetsError}`
                : presetsError}
            </Alert>
          )}
        </Box>

        <BusyArea busy={reflectionBusy} label={busyLabel} block>
          <Box
            ref={chatContainerRef}
            role="log"
            aria-label="Reflexions-Chatverlauf"
            sx={{
              display: "flex",
              flexDirection: "column",
              gap: 2,
              maxHeight: 600,
              overflowY: "auto",
              pr: 0.5,
              mb: 2,
            }}
          >
            {messages.length === 0 && !sending && (
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ py: 3, px: 1, textAlign: "center" }}
              >
                Noch keine Nachrichten. Beschreibe, was dich beschäftigt – die Analyse sucht passende
                Auszüge aus deinem Vault und erstellt eine ausführliche Ausarbeitung. Danach kannst du
                darüber ins Gespräch kommen.
              </Typography>
            )}
            {messages.map((message, index) => (
              <ReflectionChatBubble key={index} message={message} />
            ))}
            {sending && (
              <Box sx={{ alignSelf: "stretch", pt: 0.5 }}>
                <LinearProgress
                  aria-label={phase === "analysis" ? "Analyse läuft" : "Reflexion denkt nach"}
                  sx={{ borderRadius: 1 }}
                />
                <Typography
                  variant="caption"
                  color="text.secondary"
                  role="status"
                  aria-live="polite"
                  sx={{ display: "block", mt: 0.5 }}
                >
                  {phase === "analysis" ? "Analyse läuft…" : "Reflexion denkt nach…"}
                </Typography>
              </Box>
            )}
          </Box>

          {chatError && (
            <Alert
              severity="error"
              sx={{ mb: 1.5 }}
              action={
                failedAttempt ? (
                  <Button
                    color="inherit"
                    size="small"
                    onClick={handleRetry}
                    disabled={reflectionBusy || dictating || !selectedProvider}
                  >
                    Erneut senden
                  </Button>
                ) : undefined
              }
            >
              {chatError}
            </Alert>
          )}

          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            flexWrap="wrap"
            alignItems="flex-end"
          >
            <TextField
              inputRef={inputRef}
              fullWidth
              multiline
              minRows={2}
              maxRows={8}
              label={phase === "analysis" ? "Was beschäftigt dich?" : "Nachricht an die Reflexion"}
              placeholder={
                phase === "analysis"
                  ? "Was beschäftigt dich? – Analyse starten"
                  : "Nachricht an die Reflexion"
              }
              value={input}
              onChange={(event) => {
                const value = event.target.value;
                setInput(value);
                // Nach einer fehlgeschlagenen Analyse ist „Erneut senden“ nur
                // für den unveränderten Text gedacht; bearbeitet der Nutzer ihn,
                // sendet er ihn einfach neu über „Analyse starten“.
                if (failedAttempt?.kind === "analysis" && value.trim() !== failedAttempt.content) {
                  setFailedAttempt(null);
                  setChatError(null);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  handleSend();
                }
              }}
              disabled={sending || areaBusy || configMissing}
              error={overLimit}
              sx={{ flex: "1 1 320px", minWidth: 0 }}
            />
            <DictateButton
              onText={handleTranscript}
              disabled={sending || areaBusy || configMissing}
              onBusyChange={handleDictationBusy}
              onStatusChange={handleDictationStatus}
              size="medium"
            />
            <Button
              variant="contained"
              onClick={handleSend}
              disabled={!canSend}
              startIcon={
                sending ? <CircularProgress size={16} color="inherit" /> : <SendIcon />
              }
              sx={{ flexShrink: 0, minWidth: 132, minHeight: 56 }}
            >
              {phase === "analysis" ? "Analyse starten" : "Senden"}
            </Button>
          </Stack>

          {dictationStatusLabel && (
            <Typography
              variant="caption"
              color={dictationStatus === "recording" ? "error.main" : "text.secondary"}
              display="block"
              role="status"
              aria-live="polite"
              sx={{ mt: 0.75 }}
            >
              {dictationStatusLabel}
            </Typography>
          )}

          <Stack
            direction="row"
            justifyContent="space-between"
            alignItems="center"
            spacing={1}
            useFlexGap
            flexWrap="wrap"
            sx={{ mt: 0.75 }}
          >
            <Typography
              variant="caption"
              color={overLimit ? "error.main" : "text.secondary"}
              aria-live="polite"
            >
              {input.length} / {MAX_MESSAGE_CHARS} Zeichen
              {overLimit ? " – zu lang (maximal 4000 Zeichen)" : ""}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              Strg+Enter sendet · Enter fügt einen Zeilenumbruch ein.
            </Typography>
          </Stack>
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
            Der Chatverlauf bleibt nur in diesem Tab und wird nicht im Browser gespeichert; jede
            erfolgreiche Analyse und Antwort wird als rohe Reflexion im Vault abgelegt.
          </Typography>
        </BusyArea>
      </Paper>

      <Box component="section" aria-labelledby="saved-reflections-heading">
        <Stack
          direction="row"
          alignItems="center"
          justifyContent="space-between"
          flexWrap="wrap"
          useFlexGap
          gap={1}
          sx={{ mb: 1.5 }}
        >
          <Typography id="saved-reflections-heading" variant="h6" component="h2">
            Gespeicherte Reflexionen
          </Typography>
          <Button
            size="small"
            variant="outlined"
            onClick={() => void loadSavedReflections()}
            disabled={savedRefreshDisabled}
            startIcon={
              savedLoading ? <CircularProgress size={14} color="inherit" /> : <RefreshIcon />
            }
          >
            Aktualisieren
          </Button>
        </Stack>

        {savedError && (
          <Alert
            severity="warning"
            sx={{ mb: 1.5 }}
            action={
              <Button
                color="inherit"
                size="small"
                onClick={() => void loadSavedReflections()}
                disabled={savedRefreshDisabled}
              >
                Erneut versuchen
              </Button>
            }
          >
            {savedError}
          </Alert>
        )}

        <BusyArea
          busy={savedLoading}
          label={
            savedReflections.length > 0
              ? "Gespeicherte Reflexionen werden aktualisiert…"
              : "Gespeicherte Reflexionen werden geladen…"
          }
          block
        >
          {savedReflections.length === 0 ? (
            savedLoading || savedError ? null : (
              <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
                Noch keine gespeicherten Reflexionen. Jede erfolgreiche Analyse und Antwort wird
                automatisch als rohe Reflexion in deinem Vault abgelegt.
              </Typography>
            )
          ) : (
            <Paper variant="outlined" sx={{ borderRadius: 2, overflow: "hidden" }}>
              <List disablePadding>
                {savedReflections.map((item, index) => {
                  const detail = savedDetails[item.id];
                  const frontmatter = detail?.frontmatter;
                  const provider = frontmatterText(frontmatter, "provider");
                  const model = frontmatterText(frontmatter, "model");
                  const savedPhase = frontmatter ? getSavedReflectionPhase(frontmatter) : null;
                  const savedPreset = savedPhase
                    ? getSavedReflectionPreset(frontmatter, savedPhase)
                    : null;
                  const savedPresetLabel = savedPreset
                    ? getSavedPresetChipLabel(savedPreset)
                    : null;
                  return (
                    <ListItemButton
                      key={item.id}
                      onClick={() => void openReflection(item)}
                      divider={index < savedReflections.length - 1}
                      sx={{ alignItems: "flex-start", py: 1.1, px: 1.5 }}
                    >
                      <Box sx={{ minWidth: 0, flex: 1 }}>
                        <Typography
                          variant="body2"
                          component="div"
                          sx={{ fontWeight: 600, overflowWrap: "anywhere" }}
                        >
                          {item.title || "Reflexion"}
                        </Typography>
                        <Stack
                          direction="row"
                          spacing={0.75}
                          alignItems="center"
                          flexWrap="wrap"
                          useFlexGap
                          sx={{ mt: 0.5, rowGap: 0.5 }}
                        >
                          <Typography variant="caption" color="text.secondary">
                            {getSavedDateLabel(item, detail)}
                          </Typography>
                          {savedPhase && (
                            <Chip
                              size="small"
                              label={SAVED_REFLECTION_PHASE_LABELS[savedPhase]}
                              color={savedPhase === "analysis" ? "primary" : "default"}
                              variant={savedPhase === "analysis" ? "filled" : "outlined"}
                            />
                          )}
                          {savedPresetLabel && (
                            <Chip
                              size="small"
                              variant="outlined"
                              color="secondary"
                              label={savedPresetLabel}
                            />
                          )}
                          {provider && (
                            <Chip size="small" variant="outlined" label={getProviderLabel(provider)} />
                          )}
                          {model && <Chip size="small" variant="outlined" label={model} />}
                        </Stack>
                      </Box>
                      <ChevronRightIcon
                        fontSize="small"
                        sx={{ color: "text.disabled", mt: 0.25, ml: 1, flexShrink: 0 }}
                      />
                    </ListItemButton>
                  );
                })}
              </List>
            </Paper>
          )}
        </BusyArea>
      </Box>

      <SavedReflectionDialog
        open={dialogOpen}
        onClose={closeDialog}
        summary={dialogSummary}
        detail={dialogDetail}
        loading={dialogLoading}
        error={dialogError}
        onRetry={retryDialog}
        providerLabel={dialogProviderLabel}
      />

      <Dialog
        open={externalDialogOpen}
        onClose={() => setExternalDialogOpen(false)}
        maxWidth="xs"
        fullWidth
        aria-labelledby="reflection-external-provider-title"
      >
        <DialogTitle id="reflection-external-provider-title" sx={{ fontWeight: 700 }}>
          Externen KI-Anbieter verwenden?
        </DialogTitle>
        <DialogContent>
          <DialogContentText>
            {externalDialog
              ? getProviderLabel(externalDialog.provider)
              : "Der externe Anbieter"}{" "}
            ist kein GWDG-Anbieter. Vault-Auszüge, deine Nachricht und der bisherige
            Gesprächsverlauf werden an diesen Anbieter übertragen und dort verarbeitet. Es gibt
            keinen automatischen Wechsel zu einem anderen Anbieter.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setExternalDialogOpen(false)}>Abbrechen</Button>
          <Button variant="contained" color="warning" onClick={handleConfirmExternal}>
            Trotzdem verwenden
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
