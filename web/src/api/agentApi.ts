import client from "./client";

export type AgentProposalStatus = "pending" | "confirmed" | "rejected" | "expired" | "conflict";
export type AgentActionType = "create_task" | "update_task" | "schedule_task" | "complete_task";

export interface AgentProposalChange {
  field: string;
  label: string;
  before: string | number | boolean | null;
  after: string | number | boolean | null;
}

export interface AgentProposalAction {
  index: number;
  type: AgentActionType;
  taskId: string | null;
  taskTitle: string | null;
  summary: string;
  effects: string[];
  changes: AgentProposalChange[];
}

export interface AgentProposalResult {
  appliedActionIndexes: number[];
  createdTasks: Array<{ actionIndex: number; id: string; title: string }>;
  updatedTasks: Array<{ actionIndex: number; id: string; title: string; nextDueAt: string | null }>;
}

export interface AgentProposal {
  id: string;
  status: AgentProposalStatus;
  title: string;
  digest: string;
  baseFingerprint: string;
  actionCount: number;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  provider: string | null;
  model: string | null;
  error: string | null;
  actions: AgentProposalAction[];
  result: AgentProposalResult | null;
}

export interface AgentChatHistoryMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AgentChatResponse {
  reply: string;
  provider: "gwdg" | "gemini" | "deepseek";
  model: string;
  proposals: AgentProposal[];
  toolRounds: number;
}

export interface AgentChatRequest {
  message: string;
  history?: AgentChatHistoryMessage[];
  timezone?: string;
}

export interface AgentConfirmRequest {
  digest: string;
  actionIndexes?: number[];
  idempotencyKey?: string;
}

export interface AgentConfirmResponse {
  proposal: AgentProposal;
  idempotent: boolean;
}

export interface AgentRejectResponse {
  proposal: AgentProposal;
}

export interface AgentProposalListResponse {
  items: AgentProposal[];
}

/** Chat with the task agent. May take several seconds because the server performs multiple model calls. */
export async function chatWithAgent(input: AgentChatRequest): Promise<AgentChatResponse> {
  const { data } = await client.post<AgentChatResponse>("/agent/chat", input);
  return data;
}

/** Load pending proposals first, then recently resolved ones (server-side ordering, max. 20). */
export async function listAgentProposals(): Promise<AgentProposal[]> {
  const { data } = await client.get<AgentProposalListResponse>("/agent/proposals");
  return Array.isArray(data?.items) ? data.items : [];
}

export async function getAgentProposal(id: string): Promise<AgentProposal> {
  const { data } = await client.get<AgentProposal>(`/agent/proposals/${encodeURIComponent(id)}`);
  return data;
}

/**
 * Confirm all or a subset of the actions of a proposal.
 * `digest` binds the confirmation to the exact proposal version the user saw;
 * `idempotencyKey` lets a retried click return the original result instead of applying twice.
 */
export async function confirmAgentProposal(
  id: string,
  input: AgentConfirmRequest
): Promise<AgentConfirmResponse> {
  const { data } = await client.post<AgentConfirmResponse>(
    `/agent/proposals/${encodeURIComponent(id)}/confirm`,
    input
  );
  return data;
}

export async function rejectAgentProposal(id: string): Promise<AgentRejectResponse> {
  const { data } = await client.post<AgentRejectResponse>(
    `/agent/proposals/${encodeURIComponent(id)}/reject`,
    {}
  );
  return data;
}

interface AgentApiErrorPayload {
  code?: string;
  message?: string;
  retryAfter?: number;
  retryAfterSec?: number;
}

interface AgentApiErrorEnvelope {
  response?: {
    status?: number;
    data?: {
      error?: AgentApiErrorPayload;
      retryAfter?: number;
      retryAfterSec?: number;
    };
  };
}

/**
 * Fehlermeldung aus der einheitlichen API-Antwort `{ error: { code, message } }` lesen.
 * Die Servermeldung hat Vorrang; nur wenn keine lesbare Meldung ankommt, greifen
 * Status-/Code-Fallbacks (429 mit Retry-After, fehlender Schlüssel, Netzwerk, 502).
 */
export function getAgentApiErrorMessage(err: unknown, fallback: string): string {
  const envelope = err as AgentApiErrorEnvelope | null | undefined;
  const response = envelope?.response;
  const apiError = response?.data?.error;
  const serverMessage = typeof apiError?.message === "string" ? apiError.message.trim() : "";
  if (serverMessage) return serverMessage;

  const rawRetryAfter =
    apiError?.retryAfterSec ??
    apiError?.retryAfter ??
    response?.data?.retryAfterSec ??
    response?.data?.retryAfter;
  const retryAfter =
    typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
      ? Math.ceil(rawRetryAfter)
      : null;

  if (response?.status === 429) {
    return retryAfter
      ? `Zu viele Anfragen – bitte in ${retryAfter} Sekunde${retryAfter === 1 ? "" : "n"} erneut versuchen.`
      : "Zu viele Anfragen – bitte einen Moment warten und erneut versuchen.";
  }
  if (apiError?.code === "AI_KEY_MISSING") {
    return "Kein KI-Schlüssel hinterlegt. Bitte KI-Anbieter und Schlüssel in den Einstellungen hinterlegen.";
  }
  if (!response) {
    return "Netzwerkfehler – bitte Verbindung prüfen und erneut versuchen.";
  }
  if (response.status === 502 || response.status === 503 || response.status === 504) {
    return "Der KI-Anbieter ist derzeit nicht erreichbar. Bitte versuche es später erneut.";
  }
  return fallback;
}
