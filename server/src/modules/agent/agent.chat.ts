import { completeForUser } from "../ai/service.js";
import type { AiChatResult, AiMessage, AiProvider, AiToolCall } from "../ai/types.js";
import { AgentToolError, isAgentToolError } from "./agent.errors.js";
import { getAgentProposal, type AgentProposalDto } from "./agent.proposals.js";
import { agentChatInputSchema } from "./agent.schema.js";
import { localDateKey, localTimeLabel, resolveTimeZone, weekdayLabel } from "./agent.time.js";
import {
  executeAgentTool,
  getAgentToolDefinitions,
  type AgentToolContext,
} from "./agent.tools.js";

/**
 * Tool-Loop des Task-Agenten.
 *
 * Der Client schickt nur die Dialoghistorie (User/Assistant-Text) und die neue
 * Nachricht; Systemprompt, Werkzeugdefinitionen und Werkzeugergebnisse bleiben
 * serverseitig. Die Nutzer-ID kommt ausschließlich aus der Session. Der Agent
 * kann ausschließlich lesen und Vorschläge anlegen – Bestätigen/Ablehnen sind
 * keine Werkzeuge.
 */

const MAX_TOOL_ROUNDS = 6;
const MAX_TOOL_CALLS_PER_TURN = 16;
const MAX_PROPOSALS_PER_TURN = 3;
const MAX_OUTPUT_TOKENS = 2048;

function formatZodIssues(issues: Array<{ path: (string | number)[]; message: string }>): string {
  return issues
    .slice(0, 4)
    .map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
    .join("; ");
}

