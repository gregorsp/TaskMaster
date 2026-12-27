import type { AiToolDefinition } from "../ai/types.js";
import { AgentToolError } from "./agent.errors.js";
import {
  getAgentCalendarSlots,
  getAgentWorkloadSummary,
  inspectAgentRecurrences,
  listAgentTasks,
  type AgentContext,
} from "./agent.read.js";
import {
  calendarSlotsInputSchema,
  recurrencesInspectInputSchema,
  tasksListInputSchema,
  workloadSummaryInputSchema,
} from "./agent.schema.js";
import { createAgentProposal } from "./agent.proposals.js";

/**
 * Werkzeugdefinitionen für den Task-Agenten (nur diese fünf).
 *
 * `tasks_propose_changes` ist der EINZIGE Schreibweg und legt ausschließlich
 * einen Vorschlag an. Es gibt bewusst kein Bestätigen/Ablehnen-Werkzeug: das
 * bleibt dem authentifizierten Nutzer in der Web-Oberfläche vorbehalten und ist
 * damit auch über keinen späteren MCP-Adapter auslösbar.
 */

export const AGENT_TOOL_NAMES = [
  "tasks_list",
  "calendar_get_slots",
  "workload_summary",
  "recurrences_inspect",
  "tasks_propose_changes",
] as const;

export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];

export interface AgentToolContext extends AgentContext {
  provider?: string | null;
  model?: string | null;
}

export interface AgentToolExecution {
  result: unknown;
  isError: boolean;
  proposalId?: string;
}

const timezoneProperty = {
  type: "string",
  description: "IANA-Zeitzone der Anfrage, Standard Europe/Berlin (z. B. Europe/Berlin).",
};

