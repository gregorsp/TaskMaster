import type { AiProvider } from "../ai/types.js";
import type { EntityType } from "../entities/entity.types.js";

/**
 * Wissens-KI (Phase 9): Mitschnitte, Destillate, KI-Wiki, Korrekturen, Graph.
 *
 * Alle öffentlichen Antwortformen sind hier zentral definiert, damit Service,
 * Routen und Tests denselben Vertrag verwenden. Die Vault-Dateien unter
 * `wiki/.knowledge/*.json` werden mit diesen Typen persistiert.
 */

export const DISTILLED_UNIT_TYPES = ["fact", "decision", "open_question", "action_item"] as const;
export type DistilledUnitType = (typeof DISTILLED_UNIT_TYPES)[number];

export const KNOWLEDGE_SOURCE_TYPES = ["note", "journal_entry", "journal_answer", "meditation", "vault"] as const;
export type KnowledgeSourceType = (typeof KNOWLEDGE_SOURCE_TYPES)[number];

export const KNOWLEDGE_JOB_KINDS = ["distillate", "wiki"] as const;
export type KnowledgeJobKind = (typeof KNOWLEDGE_JOB_KINDS)[number];

export const KNOWLEDGE_JOB_STATUSES = ["pending", "running", "done", "failed"] as const;
export type KnowledgeJobStatus = (typeof KNOWLEDGE_JOB_STATUSES)[number];

export type KnowledgeCorrectionMode = "replace" | "add";
export type KnowledgeCorrectionStatus = "proposed" | "accepted" | "rejected";

export interface KnowledgeAnchor {
  recordingId?: string;
  startMs?: number;
  endMs?: number;
  segmentIdxs?: number[];
  speaker?: string | null;
}

export interface KnowledgeUnitEntity {
  name: string;
  type: EntityType;
}

export interface DistilledUnit {
  id: string;
  type: DistilledUnitType;
  text: string;
  quote: string;
  anchor: KnowledgeAnchor | null;
  entities: KnowledgeUnitEntity[];
  owner?: string | null;
  dueDate?: string | null;
  userEdited?: boolean;
}

export interface KnowledgeParticipant {
  name: string;
  role?: string | null;
}

export interface KnowledgeSourceSegment {
  recordingId: string;
  idx: number;
  startMs: number;
  endMs: number;
  speaker: string | null;
  text: string;
}

/** Interne, vollständige Sicht einer auswertbaren Quelle. */
export interface KnowledgeSource {
  key: string;
  sourceType: KnowledgeSourceType;
  kind: string;
  title: string;
  date: string | null;
  createdAt: string | null;
  text: string;
  segments: KnowledgeSourceSegment[];
  isTranscript: boolean;
  noteId: string | null;
  localOnly: boolean;
  canonicalHash: string;
  transcriptVersion: number | null;
}

