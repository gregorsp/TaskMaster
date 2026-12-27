import { DEFAULT_CONTEXTS } from "../contexts/contexts.service.js";
import { completeForUser } from "../ai/service.js";
import { AiFailure } from "../ai/types.js";
import {
  TASK_DURATIONS, TASK_ENERGIES, TASK_STATUSES,
  type TaskDuration, type TaskEnergy, type TaskStatus,
} from "./tasks.schema.js";

/**
 * KI-Helfer für Aufgaben. Der Aufruf läuft über die Provider-Abstraktion
 * (`modules/ai`) und nutzt den vom Nutzer gewählten Anbieter samt eigenem,
 * serverseitig verschlüsseltem Schlüssel.
 */

export interface AiTaskSuggestion {
  description: string;
  context: string | null;
  duration: TaskDuration | null;
  energy: TaskEnergy | null;
  status: TaskStatus | null;
}

const CONTEXT_NAMES = DEFAULT_CONTEXTS.map((c) => c.name);
const quoted = (values: readonly string[]) => values.map((v) => `"${v}"`).join(", ");

function pick<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

function extractJson(text: string): unknown {
  const cleaned = text.replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw new AiFailure({
      code: "AI_RESPONSE_INVALID",
      httpStatus: 502,
      retryable: true,
      message: "Die KI-Antwort enthielt kein gültiges JSON.",
    });
  }
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    throw new AiFailure({
      code: "AI_RESPONSE_INVALID",
      httpStatus: 502,
      retryable: true,
      message: "Die KI-Antwort enthielt kein gültiges JSON.",
    });
  }
}

async function completeText(userId: string, prompt: string, temperature: number, maxTokens: number): Promise<string> {
  const result = await completeForUser(userId, {
    purpose: "task_ai",
    messages: [{ role: "user", content: prompt }],
    temperature,
    maxTokens,
    reasoning: "off",
  });
  const text = result.content?.trim();
  if (!text) {
    throw new AiFailure({
      code: "AI_RESPONSE_EMPTY",
      httpStatus: 502,
      retryable: true,
      message: "Die KI hat keine Antwort geliefert.",
    });
  }
  return text;
}

export async function generateGtdDescription(
  userId: string,
  title: string,
  currentDescription?: string
): Promise<AiTaskSuggestion> {
  const prompt = [
    "Du bist ein GTD-Experte nach David Allen.",
    `Aufgabentitel: "${title}"`,
    currentDescription ? `Bisherige Notizen: "${currentDescription}"` : "",
    "",
    "Ordne die Aufgabe ein und schreibe eine kurze, strukturierte Beschreibung auf Deutsch.",
    "Antworte AUSSCHLIESSLICH mit einem JSON-Objekt in genau dieser Form:",
    '{"description": "...", "context": "Telefon", "duration": "under_2_min", "energy": "low", "status": "next"}',
    "Erlaubte Werte:",
    `- context: ${quoted(CONTEXT_NAMES)} oder null`,
    `- duration: ${quoted(TASK_DURATIONS)} oder null`,
    `- energy: ${quoted(TASK_ENERGIES)} oder null`,
    '- status: "next" (konkreter nächster Schritt), "waiting" (jemand anderes muss liefern), "someday" (vage Idee) oder null',
    "",
    "Regeln:",
    '- "description": Zielbild, nächster physischer Schritt und 2-4 Checklisten-Stichpunkte als kurzer Text, ohne Einleitung.',
    '- "duration": geschätzte Dauer, nur setzen, wenn sie sich halbwegs sicher abschätzen lässt.',
    '- "energy": nur setzen, wenn der Energiebedarf eindeutig ist.',
    '- "status": nur setzen, wenn einer der Fälle klar zutrifft.',
    "Keine Erklärungen außerhalb des JSON.",
  ].filter(Boolean).join("\n");

  const text = await completeText(userId, prompt, 0.3, 700);
  const parsed = extractJson(text) as Record<string, unknown>;
  const description = typeof parsed.description === "string" ? parsed.description.trim() : "";
  if (!description) {
    throw new AiFailure({
      code: "AI_RESPONSE_INVALID",
      httpStatus: 502,
      retryable: true,
      message: "Die KI-Antwort enthielt keine Beschreibung.",
    });
  }

  const context = typeof parsed.context === "string"
    ? (CONTEXT_NAMES.find((name) => name.toLowerCase() === String(parsed.context).trim().toLowerCase()) ?? null)
    : null;

  return {
    description,
    context,
    duration: pick(parsed.duration, TASK_DURATIONS),
    energy: pick(parsed.energy, TASK_ENERGIES),
    status: pick(parsed.status, TASK_STATUSES),
  };
}

export async function generateMindmapIdeas(userId: string, topic: string): Promise<string[]> {
  const prompt = [
    "Du bist ein GTD-Produktivitätsexperte nach David Allen.",
    `Projektthema: "${topic}"`,
    "",
    "Nenne genau 5 konkrete, kurze nächste physische Schritte (jeweils maximal 5 Wörter, ohne Nummerierung, ohne Aufzählungszeichen), um dieses Projekt umzusetzen.",
    "Antworte nur mit den 5 Zeilen, eine Aufgabe pro Zeile.",
  ].join("\n");

  const text = await completeText(userId, prompt, 0.4, 300);
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\d.\-*•\s]+/, "").trim())
    .filter((line) => line.length > 1)
    .slice(0, 5);
}