const AGENT_TOOLS: AiToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "tasks_list",
      description:
        "Listet Aufgaben, die der Nutzer erstellt hat oder denen er zugewiesen ist (max. 50, Standard 20), sortiert nach Fälligkeit. Liefert u. a. id, title, description, status (next/waiting/someday), isCompleted, isImportant, dueAt, effectiveDueAt, dueDate (lokal in Zeitzone), plannedDate (YYYY-MM-DD), pomodoros, pomodoroMinutes, recurrenceType, recurrenceRule, parentId, isProject, openSubtasks, isOverdue, isUrgent. Standardmäßig nur offene Aufgaben. Keine fremden öffentlichen Aufgaben, keine Vault-/Notizdaten.",
      parameters: {
        type: "object",
        properties: {
          search: { type: "string", description: "Suchbegriff(e) in Titel/Beschreibung, UND-verknüpft." },
          completed: {
            type: "string",
            enum: ["open", "completed", "all"],
            description: "Standard: open.",
          },
          gtdStatus: {
            type: "string",
            enum: ["next", "waiting", "someday", "none"],
            description: "GTD-Status; none = Aufgabe ohne Status.",
          },
          important: { type: "boolean", description: "true = nur wichtige Aufgaben." },
          overdue: { type: "boolean", description: "true = nur überfällige, false = nur nicht überfällige." },
          dueFrom: { type: "string", description: "YYYY-MM-DD; lokale Fälligkeit ab diesem Tag (inklusive)." },
          dueTo: { type: "string", description: "YYYY-MM-DD; lokale Fälligkeit bis zu diesem Tag (inklusive)." },
          plannedFrom: { type: "string", description: "YYYY-MM-DD; plannedDate ab diesem Tag (inklusive)." },
          plannedTo: { type: "string", description: "YYYY-MM-DD; plannedDate bis zu diesem Tag (inklusive)." },
          limit: { type: "integer", description: "1–50, Standard 20." },
          timezone: timezoneProperty,
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "calendar_get_slots",
      description:
        "Zeigt die Tageskapazität in Pomodoros (keine Uhrzeiten) für einen Zeitraum (max. 31 Tage, Standard heute + 6 Tage). Pro Tag: capacityPomodoros, usedPomodoros, freePomodoros, overloaded und Einträge (geplant/fällig, je Aufgabe oder geplantem Serienvorkommen). Zusätzlich überfällige und ungeplante eigene/zugewiesene Aufgaben. Geplante Aufgaben verdrängen fällige am selben Tag; Habits zählen nicht als Tageslast. Nur eigene/zugewiesene Aufgaben.",
      parameters: {
        type: "object",
        properties: {
          from: { type: "string", description: "YYYY-MM-DD, Standard heute in der Zeitzone." },
          to: { type: "string", description: "YYYY-MM-DD, Standard from + 6 Tage; Abstand maximal 31 Tage." },
          timezone: timezoneProperty,
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "workload_summary",
      description:
        "Zusammenfassung der Arbeitslast in Pomodoros für einen Zeitraum (max. 31 Tage, Standard heute + 6 Tage): Summen (Kapazität, belegt, frei, Überlast, überlastete Tage), Tageswerte, überfällige und ungeplante eigene/zugewiesene Aufgaben. Nur eigene/zugewiesene Aufgaben; Habits zählen nicht als Tageslast. Für Details/Titel pro Tag calendar_get_slots nutzen.",
      parameters: {
        type: "object",
        properties: {
          from: { type: "string", description: "YYYY-MM-DD, Standard heute in der Zeitzone." },
          to: { type: "string", description: "YYYY-MM-DD, Standard from + 6 Tage; Abstand maximal 31 Tage." },
          timezone: timezoneProperty,
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "recurrences_inspect",
      description:
        "Zeigt Serien (recurrenceType rrule/on_completion) eigener/zugewiesener Aufgaben und berechnet die nächsten Vorkommen (Standard 5, ab heute bzw. from, max. zwei Jahre) inklusive bereits erledigter/geplanter Vorkommen. Ohne taskId werden die Serien des Nutzers aufgelistet; mit taskId wird eine einzelne Aufgabe geprüft (auch wenn sie keine Serie hat). on_completion hat keine berechenbare Serie; die Fälligkeit wird beim Abschluss gesetzt.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "Optional: ID einer eigenen/zugewiesenen Aufgabe." },
          count: { type: "integer", description: "Vorkommen pro Aufgabe, 1–20, Standard 5." },
          limit: { type: "integer", description: "Maximale Anzahl Aufgaben in der Liste, 1–20, Standard 10." },
          from: { type: "string", description: "YYYY-MM-DD, Start der Vorkommen (Standard heute)." },
          timezone: timezoneProperty,
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "tasks_propose_changes",
      description:
        "Erzeugt einen persistenten Änderungsvorschlag und ändert selbst NICHTS – der Nutzer muss ihn in der Oberfläche bestätigen. Nur eigene/zugewiesene, nicht-Habit-Aufgaben. Erlaubte Aktionen: create_task (title; optional description, dueAt, plannedDate, isImportant, pomodoros, pomodoroMinutes, status), update_task (taskId; mindestens eines von title, description, dueAt, isImportant, pomodoros, pomodoroMinutes, status), schedule_task (taskId, plannedDate), complete_task (taskId; optional comment, nextDueAt nur bei on_completion). dueAt/nextDueAt = ISO 8601 mit Zeitzonenversatz, z. B. 2026-12-28T09:00:00+01:00; plannedDate = YYYY-MM-DD oder null. Je Aufgabe höchstens eine Aktion, maximal 20 Aktionen. Kein Löschen, keine Privacy-/Assignee-/Eltern-/Serien-/Habit-Änderungen, kein force/cascade. Für eine Aufgabe mit offenen Unteraufgaben ist complete_task nicht erlaubt. Beschreibe dem Nutzer den Vorschlag und bitte um Bestätigung; du kannst ihn nicht selbst bestätigen.",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string", description: "Kurzer deutscher Titel/Zweck des Vorschlags (max. 200 Zeichen)." },
          actions: {
            type: "array",
            description: "1–20 Aktionen; je Zielaufgabe nur eine. Reihenfolge = Anzeige-/Anwendungsreihenfolge.",
            items: {
              type: "object",
              properties: {
                type: {
                  type: "string",
                  enum: ["create_task", "update_task", "schedule_task", "complete_task"],
                },
                taskId: { type: "string", description: "ID der bestehenden Aufgabe (update_task, schedule_task, complete_task)." },
                title: { type: "string", description: "Titel (create_task; bei update_task neu setzen)." },
                description: { type: "string", description: "Beschreibung (create_task/update_task); null leert sie." },
                dueAt: { type: "string", description: "Fälligkeit als ISO 8601 mit Versatz; null entfernt sie (create_task/update_task)." },
                plannedDate: {
                  type: "string",
                  description: "Planungstag YYYY-MM-DD; null = nicht geplant (create_task/schedule_task).",
                },
                isImportant: { type: "boolean", description: "Wichtig-Flag (create_task/update_task)." },
                pomodoros: { type: "integer", description: "Geschätzte Pomodoros (create_task/update_task); null leert den Wert." },
                pomodoroMinutes: { type: "integer", description: "Fokuslänge pro Pomodoro in Minuten (create_task/update_task); null = persönlicher Standard." },
                status: {
                  type: "string",
                  enum: ["next", "waiting", "someday"],
                  description: "GTD-Status (create_task/update_task); null = kein Status.",
                },
                comment: { type: "string", description: "Optionaler Kommentar zum Abschluss (complete_task)." },
                nextDueAt: {
                  type: "string",
                  description: "Nur complete_task bei on_completion: neue Fälligkeit als ISO 8601 mit Versatz.",
                },
              },
              required: ["type"],
            },
          },
        },
        required: ["actions"],
      },
    },
  },
];

export const AGENT_TOOL_DEFINITIONS: AiToolDefinition[] = AGENT_TOOLS;

export function getAgentToolDefinitions(): AiToolDefinition[] {
  // Kopie, damit Aufrufer die Definitionen nicht versehentlich mutieren.
  return AGENT_TOOLS.map((tool) => ({
    type: tool.type,
    function: { ...tool.function },
  }));
}

function formatZodIssues(issues: Array<{ path: (string | number)[]; message: string }>): string {
  return issues
    .slice(0, 4)
    .map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
    .join("; ");
}

function parseArguments<T>(
  schema: {
    safeParse: (input: unknown) =>
      | { success: true; data: T }
      | { success: false; error: { issues: Array<{ path: (string | number)[]; message: string }> } };
  },
  args: unknown,
  toolName: string
): T {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    throw new AgentToolError(
      "INVALID_ARGUMENTS",
      `Ungültige Argumente für ${toolName}: ${formatZodIssues(parsed.error.issues)}`
    );
  }
  return parsed.data;
}

