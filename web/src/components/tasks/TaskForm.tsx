import { useState, useEffect, useMemo, useRef } from "react";
import {
  Dialog, DialogContent, DialogTitle, TextField, Button, Stack, Box,
  FormControlLabel, Switch, MenuItem, Typography, Chip, Autocomplete,
  RadioGroup, Radio, FormControl, FormLabel, Alert, DialogActions,
  Tooltip, IconButton,
} from "@mui/material";
import {
  createTask, updateTask, listTasks, generateTaskDescriptionAi,
  type CreateTaskInput, type UpdateTaskInput, type TaskWithRelations,
  type TaskStatus,
} from "../../api/tasksApi";
import { getApiErrorMessage } from "../../api/apiError";
import { GtdFields } from "./GtdFields";
import { usePomodoro } from "../../pomodoro/PomodoroContext";

/** Leeres Feld → null, sonst gerundet und auf [min, max] begrenzt. */
function clampOrNull(value: string, min: number, max: number): number | null {
  if (value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : null;
}
import { listCategories, type Category } from "../../api/categoriesApi";
import { listContexts, type TaskContext } from "../../api/contextsApi";
import { listUsersPicker, type UserPickerItem } from "../../api/usersApi";
import { useNotify } from "../../context/NotifyContext";
import { useAuth } from "../../context/AuthContext";
import { DictateButton } from "../audio/DictateButton";

/** Vorbefüllung für eine neue Aufgabe, z. B. aus einem Aufgaben-Vorschlag. */
export interface TaskFormPrefill {
  title?: string;
  description?: string;
  dueDate?: string | null;
  plannedDate?: string | null;
  isImportant?: boolean;
  status?: TaskStatus | null;
  categoryIds?: string[];
  contextIds?: string[];
  pomodoros?: number | null;
  pomodoroMinutes?: number | null;
}

interface Props {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
  task?: TaskWithRelations | null;
  parentId?: string;
  /** Anfangswerte für eine neue Aufgabe; wird nur ohne `task` angewendet. */
  prefill?: TaskFormPrefill | null;
  /** Ersetzt beim Anlegen den createTask-Aufruf (z. B. Vorschlag bestätigen). */
  onSubmitOverride?: (input: CreateTaskInput) => Promise<void>;
  /** Abweichender Dialogtitel. */
  dialogTitle?: string;
  /** Abweichende Beschriftung des Erstellen/Speichern-Buttons. */
  submitLabel?: string;
  /** Erfolgsmeldung nach `onSubmitOverride`; Standard: „Aufgabe angelegt“. */
  successMessage?: string;
  /** Wird nach einem Fehler von `onSubmitOverride` aufgerufen (z. B. zum Neuladen). */
  onSubmitError?: (error: unknown) => void;
}

const DAYS: { value: string; label: string }[] = [
  { value: "MO", label: "Mo" }, { value: "TU", label: "Di" },
  { value: "WE", label: "Mi" }, { value: "TH", label: "Do" },
  { value: "FR", label: "Fr" }, { value: "SA", label: "Sa" },
  { value: "SU", label: "So" },
];

const MONTHS = [
  "Januar","Februar","März","April","Mai","Juni",
  "Juli","August","September","Oktober","November","Dezember"
];

function parseRRule(rule: string | null): {
  freq: string; interval: number; selectedDays: string[]; monthDay: string;
  useNthWeekday: boolean; nthWeekday: { nth: number; day: string };
  yearMonth: number; yearDay: string;
} {
  const defaults = { freq: "WEEKLY", interval: 1, selectedDays: [] as string[],
    monthDay: "", useNthWeekday: false, nthWeekday: { nth: 1, day: "MO" },
    yearMonth: 1, yearDay: "" };
  if (!rule) return defaults;
  try {
    const parts = rule.split(";").map(p => p.trim());
    const freq = parts[0]?.replace("FREQ=", "") || "WEEKLY";
    const interval = Number(parts.find(p => p.startsWith("INTERVAL="))?.replace("INTERVAL=", "") || "1");
    const byday = parts.find(p => p.startsWith("BYDAY="))?.replace("BYDAY=", "") || "";
    const bymonthday = parts.find(p => p.startsWith("BYMONTHDAY="))?.replace("BYMONTHDAY=", "") || "";
    const bymonth = parts.find(p => p.startsWith("BYMONTH="))?.replace("BYMONTH=", "") || "";

    let selectedDays: string[] = [];
    let useNthWeekday = false;
    let nthWeekday = { nth: 1, day: "MO" };

    if (freq === "WEEKLY" && byday) {
      selectedDays = byday.split(",").filter(d => /^[A-Z]{2}$/.test(d));
    }
    if (freq === "MONTHLY" && byday) {
      const m = byday.match(/^(-?\d+)([A-Z]{2})$/);
      if (m) { useNthWeekday = true; nthWeekday = { nth: Number(m[1]), day: m[2] }; }
    }

    return {
      freq, interval, selectedDays,
      monthDay: freq === "MONTHLY" && bymonthday ? bymonthday : "",
      useNthWeekday, nthWeekday,
      yearMonth: freq === "YEARLY" && bymonth ? Number(bymonth) : 1,
      yearDay: freq === "YEARLY" && bymonthday ? bymonthday : "",
    };
  } catch {
    return defaults;
  }
}

function toInputDate(d: Date | null): string {
  if (!d) return "";
  const dt = new Date(d);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

/** Akzeptiert Kalendertag (YYYY-MM-DD) oder ISO-Zeitpunkt als Datumseingabe. */
function toDateInputValue(value: string | null | undefined): string {
  if (!value) return "";
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const date = new Date(trimmed);
  return Number.isNaN(date.getTime()) ? "" : toInputDate(date);
}

export function TaskForm({
  open,
  onClose,
  onCreated,
  task,
  parentId,
  prefill,
  onSubmitOverride,
  dialogTitle,
  submitLabel,
  successMessage,
  onSubmitError,
}: Props) {
  const isEdit = !!task;
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [plannedDate, setPlannedDate] = useState("");
  const [isPrivate, setIsPrivate] = useState(false);
  const [isImportant, setIsImportant] = useState(false);
  const [pomodoros, setPomodoros] = useState<number | null>(null);
  const [pomodoroMinutes, setPomodoroMinutes] = useState<number | null>(null);
  const defaultWorkMinutes = usePomodoro().settings.workMinutes;
  const [urgencyMode, setUrgencyMode] = useState<"never" | "always" | "before_days" | "before_percent">("before_days");
  const [urgencyValue, setUrgencyValue] = useState<number>(3);
  const [recurrenceType, setRecurrenceType] = useState<"none" | "rrule" | "on_completion" | "habit">("none");
  const [freq, setFreq] = useState("WEEKLY");
  const [interval, setInterval] = useState(1);
  const [selectedDays, setSelectedDays] = useState<string[]>([]);
  const [monthDay, setMonthDay] = useState("");
  const [nthWeekday, setNthWeekday] = useState<{ nth: number; day: string }>({ nth: 1, day: "MO" });
  const [useNthWeekday, setUseNthWeekday] = useState(false);
  const [yearMonth, setYearMonth] = useState(1);
  const [yearDay, setYearDay] = useState("");
  const [selectedCategories, setSelectedCategories] = useState<Category[]>([]);
  const [selectedContexts, setSelectedContexts] = useState<TaskContext[]>([]);
  const [contextOptions, setContextOptions] = useState<TaskContext[]>([]);
  const [status, setStatus] = useState<TaskStatus | null>(null);
  const [selectedAssignees, setSelectedAssignees] = useState<UserPickerItem[]>([]);
  const [parentTask, setParentTask] = useState<TaskWithRelations | null>(null);
  const [parentOptions, setParentOptions] = useState<TaskWithRelations[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [users, setUsers] = useState<UserPickerItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [recurrenceWarningOpen, setRecurrenceWarningOpen] = useState(false);
  const [recurrenceWarningCount, setRecurrenceWarningCount] = useState(0);
  const [habitConversionOpen, setHabitConversionOpen] = useState(false);
  const [pendingSubmit, setPendingSubmit] = useState(false);
  const [dueDateConflictOpen, setDueDateConflictOpen] = useState(false);
  const [dueDateConflicts, setDueDateConflicts] = useState<{ taskId: string; title: string; dueAt: string | null; requiredDueAt: string | null }[]>([]);
  /** Kategorien/Kontexte aus dem Prefill, deren Optionen noch geladen werden. */
  const prefillPendingRef = useRef<{ categoryIds: string[]; contextIds: string[] } | null>(null);
  const notify = useNotify();
  const { user: currentUser } = useAuth();

  useEffect(() => {
    if (open) {
      listCategories().then(setCategories).catch(() => []);
      listContexts().then(setContextOptions).catch(() => []);
      listUsersPicker().then((all) => {
        setUsers(all);
        if (!task && currentUser) {
          const me = all.find((u) => u.id === currentUser.id);
          if (me) setSelectedAssignees([me]);
        }
      }).catch(() => []);
      listTasks({ isCompleted: false, pageSize: 200 }).then((r) => {
        setParentOptions(r.items.filter((t) => !task || t.id !== task.id).map((t) => ({ ...t, categories: [] })));
      }).catch(() => []);
    }
  }, [open]);

  useEffect(() => {
    if (open && task) {
      try {
        prefillPendingRef.current = null;
        setTitle(task.title || "");
        setDescription(task.description || "");
        setDueDate(toInputDate(task.dueAt ? new Date(task.dueAt) : (task.baseDate ? new Date(task.baseDate) : null)));
        setPlannedDate(toInputDate(task.plannedDate ? new Date(task.plannedDate) : null));
        setIsPrivate(task.isPrivate ?? false);
        setIsImportant(task.isImportant ?? false);
        setPomodoros(task.pomodoros ?? null);
        setPomodoroMinutes(task.pomodoroMinutes ?? null);
        setUrgencyMode(task.urgencyMode || "before_days");
        setUrgencyValue(task.urgencyValue ?? 3);
        setRecurrenceType(task.isHabit ? "habit" : (task.recurrenceType || "none"));
        setSelectedCategories((task.categories || []) as Category[]);
        setSelectedContexts((task.contexts || []) as TaskContext[]);
        setStatus(task.status ?? null);
        setSelectedAssignees(task.assignees || []);
        if (task.parentId) {
          import("../../api/tasksApi").then(({ getTask: gt }) => {
            gt(task.parentId!).then(setParentTask).catch(() => setParentTask(null));
          });
        } else {
          setParentTask(null);
        }
        if (task.recurrenceType === "rrule" && task.recurrenceRule) {
          const parsed = parseRRule(task.recurrenceRule);
          setFreq(parsed.freq);
          setInterval(parsed.interval);
          setSelectedDays(parsed.selectedDays);
          setMonthDay(parsed.monthDay);
          setUseNthWeekday(parsed.useNthWeekday);
          setNthWeekday(parsed.nthWeekday);
          setYearMonth(parsed.yearMonth);
          setYearDay(parsed.yearDay);
        }
      } catch (e) { console.error("TaskForm prefill error:", e); }
    } else if (open && !task) {
      const p = prefill ?? null;
      const categoryIds = p?.categoryIds ?? [];
      const contextIds = p?.contextIds ?? [];
      setTitle(p?.title ?? ""); setDescription(p?.description ?? "");
      setDueDate(toDateInputValue(p?.dueDate)); setPlannedDate(toDateInputValue(p?.plannedDate));
      setIsPrivate(currentUser?.defaultPrivate ?? true);
      setIsImportant(Boolean(p?.isImportant)); setPomodoros(p?.pomodoros ?? null); setPomodoroMinutes(p?.pomodoroMinutes ?? null); setUrgencyMode("before_days"); setUrgencyValue(3); setRecurrenceType("none");
      setFreq("WEEKLY"); setInterval(1); setSelectedDays([]);
      setMonthDay(""); setUseNthWeekday(false);
      setSelectedCategories(categories.filter((c) => categoryIds.includes(c.id)));
      setSelectedContexts(contextOptions.filter((c) => contextIds.includes(c.id)));
      // Optionen können beim Öffnen noch laden; dann übernimmt der Effect unten die IDs.
      prefillPendingRef.current =
        categoryIds.length > 0 || contextIds.length > 0 ? { categoryIds, contextIds } : null;
      setStatus(p?.status ?? null);
      setParentTask(null);
      const me = users.find((u) => u.id === currentUser?.id);
      setSelectedAssignees(me ? [me] : []);
    }
  }, [open, task]);

  // Kategorien/Kontexte aus dem Prefill erst zuordnen, wenn die Optionen geladen sind.
  // Danach ist der Ref leer, sodass spätere Auswahlen des Nutzers nie überschrieben werden.
  useEffect(() => {
    if (!open || task) return;
    const pending = prefillPendingRef.current;
    if (!pending) return;
    if (
      pending.categoryIds.length > 0 &&
      pending.categoryIds.every((id) => categories.some((c) => c.id === id))
    ) {
      setSelectedCategories(categories.filter((c) => pending.categoryIds.includes(c.id)));
      pending.categoryIds = [];
    }
    if (
      pending.contextIds.length > 0 &&
      pending.contextIds.every((id) => contextOptions.some((c) => c.id === id))
    ) {
      setSelectedContexts(contextOptions.filter((c) => pending.contextIds.includes(c.id)));
      pending.contextIds = [];
    }
    if (pending.categoryIds.length === 0 && pending.contextIds.length === 0) {
      prefillPendingRef.current = null;
    }
  }, [open, task, categories, contextOptions]);

  useEffect(() => {
    if (open && !task && parentId) {
      import("../../api/tasksApi").then(({ getTask: gt }) => {
        gt(parentId).then((parent) => {
          setParentTask(parent);
          setDueDate(toInputDate(parent.dueAt ? new Date(parent.dueAt) : (parent.baseDate ? new Date(parent.baseDate) : null)));
          setIsImportant(parent.isImportant ?? false);
          setIsPrivate(parent.isPrivate ?? false);
          setSelectedCategories((parent.categories || []) as Category[]);
        }).catch(() => setParentTask(null));
      });
    }
  }, [open, task, parentId]);

  const buildRRule = (): string | undefined => {
    if (recurrenceType !== "rrule") return undefined;
    let rule = `FREQ=${freq}`;
    if (interval > 1) rule += `;INTERVAL=${interval}`;
    if (freq === "WEEKLY" && selectedDays.length > 0) rule += `;BYDAY=${selectedDays.join(",")}`;
    if (freq === "MONTHLY") {
      if (useNthWeekday) rule += `;BYDAY=${nthWeekday.nth}${nthWeekday.day}`;
      else if (monthDay) rule += `;BYMONTHDAY=${monthDay}`;
    }
    if (freq === "YEARLY") {
      if (yearMonth) rule += `;BYMONTH=${yearMonth}`;
      if (yearDay) rule += `;BYMONTHDAY=${yearDay}`;
    }
    return rule;
  };

  const ruleStr = buildRRule();

  const previewDates: Date[] = [];

  const handleSubmit = async (forceRecurrence = false, forceDue = false, resolveDue = false) => {
    if (!title.trim()) return;
    if (recurrenceType === "rrule" && !dueDate) {
      notify("Bitte ein Startdatum (erste Fälligkeit) für die wiederkehrende Aufgabe angeben", "error");
      return;
    }
    if (recurrenceType === "rrule" && !ruleStr) {
      notify("Bitte eine Wiederholungsregel angeben", "error");
      return;
    }
    const isHabit = recurrenceType === "habit";
    if (isEdit && task && isHabit && !task.isHabit && !forceRecurrence &&
      (task.urgencyMode !== "never" || task.parentId || task.dueAt || task.plannedDate || task.recurrenceType !== "none")) {
      setHabitConversionOpen(true);
      return;
    }
    setLoading(true);
    try {
      if (isEdit && task) {        const input: UpdateTaskInput = {
          title: title.trim(),
          description: description.trim() || null,
          dueAt: !isHabit && dueDate ? new Date(dueDate).toISOString() : null,
          isImportant, isPrivate, pomodoros, pomodoroMinutes, urgencyMode, urgencyValue,
          isHabit,
          status: isHabit ? null : status,
          recurrenceType: isHabit ? "none" : recurrenceType,
          recurrenceRule: isHabit ? null : (ruleStr || null),
          categoryIds: selectedCategories.map((c) => c.id),
          contextIds: isHabit ? [] : selectedContexts.map((c) => c.id),
          assigneeIds: selectedAssignees.map((u) => u.id),
          parentId: isHabit ? null : (parentTask?.id || null),
          plannedDate: isHabit ? null : (plannedDate ? new Date(plannedDate).toISOString() : null),
          forceUpdateRecurrence: forceRecurrence,
          forceDueDate: forceDue,
          resolveDueDateConflicts: resolveDue,
        };
        await updateTask(task.id, input);
        notify("Aufgabe gespeichert");
      } else {
        const input: CreateTaskInput = {
          title: title.trim(),
          description: description.trim() || undefined,
          dueAt: !isHabit && dueDate ? new Date(dueDate).toISOString() : undefined,
          isImportant, isPrivate, pomodoros, pomodoroMinutes, urgencyMode, urgencyValue,
          isHabit,
          status: isHabit ? null : status,
          recurrenceType: isHabit ? "none" : recurrenceType,
          recurrenceRule: isHabit ? undefined : ruleStr,
          categoryIds: selectedCategories.map((c) => c.id),
          contextIds: isHabit ? [] : selectedContexts.map((c) => c.id),
          assigneeIds: selectedAssignees.map((u) => u.id),
          parentId: isHabit ? null : (parentTask?.id || null),
          plannedDate: isHabit ? undefined : (plannedDate ? new Date(plannedDate).toISOString() : undefined),
          forceDueDate: forceDue,
          resolveDueDateConflicts: resolveDue,
        };
        if (onSubmitOverride) {
          await onSubmitOverride(input);
          notify(successMessage ?? "Aufgabe angelegt");
        } else {
          await createTask(input);
          notify("Aufgabe erstellt");
        }
      }
      onCreated();
    } catch (e: unknown) {
      if (!isEdit && onSubmitOverride) {
        notify(getApiErrorMessage(e, "Aufgabe konnte nicht angelegt werden."), "error");
        try {
          onSubmitError?.(e);
        } catch {
          // Ein Fehler beim Neuladen darf die Fehlermeldung nicht verdecken.
        }
        return;
      }
      const err = e as { response?: { data?: { error?: { code?: string; count?: number; conflicts?: { taskId: string; title: string; dueAt: string | null; requiredDueAt: string | null }[] } }; status?: number } };
      if (err?.response?.data?.error?.code === "WILL_DELETE_PLANNED_OCCURRENCES") {
        setRecurrenceWarningCount(err.response.data.error.count || 0);
        setPendingSubmit(true);
        setRecurrenceWarningOpen(true);
        setLoading(false);
        return;
      }
      if (err?.response?.data?.error?.code === "SUBTASK_DUE_CONFLICT") {
        setDueDateConflicts(err.response.data.error.conflicts || []);
        setDueDateConflictOpen(true);
        setLoading(false);
        return;
      }
      notify("Fehler beim Speichern", "error");
    } finally {
      if (!pendingSubmit) setLoading(false);
    }
  };

  useEffect(() => {
    if (recurrenceType === "habit") {
      setIsPrivate(true);
      setPlannedDate("");
      setDueDate("");
    }
  }, [recurrenceType]);

  const habitRemovals = (() => {
    if (!task) return [];
    const items: string[] = [];
    if (task.urgencyMode !== "never") items.push("Dringlichkeit");
    if (task.parentId) items.push("Unteraufgaben-Verknüpfung");
    if (task.dueAt) items.push("Fälligkeitsdatum");
    if (task.plannedDate) items.push("Planungsdatum");
    if (task.recurrenceType !== "none") items.push("Wiederholung");
    return items;
  })();

  const [aiDescLoading, setAiDescLoading] = useState(false);

  const handleGenerateDescription = async () => {
    if (!title.trim()) {
      notify("Bitte zuerst einen Aufgabentitel eingeben", "warning");
      return;
    }
    setAiDescLoading(true);
    try {
      const suggestion = await generateTaskDescriptionAi(title.trim(), description.trim() || undefined);
      setDescription(suggestion.description);
      if (suggestion.status) setStatus(suggestion.status);
      if (suggestion.context) {
        const match = contextOptions.find((c) => c.name.toLowerCase() === suggestion.context!.toLowerCase());
        if (match) {
          setSelectedContexts((current) => (current.some((c) => c.id === match.id) ? current : [...current, match]));
        }
      }
      notify("Vorschlag übernommen");
    } catch (e) {
      const err = e as { response?: { data?: { error?: { message?: string } } } };
      notify(err?.response?.data?.error?.message || "KI-Fehler: Bitte Schlüssel in den Einstellungen prüfen", "error");
    } finally {
      setAiDescLoading(false);
    }
  };

  return (<>
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{dialogTitle ?? (isEdit ? "Aufgabe bearbeiten" : "Neue Aufgabe")}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} mt={1}>
          <Stack direction="row" spacing={1} alignItems="center">
            <TextField label="Titel" value={title} onChange={(e) => setTitle(e.target.value)} required fullWidth autoFocus />
            <Button
              variant="outlined"
              onClick={handleGenerateDescription}
              disabled={aiDescLoading || !title.trim()}
              sx={{ whiteSpace: "nowrap", height: 56 }}
            >
              {aiDescLoading ? "Lädt..." : "KI-GTD"}
            </Button>
            
          </Stack>
          {recurrenceType !== "habit" && (
            <GtdFields
              value={{ status, contexts: selectedContexts }}
              onChange={(patch) => {
                if (patch.status !== undefined) setStatus(patch.status);
                if (patch.contexts !== undefined) setSelectedContexts(patch.contexts);
              }}
              contextOptions={contextOptions}
            />
          )}
          <Stack direction="row" spacing={1} alignItems="flex-start">
            <TextField
              label="Beschreibung"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              multiline
              rows={3}
              fullWidth
            />
            <DictateButton
              onText={(text) => setDescription((current) => (current ? `${current} ${text}` : text))}
            />
          </Stack>
          {recurrenceType !== "habit" && (
            <>
              <TextField label={recurrenceType === "rrule" ? "Startdatum (erste Fälligkeit) *" : "Fälligkeit"} type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} InputLabelProps={{ shrink: true }} fullWidth required={recurrenceType === "rrule"} error={recurrenceType === "rrule" && !dueDate} helperText={recurrenceType === "rrule" && !dueDate ? "Pflichtfeld für wiederkehrende Aufgaben" : undefined} />
              <TextField label="Geplant für" type="date" value={plannedDate} onChange={(e) => setPlannedDate(e.target.value)} InputLabelProps={{ shrink: true }} fullWidth helperText="Tag, an dem die Aufgabe erledigt werden soll" />
              {plannedDate && dueDate && new Date(plannedDate) > new Date(dueDate) && (
                <Alert severity="warning" variant="outlined" sx={{ py: 0 }}>
                  Das Planungsdatum liegt nach der Fälligkeit.
                </Alert>
              )}
            </>
          )}
          {recurrenceType === "habit" && (
            <Alert severity="info" variant="outlined" sx={{ py: 0.5 }}>
              Habits fallen täglich an, sind immer privat und werden in der Tagesansicht erledigt. Sie können nicht geplant werden.
            </Alert>
          )}
          <Stack direction="row" spacing={2}>
            <FormControlLabel control={<Switch checked={isImportant} onChange={(e) => setIsImportant(e.target.checked)} />} label="Wichtig" />
            <FormControlLabel
              control={<Switch checked={isPrivate} onChange={(e) => setIsPrivate(e.target.checked)} disabled={recurrenceType === "habit"} />}
              label="Privat"
            />
          </Stack>

          <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
            <TextField
              label="Pomodoros"
              type="number"
              value={pomodoros ?? ""}
              onChange={(e) => setPomodoros(clampOrNull(e.target.value, 1, 999))}
              inputProps={{ min: 1, max: 999, inputMode: "numeric" }}
              placeholder="Keine Angabe"
              helperText="Geschätzte Anzahl – leer lassen für keinen Schätzwert"
              fullWidth
            />
            <TextField
              label="Minuten pro Pomodoro"
              type="number"
              value={pomodoroMinutes ?? ""}
              onChange={(e) => setPomodoroMinutes(clampOrNull(e.target.value, 1, 180))}
              inputProps={{ min: 1, max: 180, inputMode: "numeric" }}
              placeholder={`Standard: ${defaultWorkMinutes}`}
              helperText={`Nur für diese Aufgabe – leer = dein Standard (${defaultWorkMinutes} Min)`}
              fullWidth
            />
          </Stack>

          <Stack direction="row" spacing={1} alignItems="center">
            <Typography variant="body2" sx={{ minWidth: 90 }}>Dringend:</Typography>
            <TextField select size="small" value={urgencyMode} onChange={(e) => setUrgencyMode(e.target.value as typeof urgencyMode)} sx={{ minWidth: 140 }}>
              <MenuItem value="never">Nie</MenuItem>
              <MenuItem value="always">Immer</MenuItem>
              <MenuItem value="before_days">× Tage vorher</MenuItem>
              <MenuItem value="before_percent">Nach x% der Zeit</MenuItem>
            </TextField>
            {(urgencyMode === "before_days" || urgencyMode === "before_percent") && (
              <TextField type="number" size="small" value={urgencyValue} onChange={(e) => {
                const v = Number(e.target.value);
                setUrgencyValue(Number.isFinite(v) ? Math.max(1, Math.min(99, Math.round(v))) : 1);
              }}
                inputProps={{ min: 1, max: 99 }} sx={{ width: 70 }}
                label={urgencyMode === "before_days" ? "Tage" : "%"} />
            )}
          </Stack>
          <FormControl component="fieldset">
            <FormLabel component="legend">Wiederholung</FormLabel>
            <RadioGroup value={recurrenceType} onChange={(e) => setRecurrenceType(e.target.value as typeof recurrenceType)} row>
              <FormControlLabel value="none" control={<Radio />} label="Keine" />
              <FormControlLabel value="on_completion" control={<Radio />} label="Bei Erledigung" />
              <FormControlLabel value="rrule" control={<Radio />} label="Cron" />
              <FormControlLabel value="habit" control={<Radio />} label="Habit" />
            </RadioGroup>
          </FormControl>
          {recurrenceType === "rrule" && freq === "DAILY" && interval === 1 && (
            <Alert severity="info" variant="outlined" sx={{ py: 0.5 }} action={
              <Button size="small" color="primary" onClick={() => setRecurrenceType("habit")}>
                Als Habit anlegen
              </Button>
            }>
              Täglich wiederkehrende Aufgaben können als Habit getrackt werden – ohne Planung, mit Abhaken pro Tag.
            </Alert>
          )}
          {recurrenceType === "rrule" && (
            <Stack spacing={1}>
              <Stack direction="row" spacing={1}>
                <TextField select label="Häufigkeit" value={freq} onChange={(e) => setFreq(e.target.value)} sx={{ minWidth: 140 }}>
                  <MenuItem value="DAILY">Täglich</MenuItem><MenuItem value="WEEKLY">Wöchentlich</MenuItem>
                  <MenuItem value="MONTHLY">Monatlich</MenuItem><MenuItem value="YEARLY">Jährlich</MenuItem>
                </TextField>
                <TextField type="number" label="Alle X" value={interval} onChange={(e) => setInterval(Number(e.target.value) || 1)} inputProps={{ min:1, max:99 }} sx={{ width:100 }} />
              </Stack>
              {freq === "WEEKLY" && <Box><Typography variant="caption">Wochentage:</Typography><Stack direction="row" gap={0.5} mt={0.5}>{DAYS.map(d=><Chip key={d.value} label={d.label} size="small" variant={selectedDays.includes(d.value)?"filled":"outlined"} color={selectedDays.includes(d.value)?"primary":"default"} onClick={()=>setSelectedDays(p=>p.includes(d.value)?p.filter(v=>v!==d.value):[...p,d.value])} />)}</Stack></Box>}
              {freq === "MONTHLY" && (<Stack spacing={1}>
                <Stack direction="row" spacing={1}><TextField select label="Tag des Monats" value={useNthWeekday?"":monthDay} onChange={e=>{setUseNthWeekday(false);setMonthDay(e.target.value)}} sx={{flex:1}} disabled={useNthWeekday}>{Array.from({length:31},(_,i)=><MenuItem key={i+1} value={String(i+1)}>{i+1}.</MenuItem>)}</TextField></Stack>
                <Typography variant="caption" textAlign="center">oder</Typography>
                <Stack direction="row" spacing={1} alignItems="center">
                  <TextField select label="Der/die" value={useNthWeekday?String(nthWeekday.nth):""} onChange={e=>{setUseNthWeekday(true);setNthWeekday(p=>({...p,nth:Number(e.target.value)}))}} sx={{flex:1}} disabled={!useNthWeekday} onClick={()=>!useNthWeekday&&setUseNthWeekday(true)}>{[["1","1."],["2","2."],["3","3."],["4","4."],["-1","Letzte(r)"]].map(([v,l])=><MenuItem key={v} value={v}>{l}</MenuItem>)}</TextField>
                  <TextField select label="Wochentag" value={useNthWeekday?nthWeekday.day:""} onChange={e=>{setUseNthWeekday(true);setNthWeekday(p=>({...p,day:e.target.value}))}} sx={{flex:1}} disabled={!useNthWeekday} onClick={()=>!useNthWeekday&&setUseNthWeekday(true)}>{DAYS.map(d=><MenuItem key={d.value} value={d.value}>{d.label}</MenuItem>)}</TextField>
                </Stack>
              </Stack>)}
              {freq === "YEARLY" && (<Stack direction="row" spacing={1}><TextField select label="Monat" value={String(yearMonth)} onChange={e=>setYearMonth(Number(e.target.value))} sx={{flex:1}}>{MONTHS.map((m,i)=><MenuItem key={i+1} value={String(i+1)}>{m}</MenuItem>)}</TextField><TextField label="Tag" type="number" value={yearDay} onChange={e=>setYearDay(e.target.value)} inputProps={{min:1,max:31}} sx={{width:90}} /></Stack>)}
              {previewDates.length>0&&<Box sx={{bgcolor:"background.paper",p:1.5,borderRadius:1,border:1,borderColor:"divider"}}><Typography variant="caption" color="text.secondary" fontWeight={600}>Nächste Termine:</Typography>{previewDates.map((d,i)=><Typography key={i} variant="body2" color="text.secondary">{d.toLocaleDateString("de-DE",{weekday:"short",day:"2-digit",month:"2-digit",year:"numeric"})}</Typography>)}</Box>}
            </Stack>
          )}
          <Autocomplete
            options={parentOptions}
            getOptionLabel={(t) => t.title}
            value={parentTask}
            onChange={(_, v) => setParentTask(v)}
            disabled={recurrenceType === "habit"}
            renderInput={(p) => <TextField {...p} label="Unteraufgabe von (optional)" />}
            isOptionEqualToValue={(o, v) => o.id === v.id}
          />
          <Autocomplete multiple options={categories} getOptionLabel={c=>c.name} value={selectedCategories} onChange={(_,v)=>setSelectedCategories(v)} renderInput={p=><TextField {...p} label="Kategorien" />} renderOption={(props,opt)=>(<li {...props} key={opt.id}><Box sx={{display:"flex",alignItems:"center",gap:1}}><Box sx={{width:12,height:12,borderRadius:"50%",bgcolor:opt.color}}/>{opt.name}</Box></li>)} />
          <Autocomplete multiple options={users} getOptionLabel={u=>u.displayName} value={selectedAssignees} onChange={(_,v)=>setSelectedAssignees(v)} renderInput={p=><TextField {...p} label="Verantwortlich" />} />
          <Stack direction="row" justifyContent="flex-end" gap={1} mt={2}>
            <Button onClick={onClose}>Abbrechen</Button>
            <Button variant="contained" onClick={() => handleSubmit()} disabled={loading||!title.trim()}>{submitLabel ?? (isEdit?"Speichern":"Erstellen")}</Button>
          </Stack>
        </Stack>
      </DialogContent>
    </Dialog>

    <Dialog open={recurrenceWarningOpen} onClose={() => { setRecurrenceWarningOpen(false); setPendingSubmit(false); }} maxWidth="xs" fullWidth>
      <DialogTitle>Wiederholungsregel geändert</DialogTitle>
      <DialogContent>
        <Alert severity="warning" sx={{ mt: 1 }}>
          Durch die Änderung der Wiederholungsregel werden {recurrenceWarningCount} geplante Wiederholung{recurrenceWarningCount !== 1 ? "en" : ""} gelöscht.
        </Alert>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
          Möchtest du die Änderung trotzdem speichern?
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => { setRecurrenceWarningOpen(false); setPendingSubmit(false); }}>Abbrechen</Button>
        <Button variant="contained" color="warning" onClick={() => { setRecurrenceWarningOpen(false); setPendingSubmit(false); handleSubmit(true); }}>
          Trotzdem speichern
        </Button>
      </DialogActions>
    </Dialog>
    <Dialog open={dueDateConflictOpen} onClose={() => setDueDateConflictOpen(false)} maxWidth="xs" fullWidth>
      <DialogTitle>Fälligkeits-Konflikt</DialogTitle>
      <DialogContent>
        <Alert severity="warning" sx={{ mt: 1 }}>
          Die Fälligkeit dieser Aufgabe widerspricht der Fälligkeit einer zugehörigen Aufgabe (Mutter- oder Unteraufgabe).
        </Alert>
        {dueDateConflicts.length > 0 && (
          <Box component="ul" sx={{ mt: 1, mb: 1, pl: 2 }}>
            {dueDateConflicts.slice(0, 5).map((c) => (
              <Typography key={c.taskId} component="li" variant="body2">
                „{c.title}" ({c.dueAt ? new Date(c.dueAt).toLocaleDateString("de-DE") : "ohne Datum"})
              </Typography>
            ))}
            {dueDateConflicts.length > 5 && (
              <Typography component="li" variant="body2">… und {dueDateConflicts.length - 5} weitere</Typography>
            )}
          </Box>
        )}
        <Typography variant="body2" color="text.secondary">
          Möchtest du die Änderung verwerfen, trotzdem speichern oder die zugehörigen Aufgaben automatisch anpassen?
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => setDueDateConflictOpen(false)}>Änderungen verwerfen</Button>
        <Button color="warning" onClick={() => { setDueDateConflictOpen(false); handleSubmit(false, true, false); }}>
          Trotzdem speichern
        </Button>
        <Button variant="contained" onClick={() => { setDueDateConflictOpen(false); handleSubmit(false, false, true); }}>
          Aufgaben mitändern
        </Button>
      </DialogActions>
    </Dialog>
    <Dialog open={habitConversionOpen} onClose={() => setHabitConversionOpen(false)} maxWidth="xs" fullWidth>
      <DialogTitle>Als Habit umwandeln?</DialogTitle>
      <DialogContent>
        <Alert severity="warning" sx={{ mt: 1 }}>
          Durch die Umwandlung in ein Habit werden folgende Angaben entfernt:
        </Alert>
        <Box component="ul" sx={{ mt: 1, mb: 1, pl: 2 }}>
          {habitRemovals.map((item) => (
            <Typography key={item} component="li" variant="body2">{item}</Typography>
          ))}
        </Box>
        <Typography variant="body2" color="text.secondary">
          Das Habit ist täglich, wird privat und erhält keine Dringlichkeit. Es kann nicht mehr geplant oder Unteraufgabe einer anderen Aufgabe sein.
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => setHabitConversionOpen(false)}>Abbrechen</Button>
        <Button variant="contained" color="warning" onClick={() => { setHabitConversionOpen(false); handleSubmit(true); }}>
          Trotzdem umwandeln
        </Button>
      </DialogActions>
    </Dialog>
  </>);
}
