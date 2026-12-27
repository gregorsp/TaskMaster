import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link as RouterLink } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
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
  Refresh as RefreshIcon,
  Send as SendIcon,
} from "@mui/icons-material";
import {
  chatWithReflection,
  getReflectionApiErrorMessage,
  getSavedReflection,
  listSavedReflections,
  type ReflectionChatHistoryMessage,
  type ReflectionProvider,
  type ReflectionSource,
  type SavedReflectionDetail,
  type SavedReflectionSummary,
} from "../api/wikiApi";
import { ReflectionMarkdown } from "../components/reflection/ReflectionMarkdown";
import { ReflectionSources } from "../components/reflection/ReflectionSources";
import { SavedReflectionDialog } from "../components/reflection/SavedReflectionDialog";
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

function frontmatterText(
  frontmatter: Record<string, unknown> | undefined,
  key: string
): string | null {
  const value = frontmatter?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function getSavedDateLabel(item: SavedReflectionSummary, detail?: SavedReflectionDetail): string {
  const day = item.date ?? detail?.date ?? frontmatterText(detail?.frontmatter, "date");
  if (day) return formatDay(day);
  const created = item.createdAt ?? detail?.createdAt;
  return created ? formatDateTime(created) : "–";
}

interface ReflectionChatMessage {
  role: "user" | "assistant";
  content: string;
  provider?: ReflectionProvider;
  model?: string;
  sources?: ReflectionSource[];
  citedSourceIndexes?: number[];
  reflection?: { id: string; path: string; title: string } | null;
  saveError?: string | null;
}

interface FailedAttempt {
  content: string;
  history: ReflectionChatHistoryMessage[];
}

function ReflectionChatBubble({ message }: { message: ReflectionChatMessage }) {
  if (message.role === "user") {
    return (
      <Box sx={{ alignSelf: "flex-end", maxWidth: { xs: "92%", sm: "84%" }, minWidth: 0 }}>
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
      </Box>
    );
  }

  const providerLabel = message.provider ? getProviderLabel(message.provider) : null;
  const caption = [providerLabel, message.model ?? null].filter(Boolean).join(" · ");
  const sources = message.sources ?? [];
  const citedSourceIndexes = message.citedSourceIndexes ?? [];
  const reflection = message.reflection ?? null;
  const saveError = message.saveError ?? null;

  return (
    <Box
      sx={{
        alignSelf: "flex-start",
        width: "100%",
        maxWidth: { xs: "100%", sm: "92%" },
        minWidth: 0,
      }}
    >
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
    </Box>
  );
}

/**
 * Phase-6-Reflexion: reflektierendes Gespräch ausschließlich auf Basis eigener
 * Vault-Auszüge. Der Task-Agent und Aufgaben sind hier bewusst nicht erreichbar;
 * es werden nur `/vault/...`-Endpunkte aufgerufen.
 */
export function ReflectionPage() {
  const { user } = useAuth();

  const availableProviders = useMemo(
    () => PROVIDER_ORDER.filter((provider) => Boolean(user?.aiKeys?.[provider])),
    [user]
  );
  const defaultProvider = useMemo<ReflectionProvider | null>(() => {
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

  /* Chat */
  const [messages, setMessages] = useState<ReflectionChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [failedAttempt, setFailedAttempt] = useState<FailedAttempt | null>(null);
  const [sessionId, setSessionId] = useState<string>(() => generateSessionId());
  const sendingRef = useRef(false);
  const chatContainerRef = useRef<HTMLDivElement | null>(null);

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

      // Anbieter/Modell stehen im Frontmatter – Details nachladen, damit die Chips
      // auch nach einem Neuladen sichtbar sind. Fehler hier sind nicht blockierend.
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

  useEffect(() => {
    mountedRef.current = true;
    void loadSavedReflections();
    return () => {
      mountedRef.current = false;
      savedRequestRef.current += 1;
      dialogRequestRef.current += 1;
    };
  }, [loadSavedReflections]);

  useEffect(() => {
    const container = chatContainerRef.current;
    if (container) container.scrollTop = container.scrollHeight;
  }, [messages, sending]);

  const sendMessage = async (
    content: string,
    history: ReflectionChatHistoryMessage[],
    isRetry: boolean
  ) => {
    if (sendingRef.current) return;
    const provider = selectedProvider;
    if (!provider) return;
    sendingRef.current = true;
    setSending(true);
    setChatError(null);
    if (!isRetry) setFailedAttempt(null);

    try {
      const response = await chatWithReflection({
        message: content,
        history: history.slice(-MAX_HISTORY_MESSAGES),
        provider,
        sessionId,
      });
      if (!mountedRef.current) return;
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: response.reply,
          provider: response.provider ?? provider,
          model: response.model ?? "",
          sources: Array.isArray(response.sources) ? response.sources : [],
          citedSourceIndexes: Array.isArray(response.citedSourceIndexes)
            ? response.citedSourceIndexes
            : [],
          reflection: response.reflection ?? null,
          saveError: response.saveError ?? null,
        },
      ]);
      setFailedAttempt(null);
      void loadSavedReflections();
    } catch (err) {
      if (!mountedRef.current) return;
      // Die Nutzernachricht bleibt im Thread; der Fehler kann mit demselben Versuch erneut gesendet werden.
      setChatError(
        getReflectionApiErrorMessage(err, "Die Anfrage ist fehlgeschlagen. Bitte versuche es erneut.")
      );
      setFailedAttempt({ content, history });
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) setSending(false);
    }
  };

  const handleSend = () => {
    if (sendingRef.current || !selectedProvider) return;
    const content = input.trim();
    if (!content) return;
    const history: ReflectionChatHistoryMessage[] = messages
      .slice(-MAX_HISTORY_MESSAGES)
      .map((message) => ({ role: message.role, content: message.content }));
    setMessages((prev) => [...prev, { role: "user", content }]);
    setInput("");
    setChatError(null);
    setFailedAttempt(null);
    void sendMessage(content, history, false);
  };

  const handleRetry = () => {
    if (!failedAttempt || sendingRef.current || !selectedProvider) return;
    void sendMessage(failedAttempt.content, failedAttempt.history, true);
  };

  const startNewConversation = () => {
    if (sendingRef.current) return;
    setMessages([]);
    setInput("");
    setChatError(null);
    setFailedAttempt(null);
    setSessionId(generateSessionId());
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

  const canSend = !sending && !configMissing && input.trim().length > 0;

  const dialogProviderRaw = frontmatterText(dialogDetail?.frontmatter, "provider");
  const dialogProviderLabel = dialogProviderRaw ? getProviderLabel(dialogProviderRaw) : null;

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
        Die Reflexion ist ein reflektierendes und begleitendes Gespräch, das ausschließlich auf deinen
        eigenen Vault-Auszügen basiert. Der Task-Agent und deine Aufgaben sind für sie nicht zugänglich.
        Ausgewählte Vault-Auszüge und deine Chatnachrichten werden an den gewählten KI-Anbieter
        übertragen; der Austausch wird als rohe Reflexion in deinem Vault gespeichert. Antworten sind
        keine Therapie und keine medizinische Beratung.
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
          <strong>Externer KI-Anbieter:</strong> Vault-Auszüge und Chatnachrichten werden an{" "}
          {providerLabel} übertragen.
        </Alert>
      )}

      {selectedProvider === "gwdg" && (
        <Alert severity="info" sx={{ mb: 2 }}>
          Ausgewählte Vault-Auszüge und Chatnachrichten werden für die Antwort an die GWDG Academic
          Cloud (SAIA) übertragen.
        </Alert>
      )}

      <Paper variant="outlined" sx={{ p: { xs: 1.5, sm: 2.5 }, mb: 3, borderRadius: 2 }}>
        <Stack
          direction={{ xs: "column", md: "row" }}
          spacing={1.5}
          justifyContent="space-between"
          alignItems={{ xs: "stretch", md: "center" }}
          sx={{ mb: 1.5 }}
        >
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="h6" component="h2">
              Gespräch
            </Typography>
            <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.25 }}>
              Die passenden Vault-Auszüge werden automatisch gesucht – du musst keine Quellen einfügen.
            </Typography>
          </Box>
          <Stack
            direction={{ xs: "column", sm: "row" }}
            spacing={1}
            alignItems={{ xs: "stretch", sm: "center" }}
            sx={{ flexShrink: 0 }}
          >
            <FormControl
              size="small"
              sx={{ minWidth: { xs: "100%", sm: 280 } }}
              disabled={sending || availableProviders.length === 0}
            >
              <InputLabel id="reflection-provider-label">KI-Anbieter</InputLabel>
              <Select
                labelId="reflection-provider-label"
                id="reflection-provider-select"
                label="KI-Anbieter"
                value={selectedProvider ?? ""}
                displayEmpty
                onChange={(event) => setProviderChoice(event.target.value as ReflectionProvider)}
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
              disabled={sending || messages.length === 0}
              sx={{ flexShrink: 0 }}
            >
              Neues Gespräch
            </Button>
          </Stack>
        </Stack>

        <Box
          ref={chatContainerRef}
          role="log"
          aria-label="Reflexions-Chatverlauf"
          sx={{
            display: "flex",
            flexDirection: "column",
            gap: 2,
            maxHeight: 560,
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
              Noch keine Nachrichten. Beschreibe, was dich gerade beschäftigt – die Reflexion sucht
              passende Auszüge aus deinem Vault und antwortet darauf.
            </Typography>
          )}
          {messages.map((message, index) => (
            <ReflectionChatBubble key={index} message={message} />
          ))}
          {sending && (
            <Box sx={{ alignSelf: "stretch", pt: 0.5 }}>
              <LinearProgress aria-label="Reflexion denkt nach" sx={{ borderRadius: 1 }} />
              <Typography
                variant="caption"
                color="text.secondary"
                role="status"
                aria-live="polite"
                sx={{ display: "block", mt: 0.5 }}
              >
                Reflexion denkt nach…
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
                  disabled={sending || !selectedProvider}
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
          direction={{ xs: "column", sm: "row" }}
          spacing={1}
          alignItems={{ xs: "stretch", sm: "flex-end" }}
        >
          <TextField
            fullWidth
            multiline
            minRows={2}
            maxRows={6}
            label="Nachricht an die Reflexion"
            placeholder="Was beschäftigt dich? …"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                if (!sendingRef.current) handleSend();
              }
            }}
            disabled={sending || configMissing}
          />
          <Button
            variant="contained"
            onClick={handleSend}
            disabled={!canSend}
            startIcon={sending ? <CircularProgress size={16} color="inherit" /> : <SendIcon />}
            sx={{ flexShrink: 0, minWidth: 118 }}
          >
            Senden
          </Button>
        </Stack>
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.75 }}>
          Strg+Enter sendet · Enter fügt einen Zeilenumbruch ein. Der Chatverlauf bleibt nur in diesem
          Tab und wird nicht im Browser gespeichert; jede erfolgreiche Antwort wird als rohe Reflexion
          im Vault abgelegt.
        </Typography>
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
            disabled={savedLoading}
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
                disabled={savedLoading}
              >
                Erneut versuchen
              </Button>
            }
          >
            {savedError}
          </Alert>
        )}

        {savedLoading && savedReflections.length === 0 ? (
          <Stack direction="row" spacing={1} alignItems="center" sx={{ py: 2, color: "text.secondary" }}>
            <CircularProgress size={18} />
            <Typography variant="body2">Gespeicherte Reflexionen werden geladen…</Typography>
          </Stack>
        ) : savedReflections.length === 0 ? (
          !savedError && (
            <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
              Noch keine gespeicherten Reflexionen. Jede erfolgreiche Antwort wird automatisch als rohe
              Reflexion in deinem Vault abgelegt.
            </Typography>
          )
        ) : (
          <Paper variant="outlined" sx={{ borderRadius: 2, overflow: "hidden" }}>
            <List disablePadding>
              {savedReflections.map((item, index) => {
                const detail = savedDetails[item.id];
                const provider = frontmatterText(detail?.frontmatter, "provider");
                const model = frontmatterText(detail?.frontmatter, "model");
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
                        sx={{ mt: 0.5 }}
                      >
                        <Typography variant="caption" color="text.secondary">
                          {getSavedDateLabel(item, detail)}
                        </Typography>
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
    </Box>
  );
}
