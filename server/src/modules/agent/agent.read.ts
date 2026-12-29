import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { taskAssignees, taskOccurrences, tasks, users } from "../../db/schema.js";
import { parseCapacity, type Capacity, type Weekday } from "../../lib/capacity.js";
import { computeIsUrgent, getEffectiveDueAt, getOccurrences, isTaskOverdue } from "../calendar/recurrence.service.js";
import { AgentToolError } from "./agent.errors.js";
import type {
  CalendarSlotsInput,
  RecurrencesInspectInput,
  TasksListInput,
} from "./agent.schema.js";
import {
  addDaysToDateKey,
  dateRangeKeys,
  isoOrNull,
  localDateKey,
  parseDateKey,
  plannedDateKey,
  resolveTimeZone,
  todayInTimeZone,
  weekdayOfDateKey,
  zonedMidnightToUtc,
} from "./agent.time.js";

/**
 * Read-Services des Task-Agenten.
 *
 * Alle Abfragen sind auf Aufgaben beschränkt, die der Aufrufer erstellt hat
 * oder denen er zugewiesen ist (`own_or_assigned`). Öffentliche Aufgaben
 * anderer Nutzer werden bewusst nicht gelesen – auch nicht für Admins. Es gibt
 * hier keinerlei Zugriff auf Vault, Notizen, Tagebuch, Meditation oder Audios.
 */

export interface AgentContext {
  userId: string;
  timezone: string;
  now: Date;
}

type TaskRow = typeof tasks.$inferSelect;

export function assignedTaskIds(userId: string): string[] {
  return getDb()
    .select({ taskId: taskAssignees.taskId })
    .from(taskAssignees)
    .where(eq(taskAssignees.userId, userId))
    .all()
    .map((row) => row.taskId);
}

/** Eigene oder mir zugewiesene Aufgaben (ohne Admin-Bypass, ohne fremde öffentliche). */
export function ownOrAssignedTasks(userId: string): TaskRow[] {
  const db = getDb();
  const assigned = assignedTaskIds(userId);
  const where =
    assigned.length > 0
      ? or(eq(tasks.createdById, userId), inArray(tasks.id, assigned))!
      : eq(tasks.createdById, userId);
  return db.select().from(tasks).where(where).all();
}

export function isOwnedOrAssigned(task: Pick<TaskRow, "id" | "createdById">, userId: string): boolean {
  if (task.createdById === userId) return true;
  const row = getDb()
    .select({ taskId: taskAssignees.taskId })
    .from(taskAssignees)
    .where(and(eq(taskAssignees.taskId, task.id), eq(taskAssignees.userId, userId)))
    .get();
  return Boolean(row);
}

/** Lädt eine Aufgabe nur, wenn der Aufrufer sie bearbeiten darf; sonst nicht unterscheidbarer Fehler. */
export function loadWritableTask(userId: string, taskId: string): TaskRow {
  const task = getDb().select().from(tasks).where(eq(tasks.id, taskId)).get();
  if (!task || !isOwnedOrAssigned(task, userId)) {
    throw new AgentToolError("TASK_NOT_FOUND", "Aufgabe nicht gefunden oder nicht bearbeitbar.");
  }
  return task;
}

// ---------------------------------------------------------------------------
// tasks_list
// ---------------------------------------------------------------------------

export interface AgentTaskDto {
  id: string;
  title: string;
  description: string | null;
  status: "next" | "waiting" | "someday" | null;
  isCompleted: boolean;
  isImportant: boolean;
  isHabit: boolean;
  dueAt: string | null;
  effectiveDueAt: string | null;
  dueDate: string | null;
  plannedDate: string | null;
  pomodoros: number | null;
  pomodoroMinutes: number | null;
  recurrenceType: string;
  recurrenceRule: string | null;
  parentId: string | null;
  isProject: boolean;
  openSubtasks: number;
  isOverdue: boolean;
  isUrgent: boolean;
  createdAt: string;
  completedAt: string | null;
  lastCompletedAt: string | null;
}

interface ProjectInfo {
  projectIds: Set<string>;
  openSubtasks: Map<string, number>;
}

