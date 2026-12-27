import { config } from "../../config.js";
import type { Weekday } from "../../lib/capacity.js";
import { AgentToolError } from "./agent.errors.js";

/**
 * Zeitzonen- und Datumshelfer für den Task-Agent.
 *
 * Konventionen im Bestand:
 * - `tasks.plannedDate` ist ein Kalenderdatum (vom UI als UTC-Mitternacht
 *   gespeichert) und wird als `YYYY-MM-DD` gelesen/geschrieben.
 * - `dueAt`/`baseDate`/`occurrenceDate` sind Zeitpunkte; ihr lokaler Kalendertag
 *   hängt von der Zeitzone ab und wird explizit mit der Anfrage-Zeitzone
 *   (Default `Europe/Berlin`) formatiert.
 */

export const DEFAULT_AGENT_TIMEZONE = config.transcriptionTz;

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_WITH_OFFSET_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function dateFormatter(tz: string): Intl.DateTimeFormat {
  let formatter = dateFormatters.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dateFormatters.set(tz, formatter);
  }
  return formatter;
}

/** Validiert eine IANA-Zeitzone; leer/undefined → Default (Europe/Berlin). */
export function resolveTimeZone(input: unknown): string {
  if (input === undefined || input === null || input === "") return DEFAULT_AGENT_TIMEZONE;
  if (typeof input !== "string" || input.length > 80) {
    throw new AgentToolError("INVALID_TIMEZONE", "Die Zeitzone muss eine IANA-Zeitzone sein, z. B. Europe/Berlin.");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: input });
  } catch {
    throw new AgentToolError("INVALID_TIMEZONE", `Unbekannte Zeitzone „${input}“. Erlaubt sind IANA-Zonen wie Europe/Berlin.`);
  }
  return input;
}

/** Kalendertag eines Zeitpunkts in der angegebenen Zeitzone (`YYYY-MM-DD`). */
export function localDateKey(date: Date, timeZone: string): string {
  const parts = dateFormatter(timeZone).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Lokale Uhrzeit (`HH:mm`) für den Systemprompt. */
export function localTimeLabel(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("hour")}:${get("minute")}`;
}

/** Deutscher Wochentag eines Kalendertags (`YYYY-MM-DD`). */
export function weekdayLabel(dateKey: string): string {
  const d = new Date(`${dateKey}T12:00:00.000Z`);
  return new Intl.DateTimeFormat("de-DE", { timeZone: "UTC", weekday: "long" }).format(d);
}

export function isValidDateKey(value: string): boolean {
  const match = DATE_KEY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

export function parseDateKey(value: unknown, field = "Datum"): string {
  if (typeof value !== "string" || !isValidDateKey(value)) {
    throw new AgentToolError("INVALID_DATE", `${field} muss ein Kalendertag im Format YYYY-MM-DD sein.`);
  }
  return value;
}

/** Kalendertag + n Tage (reine Kalenderarithmetik, DST-neutral). */
export function addDaysToDateKey(dateKey: string, days: number): string {
  const match = DATE_KEY_RE.exec(dateKey);
  if (!match) throw new AgentToolError("INVALID_DATE", "Ungültiges Datum.");
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** Alle Kalendertage von `from` bis `to` inklusive. */
export function dateRangeKeys(from: string, to: string): string[] {
  const keys: string[] = [];
  let cursor = from;
  // Obergrenze schützt vor Endlosschleifen; der Aufrufer begrenzt den Zeitraum zusätzlich.
  for (let i = 0; i < 400 && cursor <= to; i += 1) {
    keys.push(cursor);
    cursor = addDaysToDateKey(cursor, 1);
  }
  return keys;
}

const WEEKDAY_KEYS: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** Wochentagsschlüssel (`mon`…`sun`) eines Kalendertags. */
export function weekdayOfDateKey(dateKey: string): Weekday {
  const match = DATE_KEY_RE.exec(dateKey);
  if (!match) throw new AgentToolError("INVALID_DATE", "Ungültiges Datum.");
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return WEEKDAY_KEYS[d.getUTCDay()];
}

/** Geplantes Datum (UTC-Mitternacht-Konvention des UI) → `YYYY-MM-DD`. */
export function plannedDateKey(date: Date | null | undefined): string | null {
  if (!date) return null;
  return date.toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` → gespeicherter plannedDate-Zeitpunkt (UTC-Mitternacht). */
export function plannedDateToStored(dateKey: string | null): Date | null {
  if (dateKey === null) return null;
  return new Date(`${dateKey}T00:00:00.000Z`);
}

/** Aktueller Kalendertag und Uhrzeit in der Zeitzone. */
export function todayInTimeZone(timeZone: string, now = new Date()): string {
  return localDateKey(now, timeZone);
}

/** Offset der Zeitzone am gegebenen Zeitpunkt in ms (lokal − UTC). */
function zoneOffsetMs(timeZone: string, instant: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? "0");
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - instant.getTime();
}

/** Lokale Mitternacht eines Kalendertags in der Zeitzone als UTC-Zeitpunkt. */
export function zonedMidnightToUtc(dateKey: string, timeZone: string): Date {
  const match = DATE_KEY_RE.exec(dateKey);
  if (!match) throw new AgentToolError("INVALID_DATE", "Ungültiges Datum.");
  const guess = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0);
  const first = guess - zoneOffsetMs(timeZone, new Date(guess));
  const second = guess - zoneOffsetMs(timeZone, new Date(first));
  return new Date(second);
}

/** Prüft einen ISO-8601-Zeitpunkt mit explizitem Zeitzonenversatz. */
export function parseIsoWithOffset(value: unknown, field: string): Date {
  if (typeof value !== "string") {
    throw new AgentToolError("INVALID_DATETIME", `${field} muss ein ISO-8601-Zeitpunkt mit Zeitzonenversatz sein.`);
  }
  const match = ISO_WITH_OFFSET_RE.exec(value);
  if (!match) {
    throw new AgentToolError(
      "INVALID_DATETIME",
      `${field} muss ein ISO-8601-Zeitpunkt mit Zeitzonenversatz sein, z. B. 2026-12-28T09:00:00+01:00.`
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (!isValidDateKey(`${match[1]}-${match[2]}-${match[3]}`) || hour > 23 || minute > 59) {
    throw new AgentToolError("INVALID_DATETIME", `${field} enthält ein ungültiges Datum oder eine ungültige Uhrzeit.`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || year < 1900 || year > 2200) {
    throw new AgentToolError("INVALID_DATETIME", `${field} enthält ein ungültiges Datum.`);
  }
  return parsed;
}

export function isoOrNull(date: Date | null | undefined): string | null {
  return date ? date.toISOString() : null;
}