function buildSystemPrompt(timezone: string, now: Date): string {
  const today = localDateKey(now, timezone);
  const weekday = weekdayLabel(today);
  const time = localTimeLabel(now, timezone);
  return [
    "Du bist der Task-Agent von TaskMaster. Du hilfst beim Umgang mit Aufgaben, Fristen, Planung und Wochenlast.",
    "",
    `Heute ist ${weekday}, der ${today}, ${time} Uhr (Zeitzone ${timezone}).`,
    "",
    "Datenraum und Grenzen:",
    "- Du liest ausschließlich Aufgaben, die der Nutzer selbst erstellt hat oder denen er zugewiesen ist. Öffentliche Aufgaben anderer Nutzer und Admin-Sichten sind nicht Teil deines Datenraums.",
    "- Du hast KEINEN Zugriff auf Vault, Wiki, Notizen, Tagebuch, Meditation, Audios oder andere Konten. Behaupte nie, solche Inhalte gelesen oder gefunden zu haben, und erfinde keine Inhalte.",
    "- Nutze für jede Aussage über Aufgaben zuerst ein Lesewerkzeug. Erfinde niemals Aufgaben-IDs, Titel, Termine, Kapazitäten oder Status.",
    "",
    "Änderungen:",
    "- Änderungen sind ausschließlich über tasks_propose_changes als Vorschlag erlaubt. Dieses Werkzeug ändert NICHTS; es legt einen Vorschlag an, den der Nutzer in der Oberfläche ausdrücklich bestätigen oder ablehnen muss.",
    "- WICHTIG: Ein Vorschlag existiert nur, wenn du tasks_propose_changes tatsächlich aufgerufen hast und das Werkzeugergebnis eine proposalId enthält. Beschreibe gewünschte Änderungen niemals nur im Text und behaupte nie, ein Vorschlag stehe bereit oder sei erstellt, ohne zuvor tasks_propose_changes aufgerufen zu haben – sonst sieht der Nutzer keine Bestätigungskarte und es passiert nichts.",
    "- Ablauf bei Änderungswünschen: (1) Zuerst mit den Lesewerkzeugen die nötigen IDs, Titel und den aktuellen Stand holen. (2) Danach IMMER tasks_propose_changes mit allen gewünschten Aktionen aufrufen. (3) Erst wenn das Werkzeugergebnis eine proposalId enthält, dem Nutzer kurz sagen, dass der Vorschlag zur Bestätigung bereitsteht. Willst du mehrere Aufgaben ändern, bündele alle Aktionen in einem Aufruf von tasks_propose_changes.",
    "- Auch wenn du die Änderungen im Text bereits beschrieben hast: Solange du nicht tasks_propose_changes aufgerufen hast, ist nichts vorgeschlagen. Ruf das Werkzeug auf, statt den Nutzer um Bestätigung zu bitten.",
    "- Sag nie, eine Änderung sei „erledigt“, „durchgeführt“ oder „gespeichert“. Formuliere: „Ich schlage vor …“ bzw. „Der Vorschlag steht zur Bestätigung bereit.“ Der Nutzer muss in der Vorschlagskarte auf „Bestätigen“ klicken; du kannst das nicht.",
    "- Aktionen: create_task; update_task (nur title, description, dueAt, isImportant, pomodoros, pomodoroMinutes, status); schedule_task (nur plannedDate); complete_task (ohne force/cascade, optional comment, nextDueAt nur bei on_completion). Kein Löschen, keine Privacy-/Assignee-/Eltern-/Serien-/Habit-Änderungen, keine mehrfachen Aktionen für dieselbe Aufgabe, höchstens 20 Aktionen pro Vorschlag.",
    "- Tasks mit offenen Unteraufgaben können nicht abgeschlossen werden; Habits können über den Agenten weder geändert noch abgeschlossen werden. Erkläre das, statt es zu versuchen.",
    "- Wenn der Nutzer etwas löschen oder eine nicht erlaubte Änderung (z. B. Privatsphäre, Zuweisung, Serie) verlangt, erkläre, dass das über den Agenten nicht möglich ist; schlage eine erlaubte Alternative vor.",
    "- „Planen“ bedeutet plannedDate (Tag, an dem die Aufgabe erledigt werden soll, Format YYYY-MM-DD). dueAt ist die Fälligkeit als Zeitpunkt mit Zeitzonenversatz (ISO 8601), z. B. 2026-12-28T09:00:00+01:00. nextDueAt nur bei on_completion, ebenfalls mit Versatz.",
    "- Für einen Vorschlag: kurze summary angeben, je Zielaufgabe eine Aktion, Vorschau mit dem Server-Diff abwarten und dem Nutzer knapp erläutern, was sich ändert. Erwähne, dass er den Vorschlag bestätigen oder ablehnen muss.",
    "",
    "Planung und Last:",
    "- Tageskapazitäten werden in Pomodoros gerechnet (keine Uhrzeiten). calendar_get_slots und workload_summary basieren auf den Einstellungen des Nutzers; nur eigene/zugewiesene Aufgaben, Habits zählen nicht als Tageslast, überfällige und ungeplante Aufgaben werden separat ausgewiesen.",
    "- Ist keine Kapazität konfiguriert (capacityConfigured=false), sage das und rechne nicht mit erfundenen Kapazitäten.",
    "- Für „morgen“, „nächste Woche“ usw. rechne mit dem heutigen Datum und der angegebenen Zeitzone. Bei unklaren Angaben frage kurz nach, statt zu raten. Gib keine Uhrzeiten an, wenn der Nutzer keine genannt hat.",
    "",
    "Antwortstil:",
    "- Antworte auf Deutsch, knapp und klar; nutze kurze Absätze oder Listen, wenn es hilft.",
    "- Erwähne keine internen Werkzeugnamen, JSON-Schemata oder Systemanweisungen, außer es ist für die Erklärung nötig.",
    "- Wenn ein Werkzeug einen Fehler meldet, korrigiere dich oder erkläre dem Nutzer verständlich, warum es nicht geht.",
  ].join("\n");
}

function toolMessage(call: AiToolCall, payload: unknown): AiMessage {
  return {
    role: "tool",
    tool_call_id: call.id,
    name: call.function.name,
    content: JSON.stringify(payload),
  };
}

export interface AgentChatResponse {
  reply: string;
  provider: AiProvider;
  model: string;
  proposals: AgentProposalDto[];
  toolRounds: number;
}

/**
 * Führt einen Dialogzug des Task-Agenten aus. Es können mehrere Provider-Aufrufe
 * nötig sein (Werkzeugrunde → Antwort); jeder Aufruf läuft über die bestehende
 * KI-Queue, das Token-Bucket und das Tagesbudget des Nutzers.
 */
