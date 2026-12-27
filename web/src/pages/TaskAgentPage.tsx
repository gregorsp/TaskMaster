import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link as RouterLink } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  LinearProgress,
  Link,
  Paper,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { Refresh as RefreshIcon, Send as SendIcon } from "@mui/icons-material";
import type { AiProvider } from "../api/authApi";
import {
  chatWithAgent,
  getAgentApiErrorMessage,
  listAgentProposals,
  type AgentChatHistoryMessage,
  type AgentProposal,
} from "../api/agentApi";
import { ProposalCard } from "../components/agent/ProposalCard";
import { useAuth } from "../context/AuthContext";

const PROVIDER_LABELS: Record<AiProvider, string> = {
  gwdg: "GWDG Academic Cloud (SAIA)",
  gemini: "Google Gemini",
  deepseek: "DeepSeek",
};

function getProviderLabel(provider: string): string {
  return PROVIDER_LABELS[provider as AiProvider] ?? provider;
}

/** Nur die letzten 12 Nachrichten gehen als Kontext mit; der Thread bleibt rein im Component-State. */
const MAX_HISTORY_TURNS = 12;

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  provider?: string;
  model?: string;
}

interface FailedAttempt {
  content: string;
  history: AgentChatHistoryMessage[];
}

function resolveTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Berlin";
  } catch {
    return "Europe/Berlin";
  }
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Offene Vorschläge zuerst, innerhalb der Gruppen neueste zuerst. */
function orderProposals(items: AgentProposal[]): AgentProposal[] {
  return [...items].sort((a, b) => {
    const pendingDelta = Number(a.status !== "pending") - Number(b.status !== "pending");
    if (pendingDelta !== 0) return pendingDelta;
    return timestamp(b.createdAt) - timestamp(a.createdAt);
  });
}

