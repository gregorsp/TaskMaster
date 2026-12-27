import { z } from "zod";
import { TASK_STATUSES } from "../tasks/tasks.schema.js";
import { isValidDateKey, parseIsoWithOffset } from "./agent.time.js";

/**
 * Eingabe- und Aktionsschema des Task-Agenten.
 *
 * Schreibaktionen sind bewusst eng gefasst (Q4): nur Anlegen, sichere Felder
 * ändern, planen und abschließen – keine Löschung, keine Privacy-/Assignee-/
 * Eltern-/Serien-/Habit-Änderungen, kein `force`/`cascade`. Unbekannte Felder
 * werden über `.strict()` abgelehnt, damit z. B. ein vom Modell erfundenes
 * `isPrivate` oder `force` niemals stillschweigend durchrutscht.
 */

const dateKeySchema = z
  .string()
  .refine((value) => isValidDateKey(value), "Datum muss ein gültiger Kalendertag im Format YYYY-MM-DD sein.");

const isoDateTimeSchema = z.string().refine(
  (value) => {
    try {
      parseIsoWithOffset(value, "Zeitpunkt");
      return true;
    } catch {
      return false;
    }
  },
  "Zeitpunkt muss ISO 8601 mit Zeitzonenversatz sein, z. B. 2026-12-28T09:00:00+01:00."
);

const taskIdSchema = z.string().trim().min(1).max(64);

const createTaskActionSchema = z
  .object({
    type: z.literal("create_task"),
    title: z.string().trim().min(1).max(500),
    description: z.string().max(5000).nullable().optional(),
    dueAt: isoDateTimeSchema.nullable().optional(),
    plannedDate: dateKeySchema.nullable().optional(),
    isImportant: z.boolean().optional(),
    pomodoros: z.number().int().min(1).max(999).nullable().optional(),
    pomodoroMinutes: z.number().int().min(1).max(180).nullable().optional(),
    status: z.enum(TASK_STATUSES).nullable().optional(),
  })
  .strict();

const updateTaskActionSchema = z
  .object({
    type: z.literal("update_task"),
    taskId: taskIdSchema,
    title: z.string().trim().min(1).max(500).optional(),
    description: z.string().max(5000).nullable().optional(),
    dueAt: isoDateTimeSchema.nullable().optional(),
    isImportant: z.boolean().optional(),
    pomodoros: z.number().int().min(1).max(999).nullable().optional(),
    pomodoroMinutes: z.number().int().min(1).max(180).nullable().optional(),
    status: z.enum(TASK_STATUSES).nullable().optional(),
  })
  .strict();

const scheduleTaskActionSchema = z
  .object({
    type: z.literal("schedule_task"),
    taskId: taskIdSchema,
    plannedDate: dateKeySchema.nullable(),
  })
  .strict();

const completeTaskActionSchema = z
  .object({
    type: z.literal("complete_task"),
    taskId: taskIdSchema,
    /** Nur für `on_completion`-Aufgaben: neue Fälligkeit nach dem Abschluss. */
    nextDueAt: isoDateTimeSchema.nullable().optional(),
    comment: z.string().max(2000).nullable().optional(),
  })
  .strict();

export const agentActionSchema = z.discriminatedUnion("type", [
  createTaskActionSchema,
  updateTaskActionSchema,
  scheduleTaskActionSchema,
  completeTaskActionSchema,
]);

export const proposeChangesInputSchema = z
  .object({
    summary: z.string().trim().max(200).nullable().optional(),
    actions: z.array(agentActionSchema).min(1).max(20),
  })
  .strict();

export type AgentActionInput = z.infer<typeof agentActionSchema>;
export type CreateTaskAction = z.infer<typeof createTaskActionSchema>;
export type UpdateTaskAction = z.infer<typeof updateTaskActionSchema>;
export type ScheduleTaskAction = z.infer<typeof scheduleTaskActionSchema>;
export type CompleteTaskAction = z.infer<typeof completeTaskActionSchema>;
export type ProposeChangesInput = z.infer<typeof proposeChangesInputSchema>;

const timezoneSchema = z.string().trim().min(1).max(80).optional();

export const tasksListInputSchema = z.object({
  search: z.string().trim().max(200).optional(),
  completed: z.enum(["open", "completed", "all"]).optional(),
  gtdStatus: z.enum(["next", "waiting", "someday", "none"]).optional(),
  important: z.boolean().optional(),
  overdue: z.boolean().optional(),
  dueFrom: dateKeySchema.optional(),
  dueTo: dateKeySchema.optional(),
  plannedFrom: dateKeySchema.optional(),
  plannedTo: dateKeySchema.optional(),
  limit: z.number().int().min(1).max(50).optional(),
  timezone: timezoneSchema,
});

export const calendarSlotsInputSchema = z.object({
  from: dateKeySchema.optional(),
  to: dateKeySchema.optional(),
  timezone: timezoneSchema,
});

export const workloadSummaryInputSchema = calendarSlotsInputSchema;

export const recurrencesInspectInputSchema = z.object({
  taskId: taskIdSchema.optional(),
  count: z.number().int().min(1).max(20).optional(),
  limit: z.number().int().min(1).max(20).optional(),
  from: dateKeySchema.optional(),
  timezone: timezoneSchema,
});

export type TasksListInput = z.infer<typeof tasksListInputSchema>;
export type CalendarSlotsInput = z.infer<typeof calendarSlotsInputSchema>;
export type RecurrencesInspectInput = z.infer<typeof recurrencesInspectInputSchema>;

export const agentChatInputSchema = z
  .object({
    message: z.string().trim().min(1).max(4000),
    history: z
      .array(
        z
          .object({
            role: z.enum(["user", "assistant"]),
            content: z.string().min(1).max(8000),
          })
          .strict()
      )
      .max(20)
      .optional(),
    timezone: timezoneSchema,
  })
  .strict();

export const confirmProposalInputSchema = z
  .object({
    digest: z.string().min(16).max(200),
    actionIndexes: z.array(z.number().int().min(0).max(99)).max(20).optional(),
    idempotencyKey: z
      .string()
      .min(8)
      .max(120)
      .regex(/^[A-Za-z0-9_.:-]+$/, "idempotencyKey enthält unzulässige Zeichen.")
      .optional(),
  })
  .strict();

export const rejectProposalInputSchema = z.object({}).strict();

export type AgentChatInput = z.infer<typeof agentChatInputSchema>;
export type ConfirmProposalInput = z.infer<typeof confirmProposalInputSchema>;