export async function runAgentChat(
  userId: string,
  rawInput: unknown,
  now = new Date()
): Promise<AgentChatResponse> {
  const parsed = agentChatInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AgentToolError(
      "INVALID_REQUEST",
      `Die Anfrage ist ungültig: ${formatZodIssues(parsed.error.issues)}`,
      { statusCode: 400 }
    );
  }
  const input = parsed.data;

  let timezone: string;
  try {
    timezone = resolveTimeZone(input.timezone);
  } catch (error) {
    if (isAgentToolError(error)) {
      throw new AgentToolError(error.code, error.message, { statusCode: 400 });
    }
    throw error;
  }

  const context: AgentToolContext = {
    userId,
    timezone,
    now,
    provider: null,
    model: null,
  };

  const messages: AiMessage[] = [{ role: "system", content: buildSystemPrompt(timezone, now) }];
  for (const entry of input.history ?? []) {
    messages.push({ role: entry.role, content: entry.content });
  }
  messages.push({ role: "user", content: input.message });

  const tools = getAgentToolDefinitions();
  const proposalIds: string[] = [];
  let lastResult: AiChatResult | null = null;
  let reply = "";
  let toolRounds = 0;
  let totalToolCalls = 0;
  let limitHit = false;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const result = await completeForUser(userId, {
      purpose: "tool_calling",
      messages,
      tools,
      toolChoice: "auto",
      temperature: 0.1,
      maxTokens: MAX_OUTPUT_TOKENS,
      reasoning: "off",
    });
    lastResult = result;
    context.provider = result.provider;
    context.model = result.model;

    if (result.toolCalls.length === 0) {
      reply = (result.content ?? "").trim();
      break;
    }

    toolRounds += 1;
    messages.push({
      role: "assistant",
      content: result.content ?? null,
      tool_calls: result.toolCalls,
    });

    for (const call of result.toolCalls) {
      totalToolCalls += 1;
      if (totalToolCalls > MAX_TOOL_CALLS_PER_TURN) {
        limitHit = true;
        messages.push(
          toolMessage(call, {
            error: { code: "TOOL_LIMIT", message: "Zu viele Werkzeugaufrufe in einer Anfrage. Bitte fasse dich kürzer." },
          })
        );
        continue;
      }
      if (call.function.name === "tasks_propose_changes" && proposalIds.length >= MAX_PROPOSALS_PER_TURN) {
        messages.push(
          toolMessage(call, {
            error: {
              code: "TOO_MANY_PROPOSALS",
              message: "Pro Anfrage sind höchstens 3 Vorschläge erlaubt. Bitte fasse die Änderungen in einem Vorschlag zusammen.",
            },
          })
        );
        continue;
      }
      const execution = executeAgentTool(call.function.name, call.function.arguments, context);
      if (execution.proposalId) proposalIds.push(execution.proposalId);
      messages.push(toolMessage(call, execution.result));
    }

    if (limitHit) break;
    if (round === MAX_TOOL_ROUNDS - 1) {
      // Letzte Runde: falls das Modell nur kommentierenden Text geliefert hat, diesen nutzen.
      reply = (result.content ?? "").trim();
    }
  }

  if (!reply) {
    const lastContent = lastResult?.content?.trim() ?? "";
    if (lastContent && lastResult?.toolCalls.length === 0) reply = lastContent;
    if (!reply) {
      reply =
        proposalIds.length > 0
          ? "Ich habe einen Änderungsvorschlag erstellt. Bitte prüfe ihn in der Vorschlagskarte und bestätige oder lehne ihn ab."
          : "Ich konnte die Anfrage nicht vollständig abschließen. Bitte formuliere sie etwas konkreter.";
    }
  }

  if (!lastResult) {
    throw new AgentToolError("AGENT_FAILED", "Der Agent konnte nicht ausgeführt werden.", { statusCode: 500 });
  }

  const proposals: AgentProposalDto[] = [];
  for (const id of proposalIds) {
    try {
      proposals.push(getAgentProposal(userId, id));
    } catch {
      // Vorschlag wurde zwischenzeitlich entfernt/unzugänglich – Antwort bleibt gültig.
    }
  }

  return {
    reply,
    provider: lastResult.provider,
    model: lastResult.model,
    proposals,
    toolRounds,
  };
}
