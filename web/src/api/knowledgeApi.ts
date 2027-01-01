import client from "./client";
import type { AiProvider } from "./authApi";

/* -------------------------------------------------------------------------- */
/* Wissens-KI: Mitschnitte, Destillate, KI-Wiki, Korrekturen und Graph         */
/* -------------------------------------------------------------------------- */

export type KnowledgeEntityType = "person" | "theme" | "place" | "organization";
export type DistilledUnitType = "fact" | "decision" | "open_question" | "action_item";

export interface KnowledgeAnchor {
  recordingId?: string;
  startMs?: number;
  endMs?: number;
  segmentIdxs?: number[];
  speaker?: string | null;
}

export interface DistilledUnit {
  id: string;
  type: DistilledUnitType;
  text: string;
  quote: string;
  anchor: KnowledgeAnchor | null;
  entities: Array<{ name: string; type: KnowledgeEntityType }>;
  owner?: string | null;
  dueDate?: string | null;
  userEdited?: boolean;
}

export interface KnowledgeSettings {
  autoEvaluateMitschnitte: boolean;
  autoMaintainWiki: boolean;
  includeLocalOnly: boolean;
  aiProvider: AiProvider | null;
  hasAiKey: boolean;
}

/* ------------------------------ To-do-Vorschläge --------------------------- */

export type TaskSuggestionAction = "create_task" | "update_task" | "comment_task" | "no_action";
export type TaskSuggestionStatus = "pending" | "accepted" | "rejected" | "conflict" | "info";
export type TaskSuggestionInfoReason = "already_done" | "already_exists" | "no_action";

export interface TaskSuggestionPayload {
  title?: string;
  description?: string;
  dueDate?: string | null;
  isImportant?: boolean;
  plannedDate?: string | null;
  status?: "next" | "waiting" | "someday" | null;
  categoryIds?: string[];
  contextIds?: string[];
  pomodoros?: number | null;
  pomodoroMinutes?: number | null;
  descriptionAppend?: string;
  comment?: string;
}

