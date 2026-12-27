import { createHash } from "node:crypto";
import { and, asc, eq, lt } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { config } from "../../config.js";
import { getDb } from "../../db/client.js";
import {
  agentProposalActions,
  agentProposals,
  taskAssignees,
  tasks,
} from "../../db/schema.js";
import { getNextOccurrence } from "../calendar/recurrence.service.js";
import { completeTaskSync } from "../tasks/completion.service.js";
import {
  createTask,
  getOpenSubtaskCount,
  getTaskDueDateConflicts,
  updateTaskSync,
} from "../tasks/tasks.service.js";
import type { CreateTaskInput, UpdateTaskInput } from "../tasks/tasks.schema.js";
import { AgentToolError, isAgentToolError } from "./agent.errors.js";
import {
  confirmProposalInputSchema,
  proposeChangesInputSchema,
  type AgentActionInput,
  type CompleteTaskAction,
  type CreateTaskAction,
  type ScheduleTaskAction,
  type UpdateTaskAction,
} from "./agent.schema.js";
import {
  isoOrNull,
  localDateKey,
  plannedDateKey,
  plannedDateToStored,
  resolveTimeZone,
} from "./agent.time.js";
import { isOwnedOrAssigned } from "./agent.read.js";

/**
 * Persistente Änderungsvorschläge des Task-Agenten.
 *
 * Ablauf: `createAgentProposal` validiert Aktionen, lädt die Zielaufgaben,
 * speichert Snapshot + Fingerprint + Vorschau – ohne zu schreiben.
 * `confirmAgentProposal` prüft Digest, Ablauf, Auswahl, Berechtigung und
 * Fingerprints erneut und wendet alle ausgewählten Aktionen in EINER
 * synchronen sql.js-Transaktion an (All-or-nothing). Danach ist der Vorschlag
 * verbraucht; ein Replay mit demselben Idempotenzschlüssel liefert nur das
 * gespeicherte Ergebnis zurück.
 */

export type AgentProposalStatus = "pending" | "confirmed" | "rejected" | "expired" | "conflict";
export type AgentActionType = "create_task" | "update_task" | "schedule_task" | "complete_task";

export interface AgentProposalChange {
  field: string;
  label: string;
  before: string | number | boolean | null;
  after: string | number | boolean | null;
}