function ChatBubble({ message }: { message: ChatMessage }) {
  const isUser = message.role === "user";
  const parts = isUser
    ? []
    : [message.provider ? getProviderLabel(message.provider) : null, message.model ?? null].filter(Boolean);
  const caption = parts.join(" · ");

  return (
    <Box
      sx={{
        alignSelf: isUser ? "flex-end" : "flex-start",
        maxWidth: { xs: "92%", sm: "82%" },
        minWidth: 0,
      }}
    >
      <Paper
        elevation={0}
        sx={{
          px: 1.5,
          py: 1,
          maxWidth: "100%",
          bgcolor: isUser ? "primary.main" : "action.hover",
          color: isUser ? "primary.contrastText" : "text.primary",
          border: isUser ? 0 : 1,
          borderColor: "divider",
          borderRadius: 2,
          borderBottomRightRadius: isUser ? 4 : undefined,
          borderBottomLeftRadius: isUser ? undefined : 4,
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
    </Box>
  );
}

/**
 * Phase-5-Task-Agent: Chat + Vorschläge. Der Agent schreibt nie direkt –
 * Aufgaben ändern sich ausschließlich über Bestätigen/Ablehnen eines Vorschlags.
 */
export function TaskAgentPage() {
  const { user } = useAuth();

  const provider = user?.aiProvider ?? null;
  const providerLabel = provider ? getProviderLabel(provider) : null;
  const providerHasKey = provider ? Boolean(user?.aiKeys?.[provider]) : false;
  const isExternalProvider = provider === "gemini" || provider === "deepseek";
  const configMissing = !provider || !providerHasKey;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [failedAttempt, setFailedAttempt] = useState<FailedAttempt | null>(null);
  const sendingRef = useRef(false);
  const chatContainerRef = useRef<HTMLDivElement | null>(null);

  const [proposals, setProposals] = useState<AgentProposal[]>([]);
  const [proposalsLoading, setProposalsLoading] = useState(true);
  const [proposalsError, setProposalsError] = useState<string | null>(null);
  const proposalsRequestRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadProposals = useCallback(async () => {
    if (!mountedRef.current) return;
    const requestId = ++proposalsRequestRef.current;
    setProposalsError(null);
    setProposalsLoading(true);
    try {
      const items = await listAgentProposals();
      if (!mountedRef.current || requestId !== proposalsRequestRef.current) return;
      setProposals(items);
      setProposalsError(null);
    } catch (err) {
      if (!mountedRef.current || requestId !== proposalsRequestRef.current) return;
      setProposalsError(getAgentApiErrorMessage(err, "Vorschläge konnten nicht geladen werden."));
    } finally {
      if (mountedRef.current && requestId === proposalsRequestRef.current) {
        setProposalsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadProposals();
  }, [loadProposals]);

  // Direkt aus der Chat-Antwort bekannte Vorschläge sofort einblenden; die Liste
  // vom Server bleibt die Wahrheit für frühere Gespräche und nach dem Neuladen.
  const mergeProposals = useCallback((incoming: AgentProposal[]) => {
    if (!incoming || incoming.length === 0) return;
    setProposals((prev) => {
      const byId = new Map(prev.map((proposal) => [proposal.id, proposal] as const));
      for (const proposal of incoming) byId.set(proposal.id, proposal);
      return [...byId.values()];
    });
  }, []);

  useEffect(() => {
    const container = chatContainerRef.current;
    if (container) container.scrollTop = container.scrollHeight;
  }, [messages, sending]);

  const sendMessage = async (content: string, history: AgentChatHistoryMessage[], isRetry: boolean) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setChatError(null);
    if (!isRetry) setFailedAttempt(null);

    try {
      const response = await chatWithAgent({
        message: content,
        history: history.slice(-MAX_HISTORY_TURNS),
        timezone: resolveTimezone(),
      });
      if (!mountedRef.current) return;
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: response.reply,
          provider: response.provider,
          model: response.model,
        },
      ]);
      setFailedAttempt(null);
      if (Array.isArray(response.proposals) && response.proposals.length > 0) {
        mergeProposals(response.proposals);
      }
      void loadProposals();
    } catch (err) {
      if (!mountedRef.current) return;
      // Die Nutzernachricht bleibt im Thread; der Fehler kann mit demselben Versuch erneut gesendet werden.
      setChatError(
        getAgentApiErrorMessage(err, "Die Anfrage ist fehlgeschlagen. Bitte versuche es erneut.")
      );
      setFailedAttempt({ content, history });
      void loadProposals();
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) setSending(false);
    }
  };

  const handleSend = () => {
    if (sendingRef.current) return;
    const content = input.trim();
    if (!content) return;
    const history: AgentChatHistoryMessage[] = messages
      .slice(-MAX_HISTORY_TURNS)
      .map((message) => ({ role: message.role, content: message.content }));
    setMessages((prev) => [...prev, { role: "user", content }]);
    setInput("");
    setChatError(null);
    setFailedAttempt(null);
    void sendMessage(content, history, false);
  };

  const handleRetry = () => {
    if (!failedAttempt || sendingRef.current) return;
    void sendMessage(failedAttempt.content, failedAttempt.history, true);
  };

  const orderedProposals = useMemo(() => orderProposals(proposals), [proposals]);
  const pendingProposals = useMemo(
    () => orderedProposals.filter((proposal) => proposal.status === "pending"),
    [orderedProposals]
  );
  const resolvedProposals = useMemo(
    () => orderedProposals.filter((proposal) => proposal.status !== "pending"),
    [orderedProposals]
  );

  const canSend = !sending && input.trim().length > 0;

  return (
    <Box sx={{ maxWidth: 900, mx: "auto" }}>
      <Stack
        direction={{ xs: "column", sm: "row" }}
        spacing={1}
        alignItems={{ xs: "flex-start", sm: "center" }}
        justifyContent="space-between"
        flexWrap="wrap"
        useFlexGap
        sx={{ mb: 1 }}
      >
        <Typography variant="h4" component="h1">
          Task-Agent
        </Typography>
        {providerLabel && (
          <Chip
            size="small"
            label={`KI-Anbieter: ${providerLabel}`}
            color={isExternalProvider ? "warning" : "default"}
            variant={isExternalProvider ? "filled" : "outlined"}
          />
        )}
      </Stack>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2, maxWidth: 780, lineHeight: 1.6 }}>
        Der Task-Agent hilft dir, Aufgaben zu erstellen, zu ändern, zu planen oder abzuschließen. Er arbeitet
        ausschließlich mit deinen eigenen und dir zugewiesenen Aufgaben – Vault, Notizen, Tagebuch und Audio sind
        für ihn nicht zugänglich. Er schlägt Änderungen nur vor: Wirksam werden sie erst, wenn du sie bestätigst.
      </Typography>

      {isExternalProvider && providerLabel && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          <strong>Externer KI-Anbieter:</strong> Aufgabeninhalte und Chatnachrichten, die du dem Agenten sendest,
          werden an {providerLabel} übertragen.
        </Alert>
      )}

      {configMissing && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          {provider && providerLabel
            ? `Für ${providerLabel} ist noch kein API-Schlüssel hinterlegt.`
            : "Es ist noch kein KI-Anbieter konfiguriert."}{" "}
          <Link component={RouterLink} to="/settings" underline="always">
            KI-Anbieter und Schlüssel in den Einstellungen hinterlegen
          </Link>
        </Alert>
      )}

      <Paper variant="outlined" sx={{ p: { xs: 1.5, sm: 2.5 }, mb: 3, borderRadius: 2 }}>
        <Typography variant="h6" component="h2" sx={{ mb: 1.5 }}>
          Chat
        </Typography>

        <Box
          ref={chatContainerRef}
          role="log"
          aria-label="Chatverlauf"
          sx={{
            display: "flex",
            flexDirection: "column",
            gap: 1.5,
            maxHeight: 420,
            overflowY: "auto",
            pr: 0.5,
            mb: 2,
          }}
        >
          {messages.length === 0 && !sending && (
            <Typography variant="body2" color="text.secondary" sx={{ py: 2, textAlign: "center" }}>
              Noch keine Nachrichten. Beschreibe unten, was der Agent für deine Aufgaben tun soll.
            </Typography>
          )}
          {messages.map((message, index) => (
            <ChatBubble key={index} message={message} />
          ))}
          {sending && (
            <Box sx={{ alignSelf: "stretch", pt: 0.5 }}>
              <LinearProgress aria-label="Agent arbeitet" sx={{ borderRadius: 1 }} />
              <Typography
                variant="caption"
                color="text.secondary"
                role="status"
                aria-live="polite"
                sx={{ display: "block", mt: 0.5 }}
              >
                Agent arbeitet…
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
                <Button color="inherit" size="small" onClick={handleRetry} disabled={sending}>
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
            label="Nachricht an den Task-Agenten"
            placeholder="Beschreibe, was an deinen Aufgaben geändert werden soll …"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                if (!sendingRef.current) handleSend();
              }
            }}
            disabled={sending}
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
          Strg+Enter sendet · Enter fügt einen Zeilenumbruch ein. Der Chatverlauf wird nicht gespeichert.
        </Typography>
      </Paper>

      <Box component="section" aria-labelledby="agent-proposals-heading">
        <Stack
          direction="row"
          alignItems="center"
          justifyContent="space-between"
          flexWrap="wrap"
          useFlexGap
          gap={1}
          sx={{ mb: 1.5 }}
        >
          <Stack direction="row" alignItems="center" spacing={1}>
            <Typography id="agent-proposals-heading" variant="h6" component="h2">
              Vorschläge
            </Typography>
            {pendingProposals.length > 0 && (
              <Chip size="small" color="warning" label={`${pendingProposals.length} offen`} />
            )}
          </Stack>
          <Button
            size="small"
            variant="outlined"
            onClick={() => void loadProposals()}
            disabled={proposalsLoading}
            startIcon={
              proposalsLoading ? <CircularProgress size={14} color="inherit" /> : <RefreshIcon />
            }
          >
            Aktualisieren
          </Button>
        </Stack>

        {proposalsError && (
          <Alert
            severity="error"
            sx={{ mb: 2 }}
            action={
              <Button color="inherit" size="small" onClick={() => void loadProposals()} disabled={proposalsLoading}>
                Erneut versuchen
              </Button>
            }
          >
            {proposalsError}
          </Alert>
        )}

        {proposalsLoading && proposals.length === 0 ? (
          <Stack direction="row" spacing={1} alignItems="center" sx={{ py: 2, color: "text.secondary" }}>
            <CircularProgress size={18} />
            <Typography variant="body2">Vorschläge werden geladen…</Typography>
          </Stack>
        ) : proposals.length === 0 ? (
          !proposalsError && (
            <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
              Noch keine Vorschläge. Stelle dem Agenten im Chat eine Aufgabe – Vorschläge erscheinen hier zur
              Bestätigung.
            </Typography>
          )
        ) : (
          <Stack spacing={2}>
            {pendingProposals.map((proposal) => (
              <ProposalCard key={proposal.id} proposal={proposal} onChanged={loadProposals} />
            ))}
            {resolvedProposals.length > 0 && (
              <Box>
                {pendingProposals.length > 0 && (
                  <Typography variant="subtitle2" color="text.secondary" sx={{ mb: 1 }}>
                    Erledigt
                  </Typography>
                )}
                <Stack spacing={2}>
                  {resolvedProposals.map((proposal) => (
                    <ProposalCard key={proposal.id} proposal={proposal} onChanged={loadProposals} />
                  ))}
                </Stack>
              </Box>
            )}
          </Stack>
        )}
      </Box>
    </Box>
  );
}