export interface TaskSuggestion {
  id: string;
  sourceKey: string;
  sourceType: "note" | "journal_entry" | "journal_answer" | "meditation" | "vault";
  sourceKind: string;
  sourceTitle: string;
  sourceDate: string | null;
  sourcePath: string | null;
  unitId: string;
  unitText: string;
  unitQuote: string;
  unitOwner: string | null;
  unitAnchor: KnowledgeAnchor | null;
  action: TaskSuggestionAction;
  status: TaskSuggestionStatus;
  infoReason: TaskSuggestionInfoReason | null;
  targetTaskId: string | null;
  targetTaskTitle: string | null;
  payload: TaskSuggestionPayload;
  rationale: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface TaskSuggestionFailure {
  sourceKey: string;
  sourceTitle: string;
  sourceDate: string | null;
  error: string;
  failedAt: string | null;
}

export interface TaskSuggestionList {
  pendingCount: number;
  infoCount: number;
  items: TaskSuggestion[];
  failed: TaskSuggestionFailure[];
}

export interface TaskSuggestionCount {
  pending: number;
  info: number;
}

export interface AcceptTaskSuggestionCreate {
  fields: Record<string, unknown>;
}

export interface AcceptTaskSuggestionUpdate {
  descriptionAppend?: string;
  dueAt?: string | null;
}

export interface AcceptTaskSuggestionComment {
  comment: string;
}

export type AcceptTaskSuggestionInput =
  | AcceptTaskSuggestionCreate
  | AcceptTaskSuggestionUpdate
  | AcceptTaskSuggestionComment;

export interface KnowledgeStatus {
  sourcesTotal: number;
  sourcesEligible: number;
  localOnlyExcluded: number;
  distilled: number;
  pending: number;
  running: number;
  failed: number;
  stale: number;
  entityPages: number;
  wikiGenerated: number;
  wikiStale: number;
  jobs: { pending: number; running: number };
}

export interface MitschnittTranscript {
  version: number | null;
  text: string | null;
  createdAt: string | null;
  hasTranscript: boolean;
  speakerLabels: string[];
  privacy: "cloud" | "local_only" | "mixed" | null;
  localOnly: boolean;
}

export type MitschnittEvaluationStatus = "idle" | "queued" | "running" | "done" | "failed" | "stale";

export interface MitschnittEvaluation {
  status: MitschnittEvaluationStatus;
  error: string | null;
  canEvaluate: boolean;
  blockReason: string | null;
  autoEvaluate: boolean;
  provider: string | null;
  model: string | null;
  generatedAt: string | null;
  summary: string | null;
  participants: Array<{ name: string; role?: string | null }>;
  occasion: string | null;
  units: DistilledUnit[];
  dossier: {
    facts: DistilledUnit[];
    decisions: DistilledUnit[];
    openQuestions: DistilledUnit[];
    actionItems: DistilledUnit[];
  };
  taskSuggestions: {
    pending: number;
    info: number;
    byUnit: Record<string, { action: TaskSuggestionAction; status: TaskSuggestionStatus }>;
  };
}

export interface MitschnittView {
  noteId: string;
  isMitschnitt: boolean;
  occasion: string | null;
  participants: string[];
  transcript: MitschnittTranscript;
  evaluation: MitschnittEvaluation;
}

export interface KnowledgeSourceView {
  sourceKey: string;
  sourceType: string;
  title: string;
  kind: string;
  date: string | null;
  noteId: string | null;
  isTranscript: boolean;
  text: string;
  segments: Array<{
    recordingId: string;
    idx: number;
    startMs: number;
    endMs: number;
    speaker: string | null;
    text: string;
  }>;
}

export interface KnowledgeCitation {
  sourceKey: string;
  sourceTitle: string;
  sourceDate: string | null;
  sourceKind: string;
  quote: string;
  anchor: KnowledgeAnchor | null;
  noteId?: string | null;
}

export interface AiBlock {
  id: string;
  label?: string | null;
  text: string;
  citations: KnowledgeCitation[];
  origin?: "ai" | "user_correction";
  correctionId?: string;
  feedback?: string;
}

export interface AiWikiPageView {
  pagePath: string;
  entity: { id: string; name: string; type: KnowledgeEntityType; slug: string };
  generatedAt: string;
  provider: string;
  model: string;
  stale: boolean;
  coverage: { sources: number; units: number; sourcesUsed: number; localOnlyExcluded: number };
  summary: AiBlock[];
  prose: Array<{ heading: string; blocks: AiBlock[] }>;
  steckbrief: AiBlock[];
  conflicts: AiBlock[];
  corrections: { accepted: number };
}

export interface CorrectionAudit {
  id: string;
  pagePath: string;
  mode: "replace" | "add";
  blockId: string | null;
  selectedText: string | null;
  feedback: string;
  originalText: string;
  proposedText: string;
  explanation: string;
  userEvidence: string | null;
  status: "proposed" | "accepted" | "rejected";
  createdAt: string;
  resolvedAt: string | null;
  sourceGeneratedAt: string | null;
}

export interface KnowledgeWikiPageResponse {
  supported: boolean;
  entity: { id: string; name: string; type: KnowledgeEntityType; slug: string; pagePath: string } | null;
  page: AiWikiPageView | null;
  generation: {
    status: "none" | "queued" | "running" | "ready" | "stale" | "failed";
    error: string | null;
    provider: string | null;
    model: string | null;
    generatedAt: string | null;
  };
  corrections: CorrectionAudit[];
}

export interface GraphEvidence {
  sourceKey: string;
  sourceTitle: string;
  sourceDate: string | null;
  unitId: string;
  text: string;
  quote: string;
  anchor: KnowledgeAnchor | null;
  noteId?: string | null;
}

export interface GraphNode {
  id: string;
  label: string;
  type: KnowledgeEntityType;
  wikiPath: string;
  hasWikiPage: boolean;
  evidenceCount: number;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  weight: number;
  evidence: GraphEvidence[];
}

export interface KnowledgeGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  focusNodeId: string | null;
  totalNodes: number;
  totalEdges: number;
}

/* ---------------------------------- API ---------------------------------- */

export async function getKnowledgeSettings(): Promise<KnowledgeSettings> {
  const { data } = await client.get<KnowledgeSettings>("/knowledge/settings");
  return data;
}

export async function updateKnowledgeSettings(patch: {
  autoEvaluateMitschnitte?: boolean;
  autoMaintainWiki?: boolean;
  includeLocalOnly?: boolean;
}): Promise<KnowledgeSettings> {
  const { data } = await client.put<KnowledgeSettings>("/knowledge/settings", patch);
  return data;
}

export async function listTaskSuggestions(): Promise<TaskSuggestionList> {
  const { data } = await client.get<TaskSuggestionList>("/knowledge/task-suggestions");
  return data;
}

export async function getTaskSuggestionCount(sourceKey?: string): Promise<TaskSuggestionCount> {
  const { data } = await client.get<TaskSuggestionCount>("/knowledge/task-suggestions/count", {
    params: sourceKey ? { sourceKey } : {},
  });
  return data;
}