export interface AgentProposalActionDto {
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

export interface AgentProposalDto {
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
  actions: AgentProposalActionDto[];
  result: AgentProposalResult | null;
}

type TaskRow = typeof tasks.$inferSelect;
type ProposalRow = typeof agentProposals.$inferSelect;
type ActionRow = typeof agentProposalActions.$inferSelect;

export const MAX_PROPOSAL_ACTIONS = 20;
export const MAX_PENDING_PROPOSALS = 20;

const EXPIRED_MESSAGE = "Der Vorschlag ist abgelaufen. Bitte einen neuen Vorschlag anfordern.";
const CONFLICT_FALLBACK = "Der Vorschlag konnte nicht angewendet werden. Bitte einen neuen Vorschlag anfordern.";

// ---------------------------------------------------------------------------
// Snapshots und Fingerprints
// ---------------------------------------------------------------------------

interface TaskSnapshot {
  id: string;
  title: string;
  description: string | null;
  dueAt: string | null;
  baseDate: string | null;
  lastCompletedAt: string | null;
  isCompleted: boolean;
  completedAt: string | null;
  completedById: string | null;
  isImportant: boolean;
  pomodoros: number | null;
  pomodoroMinutes: number | null;
  urgencyMode: string;
  urgencyValue: number | null;
  isPrivate: boolean;
  isHabit: boolean;
  status: string | null;
  recurrenceType: string;
  recurrenceRule: string | null;
  parentId: string | null;
  plannedDate: string | null;
  createdById: string;
  createdAt: string;
  assigneeIds: string[];
}

function snapshotTask(task: TaskRow): TaskSnapshot {
  const assigneeIds = getDb()
    .select({ userId: taskAssignees.userId })
    .from(taskAssignees)
    .where(eq(taskAssignees.taskId, task.id))
    .all()
    .map((row) => row.userId)
    .sort();
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    dueAt: isoOrNull(task.dueAt),
    baseDate: isoOrNull(task.baseDate),
    lastCompletedAt: isoOrNull(task.lastCompletedAt),
    isCompleted: task.isCompleted,
    completedAt: isoOrNull(task.completedAt),
    completedById: task.completedById,
    isImportant: task.isImportant,
    pomodoros: task.pomodoros,
    pomodoroMinutes: task.pomodoroMinutes,
    urgencyMode: task.urgencyMode,
    urgencyValue: task.urgencyValue,
    isPrivate: task.isPrivate,
    isHabit: task.isHabit,
    status: task.status,
    recurrenceType: task.recurrenceType,
    recurrenceRule: task.recurrenceRule,
    parentId: task.parentId,
    plannedDate: plannedDateKey(task.plannedDate),
    createdById: task.createdById,
    createdAt: task.createdAt.toISOString(),
    assigneeIds,
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fingerprintSnapshot(snapshot: TaskSnapshot): string {
  return sha256(JSON.stringify(snapshot));
}

// ---------------------------------------------------------------------------
// Aktionen vorbereiten (Validierung + Vorschau, ohne Schreiben)
// ---------------------------------------------------------------------------

interface PreparedAction {
  input: AgentActionInput;
  taskId: string | null;
  before: TaskSnapshot | null;
  after: TaskSnapshot | null;
  beforeFingerprint: string | null;
  summary: string;
  effects: string[];
}

function normalizeAction(action: AgentActionInput): AgentActionInput {
  if (action.type === "create_task") {
    return {
      ...action,
      title: action.title.trim(),
      description:
        action.description === undefined
          ? undefined
          : action.description === null || action.description.trim() === ""
            ? null
            : action.description,
    };
  }
  if (action.type === "update_task") {
    return {
      ...action,
      description:
        action.description === undefined
          ? undefined
          : action.description === null || action.description.trim() === ""
            ? null
            : action.description,
    };
  }
  if (action.type === "complete_task") {
    const comment =
      action.comment === undefined
        ? undefined
        : action.comment === null || action.comment.trim() === ""
          ? null
          : action.comment.trim();
    return { ...action, comment };
  }
  return action;
}

const FIELD_LABELS: Record<string, string> = {
  title: "Titel",
  description: "Beschreibung",
  status: "Status",
  isImportant: "Wichtig",
  pomodoros: "Pomodoros",
  pomodoroMinutes: "Fokuslänge (Minuten)",
  dueAt: "Fällig am",
  plannedDate: "Geplant für",
  isCompleted: "Erledigt",
};

function isSameTimestamp(a: string | null | undefined, b: Date): boolean {
  if (!a || !b) return false;
  const parsed = new Date(a);
  return !Number.isNaN(parsed.getTime()) && parsed.getTime() === b.getTime();
}

function prepareAction(
  action: AgentActionInput,
  userId: string,
  timezone: string,
  now: Date,
  seenTaskIds: Set<string>
): PreparedAction {
  if (action.type === "create_task") {
    return prepareCreateAction(action, userId, timezone, now);
  }

  if (seenTaskIds.has(action.taskId)) {
    throw new AgentToolError(
      "DUPLICATE_TASK_ACTION",
      "Mehrere Aktionen für dieselbe Aufgabe sind in einem Vorschlag nicht erlaubt. Bitte je Aufgabe nur eine Aktion vorschlagen."
    );
  }
  seenTaskIds.add(action.taskId);

  const task = getDb().select().from(tasks).where(eq(tasks.id, action.taskId)).get();
  if (!task || !isOwnedOrAssigned(task, userId)) {
    throw new AgentToolError("TASK_NOT_FOUND", "Aufgabe nicht gefunden oder nicht bearbeitbar.");
  }
  if (task.isHabit) {
    throw new AgentToolError(
      "HABIT_NOT_SUPPORTED",
      "Habit-Aufgaben können über den Vorschlags-Agenten nicht geändert oder abgeschlossen werden; bitte die Tagesansicht verwenden."
    );
  }

  const before = snapshotTask(task);
  const beforeFingerprint = fingerprintSnapshot(before);
  const base = { input: action, taskId: task.id, before, beforeFingerprint };

  if (action.type === "update_task") {
    const fields = (
      ["title", "description", "isImportant", "pomodoros", "pomodoroMinutes", "status", "dueAt"] as const
    ).filter((field) => action[field] !== undefined);
    if (fields.length === 0) {
      throw new AgentToolError("NO_CHANGES", "Die Änderung enthält kein änderbares Feld.");
    }
    const after: TaskSnapshot = { ...before };
    let same = true;
    for (const field of fields) {
      const value = action[field];
      if (field === "dueAt") {
        const next = value === null || value === undefined ? null : new Date(value as string);
        const current = task.recurrenceType === "rrule" ? task.baseDate : task.dueAt;
        if ((current?.getTime() ?? null) !== (next?.getTime() ?? null)) same = false;
        if (task.recurrenceType === "rrule") {
          after.baseDate = next ? next.toISOString() : null;
          after.dueAt = null;
        } else {
          after.dueAt = next ? next.toISOString() : null;
        }
      } else {
        const currentValue = (before as unknown as Record<string, unknown>)[field] ?? null;
        if (currentValue !== (value ?? null)) same = false;
        (after as unknown as Record<string, unknown>)[field] = value ?? null;
      }
    }
    if (same) {
      throw new AgentToolError("NO_CHANGES", "Die vorgeschlagene Änderung entspricht bereits dem aktuellen Stand der Aufgabe.");
    }
    if (action.dueAt) {
      const due = new Date(action.dueAt);
      const conflicts = getTaskDueDateConflicts(task.id, due);
      if (conflicts.length > 0) {
        throw new AgentToolError(
          "DUE_DATE_CONFLICT",
          `Die Fälligkeit kollidiert mit verknüpften Aufgaben: ${conflicts.map((c) => `„${c.title}“`).join(", ")}. Bitte einen anderen Termin wählen.`
        );
      }
    }
    const effects: string[] = [];
    if (action.dueAt && task.recurrenceType === "rrule") {
      effects.push("Fälligkeit der Serie (Basisdatum) wird gesetzt.");
    }
    if (action.status !== undefined && before.status !== action.status && task.parentId) {
      effects.push("Statusänderung kann den Nächsten Schritt des Projekts automatisch neu bestimmen.");
    }
    if (action.dueAt && after.plannedDate) {
      const dueDate = localDateKey(new Date(action.dueAt), timezone);
      if (after.plannedDate > dueDate) {
        effects.push("Geplantes Datum liegt nach der neuen Fälligkeit.");
      }
    }
    const labelList = fields.map((field) => FIELD_LABELS[field] ?? field).join(", ");
    return {
      ...base,
      after,
      summary: `Aufgabe „${before.title}“ ändern: ${labelList}`,
      effects,
    };
  }

  if (action.type === "schedule_task") {
    if (before.plannedDate === action.plannedDate) {
      throw new AgentToolError("NO_CHANGES", "Die Aufgabe ist bereits für dieses Datum geplant.");
    }
    const after: TaskSnapshot = { ...before, plannedDate: action.plannedDate };
    const effects: string[] = [];
    if (action.plannedDate) {
      const due = getEffectiveDue(task);
      if (due) {
        const dueDate = localDateKey(due, timezone);
        if (action.plannedDate > dueDate) {
          effects.push("Geplantes Datum liegt nach der Fälligkeit.");
        }
      }
    }
    return {
      ...base,
      after,
      summary: `Aufgabe „${before.title}“ planen: ${before.plannedDate ?? "nicht geplant"} → ${action.plannedDate ?? "nicht geplant"}`,
      effects,
    };
  }

  // complete_task
  return prepareCompleteAction(action, task, before, beforeFingerprint, now);
}

function getEffectiveDue(task: TaskRow): Date | null {
  if (task.recurrenceType === "rrule" && task.recurrenceRule && task.baseDate) {
    return getNextOccurrence(task.recurrenceRule, new Date(), task.baseDate);
  }
  return task.dueAt;
}

function prepareCreateAction(
  action: CreateTaskAction,
  userId: string,
  timezone: string,
  now: Date
): PreparedAction {
  const after: TaskSnapshot = {
    id: "",
    title: action.title,
    description: action.description ?? null,
    dueAt: action.dueAt ?? null,
    baseDate: null,
    lastCompletedAt: null,
    isCompleted: false,
    completedAt: null,
    completedById: null,
    isImportant: action.isImportant ?? false,
    pomodoros: action.pomodoros ?? null,
    pomodoroMinutes: action.pomodoroMinutes ?? null,
    urgencyMode: "before_days",
    urgencyValue: 3,
    isPrivate: false,
    isHabit: false,
    status: action.status ?? null,
    recurrenceType: "none",
    recurrenceRule: null,
    parentId: null,
    plannedDate: action.plannedDate ?? null,
    createdById: userId,
    createdAt: now.toISOString(),
    assigneeIds: [userId],
  };
  const effects: string[] = [];
  if (action.dueAt && action.plannedDate) {
    const dueDate = localDateKey(new Date(action.dueAt), timezone);
    if (action.plannedDate > dueDate) {
      effects.push("Geplantes Datum liegt nach der Fälligkeit.");
    }
  }
  return {
    input: action,
    taskId: null,
    before: null,
    after,
    beforeFingerprint: null,
    summary: `Neue Aufgabe „${action.title}“`,
    effects,
  };
}

function prepareCompleteAction(
  action: CompleteTaskAction,
  task: TaskRow,
  before: TaskSnapshot,
  beforeFingerprint: string,
  now: Date
): PreparedAction {
  if (task.isCompleted) {
    throw new AgentToolError("TASK_ALREADY_COMPLETED", "Die Aufgabe ist bereits erledigt.");
  }
  const openSubtasks = getOpenSubtaskCount(task.id);
  if (openSubtasks > 0) {
    throw new AgentToolError(
      "SUBTASKS_OPEN",
      `Die Aufgabe hat ${openSubtasks} offene Unteraufgabe(n). Abschließen mit force/cascade ist über den Agenten nicht erlaubt; bitte zuerst die Unteraufgaben abschließen.`
    );
  }

  const effects: string[] = [];
  let after: TaskSnapshot = { ...before };
  let summary = `Aufgabe „${before.title}“ abschließen`;
  const hasNextDue = action.nextDueAt !== undefined && action.nextDueAt !== null;

  if (task.recurrenceType === "on_completion") {
    if (!hasNextDue) {
      throw new AgentToolError(
        "NEXT_DUE_AT_REQUIRED",
        "Für diese Aufgabe mit Wiederholung „bei Abschluss“ (on_completion) muss nextDueAt angegeben werden."
      );
    }
    const next = new Date(action.nextDueAt as string);
    if (next.getTime() <= now.getTime()) {
      throw new AgentToolError("NEXT_DUE_AT_IN_PAST", "nextDueAt muss in der Zukunft liegen.");
    }
    after = { ...before, dueAt: next.toISOString() };
    effects.push(`Nächste Fälligkeit wird auf ${next.toISOString()} gesetzt.`);
    summary = `Aufgabe „${before.title}“ abschließen – nächste Fälligkeit ${next.toISOString()}`;
  } else {
    if (hasNextDue) {
      throw new AgentToolError(
        "NEXT_DUE_AT_NOT_ALLOWED",
        "nextDueAt ist nur bei Aufgaben mit Wiederholung „bei Abschluss“ (on_completion) erlaubt."
      );
    }
    if (task.recurrenceType === "rrule") {
      if (!task.recurrenceRule || !task.baseDate) {
        throw new AgentToolError("INVALID_RECURRENCE", "Serienregel oder Basisdatum fehlt; Aufgabe kann nicht abgeschlossen werden.");
      }
      const preview = getNextOccurrence(task.recurrenceRule, task.lastCompletedAt || task.baseDate, task.baseDate);
      effects.push(
        preview
          ? `Serienabschluss wird verbucht; die nächste Fälligkeit wird aus der Serie berechnet (Vorschau: ${preview.toISOString()}).`
          : "Serienabschluss wird verbucht; die nächste Fälligkeit wird aus der Serie berechnet."
      );
      summary = `Serie „${before.title}“ abschließen`;
    } else {
      after = { ...before, isCompleted: true };
      effects.push("Aufgabe wird als erledigt markiert.");
    }
    if (task.parentId) effects.push("Nächster Schritt des Projekts rückt ggf. automatisch nach.");
  }
  if (action.comment) effects.push("Kommentar wird im Aufgabenverlauf gespeichert.");

  return {
    input: action,
    taskId: task.id,
    before,
    after,
    beforeFingerprint,
    summary,
    effects,
  };
}

// ---------------------------------------------------------------------------
// Vorschlag anlegen
// ---------------------------------------------------------------------------

function deriveTitle(summary: string | null | undefined, actions: PreparedAction[]): string {
  const trimmed = summary?.trim();
  if (trimmed) return trimmed.slice(0, 200);
  const first = actions[0]?.summary ?? "Änderungsvorschlag";
  if (actions.length === 1) return first.slice(0, 200);
  return `${first} (+${actions.length - 1} weitere)`.slice(0, 200);
}

export function createAgentProposal(
  userId: string,
  rawInput: unknown,
  meta: { provider?: string | null; model?: string | null; timezone?: string; now?: Date } = {}
): AgentProposalDto {
  const parsed = proposeChangesInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const details = parsed.error.issues
      .slice(0, 4)
      .map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
      .join("; ");
    throw new AgentToolError(
      "INVALID_ACTIONS",
      `Der Änderungsvorschlag ist ungültig: ${details || "unbekanntes Format"}. Erlaubt sind nur create_task, update_task, schedule_task und complete_task mit den dokumentierten Feldern.`
    );
  }
  const { actions: rawActions, summary } = parsed.data;
  if (rawActions.length > MAX_PROPOSAL_ACTIONS) {
    throw new AgentToolError("TOO_MANY_ACTIONS", `Es sind höchstens ${MAX_PROPOSAL_ACTIONS} Aktionen pro Vorschlag erlaubt.`);
  }

  const now = meta.now ?? new Date();
  const timezone = resolveTimeZone(meta.timezone);
  const db = getDb();
  expirePendingProposals(userId, now);

  const pending = db
    .select({ id: agentProposals.id })
    .from(agentProposals)
    .where(and(eq(agentProposals.userId, userId), eq(agentProposals.status, "pending")))
    .all();
  if (pending.length >= MAX_PENDING_PROPOSALS) {
    throw new AgentToolError(
      "TOO_MANY_PENDING_PROPOSALS",
      "Es gibt bereits zu viele offene Vorschläge. Bitte zuerst entscheiden oder ablehnen."
    );
  }

  const seenTaskIds = new Set<string>();
  const prepared = rawActions.map((raw) =>
    prepareAction(normalizeAction(raw), userId, timezone, now, seenTaskIds)
  );

  const title = deriveTitle(summary, prepared);
  const expiresAt = new Date(now.getTime() + config.agentProposalTtlMinutes * 60_000);
  const baseFingerprint = sha256(
    JSON.stringify(
      prepared.map((action, index) => ({
        index,
        taskId: action.taskId,
        beforeFingerprint: action.beforeFingerprint,
      }))
    )
  );
  const digest = sha256(
    JSON.stringify({
      version: 1,
      userId,
      title,
      expiresAt: expiresAt.toISOString(),
      actions: prepared.map((action) => ({
        type: action.input.type,
        taskId: action.taskId,
        input: action.input,
        beforeFingerprint: action.beforeFingerprint,
      })),
    })
  );

  const id = uuid();
  db.transaction((tx) => {
    tx.insert(agentProposals)
      .values({
        id,
        userId,
        status: "pending",
        title,
        provider: meta.provider ?? null,
        model: meta.model ?? null,
        baseFingerprint,
        digest,
        actionCount: prepared.length,
        expiresAt,
        createdAt: now,
      })
      .run();
    prepared.forEach((action, position) => {
      tx.insert(agentProposalActions)
        .values({
          id: uuid(),
          proposalId: id,
          position,
          type: action.input.type,
          taskId: action.taskId,
          inputJson: JSON.stringify(action.input),
          beforeJson: action.before ? JSON.stringify(action.before) : null,
          afterJson: action.after ? JSON.stringify(action.after) : null,
          beforeFingerprint: action.beforeFingerprint,
          summary: action.summary,
          effectsJson: JSON.stringify(action.effects),
        })
        .run();
    });
  });

  return getAgentProposal(userId, id);
}

// ---------------------------------------------------------------------------
// Lesen / Ablauf
// ---------------------------------------------------------------------------

function expirePendingProposals(userId: string, now = new Date()): void {
  getDb()
    .update(agentProposals)
    .set({ status: "expired", resolvedAt: now, error: EXPIRED_MESSAGE })
    .where(
      and(
        eq(agentProposals.userId, userId),
        eq(agentProposals.status, "pending"),
        lt(agentProposals.expiresAt, now)
      )
    )
    .run();
}

function loadProposalRow(userId: string, proposalId: string): ProposalRow {
  const row = getDb()
    .select()
    .from(agentProposals)
    .where(and(eq(agentProposals.id, proposalId), eq(agentProposals.userId, userId)))
    .get();
  if (!row) {
    throw new AgentToolError("PROPOSAL_NOT_FOUND", "Vorschlag nicht gefunden.", { statusCode: 404 });
  }
  return row;
}

function loadActionRows(proposalId: string): ActionRow[] {
  return getDb()
    .select()
    .from(agentProposalActions)
    .where(eq(agentProposalActions.proposalId, proposalId))
    .orderBy(asc(agentProposalActions.position))
    .all();
}

function safeParseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function computeChanges(
  type: AgentActionType,
  input: AgentActionInput,
  before: TaskSnapshot | null,
  after: TaskSnapshot | null
): AgentProposalChange[] {
  const changes: AgentProposalChange[] = [];
  const push = (field: string, beforeValue: string | number | boolean | null, afterValue: string | number | boolean | null) => {
    changes.push({ field, label: FIELD_LABELS[field] ?? field, before: beforeValue, after: afterValue });
  };

  if (type === "create_task") {
    const action = input as CreateTaskAction;
    push("title", null, action.title);
    if (action.description !== undefined && action.description !== null) push("description", null, action.description);
    if (action.dueAt !== undefined && action.dueAt !== null) push("dueAt", null, action.dueAt);
    if (action.plannedDate !== undefined && action.plannedDate !== null) {
      push("plannedDate", null, action.plannedDate);
    }
    if (action.status !== undefined && action.status !== null) push("status", null, action.status);
    if (action.isImportant !== undefined && action.isImportant !== null) push("isImportant", null, action.isImportant);
    if (action.pomodoros !== undefined && action.pomodoros !== null) push("pomodoros", null, action.pomodoros);
    if (action.pomodoroMinutes !== undefined && action.pomodoroMinutes !== null) {
      push("pomodoroMinutes", null, action.pomodoroMinutes);
    }
    return changes;
  }

  if (!before || !after) return changes;

  if (type === "update_task") {
    const action = input as UpdateTaskAction;
    if (action.title !== undefined) push("title", before.title, action.title);
    if (action.description !== undefined) push("description", before.description, action.description);
    if (action.status !== undefined) push("status", before.status, action.status);
    if (action.isImportant !== undefined) push("isImportant", before.isImportant, action.isImportant);
    if (action.pomodoros !== undefined) push("pomodoros", before.pomodoros, action.pomodoros);
    if (action.pomodoroMinutes !== undefined) {
      push("pomodoroMinutes", before.pomodoroMinutes, action.pomodoroMinutes);
    }
    if (action.dueAt !== undefined) {
      const beforeDue = before.recurrenceType === "rrule" ? before.baseDate : before.dueAt;
      push("dueAt", beforeDue, action.dueAt);
    }
    return changes;
  }

  if (type === "schedule_task") {
    push("plannedDate", before.plannedDate, after.plannedDate);
    return changes;
  }

  // complete_task
  if (before.recurrenceType === "on_completion") {
    push("dueAt", before.dueAt, after.dueAt);
  } else if (before.recurrenceType !== "rrule") {
    push("isCompleted", before.isCompleted, after.isCompleted);
  }
  return changes;
}

function buildProposalDto(row: ProposalRow, actionRows: ActionRow[]): AgentProposalDto {
  const actions: AgentProposalActionDto[] = actionRows.map((actionRow) => {
    const input = safeParseJson<AgentActionInput | null>(actionRow.inputJson, null);
    const before = safeParseJson<TaskSnapshot | null>(actionRow.beforeJson, null);
    const after = safeParseJson<TaskSnapshot | null>(actionRow.afterJson, null);
    const effects = safeParseJson<string[]>(actionRow.effectsJson, []);
    const type = actionRow.type as AgentActionType;
    const taskTitle =
      input?.type === "create_task" ? input.title : before?.title ?? null;
    return {
      index: actionRow.position,
      type,
      taskId: actionRow.taskId,
      taskTitle,
      summary: actionRow.summary,
      effects: Array.isArray(effects) ? effects : [],
      changes: input ? computeChanges(type, input, before, after) : [],
    };
  });
  const result = safeParseJson<AgentProposalResult | null>(row.resultJson, null);
  return {
    id: row.id,
    status: row.status as AgentProposalStatus,
    title: row.title,
    digest: row.digest,
    baseFingerprint: row.baseFingerprint,
    actionCount: row.actionCount,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    provider: row.provider,
    model: row.model,
    error: row.error,
    actions,
    result,
  };
}

export function getAgentProposal(userId: string, proposalId: string): AgentProposalDto {
  expirePendingProposals(userId);
  const row = loadProposalRow(userId, proposalId);
  return buildProposalDto(row, loadActionRows(proposalId));
}

export function listAgentProposals(
  userId: string,
  options: { limit?: number } = {}
): { items: AgentProposalDto[] } {
  const limit = Math.min(Math.max(1, options.limit ?? 20), 50);
  expirePendingProposals(userId);
  const rows = getDb()
    .select()
    .from(agentProposals)
    .where(eq(agentProposals.userId, userId))
    .all()
    .sort((a, b) => {
      const pendingA = a.status === "pending" ? 0 : 1;
      const pendingB = b.status === "pending" ? 0 : 1;
      if (pendingA !== pendingB) return pendingA - pendingB;
      return b.createdAt.getTime() - a.createdAt.getTime();
    })
    .slice(0, limit);
  return {
    items: rows.map((row) => buildProposalDto(row, loadActionRows(row.id))),
  };
}

// ---------------------------------------------------------------------------
// Bestätigen
// ---------------------------------------------------------------------------

function applyCreateAction(userId: string, action: CreateTaskAction): TaskRow {
  const input: CreateTaskInput = {
    title: action.title,
    description: action.description ?? null,
    dueAt: action.dueAt ?? null,
    isImportant: action.isImportant ?? false,
    pomodoros: action.pomodoros ?? null,
    pomodoroMinutes: action.pomodoroMinutes ?? null,
    isHabit: false,
    status: action.status ?? null,
    urgencyMode: "before_days",
    urgencyValue: 3,
    recurrenceType: "none",
    recurrenceRule: null,
    assigneeIds: [],
    categoryIds: [],
    contextIds: [],
    parentId: null,
    plannedDate: action.plannedDate ? plannedDateToStored(action.plannedDate)!.toISOString() : null,
    forceDueDate: false,
    resolveDueDateConflicts: false,
  };
  const created = createTask(input, userId);
  if ("blocked" in created && created.blocked) {
    throw new AgentToolError("PROPOSAL_CONFLICT", CONFLICT_FALLBACK);
  }
  return created as TaskRow;
}

function applyUpdateAction(userId: string, action: UpdateTaskAction, task: TaskRow) {
  if (task.isHabit) {
    throw new AgentToolError("PROPOSAL_CONFLICT", "Habit-Aufgaben können nicht geändert werden.");
  }
  const update: UpdateTaskInput = {};
  if (action.title !== undefined) update.title = action.title;
  if (action.description !== undefined) update.description = action.description;
  if (action.dueAt !== undefined) update.dueAt = action.dueAt;
  if (action.isImportant !== undefined) update.isImportant = action.isImportant;
  if (action.pomodoros !== undefined) update.pomodoros = action.pomodoros;
  if (action.pomodoroMinutes !== undefined) update.pomodoroMinutes = action.pomodoroMinutes;
  if (action.status !== undefined) update.status = action.status;
  const result = updateTaskSync(action.taskId, update, userId, false);
  if (!result) {
    throw new AgentToolError("PROPOSAL_STALE", "Die Aufgabe ist nicht mehr verfügbar.");
  }
  if ("blocked" in result && result.blocked) {
    const why =
      result.code === "SUBTASK_DUE_CONFLICT"
        ? `Die Fälligkeit kollidiert mit verknüpften Aufgaben: ${(result.conflicts ?? []).map((c) => `„${c.title}“`).join(", ")}.`
        : "Die Änderung würde geplante Vorkommen betreffen und ist über den Agenten nicht erlaubt.";
    throw new AgentToolError("PROPOSAL_CONFLICT", why);
  }
  const updated = result as { id: string; title: string };
  return updated;
}

function applyScheduleAction(userId: string, action: ScheduleTaskAction, task: TaskRow) {
  if (task.isHabit) {
    throw new AgentToolError("PROPOSAL_CONFLICT", "Habit-Aufgaben können nicht geplant werden.");
  }
  const planned = action.plannedDate ? plannedDateToStored(action.plannedDate)!.toISOString() : null;
  const result = updateTaskSync(action.taskId, { plannedDate: planned }, userId, false);
  if (!result) throw new AgentToolError("PROPOSAL_STALE", "Die Aufgabe ist nicht mehr verfügbar.");
  if ("blocked" in result && result.blocked) {
    throw new AgentToolError("PROPOSAL_CONFLICT", CONFLICT_FALLBACK);
  }
  const updated = result as { id: string; title: string };
  return updated;
}

function applyCompleteAction(
  userId: string,
  action: CompleteTaskAction,
  task: TaskRow,
  now: Date
) {
  if (task.isHabit) {
    throw new AgentToolError("PROPOSAL_CONFLICT", "Habit-Aufgaben können über den Agenten nicht abgeschlossen werden.");
  }
  if (task.isCompleted) {
    throw new AgentToolError("PROPOSAL_CONFLICT", "Die Aufgabe ist inzwischen bereits erledigt.");
  }
  const openSubtasks = getOpenSubtaskCount(task.id);
  if (openSubtasks > 0) {
    throw new AgentToolError(
      "PROPOSAL_CONFLICT",
      `Die Aufgabe hat inzwischen ${openSubtasks} offene Unteraufgabe(n); Abschließen mit force/cascade ist nicht erlaubt.`
    );
  }

  const nextDueAt = action.nextDueAt ?? undefined;
  if (task.recurrenceType === "on_completion") {
    if (!nextDueAt) {
      throw new AgentToolError("PROPOSAL_CONFLICT", "Für diese Aufgabe ist nextDueAt erforderlich.");
    }
    if (new Date(nextDueAt).getTime() <= now.getTime()) {
      throw new AgentToolError("PROPOSAL_CONFLICT", "nextDueAt liegt nicht mehr in der Zukunft.");
    }
  } else if (nextDueAt) {
    throw new AgentToolError("PROPOSAL_CONFLICT", "nextDueAt ist für diese Aufgabe nicht zulässig.");
  }
  if (task.recurrenceType === "rrule" && (!task.recurrenceRule || !task.baseDate)) {
    throw new AgentToolError("PROPOSAL_CONFLICT", "Serienregel oder Basisdatum fehlt.");
  }

  // force/cascade werden hier bewusst nie gesetzt.
  const result = completeTaskSync(
    task.id,
    userId,
    nextDueAt,
    action.comment ?? undefined,
    false,
    false
  );
  return result;
}

export function confirmAgentProposal(
  userId: string,
  proposalId: string,
  rawInput: unknown
): { proposal: AgentProposalDto; idempotent: boolean } {
  const parsed = confirmProposalInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AgentToolError(
      "INVALID_CONFIRM_REQUEST",
      "Die Bestätigungsdaten sind ungültig. Bitte den Vorschlag neu laden.",
      { statusCode: 400 }
    );
  }
  const input = parsed.data;
  const now = new Date();
  expirePendingProposals(userId, now);
  const row = loadProposalRow(userId, proposalId);
  const actionRows = loadActionRows(proposalId);
  const allIndexes = actionRows.map((action) => action.position);
  const signature = (indexes: number[]) => indexes.slice().sort((a, b) => a - b).join(",");