function loadProjectInfo(): ProjectInfo {
  const rows = getDb()
    .select({ id: tasks.id, parentId: tasks.parentId, isCompleted: tasks.isCompleted })
    .from(tasks)
    .where(isNotNull(tasks.parentId))
    .all();
  const projectIds = new Set<string>();
  const openSubtasks = new Map<string, number>();
  for (const row of rows) {
    if (!row.parentId) continue;
    projectIds.add(row.parentId);
    if (!row.isCompleted) openSubtasks.set(row.parentId, (openSubtasks.get(row.parentId) ?? 0) + 1);
  }
  return { projectIds, openSubtasks };
}

function truncateText(value: string | null, max = 500): string | null {
  if (value === null) return null;
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function toTaskDto(
  task: TaskRow,
  timezone: string,
  projectInfo: ProjectInfo,
  effectiveDue: Date | null,
  now: Date
): AgentTaskDto {
  const overdue = isTaskOverdue(task, now);
  return {
    id: task.id,
    title: task.title,
    description: truncateText(task.description),
    status: (task.status === "next" || task.status === "waiting" || task.status === "someday"
      ? task.status
      : null) as AgentTaskDto["status"],
    isCompleted: task.isCompleted,
    isImportant: task.isImportant,
    isHabit: task.isHabit,
    dueAt: isoOrNull(task.dueAt),
    effectiveDueAt: isoOrNull(effectiveDue),
    dueDate: effectiveDue ? localDateKey(effectiveDue, timezone) : null,
    plannedDate: plannedDateKey(task.plannedDate),
    pomodoros: task.pomodoros,
    pomodoroMinutes: task.pomodoroMinutes,
    recurrenceType: task.recurrenceType,
    recurrenceRule: task.recurrenceRule,
    parentId: task.parentId,
    isProject: projectInfo.projectIds.has(task.id),
    openSubtasks: projectInfo.openSubtasks.get(task.id) ?? 0,
    isOverdue: overdue,
    isUrgent: computeIsUrgent(task),
    createdAt: task.createdAt.toISOString(),
    completedAt: isoOrNull(task.completedAt),
    lastCompletedAt: isoOrNull(task.lastCompletedAt),
  };
}

export interface AgentTasksListResult {
  scope: "own_or_assigned";
  timezone: string;
  today: string;
  total: number;
  count: number;
  truncated: boolean;
  tasks: AgentTaskDto[];
}

export function listAgentTasks(
  userId: string,
  input: TasksListInput,
  defaultTimeZone: string,
  now = new Date()
): AgentTasksListResult {
  const timezone = resolveTimeZone(input.timezone ?? defaultTimeZone);
  const limit = Math.min(50, Math.max(1, input.limit ?? 20));
  const completed = input.completed ?? "open";
  const projectInfo = loadProjectInfo();

  let rows = ownOrAssignedTasks(userId);
  const searchTokens = (input.search ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (searchTokens.length > 0) {
    rows = rows.filter((task) => {
      const haystack = `${task.title}\n${task.description ?? ""}`.toLowerCase();
      return searchTokens.every((token) => haystack.includes(token));
    });
  }

  let items = rows.map((task) => ({
    dto: toTaskDto(task, timezone, projectInfo, getEffectiveDueAt(task, now), now),
  }));

  items = items.filter(({ dto }) => {
    if (completed === "open" && dto.isCompleted) return false;
    if (completed === "completed" && !dto.isCompleted) return false;
    if (input.gtdStatus !== undefined) {
      if (input.gtdStatus === "none") {
        if (dto.status !== null) return false;
      } else if (dto.status !== input.gtdStatus) {
        return false;
      }
    }
    if (input.important === true && !dto.isImportant) return false;
    if (input.overdue === true && !dto.isOverdue) return false;
    if (input.overdue === false && dto.isOverdue) return false;
    if (input.dueFrom && (!dto.dueDate || dto.dueDate < input.dueFrom)) return false;
    if (input.dueTo && (!dto.dueDate || dto.dueDate > input.dueTo)) return false;
    if (input.plannedFrom && (!dto.plannedDate || dto.plannedDate < input.plannedFrom)) return false;
    if (input.plannedTo && (!dto.plannedDate || dto.plannedDate > input.plannedTo)) return false;
    return true;
  });

  const sorted = items
    .map(({ dto }) => dto)
    .sort((a, b) => {
      const dueA = a.effectiveDueAt ?? "9999-12-31T23:59:59.999Z";
      const dueB = b.effectiveDueAt ?? "9999-12-31T23:59:59.999Z";
      if (dueA !== dueB) return dueA < dueB ? -1 : 1;
      const plannedA = a.plannedDate ?? "9999-12-31";
      const plannedB = b.plannedDate ?? "9999-12-31";
      if (plannedA !== plannedB) return plannedA < plannedB ? -1 : 1;
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

  const total = sorted.length;
  const limited = sorted.slice(0, limit);
  return {
    scope: "own_or_assigned",
    timezone,
    today: todayInTimeZone(timezone, now),
    total,
    count: limited.length,
    truncated: total > limited.length,
    tasks: limited,
  };
}

// ---------------------------------------------------------------------------
// calendar_get_slots / workload_summary
// ---------------------------------------------------------------------------

export interface WorkloadEntry {
  taskId: string;
  title: string;
  pomodoros: number;
  type: "planned" | "due";
  occurrenceId?: string;
  occurrenceDate?: string;
}

export interface WorkloadDay {
  date: string;
  weekday: Weekday;
  capacityPomodoros: number;
  usedPomodoros: number;
  freePomodoros: number;
  overloadPomodoros: number;
  overloaded: boolean;
  taskCount: number;
  entries: WorkloadEntry[];
}

export interface WorkloadSummaryTask {
  taskId: string;
  title: string;
  pomodoros: number | null;
  status: string | null;
  dueAt?: string | null;
  effectiveDueAt?: string | null;
  dueDate?: string | null;
}

export interface WorkloadData {
  timezone: string;
  today: string;
  from: string;
  to: string;
  capacityConfigured: boolean;
  days: WorkloadDay[];
  totals: {
    capacityPomodoros: number;
    usedPomodoros: number;
    freePomodoros: number;
    overloadPomodoros: number;
    overloadedDays: number;
    openTasks: number;
    overdueTasks: number;
    unscheduledTasks: number;
  };
  overdue: { count: number; tasks: WorkloadSummaryTask[] };
  unscheduled: { count: number; tasks: WorkloadSummaryTask[] };
  excludedHabits: number;
}

const MAX_RANGE_DAYS = 31;
const LIST_LIMIT = 20;

function loadCapacity(userId: string): Capacity | null {
  const row = getDb().select({ capacity: users.capacity }).from(users).where(eq(users.id, userId)).get();
  return row ? parseCapacity(row.capacity) : null;
}

/**
 * Gemeinsame Lastberechnung für `calendar_get_slots` und `workload_summary`.
 * Grundlage ist die bestehende Planungssemantik (Tageskapazität in Pomodoros,
 * geplante Aufgabe verdrängt Fälligkeit am selben Tag), aber strikt begrenzt
 * auf eigene/zugewiesene Aufgaben. Überfällige und ungeplante Aufgaben werden
 * separat ausgewiesen; Habits zählen nicht als Tageslast (außer explizit
 * geplante Vorkommen).
 */
export function computeAgentWorkload(
  userId: string,
  input: CalendarSlotsInput,
  defaultTimeZone: string,
  now = new Date()
): WorkloadData {
  const timezone = resolveTimeZone(input.timezone ?? defaultTimeZone);
  const today = localDateKey(now, timezone);
  const from = input.from ? parseDateKey(input.from, "from") : today;
  const to = input.to ? parseDateKey(input.to, "to") : addDaysToDateKey(from, 6);
  if (to < from) {
    throw new AgentToolError("INVALID_DATE_RANGE", "`to` darf nicht vor `from` liegen.");
  }
  const range = dateRangeKeys(from, to);
  if (range.length > MAX_RANGE_DAYS) {
    throw new AgentToolError(
      "DATE_RANGE_TOO_LONG",
      `Der Zeitraum ist auf ${MAX_RANGE_DAYS} Tage begrenzt (angefragt: ${range.length}).`
    );
  }

  const capacity = loadCapacity(userId);
  const rows = ownOrAssignedTasks(userId);
  const byId = new Map(rows.map((task) => [task.id, task]));
  const dayMap = new Map<string, WorkloadDay>();
  for (const date of range) {
    const cap = capacity ? capacity[weekdayOfDateKey(date)] ?? 0 : 0;
    dayMap.set(date, {
      date,
      weekday: weekdayOfDateKey(date),
      capacityPomodoros: cap,
      usedPomodoros: 0,
      freePomodoros: 0,
      overloadPomodoros: 0,
      overloaded: false,
      taskCount: 0,
      entries: [],
    });
  }

  const open = rows.filter((task) => !task.isCompleted);
  const openNonHabit = open.filter((task) => !task.isHabit);
  const overdueRows: Array<{ task: TaskRow; due: Date | null }> = [];
  const unscheduledRows: TaskRow[] = [];

  for (const task of openNonHabit) {
    const planned = plannedDateKey(task.plannedDate);
    const due = getEffectiveDueAt(task, now);
    const dueKey = due ? localDateKey(due, timezone) : null;
    if (!planned && !due) {
      unscheduledRows.push(task);
    }
    if (isTaskOverdue(task, now)) overdueRows.push({ task, due });
    const effectiveKey = planned ?? dueKey;
    if (effectiveKey && dayMap.has(effectiveKey)) {
      const day = dayMap.get(effectiveKey)!;
      const sp = task.pomodoros ?? 0;
      day.entries.push({
        taskId: task.id,
        title: task.title,
        pomodoros: sp,
        type: planned ? "planned" : "due",
      });
    }
  }

  // Explizit geplante Vorkommen (Serien) – gleiche Logik wie in der Planung.
  const occurrenceRows = getDb()
    .select()
    .from(taskOccurrences)
    .where(isNotNull(taskOccurrences.plannedDate))
    .all();
  for (const occurrence of occurrenceRows) {
    const task = byId.get(occurrence.taskId);
    if (!task || task.isCompleted || !occurrence.plannedDate) continue;
    const key = plannedDateKey(occurrence.plannedDate);
    if (!key) continue;
    const day = dayMap.get(key);
    if (!day) continue;
    const sp = task.pomodoros ?? 0;
    const occKey = localDateKey(occurrence.occurrenceDate, timezone);
    day.entries.push({
      taskId: task.id,
      title: task.title,
      pomodoros: sp,
      type: "planned",
      occurrenceId: occurrence.id,
      occurrenceDate: occKey,
    });
  }

  let capacityPomodoros = 0;
  let usedPomodoros = 0;
  let freePomodoros = 0;
  let overloadPomodoros = 0;
  let overloadedDays = 0;
  for (const day of range.map((date) => dayMap.get(date)!)) {
    const used = day.entries.reduce((sum, entry) => sum + entry.pomodoros, 0);
    day.usedPomodoros = used;
    day.freePomodoros = Math.max(0, day.capacityPomodoros - used);
    day.overloadPomodoros = Math.max(0, used - day.capacityPomodoros);
    day.overloaded = used > day.capacityPomodoros;
    day.taskCount = day.entries.length;
    capacityPomodoros += day.capacityPomodoros;
    usedPomodoros += day.usedPomodoros;
    freePomodoros += day.freePomodoros;
    overloadPomodoros += day.overloadPomodoros;
    if (day.overloaded) overloadedDays += 1;
  }

  overdueRows.sort((a, b) => {
    const da = a.due?.getTime() ?? Number.MAX_SAFE_INTEGER;
    const db = b.due?.getTime() ?? Number.MAX_SAFE_INTEGER;
    return da - db;
  });
  unscheduledRows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  const overdueTasks: WorkloadSummaryTask[] = overdueRows.slice(0, LIST_LIMIT).map(({ task, due }) => ({
    taskId: task.id,
    title: task.title,
    pomodoros: task.pomodoros,
    status: task.status,
    dueAt: isoOrNull(task.dueAt),
    effectiveDueAt: isoOrNull(due),
    dueDate: due ? localDateKey(due, timezone) : null,
  }));
  const unscheduledTasks: WorkloadSummaryTask[] = unscheduledRows.slice(0, LIST_LIMIT).map((task) => ({
    taskId: task.id,
    title: task.title,
    pomodoros: task.pomodoros,
    status: task.status,
  }));

  return {
    timezone,
    today,
    from,
    to,
    capacityConfigured: capacity !== null,
    days: range.map((date) => dayMap.get(date)!),
    totals: {
      capacityPomodoros,
      usedPomodoros,
      freePomodoros,
      overloadPomodoros,
      overloadedDays,
      openTasks: openNonHabit.length,
      overdueTasks: overdueRows.length,
      unscheduledTasks: unscheduledRows.length,
    },
    overdue: { count: overdueRows.length, tasks: overdueTasks },
    unscheduled: { count: unscheduledRows.length, tasks: unscheduledTasks },
    excludedHabits: open.length - openNonHabit.length,
  };
}

const SLOT_ENTRY_LIMIT = 25;

export function getAgentCalendarSlots(
  userId: string,
  input: CalendarSlotsInput,
  defaultTimeZone: string,
  now = new Date()
) {
  const data = computeAgentWorkload(userId, input, defaultTimeZone, now);
  return {
    scope: "own_or_assigned" as const,
    timezone: data.timezone,
    today: data.today,
    from: data.from,
    to: data.to,
    capacityConfigured: data.capacityConfigured,
    note: data.capacityConfigured
      ? "Kapazität in Pomodoros pro Tag (keine Uhrzeiten). Geplant verdrängt fällig am selben Tag."
      : "Keine Tageskapazität hinterlegt; Kapazität wird als 0 Pomodoros gewertet.",
    days: data.days.map((day) => {
      const entries = day.entries.slice(0, SLOT_ENTRY_LIMIT);
      return {
        ...day,
        entries,
        entriesTruncated: day.entries.length > entries.length,
      };
    }),
    overdue: data.overdue,
    unscheduled: data.unscheduled,
    excludedHabits: data.excludedHabits,
  };
}

export function getAgentWorkloadSummary(
  userId: string,
  input: CalendarSlotsInput,
  defaultTimeZone: string,
  now = new Date()
) {
  const data = computeAgentWorkload(userId, input, defaultTimeZone, now);
  return {
    scope: "own_or_assigned" as const,
    timezone: data.timezone,
    today: data.today,
    from: data.from,
    to: data.to,
    capacityConfigured: data.capacityConfigured,
    note: data.capacityConfigured
      ? "Tageskapazität in Pomodoros; geplante Aufgaben verdrängen fällige am selben Tag. Habits zählen nicht als Tageslast."
      : "Keine Tageskapazität hinterlegt; Kapazität wird als 0 Pomodoros gewertet.",
    totals: data.totals,
    days: data.days.map((day) => ({
      date: day.date,
      weekday: day.weekday,
      capacityPomodoros: day.capacityPomodoros,
      usedPomodoros: day.usedPomodoros,
      freePomodoros: day.freePomodoros,
      overloadPomodoros: day.overloadPomodoros,
      overloaded: day.overloaded,
      taskCount: day.taskCount,
    })),
    overdue: data.overdue,
    unscheduled: data.unscheduled,
    excludedHabits: data.excludedHabits,
  };
}

// ---------------------------------------------------------------------------
// recurrences_inspect
// ---------------------------------------------------------------------------

interface RecurrenceOccurrence {
  date: string;
  isCompleted: boolean;
  isPlanned: boolean;
  plannedDate: string | null;
}

export interface AgentRecurrenceDto {
  id: string;
  title: string;
  recurrenceType: string;
  recurrenceRule: string | null;
  baseDate: string | null;
  dueAt: string | null;
  nextDueAt: string | null;
  lastCompletedAt: string | null;
  isCompleted: boolean;
  recurring: boolean;
  occurrences: RecurrenceOccurrence[];
  hasMore: boolean;
  note?: string;
}

function describeRecurrence(
  task: TaskRow,
  timezone: string,
  fromInstant: Date,
  count: number
): AgentRecurrenceDto {
  const base: AgentRecurrenceDto = {
    id: task.id,
    title: task.title,
    recurrenceType: task.recurrenceType,
    recurrenceRule: task.recurrenceRule,
    baseDate: isoOrNull(task.baseDate),
    dueAt: isoOrNull(task.dueAt),
    nextDueAt: isoOrNull(getEffectiveDueAt(task, fromInstant)),
    lastCompletedAt: isoOrNull(task.lastCompletedAt),
    isCompleted: task.isCompleted,
    recurring: task.recurrenceType !== "none",
    occurrences: [],
    hasMore: false,
  };

  if (task.recurrenceType === "on_completion") {
    return {
      ...base,
      note: "Fälligkeit wird beim Abschluss neu gesetzt (on_completion); keine berechenbare Serie.",
    };
  }
  if (task.recurrenceType !== "rrule") {
    return { ...base, note: "Keine Serie (recurrenceType = none)." };
  }
  if (!task.recurrenceRule || !task.baseDate) {
    return { ...base, note: "Serienregel oder Basisdatum fehlt; keine Vorkommen berechenbar." };
  }

  const toInstant = new Date(fromInstant.getTime());
  toInstant.setUTCFullYear(toInstant.getUTCFullYear() + 2);
  let dates: Date[];
  try {
    dates = getOccurrences(task.recurrenceRule, fromInstant, toInstant, task.baseDate);
  } catch {
    return { ...base, note: "Serienregel konnte nicht ausgewertet werden." };
  }

  const overrideRows = getDb()
    .select()
    .from(taskOccurrences)
    .where(eq(taskOccurrences.taskId, task.id))
    .all();
  const overrides = new Map<string, { isCompleted: boolean; plannedDate: string | null }>();
  for (const row of overrideRows) {
    const keys = new Set<string>([
      localDateKey(row.occurrenceDate, timezone),
      row.occurrenceDate.toISOString().slice(0, 10),
    ]);
    for (const key of keys) {
      const existing = overrides.get(key) ?? { isCompleted: false, plannedDate: null };
      existing.isCompleted = existing.isCompleted || row.isCompleted;
      if (row.plannedDate) existing.plannedDate = plannedDateKey(row.plannedDate);
      overrides.set(key, existing);
    }
  }

  const occurrences: RecurrenceOccurrence[] = dates.slice(0, count).map((date) => {
    const key = localDateKey(date, timezone);
    const override = overrides.get(key);
    return {
      date: key,
      isCompleted: override?.isCompleted ?? false,
      isPlanned: Boolean(override?.plannedDate),
      plannedDate: override?.plannedDate ?? null,
    };
  });

  return {
    ...base,
    occurrences,
    hasMore: dates.length > count,
    ...(dates.length === 0
      ? { note: "Keine Vorkommen im Zeitraum (ab from, maximal zwei Jahre); Regel ggf. prüfen." }
      : {}),
  };
}

export function inspectAgentRecurrences(
  userId: string,
  input: RecurrencesInspectInput,
  defaultTimeZone: string,
  now = new Date()
) {
  const timezone = resolveTimeZone(input.timezone ?? defaultTimeZone);
  const count = input.count ?? 5;
  const limit = input.limit ?? 10;
  const fromKey = input.from ? parseDateKey(input.from, "from") : localDateKey(now, timezone);
  const fromInstant = input.from ? zonedMidnightToUtc(input.from, timezone) : now;

  if (input.taskId) {
    const task = loadWritableTask(userId, input.taskId);
    const description = describeRecurrence(task, timezone, fromInstant, count);
    return {
      scope: "own_or_assigned" as const,
      timezone,
      from: fromKey,
      total: 1,
      count: 1,
      truncated: false,
      tasks: [description],
    };
  }

  const recurring = ownOrAssignedTasks(userId)
    .filter((task) => task.recurrenceType !== "none")
    .sort((a, b) => {
      const titleCompare = a.title.localeCompare(b.title, "de");
      return titleCompare !== 0 ? titleCompare : a.id.localeCompare(b.id);
    });
  const limited = recurring.slice(0, limit);
  return {
    scope: "own_or_assigned" as const,
    timezone,
    from: fromKey,
    total: recurring.length,
    count: limited.length,
    truncated: recurring.length > limited.length,
    tasks: limited.map((task) => describeRecurrence(task, timezone, fromInstant, count)),
  };
}