export async function acceptTaskSuggestion(
  id: string,
  input: AcceptTaskSuggestionInput
): Promise<{ suggestion: TaskSuggestion; task?: { id: string; title: string } }> {
  const { data } = await client.post(`/knowledge/task-suggestions/${encodeURIComponent(id)}/accept`, input);
  return data;
}

export async function rejectTaskSuggestion(id: string): Promise<{ suggestion: TaskSuggestion }> {
  const { data } = await client.post(`/knowledge/task-suggestions/${encodeURIComponent(id)}/reject`, {});
  return data;
}

export async function retryFailedTaskSuggestions(sourceKey?: string): Promise<{ queued: number }> {
  const { data } = await client.post("/knowledge/task-suggestions/retry", sourceKey ? { sourceKey } : {});
  return data;
}

export async function getKnowledgeStatus(): Promise<KnowledgeStatus> {
  const { data } = await client.get<KnowledgeStatus>("/knowledge/status");
  return data;
}

export async function syncKnowledge(): Promise<{ queued: number; alreadyDone: number; skippedLocalOnly: number }> {
  const { data } = await client.post("/knowledge/sync", {});
  return data;
}

export async function getMitschnittView(noteId: string): Promise<MitschnittView> {
  const { data } = await client.get<MitschnittView>(`/knowledge/notes/${noteId}`);
  return data;
}

export async function evaluateMitschnitt(noteId: string): Promise<{ queued: boolean; alreadyQueued?: boolean }> {
  const { data } = await client.post(`/knowledge/notes/${noteId}/evaluate`, {});
  return data;
}

export async function updateDistillateUnit(
  noteId: string,
  unitId: string,
  patch: {
    text?: string;
    type?: DistilledUnitType;
    owner?: string | null;
    dueDate?: string | null;
  }
): Promise<MitschnittView> {
  const { data } = await client.patch<MitschnittView>(`/knowledge/notes/${noteId}/distillate/units/${unitId}`, patch);
  return data;
}

export async function getKnowledgeSource(key: string): Promise<KnowledgeSourceView> {
  const { data } = await client.get<KnowledgeSourceView>("/knowledge/source", { params: { key } });
  return data;
}

export async function getKnowledgeWikiPage(path: string): Promise<KnowledgeWikiPageResponse> {
  const { data } = await client.get<KnowledgeWikiPageResponse>("/knowledge/wiki/page", { params: { path } });
  return data;
}

export async function buildKnowledgeWikiPages(input: {
  pagePath?: string;
  all?: boolean;
}): Promise<{ queued: number; pagePaths: string[] }> {
  const { data } = await client.post("/knowledge/wiki/build", input);
  return data;
}

export async function proposeCorrection(input: {
  pagePath: string;
  mode: "replace" | "add";
  blockId?: string;
  selectedText?: string;
  feedback: string;
  userEvidence?: string;
}): Promise<{ correction: CorrectionAudit }> {
  const { data } = await client.post<{ correction: CorrectionAudit }>("/knowledge/corrections", input);
  return data;
}

export async function acceptCorrection(
  id: string
): Promise<{ correction: CorrectionAudit; page: AiWikiPageView }> {
  const { data } = await client.post(`/knowledge/corrections/${id}/accept`, {});
  return data;
}

export async function rejectCorrection(id: string): Promise<{ correction: CorrectionAudit }> {
  const { data } = await client.post(`/knowledge/corrections/${id}/reject`, {});
  return data;
}

export async function listCorrections(pagePath: string): Promise<CorrectionAudit[]> {
  const { data } = await client.get<{ items?: CorrectionAudit[] }>("/knowledge/corrections", { params: { pagePath } });
  return Array.isArray(data?.items) ? data.items : [];
}

export async function getKnowledgeGraph(params: {
  focusPath?: string;
  focus?: string;
  depth?: 1 | 2;
  types?: KnowledgeEntityType[];
  source?: string;
  from?: string;
  to?: string;
}): Promise<KnowledgeGraph> {
  const { data } = await client.get<KnowledgeGraph>("/knowledge/graph", {
    params: {
      ...(params.focusPath ? { focusPath: params.focusPath } : {}),
      ...(params.focus ? { focus: params.focus } : {}),
      ...(params.depth ? { depth: params.depth } : {}),
      ...(params.types?.length ? { types: params.types.join(",") } : {}),
      ...(params.source ? { source: params.source } : {}),
      ...(params.from ? { from: params.from } : {}),
      ...(params.to ? { to: params.to } : {}),
    },
  });
  return data;
}