  if (row.status === "confirmed") {
    const storedIndexes = (row.selectionSignature ?? "").split(",").filter(Boolean).map(Number);
    const requestedIndexes = input.actionIndexes === undefined ? allIndexes : [...new Set(input.actionIndexes)];
    if (
      input.idempotencyKey &&
      row.confirmKey === input.idempotencyKey &&
      signature(requestedIndexes) === signature(storedIndexes)
    ) {
      return { proposal: buildProposalDto(row, actionRows), idempotent: true };
    }
    if (input.idempotencyKey && row.confirmKey === input.idempotencyKey) {
      throw new AgentToolError(
        "IDEMPOTENCY_CONFLICT",
        "Der Idempotenzschlüssel wurde bereits für eine andere Auswahl verwendet.",
        { statusCode: 409 }
      );
    }
    throw new AgentToolError("PROPOSAL_ALREADY_CONFIRMED", "Der Vorschlag wurde bereits bestätigt.", {
      statusCode: 409,
    });
  }
  if (row.status === "expired") {
    throw new AgentToolError("PROPOSAL_EXPIRED", row.error || EXPIRED_MESSAGE, { statusCode: 410 });
  }
  if (row.status === "rejected") {
    throw new AgentToolError("PROPOSAL_REJECTED", "Der Vorschlag wurde abgelehnt.", { statusCode: 409 });
  }
  if (row.status === "conflict") {
    throw new AgentToolError("PROPOSAL_CONFLICT", row.error || CONFLICT_FALLBACK, { statusCode: 409 });
  }
  if (input.digest !== row.digest) {
    throw new AgentToolError(
      "PROPOSAL_DIGEST_MISMATCH",
      "Der Vorschlag stimmt nicht mit der angezeigten Fassung überein. Bitte neu laden.",
      { statusCode: 409 }
    );
  }