/** Persistiertes Destillat einer Quelle (`wiki/.knowledge/distillates.json`). */
export interface KnowledgeDistillate {
  sourceKey: string;
  sourceType: KnowledgeSourceType;
  sourceTitle: string;
  sourceKind: string;
  sourceDate: string | null;
  noteId: string | null;
  isTranscript: boolean;
  inputSha256: string;
  transcriptVersion: number | null;
  provider: string;
  model: string;
  generatedAt: string;
  summary: string;
  participants: KnowledgeParticipant[];
  occasion: string | null;
  topics: string[];
  units: DistilledUnit[];
  localOnly: boolean;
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

export interface KnowledgeAiBlock {
  id: string;
  label?: string | null;
  text: string;
  citations: KnowledgeCitation[];
  origin?: "ai" | "user_correction";
  correctionId?: string;
  feedback?: string;
}

export interface KnowledgeWikiProseSection {
  heading: string;
  blocks: KnowledgeAiBlock[];
}

export interface KnowledgeWikiCoverage {
  sources: number;
  units: number;
  sourcesUsed: number;
  localOnlyExcluded: number;
}

export interface KnowledgeWikiBlocks {
  summary: KnowledgeAiBlock[];
  prose: KnowledgeWikiProseSection[];
  steckbrief: KnowledgeAiBlock[];
  conflicts: KnowledgeAiBlock[];
}

export interface StoredKnowledgeWikiPage extends KnowledgeWikiBlocks {
  pagePath: string;
  entity: { id: string; name: string; type: EntityType; slug: string };
  generatedAt: string;
  provider: string;
  model: string;
  inputFingerprint: string;
  coverage: KnowledgeWikiCoverage;
}

export interface StoredKnowledgeCorrection {
  id: string;
  pagePath: string;
  mode: KnowledgeCorrectionMode;
  blockId: string | null;
  selectedText: string | null;
  feedback: string;
  originalText: string;
  proposedText: string;
  explanation: string;
  userEvidence: string | null;
  status: KnowledgeCorrectionStatus;
  createdAt: string;
  resolvedAt: string | null;
  sourceGeneratedAt: string | null;
  provider?: string;
  model?: string;
}

/* ----------------------------- API-Datenformen ---------------------------- */

export interface KnowledgeSettingsView {
  autoEvaluateMitschnitte: boolean;
  includeLocalOnly: boolean;
  aiProvider: AiProvider | null;
  hasAiKey: boolean;
}

export interface KnowledgeStatusView {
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

export interface KnowledgeSyncResult {
  queued: number;
  alreadyDone: number;
  skippedLocalOnly: number;
}

export type KnowledgeEvaluationStatus = "idle" | "queued" | "running" | "done" | "failed" | "stale";

export interface KnowledgeMitschnittEvaluation {
  status: KnowledgeEvaluationStatus;
  error: string | null;
  canEvaluate: boolean;
  blockReason: string | null;
  autoEvaluate: boolean;
  provider: string | null;
  model: string | null;
  generatedAt: string | null;
  summary: string | null;
  participants: KnowledgeParticipant[];
  occasion: string | null;
  units: DistilledUnit[];
  dossier: {
    facts: DistilledUnit[];
    decisions: DistilledUnit[];
    openQuestions: DistilledUnit[];
    actionItems: DistilledUnit[];
  };
}

export interface KnowledgeMitschnittView {
  noteId: string;
  isMitschnitt: boolean;
  occasion: string | null;
  participants: string[];
  transcript: {
    version: number | null;
    text: string | null;
    createdAt: string | null;
    hasTranscript: boolean;
    speakerLabels: string[];
    privacy: "cloud" | "local_only" | "mixed" | null;
    localOnly: boolean;
  };
  evaluation: KnowledgeMitschnittEvaluation;
}

export interface KnowledgeSourceView {
  sourceKey: string;
  sourceType: KnowledgeSourceType;
  title: string;
  kind: string;
  date: string | null;
  noteId: string | null;
  isTranscript: boolean;
  text: string;
  segments: KnowledgeSourceSegment[];
}

export interface CorrectionAudit {
  id: string;
  pagePath: string;
  mode: KnowledgeCorrectionMode;
  blockId: string | null;
  selectedText: string | null;
  feedback: string;
  originalText: string;
  proposedText: string;
  explanation: string;
  userEvidence: string | null;
  status: KnowledgeCorrectionStatus;
  createdAt: string;
  resolvedAt: string | null;
  sourceGeneratedAt: string | null;
}

export interface AiWikiPageView extends KnowledgeWikiBlocks {
  pagePath: string;
  entity: { id: string; name: string; type: EntityType; slug: string };
  generatedAt: string;
  provider: string;
  model: string;
  stale: boolean;
  coverage: KnowledgeWikiCoverage;
  corrections: { accepted: number };
}

export interface KnowledgeWikiPageResponse {
  supported: boolean;
  entity: { id: string; name: string; type: EntityType; slug: string; pagePath: string } | null;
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

export interface KnowledgeGraphEvidence {
  sourceKey: string;
  sourceTitle: string;
  sourceDate: string | null;
  unitId: string;
  text: string;
  quote: string;
  anchor: KnowledgeAnchor | null;
  noteId?: string | null;
}

export interface KnowledgeGraphNode {
  id: string;
  label: string;
  type: EntityType;
  wikiPath: string;
  hasWikiPage: boolean;
  evidenceCount: number;
}

export interface KnowledgeGraphEdge {
  id: string;
  source: string;
  target: string;
  weight: number;
  evidence: KnowledgeGraphEvidence[];
}

export interface KnowledgeGraphView {
  nodes: KnowledgeGraphNode[];
  edges: KnowledgeGraphEdge[];
  focusNodeId: string | null;
  totalNodes: number;
  totalEdges: number;
}