/**
 * Führt ein Werkzeug synchron aus. Fehler werden als strukturiertes Ergebnis
 * zurückgegeben (für das Modell), nicht geworfen.
 */
export function executeAgentTool(
  name: string,
  rawArguments: string,
  context: AgentToolContext
): AgentToolExecution {
  let args: unknown;
  if (!rawArguments || rawArguments.trim() === "") {
    args = {};
  } else {
    try {
      args = JSON.parse(rawArguments);
    } catch {
      return {
        isError: true,
        result: { error: { code: "INVALID_JSON", message: "Die Werkzeugargumente sind kein gültiges JSON." } },
      };
    }
  }
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return {
      isError: true,
      result: { error: { code: "INVALID_ARGUMENTS", message: "Die Werkzeugargumente müssen ein JSON-Objekt sein." } },
    };
  }

  try {
    switch (name) {
      case "tasks_list": {
        const input = parseArguments(tasksListInputSchema, args, name);
        return { isError: false, result: listAgentTasks(context.userId, input, context.timezone, context.now) };
      }
      case "calendar_get_slots": {
        const input = parseArguments(calendarSlotsInputSchema, args, name);
        return { isError: false, result: getAgentCalendarSlots(context.userId, input, context.timezone, context.now) };
      }
      case "workload_summary": {
        const input = parseArguments(workloadSummaryInputSchema, args, name);
        return { isError: false, result: getAgentWorkloadSummary(context.userId, input, context.timezone, context.now) };
      }
      case "recurrences_inspect": {
        const input = parseArguments(recurrencesInspectInputSchema, args, name);
        return { isError: false, result: inspectAgentRecurrences(context.userId, input, context.timezone, context.now) };
      }
      case "tasks_propose_changes": {
        const proposal = createAgentProposal(context.userId, args, {
          provider: context.provider ?? null,
          model: context.model ?? null,
          timezone: context.timezone,
          now: context.now,
        });
        return {
          isError: false,
          proposalId: proposal.id,
          result: {
            proposalId: proposal.id,
            status: proposal.status,
            title: proposal.title,
            actionCount: proposal.actionCount,
            expiresAt: proposal.expiresAt,
            actions: proposal.actions.map((action) => ({
              index: action.index,
              summary: action.summary,
              effects: action.effects,
            })),
            note: "Vorschlag gespeichert. Er wurde NICHT angewendet; der Nutzer muss ihn in der Oberfläche bestätigen oder ablehnen. Du kannst ihn nicht selbst bestätigen.",
          },
        };
      }
      default:
        return {
          isError: true,
          result: { error: { code: "UNKNOWN_TOOL", message: `Unbekanntes Werkzeug: ${name}` } },
        };
    }
  } catch (error) {
    if (error instanceof AgentToolError) {
      return {
        isError: true,
        result: { error: { code: error.code, message: error.message, ...(error.details ?? {}) } },
      };
    }
    return {
      isError: true,
      result: { error: { code: "TOOL_FAILED", message: "Das Werkzeug ist fehlgeschlagen. Bitte erneut versuchen." } },
    };
  }
}
