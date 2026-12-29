import type { DistilledUnitType, KnowledgeAnchor } from "../../api/knowledgeApi";

/** Deutsche Bezeichnungen der Destillat-Einheitentypen. */
export const UNIT_TYPE_LABELS: Record<DistilledUnitType, string> = {
  fact: "Fakt",
  decision: "Entscheidung",
  open_question: "Offene Frage",
  action_item: "To-do",
};

export const UNIT_TYPE_COLORS: Record<
  DistilledUnitType,
  "default" | "info" | "warning" | "primary"
> = {
  fact: "default",
  decision: "info",
  open_question: "warning",
  action_item: "primary",
};

/** Zeitangabe als mm:ss bzw. h:mm:ss (für Anker aus dem Destillat). */
export function formatClockMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** Zeit-/Sprecher-Anker eines Destillat-Bausteins als lesbare Teile. */
export function formatAnchorParts(anchor: KnowledgeAnchor | null | undefined): string[] {
  if (!anchor) return [];
  const parts: string[] = [];
  if (typeof anchor.startMs === "number" && Number.isFinite(anchor.startMs)) {
    const end =
      typeof anchor.endMs === "number" && Number.isFinite(anchor.endMs)
        ? `–${formatClockMs(anchor.endMs)}`
        : "";
    parts.push(`${formatClockMs(anchor.startMs)}${end}`);
  }
  if (typeof anchor.speaker === "string" && anchor.speaker.trim()) {
    parts.push(`Sprecher: ${anchor.speaker.trim()}`);
  }
  if (Array.isArray(anchor.segmentIdxs) && anchor.segmentIdxs.length > 0) {
    const shown = anchor.segmentIdxs.slice(0, 6).join(", ");
    const suffix = anchor.segmentIdxs.length > 6 ? " …" : "";
    parts.push(`Segmente: ${shown}${suffix}`);
  }
  return parts;
}

export function formatAnchorLabel(anchor: KnowledgeAnchor | null | undefined): string | null {
  const parts = formatAnchorParts(anchor);
  return parts.length > 0 ? parts.join(" · ") : null;
}

const DATE_INPUT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Prüft ein Datum aus einem `<input type="date">` (YYYY-MM-DD, echtes Kalenderdatum). */
export function isValidDateInput(value: string): boolean {
  const match = DATE_INPUT_PATTERN.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(year, month - 1, day);
  return (
    date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
  );
}

/** Wandelt ein gültiges Datumsfeld in einen ISO-Zeitpunkt (lokaler Tagesbeginn) um. */
export function dateInputToIso(value: string): string | undefined {
  if (!isValidDateInput(value)) return undefined;
  const [year, month, day] = value.trim().split("-").map(Number);
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}