  let indexes: number[];
  if (input.actionIndexes === undefined) {
    indexes = allIndexes;
  } else {
    indexes = [...new Set(input.actionIndexes)].sort((a, b) => a - b);
    if (indexes.length === 0) {
      throw new AgentToolError("NO_ACTIONS_SELECTED", "Bitte mindestens eine Aktion auswählen.", {
        statusCode: 400,
      });
    }
    for (const index of indexes) {
      if (!allIndexes.includes(index)) {
        throw new AgentToolError("INVALID_ACTION_SELECTION", `Aktion ${index} existiert nicht.`, {
          statusCode: 400,
        });
      }
    }
  }

  const db = getDb();
  let result: AgentProposalResult | null = null;

  try {
    db.transaction((tx) => {
      const current = tx
        .select()
        .from(agentProposals)
        .where(and(eq(agentProposals.id, proposalId), eq(agentProposals.userId, userId)))
        .get();
      if (!current || current.status !== "pending") {
        throw new AgentToolError("PROPOSAL_CONFLICT", "Der Vorschlag wurde inzwischen entschieden.", {
          statusCode: 409,
        });
      }

      const appliedActionIndexes: number[] = [];
      const createdTasks: AgentProposalResult["createdTasks"] = [];
      const updatedTasks: AgentProposalResult["updatedTasks"] = [];

      for (const index of indexes) {
        const actionRow = actionRows.find((candidate) => candidate.position === index);
        if (!actionRow) {
          throw new AgentToolError("PROPOSAL_CONFLICT", `Aktion ${index} fehlt.`);
        }
        const action = safeParseJson<AgentActionInput | null>(actionRow.inputJson, null);
        if (!action) {
          throw new AgentToolError("PROPOSAL_CONFLICT", CONFLICT_FALLBACK);
        }

        if (action.type === "create_task") {
          const created = applyCreateAction(userId, action);
          createdTasks.push({ actionIndex: index, id: created.id, title: created.title });
          appliedActionIndexes.push(index);
          continue;
        }

        const task = getDb().select().from(tasks).where(eq(tasks.id, action.taskId)).get();
        if (!task || !isOwnedOrAssigned(task, userId)) {
          throw new AgentToolError(
            "PROPOSAL_STALE",
            "Mindestens eine Aufgabe ist nicht mehr verfügbar oder nicht mehr bearbeitbar. Bitte einen neuen Vorschlag anfordern."
          );
        }
        const currentSnapshot = snapshotTask(task);
        if (
          !actionRow.beforeFingerprint ||
          fingerprintSnapshot(currentSnapshot) !== actionRow.beforeFingerprint
        ) {
          throw new AgentToolError(
            "PROPOSAL_STALE",
            "Mindestens eine Aufgabe wurde seit dem Vorschlag geändert. Bitte einen neuen Vorschlag anfordern."
          );
        }

        if (action.type === "update_task") {
          const updated = applyUpdateAction(userId, action, task);
          updatedTasks.push({ actionIndex: index, id: updated.id, title: updated.title, nextDueAt: null });
        } else if (action.type === "schedule_task") {
          const updated = applyScheduleAction(userId, action, task);
          updatedTasks.push({ actionIndex: index, id: updated.id, title: updated.title, nextDueAt: null });
        } else {
          const completed = applyCompleteAction(userId, action, task, new Date());
          updatedTasks.push({
            actionIndex: index,
            id: task.id,
            title: task.title,
            nextDueAt: completed.nextDueAt ? new Date(completed.nextDueAt).toISOString() : null,
          });
        }
        appliedActionIndexes.push(index);
      }

      result = { appliedActionIndexes, createdTasks, updatedTasks };
      tx.update(agentProposals)
        .set({
          status: "confirmed",
          resolvedAt: new Date(),
          confirmKey: input.idempotencyKey ?? null,
          selectionSignature: signature(indexes),
          resultJson: JSON.stringify(result),
          error: null,
        })
        .where(and(eq(agentProposals.id, proposalId), eq(agentProposals.status, "pending")))
        .run();
    });
  } catch (error) {
    if (isAgentToolError(error)) {
      const stale = error.code === "PROPOSAL_STALE" || error.code === "TASK_NOT_FOUND";
      const code = stale ? "PROPOSAL_STALE" : "PROPOSAL_CONFLICT";
      const message = stale
        ? error.message || "Mindestens eine Aufgabe wurde seit dem Vorschlag geändert. Bitte einen neuen Vorschlag anfordern."
        : error.message || CONFLICT_FALLBACK;
      db.update(agentProposals)
        .set({ status: "conflict", resolvedAt: new Date(), error: message })
        .where(
          and(
            eq(agentProposals.id, proposalId),
            eq(agentProposals.userId, userId),
            eq(agentProposals.status, "pending")
          )
        )
        .run();
      throw new AgentToolError(code, message, { statusCode: 409 });
    }
    throw error;
  }

  const updatedRow = loadProposalRow(userId, proposalId);
  return { proposal: buildProposalDto(updatedRow, loadActionRows(proposalId)), idempotent: false };
}

// ---------------------------------------------------------------------------
// Ablehnen
// ---------------------------------------------------------------------------

export function rejectAgentProposal(userId: string, proposalId: string): { proposal: AgentProposalDto } {
  const now = new Date();
  expirePendingProposals(userId, now);
  const row = loadProposalRow(userId, proposalId);
  if (row.status === "confirmed") {
    throw new AgentToolError(
      "PROPOSAL_ALREADY_CONFIRMED",
      "Der Vorschlag wurde bereits bestätigt und kann nicht mehr abgelehnt werden.",
      { statusCode: 409 }
    );
  }
  if (row.status === "pending") {
    getDb()
      .update(agentProposals)
      .set({ status: "rejected", resolvedAt: now })
      .where(
        and(
          eq(agentProposals.id, proposalId),
          eq(agentProposals.userId, userId),
          eq(agentProposals.status, "pending")
        )
      )
      .run();
  }
  const updated = loadProposalRow(userId, proposalId);
  return { proposal: buildProposalDto(updated, loadActionRows(proposalId)) };
}
