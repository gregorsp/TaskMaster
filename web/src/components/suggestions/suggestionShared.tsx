import { Box, Paper, Typography } from "@mui/material";
import type { TaskSuggestion, TaskSuggestionAction } from "../../api/knowledgeApi";

/** Deutsche Bezeichnungen der Quellentypen eines Aufgaben-Vorschlags. */
export const SOURCE_TYPE_LABELS: Record<TaskSuggestion["sourceType"], string> = {
  note: "Notiz",
  meditation: "Meditation",
  journal_entry: "Tagebucheintrag",
  journal_answer: "Tagebuchantwort",
  vault: "Vault-Dokument",
};

export type SuggestionChipColor = "default" | "primary" | "info" | "success" | "warning";

/** Kompakte Markdown-Abstände für Vorschauen und Vorher/Nachher-Boxen. */
export const markdownCompactSx = {
  "& p:first-of-type": { mt: 0 },
  "& p:last-of-type": { mb: 0 },
};

const ACTION_CHIPS: Record<
  Exclude<TaskSuggestionAction, "no_action">,
  { label: string; color: SuggestionChipColor }
> = {
  create_task: { label: "Neu anlegen", color: "primary" },
  update_task: { label: "Ergänzen", color: "info" },
  comment_task: { label: "Kommentieren", color: "warning" },
};

const INFO_CHIPS: Record<string, { label: string; color: SuggestionChipColor }> = {
  already_done: { label: "Bereits erledigt", color: "success" },
  already_exists: { label: "Bereits vorhanden", color: "info" },
  no_action: { label: "Kein Handlungsbedarf", color: "default" },
};

/** Chip-Label und -Farbe für die Aktionsart bzw. den Info-Grund eines Vorschlags. */
export function getSuggestionChip(
  suggestion: Pick<TaskSuggestion, "action" | "status" | "infoReason">
): { label: string; color: SuggestionChipColor } {
  if (suggestion.action === "no_action" || suggestion.status === "info") {
    return INFO_CHIPS[suggestion.infoReason ?? ""] ?? INFO_CHIPS.no_action;
  }
  return (
    ACTION_CHIPS[suggestion.action as Exclude<TaskSuggestionAction, "no_action">] ?? {
      label: "Kein Handlungsbedarf",
      color: "default",
    }
  );
}

/** Akzeptiert Kalendertag (YYYY-MM-DD) oder ISO-Zeitpunkt als Wert für `<input type="date">`. */
export function toDateInputValue(value: string | null | undefined): string {
  if (!value) return "";
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Prüft ein Datum aus `<input type="date">` (YYYY-MM-DD, echtes Kalenderdatum). */
export function isValidDateInput(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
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

/** Beschreibung + Ergänzung so zusammenfügen, wie sie im „Nachher“-Diff erscheint. */
export function joinDescription(existing: string | null | undefined, append: string): string {
  const oldText = (existing ?? "").trim();
  const addition = append.trim();
  if (!oldText) return addition;
  if (!addition) return oldText;
  return `${oldText}\n\n${addition}`;
}

/** Kompakte Belegzitat-Anzeige für Vorschlagskarten und -dialoge. */
export function QuoteBlock({ quote }: { quote: string | null | undefined }) {
  const text = quote?.trim() ?? "";
  if (!text) return null;
  return (
    <Box>
      <Typography variant="caption" color="text.secondary" fontWeight={600} display="block">
        Beleg
      </Typography>
      <Typography
        variant="body2"
        color="text.secondary"
        sx={{
          fontStyle: "italic",
          borderLeft: 3,
          borderColor: "divider",
          pl: 1,
          mt: 0.25,
          lineHeight: 1.6,
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        „{text}“
      </Typography>
    </Box>
  );
}

/** Zielaufgabe eines Ergänzen-/Kommentieren-Vorschlags. */
export function TargetTaskBox({ title }: { title: string }) {
  return (
    <Paper variant="outlined" sx={{ p: 1.5, bgcolor: "action.hover" }}>
      <Typography variant="caption" color="text.secondary" display="block">
        Zielaufgabe
      </Typography>
      <Typography variant="body2" fontWeight={600} sx={{ mt: 0.25, overflowWrap: "anywhere" }}>
        {title}
      </Typography>
    </Paper>
  );
}

/** Gemeinsame Zielaufgaben-Bezeichnung eines Vorschlags mit sicherem Fallback. */
export function suggestionTargetTitle(suggestion: Pick<TaskSuggestion, "targetTaskTitle">): string {
  const title = suggestion.targetTaskTitle?.trim();
  return title || "Unbekannte Aufgabe";
}
