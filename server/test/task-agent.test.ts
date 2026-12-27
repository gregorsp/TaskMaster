import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { scrypt, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { v7 as uuid } from "uuid";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { getDb, getRawDb, initDb } from "../src/db/client.js";
import { taskAssignees, taskEvents, taskOccurrences, tasks, users } from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { configureVaultRootForTests } from "../src/modules/vault/vault.paths.js";
import {
  getAgentCalendarSlots,
  getAgentWorkloadSummary,
  inspectAgentRecurrences,
  listAgentTasks,
} from "../src/modules/agent/agent.read.js";
import { AgentToolError } from "../src/modules/agent/agent.errors.js";
import {
  confirmAgentProposal,
  createAgentProposal,
  getAgentProposal,
  listAgentProposals,
} from "../src/modules/agent/agent.proposals.js";

const PASSWORD = "agenttest12345";
const TZ = "Europe/Berlin";

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let otherId: string;
let colleagueId: string;
let adminId: string;
let ownerToken: string;
let otherToken: string;
let colleagueToken: string;
let adminToken: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)));
  });
}

function headers(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function seedUser(username: string, isAdmin = false): Promise<string> {
  const id = uuid();
  const salt = randomBytes(16).toString("hex");
  getDb()
    .insert(users)
    .values({
      id,
      username,
      email: `${username}@agent.test`,
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: username,
      isAdmin,
      createdAt: new Date(),
    })
    .run();
  return id;
}

async function login(email: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
  expect(res.statusCode).toBe(200);
  return res.json().accessToken as string;
}

interface TaskSeed {
  id?: string;
  title: string;
  createdById: string;
  description?: string | null;
  dueAt?: Date | null;
  baseDate?: Date | null;
  lastCompletedAt?: Date | null;
  isCompleted?: boolean;
  completedAt?: Date | null;
  isImportant?: boolean;
  pomodoros?: number | null;
  pomodoroMinutes?: number | null;
  urgencyMode?: string;
  urgencyValue?: number | null;
  isPrivate?: boolean;
  isHabit?: boolean;
  status?: string | null;
  recurrenceType?: string;
  recurrenceRule?: string | null;
  parentId?: string | null;
  plannedDate?: Date | null;
  createdAt?: Date;
  assigneeIds?: string[];
}

function insertTask(seed: TaskSeed): string {
  const id = seed.id ?? uuid();
  const createdAt = seed.createdAt ?? new Date("2026-12-20T10:00:00.000Z");
  getDb()
    .insert(tasks)
    .values({
      id,
      title: seed.title,
      description: seed.description ?? null,
      dueAt: seed.dueAt ?? null,
      baseDate: seed.baseDate ?? null,
      lastCompletedAt: seed.lastCompletedAt ?? null,
      isCompleted: seed.isCompleted ?? false,
      completedAt: seed.completedAt ?? null,
      isImportant: seed.isImportant ?? false,
      isUrgent: false,
      pomodoros: seed.pomodoros ?? null,
      pomodoroMinutes: seed.pomodoroMinutes ?? null,
      urgencyMode: seed.urgencyMode ?? "before_days",
      urgencyValue: seed.urgencyValue ?? 3,
      isPrivate: seed.isPrivate ?? true,
      isHabit: seed.isHabit ?? false,
      status: seed.status ?? null,
      recurrenceType: seed.recurrenceType ?? "none",
      recurrenceRule: seed.recurrenceRule ?? null,
      parentId: seed.parentId ?? null,
      plannedDate: seed.plannedDate ?? null,
      createdById: seed.createdById,
      createdAt,
    })
    .run();
  const assignees = new Set([seed.createdById, ...(seed.assigneeIds ?? [])]);
  for (const userId of assignees) {
    getDb().insert(taskAssignees).values({ taskId: id, userId }).run();
  }
  return id;
}

function taskRow(taskId: string) {
  return getDb().select().from(tasks).where(eq(tasks.id, taskId)).get();
}

function setCapacity(userId: string, capacity: Record<string, number> | null): void {
  getDb()
    .update(users)
    .set({ capacity: capacity ? JSON.stringify(capacity) : null })
    .where(eq(users.id, userId))
    .run();
}

function expectAgentError(fn: () => unknown, code: string): AgentToolError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AgentToolError);
    expect((error as AgentToolError).code).toBe(code);
    return error as AgentToolError;
  }
  throw new Error(`Erwarteter AgentToolError ${code} wurde nicht geworfen`);
}

function propose(actions: unknown[], options: { userId?: string; summary?: string; timezone?: string } = {}) {
  return createAgentProposal(
    options.userId ?? ownerId,
    { summary: options.summary ?? "Testvorschlag", actions },
    { provider: "gwdg", model: "qwen3.6-35b-a3b", timezone: options.timezone ?? TZ }
  );
}

async function confirm(
  proposalId: string,
  body: Record<string, unknown>,
  token: string | null = ownerToken
) {
  return app.inject({
    method: "POST",
    url: `/api/agent/proposals/${proposalId}/confirm`,
    headers: token ? headers(token) : {},
    payload: body,
  });
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-agent-test-"));
  configureVaultRootForTests(vaultRoot);
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  configureVaultRootForTests(null);
  try {
    rmSync(vaultRoot, { recursive: true, force: true });
  } catch {
    // Windows kann Dateien kurz halten.
  }
});

beforeEach(async () => {
  await initDb();
  migrate(getDb(), { migrationsFolder: "./src/db/migrations" });
  resetLoginThrottle();
  ownerId = await seedUser("agent_owner");
  otherId = await seedUser("agent_other");
  colleagueId = await seedUser("agent_colleague");
  adminId = await seedUser("agent_admin", true);
  ownerToken = await login("agent_owner@agent.test");
  otherToken = await login("agent_other@agent.test");
  colleagueToken = await login("agent_colleague@agent.test");
  adminToken = await login("agent_admin@agent.test");
});

// ===========================================================================
// Lesewerkzeuge
// ===========================================================================

describe("Task-Agent – tasks_list", () => {
  it("liest nur eigene/zugewiesene Aufgaben, filtert korrekt und begrenzt die Ausgabe", () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    const t1 = insertTask({
      title: "Alpha Aufgabe",
      description: "Enthält Suchwort Alpha",
      createdById: ownerId,
      status: "next",
      isImportant: true,
      dueAt: new Date("2026-12-28T09:00:00.000Z"),
      plannedDate: new Date("2026-12-27T00:00:00.000Z"),
      pomodoros: 2,
    });
    const t2 = insertTask({
      title: "Erledigt Beta",
      description: "Beta",
      createdById: ownerId,
      isCompleted: true,
      completedAt: new Date("2026-12-26T10:00:00.000Z"),
      status: null,
    });
    const t3 = insertTask({ title: "Warten Gamma", createdById: ownerId, status: "waiting", plannedDate: new Date("2026-12-29T00:00:00.000Z") });
    const t4 = insertTask({ title: "Irgendwann Delta", createdById: ownerId, status: "someday" });
    const t5 = insertTask({ title: "Mir zugewiesen", createdById: colleagueId, assigneeIds: [ownerId] });
    const t6 = insertTask({ title: "Fremd öffentlich", createdById: otherId, isPrivate: false });
    const t7 = insertTask({ title: "Habit", createdById: ownerId, isHabit: true });
    const t8 = insertTask({ title: "Überfällig", createdById: ownerId, dueAt: new Date("2026-12-25T09:00:00.000Z") });
    const t9 = insertTask({ title: "Langer Text", createdById: ownerId, description: "x".repeat(650) });

    const all = listAgentTasks(ownerId, { completed: "all", limit: 50, timezone: TZ }, TZ, now);
    const ids = all.tasks.map((task) => task.id);
    expect(ids).toEqual(expect.arrayContaining([t1, t2, t3, t4, t5, t7, t8, t9]));
    expect(ids).not.toContain(t6);
    expect(all.scope).toBe("own_or_assigned");
    expect(all.today).toBe("2026-12-27");

    // Default: nur offene, nach Fälligkeit sortiert (früheste zuerst, ohne Fälligkeit ans Ende).
    const open = listAgentTasks(ownerId, { limit: 50, timezone: TZ }, TZ, now);
    expect(open.tasks.map((task) => task.id)).not.toContain(t2);
    expect(open.tasks[0].id).toBe(t8);
    expect(open.tasks[1].id).toBe(t1);

    expect(listAgentTasks(ownerId, { completed: "open", limit: 2 }, TZ, now)).toMatchObject({
      count: 2,
      truncated: true,
    });
    expect(listAgentTasks(ownerId, { completed: "completed", timezone: TZ }, TZ, now).tasks.map((task) => task.id)).toEqual([t2]);
    expect(listAgentTasks(ownerId, { gtdStatus: "waiting", timezone: TZ }, TZ, now).tasks.map((task) => task.id)).toEqual([t3]);
    expect(listAgentTasks(ownerId, { important: true, timezone: TZ }, TZ, now).tasks.map((task) => task.id)).toEqual([t1]);
    expect(listAgentTasks(ownerId, { overdue: true, timezone: TZ }, TZ, now).tasks.map((task) => task.id)).toEqual([t8]);
    expect(listAgentTasks(ownerId, { search: "alpha", timezone: TZ }, TZ, now).tasks.map((task) => task.id)).toEqual([t1]);
    expect(listAgentTasks(ownerId, { search: "beta", completed: "all", timezone: TZ }, TZ, now).tasks.map((task) => task.id)).toEqual([t2]);
    expect(listAgentTasks(ownerId, { plannedFrom: "2026-12-29", timezone: TZ }, TZ, now).tasks.map((task) => task.id)).toEqual([t3]);
    expect(listAgentTasks(ownerId, { plannedTo: "2026-12-27", timezone: TZ }, TZ, now).tasks.map((task) => task.id)).toEqual([t1]);

    const long = all.tasks.find((task) => task.id === t9)!;
    expect(long.description?.length).toBe(501);
    expect(long.description?.endsWith("…")).toBe(true);

    // Auch ein Admin liest über den Agenten keine fremden Aufgaben.
    expect(listAgentTasks(adminId, { completed: "all", timezone: TZ }, TZ, now).total).toBe(0);

    // Unbekannte Filterwerte (z. B. userId) werden ignoriert; die Nutzer-ID kommt nur vom Aufrufer.
    const withForeignUserArg = listAgentTasks(
      ownerId,
      { completed: "all", limit: 50, userId: otherId } as unknown as Record<string, unknown>,
      TZ,
      now
    );
    expect(withForeignUserArg.tasks.map((task) => task.id)).not.toContain(t6);
  });

  it("wertet Fälligkeiten in der expliziten Zeitzone aus", () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    // 23:30 UTC am 27.12. = 00:30 am 28.12. in Berlin.
    const boundary = insertTask({
      title: "Tagesgrenze",
      createdById: ownerId,
      dueAt: new Date("2026-12-27T23:30:00.000Z"),
    });

    const berlinOn28 = listAgentTasks(ownerId, { dueFrom: "2026-12-28", dueTo: "2026-12-28", timezone: TZ }, TZ, now);
    expect(berlinOn28.tasks.map((task) => task.id)).toEqual([boundary]);
    expect(berlinOn28.tasks[0].dueDate).toBe("2026-12-28");
    expect(listAgentTasks(ownerId, { dueFrom: "2026-12-27", dueTo: "2026-12-27", timezone: TZ }, TZ, now).total).toBe(0);

    const utcOn27 = listAgentTasks(ownerId, { dueFrom: "2026-12-27", dueTo: "2026-12-27", timezone: "UTC" }, TZ, now);
    expect(utcOn27.tasks.map((task) => task.id)).toEqual([boundary]);
    expect(utcOn27.tasks[0].dueDate).toBe("2026-12-27");
    expect(listAgentTasks(ownerId, { dueFrom: "2026-12-28", timezone: "UTC" }, TZ, now).total).toBe(0);

    expect(() => listAgentTasks(ownerId, { timezone: "Mars/Olympus" }, TZ, now)).toThrowError(AgentToolError);
  });
});

describe("Task-Agent – calendar_get_slots und workload_summary", () => {
  const now = new Date("2026-12-28T09:00:00.000Z"); // Montag, 10:00 Berlin
  const capacity = { mon: 5, tue: 4, wed: 3, thu: 4, fri: 4, sat: 0, sun: 0 };

  function seedWeek() {
    setCapacity(ownerId, capacity);
    const a = insertTask({ title: "Montag geplant", createdById: ownerId, plannedDate: new Date("2026-12-28T00:00:00.000Z"), pomodoros: 3 });
    const b = insertTask({ title: "Dienstag fällig", createdById: ownerId, dueAt: new Date("2026-12-29T10:00:00.000Z"), pomodoros: 2 });
    const c = insertTask({ title: "Mittwoch früh fällig", createdById: ownerId, dueAt: new Date("2026-12-29T23:30:00.000Z"), pomodoros: 1 });
    const k = insertTask({ title: "Mittwoch geplant", createdById: ownerId, plannedDate: new Date("2026-12-30T00:00:00.000Z"), pomodoros: 3 });
    const e = insertTask({ title: "Zugewiesen geplant", createdById: colleagueId, assigneeIds: [ownerId], plannedDate: new Date("2026-12-29T00:00:00.000Z"), pomodoros: 2 });
    const i = insertTask({
      title: "Geplant verdrängt fällig",
      createdById: ownerId,
      plannedDate: new Date("2027-01-01T00:00:00.000Z"),
      dueAt: new Date("2026-12-31T10:00:00.000Z"),
      pomodoros: 2,
    });
    const j = insertTask({
      title: "Serienvorkommen geplant",
      createdById: ownerId,
      recurrenceType: "on_completion",
      dueAt: new Date("2027-02-01T10:00:00.000Z"),
      pomodoros: 3,
    });
    getDb()
      .insert(taskOccurrences)
      .values({
        id: uuid(),
        taskId: j,
        occurrenceDate: new Date("2026-12-31T09:00:00.000Z"),
        plannedDate: new Date("2026-12-31T00:00:00.000Z"),
        isCompleted: false,
        createdAt: now,
      })
      .run();
    const d = insertTask({ title: "Fremd öffentlich", createdById: otherId, isPrivate: false, plannedDate: new Date("2026-12-28T00:00:00.000Z"), pomodoros: 4 });
    const g = insertTask({ title: "Überfällig", createdById: ownerId, dueAt: new Date("2026-12-25T10:00:00.000Z"), pomodoros: 2 });
    const h = insertTask({ title: "Ungeplant", createdById: ownerId, pomodoros: 1 });
    insertTask({ title: "Habit", createdById: ownerId, isHabit: true, pomodoros: 5 });
    return { a, b, c, k, e, i, j, d, g, h };
  }

  it("berechnet Tageskapazität, Last, Serienvorkommen und Sonderfälle nur für eigene/zugewiesene Aufgaben", () => {
    const seeded = seedWeek();
    const slots = getAgentCalendarSlots(ownerId, { from: "2026-12-28", to: "2027-01-03", timezone: TZ }, TZ, now);
    expect(slots.capacityConfigured).toBe(true);
    expect(slots.days).toHaveLength(7);

    const byDate = Object.fromEntries(slots.days.map((day) => [day.date, day]));
    expect(byDate["2026-12-28"]).toMatchObject({
      weekday: "mon",
      capacityPomodoros: 5,
      usedPomodoros: 3,
      freePomodoros: 2,
      overloaded: false,
      taskCount: 1,
    });
    expect(byDate["2026-12-28"].entries.map((entry) => entry.taskId)).toEqual([seeded.a]);
    expect(byDate["2026-12-28"].entries[0]).toMatchObject({ type: "planned", pomodoros: 3 });

    expect(byDate["2026-12-29"]).toMatchObject({ weekday: "tue", capacityPomodoros: 4, usedPomodoros: 4, freePomodoros: 0, overloaded: false, taskCount: 2 });
    expect(byDate["2026-12-29"].entries.map((entry) => entry.taskId).sort()).toEqual([seeded.b, seeded.e].sort());
    expect(byDate["2026-12-29"].entries.find((entry) => entry.taskId === seeded.b)?.type).toBe("due");
    expect(byDate["2026-12-29"].entries.find((entry) => entry.taskId === seeded.e)?.type).toBe("planned");

    expect(byDate["2026-12-30"]).toMatchObject({ weekday: "wed", capacityPomodoros: 3, usedPomodoros: 4, freePomodoros: 0, overloaded: true, overloadPomodoros: 1, taskCount: 2 });
    expect(byDate["2026-12-30"].entries.map((entry) => entry.taskId).sort()).toEqual([seeded.c, seeded.k].sort());

    // Donnerstag: nur das geplante Serienvorkommen (nicht die fällige Aufgabe, die auf Freitag geplant ist).
    expect(byDate["2026-12-31"]).toMatchObject({ weekday: "thu", capacityPomodoros: 4, usedPomodoros: 3, freePomodoros: 1, overloaded: false, taskCount: 1 });
    expect(byDate["2026-12-31"].entries[0]).toMatchObject({
      taskId: seeded.j,
      type: "planned",
      pomodoros: 3,
      occurrenceDate: "2026-12-31",
    });
    expect(byDate["2026-12-31"].entries[0].occurrenceId).toBeTruthy();

    expect(byDate["2027-01-01"]).toMatchObject({ weekday: "fri", capacityPomodoros: 4, usedPomodoros: 2, freePomodoros: 2, overloaded: false, taskCount: 1 });
    expect(byDate["2027-01-01"].entries[0].taskId).toBe(seeded.i);
    expect(byDate["2027-01-02"]).toMatchObject({ usedPomodoros: 0, capacityPomodoros: 0 });
    expect(byDate["2027-01-03"]).toMatchObject({ usedPomodoros: 0, capacityPomodoros: 0 });

    // Fremde öffentliche Aufgaben tauchen nirgends auf.
    const serialized = JSON.stringify(slots);
    expect(serialized).not.toContain(seeded.d);
    expect(serialized).not.toContain("Fremd öffentlich");

    expect(slots.overdue.count).toBe(1);
    expect(slots.overdue.tasks[0]).toMatchObject({ taskId: seeded.g, title: "Überfällig", pomodoros: 2, dueDate: "2026-12-25" });
    expect(slots.unscheduled.count).toBe(1);
    expect(slots.unscheduled.tasks[0]).toMatchObject({ taskId: seeded.h, title: "Ungeplant" });
    expect(slots.excludedHabits).toBe(1);

    const summary = getAgentWorkloadSummary(ownerId, { from: "2026-12-28", to: "2027-01-03", timezone: TZ }, TZ, now);
    expect(summary.capacityConfigured).toBe(true);
    expect(summary.totals).toMatchObject({
      capacityPomodoros: 20,
      usedPomodoros: 16,
      freePomodoros: 5,
      overloadPomodoros: 1,
      overloadedDays: 1,
      openTasks: 9,
      overdueTasks: 1,
      unscheduledTasks: 1,
    });
    expect(summary.days.find((day) => day.date === "2026-12-30")).toMatchObject({ overloaded: true, usedPomodoros: 4, capacityPomodoros: 3 });
    expect("entries" in (summary.days[0] as object)).toBe(false);
    expect(JSON.stringify(summary)).not.toContain("Fremd öffentlich");
  });

  it("meldet fehlende Kapazität und validiert den Zeitraum", () => {
    const task = insertTask({ title: "Ohne Kapazität", createdById: ownerId, plannedDate: new Date("2026-12-28T00:00:00.000Z"), pomodoros: 2 });
    const summary = getAgentWorkloadSummary(ownerId, { timezone: TZ }, TZ, now);
    expect(summary.capacityConfigured).toBe(false);
    expect(summary.from).toBe("2026-12-28");
    expect(summary.to).toBe("2027-01-03");
    expect(summary.totals).toMatchObject({ capacityPomodoros: 0, usedPomodoros: 2, freePomodoros: 0, overloadPomodoros: 2, overloadedDays: 1 });
    expect(summary.days[0].capacityPomodoros).toBe(0);
    expect(summary.days[0].overloaded).toBe(true);
    expect(summary.unscheduled.count).toBe(0);
    expect(summary.overdue.count).toBe(0);
    expect(task).toBeTruthy();

    expect(() => getAgentWorkloadSummary(ownerId, { from: "2026-12-29", to: "2026-12-28" }, TZ, now)).toThrowError(AgentToolError);
    expect(() => getAgentCalendarSlots(ownerId, { from: "2026-12-01", to: "2027-01-15" }, TZ, now)).toThrowError(AgentToolError);
    // Genau 31 Tage sind erlaubt.
    expect(() => getAgentCalendarSlots(ownerId, { from: "2026-12-01", to: "2026-12-31" }, TZ, now)).not.toThrow();
  });
});

describe("Task-Agent – recurrences_inspect", () => {
  it("berechnet Serienvorkommen samt Overrides und listet nur eigene Serien", () => {
    const now = new Date("2026-12-28T08:00:00.000Z");
    const recurring = insertTask({
      title: "Tägliche Routine",
      createdById: ownerId,
      recurrenceType: "rrule",
      recurrenceRule: "FREQ=DAILY;COUNT=5",
      baseDate: new Date("2026-12-28T09:00:00.000Z"),
    });
    getDb()
      .insert(taskOccurrences)
      .values([
        {
          id: uuid(),
          taskId: recurring,
          occurrenceDate: new Date("2026-12-29T09:00:00.000Z"),
          isCompleted: true,
          completedAt: now,
          completedById: ownerId,
          createdAt: now,
        },
        {
          id: uuid(),
          taskId: recurring,
          occurrenceDate: new Date("2026-12-30T09:00:00.000Z"),
          plannedDate: new Date("2026-12-31T00:00:00.000Z"),
          isCompleted: false,
          createdAt: now,
        },
      ])
      .run();
    const onCompletion = insertTask({
      title: "Nach Abschluss",
      createdById: ownerId,
      recurrenceType: "on_completion",
      dueAt: new Date("2027-01-05T09:00:00.000Z"),
    });
    insertTask({ title: "Ohne Serie", createdById: ownerId });
    insertTask({
      title: "Fremde Serie",
      createdById: otherId,
      recurrenceType: "rrule",
      recurrenceRule: "FREQ=DAILY;COUNT=2",
      baseDate: new Date("2026-12-28T09:00:00.000Z"),
      isPrivate: false,
    });

    const single = inspectAgentRecurrences(ownerId, { taskId: recurring, count: 3, from: "2026-12-28", timezone: TZ }, TZ, now);
    expect(single.total).toBe(1);
    const series = single.tasks[0];
    expect(series).toMatchObject({
      id: recurring,
      title: "Tägliche Routine",
      recurrenceType: "rrule",
      recurring: true,
      hasMore: true,
    });
    expect(series.occurrences).toEqual([
      { date: "2026-12-28", isCompleted: false, isPlanned: false, plannedDate: null },
      { date: "2026-12-29", isCompleted: true, isPlanned: false, plannedDate: null },
      { date: "2026-12-30", isCompleted: false, isPlanned: true, plannedDate: "2026-12-31" },
    ]);

    const list = inspectAgentRecurrences(ownerId, { count: 2, limit: 10, timezone: TZ }, TZ, now);
    expect(list.total).toBe(2);
    expect(list.tasks.map((task) => task.id).sort()).toEqual([recurring, onCompletion].sort());
    const oc = list.tasks.find((task) => task.id === onCompletion)!;
    expect(oc.recurring).toBe(true);
    expect(oc.occurrences).toEqual([]);
    expect(oc.nextDueAt).toBe("2027-01-05T09:00:00.000Z");
    expect(oc.note).toContain("on_completion");

    const limited = inspectAgentRecurrences(ownerId, { count: 2, limit: 1, timezone: TZ }, TZ, now);
    expect(limited.count).toBe(1);
    expect(limited.truncated).toBe(true);

    const nonRecurring = insertTask({ title: "Keine Serie", createdById: ownerId });
    const plain = inspectAgentRecurrences(ownerId, { taskId: nonRecurring, timezone: TZ }, TZ, now);
    expect(plain.tasks[0]).toMatchObject({ recurring: false, occurrences: [] });

    expectAgentError(() => inspectAgentRecurrences(ownerId, { taskId: onCompletion, timezone: "Ungültig/Zone" }, TZ, now), "INVALID_TIMEZONE");
    // Fremde Aufgabe ist nicht lesbar (auch wenn sie öffentlich wäre).
    const foreign = insertTask({ title: "Fremd", createdById: otherId, isPrivate: false });
    expectAgentError(() => inspectAgentRecurrences(ownerId, { taskId: foreign, timezone: TZ }, TZ, now), "TASK_NOT_FOUND");
  });
});

// ===========================================================================
// Vorschläge und Bestätigung
// ===========================================================================

describe("Task-Agent – Vorschläge", () => {
  it("legt einen Vorschlag mit Diff an, ändert nichts und wendet alle Aktionen atomar an", async () => {
    const t1 = insertTask({ title: "Alte Aufgabe", createdById: ownerId });
    const t2 = insertTask({ title: "Zweite Aufgabe", createdById: ownerId });
    const t3 = insertTask({ title: "Dritte Aufgabe", createdById: ownerId });

    const proposal = propose([
      {
        type: "update_task",
        taskId: t1,
        title: "Neue Aufgabe",
        isImportant: true,
        status: "next",
        dueAt: "2026-12-30T09:00:00+01:00",
      },
      {
        type: "create_task",
        title: "Einkauf planen",
        description: "Wocheneinkauf",
        plannedDate: "2026-12-29",
        dueAt: "2026-12-29T18:00:00+01:00",
        pomodoros: 2,
        isImportant: true,
        status: "next",
      },
      { type: "schedule_task", taskId: t2, plannedDate: "2026-12-28" },
      { type: "complete_task", taskId: t3, comment: "Erledigt" },
    ]);

    expect(proposal.status).toBe("pending");
    expect(proposal.title).toBe("Testvorschlag");
    expect(proposal.actionCount).toBe(4);
    expect(proposal.provider).toBe("gwdg");
    expect(proposal.model).toBe("qwen3.6-35b-a3b");
    expect(proposal.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(proposal.actions.map((action) => action.type)).toEqual(["update_task", "create_task", "schedule_task", "complete_task"]);
    expect(proposal.actions[0].changes.map((change) => change.field)).toEqual(["title", "status", "isImportant", "dueAt"]);
    expect(proposal.actions[0].changes[0]).toMatchObject({ label: "Titel", before: "Alte Aufgabe", after: "Neue Aufgabe" });
    expect(proposal.actions[1].changes.map((change) => change.field)).toEqual([
      "title",
      "description",
      "dueAt",
      "plannedDate",
      "status",
      "isImportant",
      "pomodoros",
    ]);
    expect(proposal.actions[2].changes).toEqual([
      { field: "plannedDate", label: "Geplant für", before: null, after: "2026-12-28" },
    ]);
    expect(proposal.actions[3].changes).toEqual([
      { field: "isCompleted", label: "Erledigt", before: false, after: true },
    ]);
    expect(proposal.actions[3].effects).toContain("Aufgabe wird als erledigt markiert.");
    expect(proposal.actions[3].effects.join(" ")).toContain("Kommentar");

    // Vor der Bestätigung wurde nichts geschrieben.
    expect(taskRow(t1)?.title).toBe("Alte Aufgabe");
    expect(taskRow(t1)?.isImportant).toBe(false);
    expect(taskRow(t2)?.plannedDate).toBeNull();
    expect(taskRow(t3)?.isCompleted).toBe(false);
    expect(getDb().select().from(tasks).all().filter((task) => task.title === "Einkauf planen")).toHaveLength(0);

    const body = { digest: proposal.digest, idempotencyKey: "confirm-all-0001" };
    const res = await confirm(proposal.id, body);
    expect(res.statusCode).toBe(200);
    const payload = res.json();
    expect(payload.idempotent).toBe(false);
    expect(payload.proposal.status).toBe("confirmed");
    expect(payload.proposal.resolvedAt).toBeTruthy();
    expect(payload.proposal.result.appliedActionIndexes).toEqual([0, 1, 2, 3]);
    expect(payload.proposal.result.createdTasks).toHaveLength(1);
    expect(payload.proposal.result.createdTasks[0]).toMatchObject({ actionIndex: 1, title: "Einkauf planen" });
    expect(payload.proposal.actions[0].changes[0].before).toBe("Alte Aufgabe");

    const updated1 = taskRow(t1)!;
    expect(updated1.title).toBe("Neue Aufgabe");
    expect(updated1.isImportant).toBe(true);
    expect(updated1.status).toBe("next");
    expect(updated1.dueAt?.toISOString()).toBe("2026-12-30T08:00:00.000Z");
    expect(taskRow(t2)?.plannedDate?.toISOString()).toBe("2026-12-28T00:00:00.000Z");
    const updated3 = taskRow(t3)!;
    expect(updated3.isCompleted).toBe(true);
    expect(updated3.completedAt).toBeTruthy();
    const events = getDb().select().from(taskEvents).where(eq(taskEvents.taskId, t3)).all();
    expect(events.filter((event) => event.type === "completed")).toHaveLength(1);
    expect(events.find((event) => event.type === "completed")?.content).toBe("Erledigt");

    const createdId = payload.proposal.result.createdTasks[0].id as string;
    const created = taskRow(createdId)!;
    expect(created).toMatchObject({
      title: "Einkauf planen",
      description: "Wocheneinkauf",
      isImportant: true,
      status: "next",
      pomodoros: 2,
      isPrivate: true,
      isHabit: false,
      recurrenceType: "none",
      parentId: null,
      createdById: ownerId,
    });
    expect(created.plannedDate?.toISOString()).toBe("2026-12-29T00:00:00.000Z");
    expect(created.dueAt?.toISOString()).toBe("2026-12-29T17:00:00.000Z");
    const creatorAssignment = getDb()
      .select()
      .from(taskAssignees)
      .where(eq(taskAssignees.taskId, createdId))
      .all();
    expect(creatorAssignment.map((entry) => entry.userId)).toEqual([ownerId]);

    // Idempotenter Replay mit demselben Schlüssel und derselben Auswahl.
    const replay = await confirm(proposal.id, body);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().idempotent).toBe(true);
    expect(replay.json().proposal.result).toEqual(payload.proposal.result);
    expect(getDb().select().from(tasks).all().filter((task) => task.title === "Einkauf planen")).toHaveLength(1);

    // Ohne/fremden Schlüssel ist der Vorschlag verbraucht.
    expect((await confirm(proposal.id, { digest: proposal.digest })).statusCode).toBe(409);
    const differentKey = await confirm(proposal.id, { digest: proposal.digest, idempotencyKey: "confirm-all-0002" });
    expect(differentKey.statusCode).toBe(409);
    expect(differentKey.json().error.code).toBe("PROPOSAL_ALREADY_CONFIRMED");

    const rejectAfterConfirm = await app.inject({
      method: "POST",
      url: `/api/agent/proposals/${proposal.id}/reject`,
      headers: headers(ownerToken),
      payload: {},
    });
    expect(rejectAfterConfirm.statusCode).toBe(409);
    expect(rejectAfterConfirm.json().error.code).toBe("PROPOSAL_ALREADY_CONFIRMED");

    const detail = await app.inject({ method: "GET", url: `/api/agent/proposals/${proposal.id}`, headers: headers(ownerToken) });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().status).toBe("confirmed");
  });

  it("bestätigt nur ausgewählte Aktionen und behandelt den Idempotenzschlüssel korrekt", async () => {
    const t1 = insertTask({ title: "Aufgabe eins", createdById: ownerId });
    const t2 = insertTask({ title: "Aufgabe zwei", createdById: ownerId });
    const proposal = propose([
      { type: "update_task", taskId: t1, title: "Eins geändert" },
      { type: "update_task", taskId: t2, title: "Zwei geändert" },
    ]);

    const res = await confirm(proposal.id, {
      digest: proposal.digest,
      actionIndexes: [1],
      idempotencyKey: "subset-key-0001",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().proposal.status).toBe("confirmed");
    expect(res.json().proposal.result.appliedActionIndexes).toEqual([1]);
    expect(taskRow(t1)?.title).toBe("Aufgabe eins");
    expect(taskRow(t2)?.title).toBe("Zwei geändert");

    const replay = await confirm(proposal.id, {
      digest: proposal.digest,
      actionIndexes: [1],
      idempotencyKey: "subset-key-0001",
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().idempotent).toBe(true);

    const differentSelection = await confirm(proposal.id, {
      digest: proposal.digest,
      actionIndexes: [0],
      idempotencyKey: "subset-key-0001",
    });
    expect(differentSelection.statusCode).toBe(409);
    expect(differentSelection.json().error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(taskRow(t1)?.title).toBe("Aufgabe eins");

    const noKey = await confirm(proposal.id, { digest: proposal.digest });
    expect(noKey.statusCode).toBe(409);
    expect(noKey.json().error.code).toBe("PROPOSAL_ALREADY_CONFIRMED");
  });

  it("prüft Digest, Eigentümerschaft, Auswahl und Ablehnen", async () => {
    const t1 = insertTask({ title: "Geschützt", createdById: ownerId });
    const proposal = propose([{ type: "update_task", taskId: t1, title: "Geändert" }]);

    const wrongDigest = await confirm(proposal.id, { digest: "0".repeat(64) });
    expect(wrongDigest.statusCode).toBe(409);
    expect(wrongDigest.json().error.code).toBe("PROPOSAL_DIGEST_MISMATCH");
    expect(taskRow(t1)?.title).toBe("Geschützt");
    expect(getAgentProposal(ownerId, proposal.id).status).toBe("pending");

    expect((await confirm(proposal.id, { digest: proposal.digest }, otherToken)).statusCode).toBe(404);
    expect((await confirm(proposal.id, { digest: proposal.digest }, null)).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: `/api/agent/proposals/${proposal.id}`, headers: headers(otherToken) })).statusCode
    ).toBe(404);

    const invalidDigestBody = await app.inject({
      method: "POST",
      url: `/api/agent/proposals/${proposal.id}/confirm`,
      headers: headers(ownerToken),
      payload: { digest: "short" },
    });
    expect(invalidDigestBody.statusCode).toBe(400);

    const noneSelected = await confirm(proposal.id, { digest: proposal.digest, actionIndexes: [] });
    expect(noneSelected.statusCode).toBe(400);
    expect(noneSelected.json().error.code).toBe("NO_ACTIONS_SELECTED");
    const badIndex = await confirm(proposal.id, { digest: proposal.digest, actionIndexes: [7] });
    expect(badIndex.statusCode).toBe(400);
    expect(badIndex.json().error.code).toBe("INVALID_ACTION_SELECTION");
    expect(taskRow(t1)?.title).toBe("Geschützt");

    // Fremde Nutzer können nicht ablehnen; der Eigentümer kann es idempotent.
    const foreignReject = await app.inject({
      method: "POST",
      url: `/api/agent/proposals/${proposal.id}/reject`,
      headers: headers(otherToken),
      payload: {},
    });
    expect(foreignReject.statusCode).toBe(404);

    const rejected = await app.inject({
      method: "POST",
      url: `/api/agent/proposals/${proposal.id}/reject`,
      headers: headers(ownerToken),
      payload: {},
    });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().proposal.status).toBe("rejected");
    expect(taskRow(t1)?.title).toBe("Geschützt");

    const rejectedAgain = await app.inject({
      method: "POST",
      url: `/api/agent/proposals/${proposal.id}/reject`,
      headers: headers(ownerToken),
      payload: {},
    });
    expect(rejectedAgain.statusCode).toBe(200);
    expect(rejectedAgain.json().proposal.status).toBe("rejected");

    const confirmRejected = await confirm(proposal.id, { digest: proposal.digest });
    expect(confirmRejected.statusCode).toBe(409);
    expect(confirmRejected.json().error.code).toBe("PROPOSAL_REJECTED");
    expect(taskRow(t1)?.title).toBe("Geschützt");
  });

  it("lässt abgelaufene Vorschläge nicht mehr bestätigen", async () => {
    const t1 = insertTask({ title: "Ablauf", createdById: ownerId });
    const proposal = propose([{ type: "update_task", taskId: t1, title: "Zu spät" }]);

    getRawDb().run("UPDATE agent_proposals SET expires_at = ? WHERE id = ?", [Date.now() - 5000, proposal.id]);

    const detail = await app.inject({ method: "GET", url: `/api/agent/proposals/${proposal.id}`, headers: headers(ownerToken) });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().status).toBe("expired");
    expect(detail.json().error).toBeTruthy();

    const res = await confirm(proposal.id, { digest: proposal.digest, idempotencyKey: "expired-key-0001" });
    expect(res.statusCode).toBe(410);
    expect(res.json().error.code).toBe("PROPOSAL_EXPIRED");
    expect(taskRow(t1)?.title).toBe("Ablauf");

    const dbRow = getRawDb().exec("SELECT status FROM agent_proposals WHERE id = ?", [proposal.id])[0].values[0][0];
    expect(dbRow).toBe("expired");
    const reject = await app.inject({
      method: "POST",
      url: `/api/agent/proposals/${proposal.id}/reject`,
      headers: headers(ownerToken),
      payload: {},
    });
    expect(reject.statusCode).toBe(200);
    expect(reject.json().proposal.status).toBe("expired");
  });

  it("erkennt eine zwischenzeitliche Änderung (STALE) und rollt alle Aktionen zurück", async () => {
    const t1 = insertTask({ title: "Eins", createdById: ownerId });
    const t2 = insertTask({ title: "Zwei", createdById: ownerId });
    const proposal = propose([
      { type: "update_task", taskId: t1, title: "Eins neu" },
      { type: "update_task", taskId: t2, title: "Zwei neu" },
    ]);

    // Aufgabe 2 wird nach dem Vorschlag manuell geändert.
    getDb().update(tasks).set({ title: "Zwei manuell" }).where(eq(tasks.id, t2)).run();

    const res = await confirm(proposal.id, { digest: proposal.digest, idempotencyKey: "stale-key-0001" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("PROPOSAL_STALE");
    expect(taskRow(t1)?.title).toBe("Eins");
    expect(taskRow(t2)?.title).toBe("Zwei manuell");
    const detail = getAgentProposal(ownerId, proposal.id);
    expect(detail.status).toBe("conflict");
    expect(detail.error).toBeTruthy();
    expect(detail.result).toBeNull();

    const retry = await confirm(proposal.id, { digest: proposal.digest, idempotencyKey: "stale-key-0002" });
    expect(retry.statusCode).toBe(409);
    expect(retry.json().error.code).toBe("PROPOSAL_CONFLICT");
  });

  it("rollt bei einer fehlschlagenden Vorbedingung auch bereits angewendete Aktionen zurück", async () => {
    const target = insertTask({ title: "Ziel", createdById: ownerId });
    const proposal = propose([
      { type: "create_task", title: "Wird nicht angelegt" },
      { type: "complete_task", taskId: target },
    ]);
    // Zwischen Vorschlag und Bestätigung bekommt die Aufgabe eine offene Unteraufgabe.
    insertTask({ title: "Neue offene Unteraufgabe", createdById: ownerId, parentId: target });

    const res = await confirm(proposal.id, { digest: proposal.digest, idempotencyKey: "rollback-key-0001" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("PROPOSAL_CONFLICT");
    expect(res.json().error.message).toContain("Unteraufgabe");

    expect(taskRow(target)?.isCompleted).toBe(false);
    expect(getDb().select().from(tasks).all().filter((task) => task.title === "Wird nicht angelegt")).toHaveLength(0);
    expect(getAgentProposal(ownerId, proposal.id).status).toBe("conflict");
  });

  it("weist verbotene Aktionen, Felder, fremde Aufgaben, Habits und ungültige Kombinationen ab, ohne einen Vorschlag anzulegen", () => {
    const own = insertTask({ title: "Eigene", createdById: ownerId });
    const foreignPrivate = insertTask({ title: "Fremd privat", createdById: otherId });
    const foreignPublic = insertTask({ title: "Fremd öffentlich", createdById: otherId, isPrivate: false });
    const habit = insertTask({ title: "Habit", createdById: ownerId, isHabit: true });
    const project = insertTask({ title: "Projekt", createdById: ownerId });
    const child = insertTask({ title: "Offener Schritt", createdById: ownerId, parentId: project });
    const parent = insertTask({ title: "Eltern", createdById: ownerId, dueAt: new Date("2026-12-28T09:00:00.000Z") });
    const childWithDue = insertTask({ title: "Kind", createdById: ownerId, parentId: parent, dueAt: new Date("2026-12-29T09:00:00.000Z") });
    const onCompletion = insertTask({
      title: "Bei Abschluss",
      createdById: ownerId,
      recurrenceType: "on_completion",
      dueAt: new Date("2026-12-30T09:00:00.000Z"),
    });
    const normal = insertTask({ title: "Normal", createdById: ownerId });
    const planned = insertTask({ title: "Geplant", createdById: ownerId, plannedDate: new Date("2026-12-28T00:00:00.000Z") });

    const badActions: Array<[unknown[], string]> = [
      [[{ type: "delete_task", taskId: own }], "INVALID_ACTIONS"],
      [[{ type: "update_task", taskId: own, isPrivate: false }], "INVALID_ACTIONS"],
      [[{ type: "update_task", taskId: own, assigneeIds: [] }], "INVALID_ACTIONS"],
      [[{ type: "update_task", taskId: own, parentId: null }], "INVALID_ACTIONS"],
      [[{ type: "update_task", taskId: own, recurrenceType: "none" }], "INVALID_ACTIONS"],
      [[{ type: "update_task", taskId: own, forceUpdateRecurrence: true }], "INVALID_ACTIONS"],
      [[{ type: "update_task", taskId: own, title: "X", force: true }], "INVALID_ACTIONS"],
      [[{ type: "complete_task", taskId: own, force: true }], "INVALID_ACTIONS"],
      [[{ type: "complete_task", taskId: own, cascade: true }], "INVALID_ACTIONS"],
      [[{ type: "complete_task", taskId: own, occurrenceDate: "2026-12-28" }], "INVALID_ACTIONS"],
      [[{ type: "create_task", title: "Neu", isHabit: true }], "INVALID_ACTIONS"],
      [[{ type: "create_task", title: "Neu", isPrivate: false }], "INVALID_ACTIONS"],
      [[{ type: "create_task", title: "Neu", assigneeIds: [] }], "INVALID_ACTIONS"],
      [[], "INVALID_ACTIONS"],
      [[{ type: "update_task", title: "Ohne ID" }], "INVALID_ACTIONS"],
      [[{ type: "update_task", taskId: own, dueAt: "morgen" }], "INVALID_ACTIONS"],
      [[{ type: "create_task", title: "X", plannedDate: "2026-13-40" }], "INVALID_ACTIONS"],
      [[{ type: "schedule_task", taskId: own, plannedDate: "2026-12-28T10:00:00Z" }], "INVALID_ACTIONS"],
      [[{ type: "update_task", taskId: own, title: "Eins" }, { type: "update_task", taskId: own, title: "Zwei" }], "DUPLICATE_TASK_ACTION"],
      [[{ type: "update_task", taskId: foreignPrivate, title: "Angriff" }], "TASK_NOT_FOUND"],
      [[{ type: "update_task", taskId: foreignPublic, title: "Angriff" }], "TASK_NOT_FOUND"],
      [[{ type: "complete_task", taskId: foreignPublic }], "TASK_NOT_FOUND"],
      [[{ type: "update_task", taskId: habit, title: "Habit ändern" }], "HABIT_NOT_SUPPORTED"],
      [[{ type: "complete_task", taskId: habit }], "HABIT_NOT_SUPPORTED"],
      [[{ type: "complete_task", taskId: project }], "SUBTASKS_OPEN"],
      [[{ type: "complete_task", taskId: onCompletion }], "NEXT_DUE_AT_REQUIRED"],
      [[{ type: "complete_task", taskId: onCompletion, nextDueAt: "2026-12-01T09:00:00+01:00" }], "NEXT_DUE_AT_IN_PAST"],
      [[{ type: "complete_task", taskId: normal, nextDueAt: "2027-01-01T09:00:00+01:00" }], "NEXT_DUE_AT_NOT_ALLOWED"],
      [[{ type: "update_task", taskId: own, title: "Eigene" }], "NO_CHANGES"],
      [[{ type: "schedule_task", taskId: planned, plannedDate: "2026-12-28" }], "NO_CHANGES"],
      [[{ type: "update_task", taskId: childWithDue, dueAt: "2026-12-31T09:00:00+01:00" }], "DUE_DATE_CONFLICT"],
      [[{ type: "update_task", taskId: foreignPrivate, title: "X" }], "TASK_NOT_FOUND"],
    ];

    for (const [actions, code] of badActions) {
      expectAgentError(() => propose(actions), code);
    }

    // Admin hat keinen Sonderzugriff.
    expectAgentError(() => propose([{ type: "update_task", taskId: own, title: "Admin" }], { userId: adminId }), "TASK_NOT_FOUND");
    expectAgentError(() => propose([{ type: "update_task", taskId: own, title: "X" }], { timezone: "Nirgendwo/Zone" }), "INVALID_TIMEZONE");

    // Zu viele Aktionen (Schema-Limit 20).
    const tooMany = Array.from({ length: 21 }, (_, index) => ({ type: "create_task", title: `Aufgabe ${index}` }));
    expectAgentError(() => propose(tooMany), "INVALID_ACTIONS");

    // Es darf kein Vorschlag gespeichert sein.
    expect(getRawDb().exec("SELECT COUNT(*) FROM agent_proposals")[0].values[0][0]).toBe(0);
    expect(getRawDb().exec("SELECT COUNT(*) FROM agent_proposal_actions")[0].values[0][0]).toBe(0);
    // Und nichts wurde verändert.
    expect(taskRow(own)?.title).toBe("Eigene");
    expect(taskRow(foreignPrivate)?.title).toBe("Fremd privat");
    expect(taskRow(child)?.title).toBe("Offener Schritt");
  });

  it("behandelt Abschluss-Sonderfälle: on_completion, rrule und erledigte Aufgaben", async () => {
    const onCompletion = insertTask({
      title: "Bei Abschluss",
      createdById: ownerId,
      recurrenceType: "on_completion",
      dueAt: new Date("2026-12-30T09:00:00.000Z"),
    });
    const next = "2027-01-05T09:00:00+01:00";
    const ocProposal = propose([
      { type: "complete_task", taskId: onCompletion, nextDueAt: next, comment: "  Erledigt mit neuem Termin  " },
    ]);
    expect(ocProposal.actions[0].changes).toEqual([
      { field: "dueAt", label: "Fällig am", before: "2026-12-30T09:00:00.000Z", after: "2027-01-05T08:00:00.000Z" },
    ]);
    expect(ocProposal.actions[0].effects.join(" ")).toContain("Nächste Fälligkeit");
    const ocRes = await confirm(ocProposal.id, { digest: ocProposal.digest, idempotencyKey: "oc-key-0001" });
    expect(ocRes.statusCode).toBe(200);
    const ocRow = taskRow(onCompletion)!;
    expect(ocRow.dueAt?.toISOString()).toBe("2027-01-05T08:00:00.000Z");
    expect(ocRow.isCompleted).toBe(false);
    expect(ocRow.lastCompletedAt).toBeTruthy();
    expect(ocRow.completedAt).toBeTruthy();
    expect(ocRes.json().proposal.result.updatedTasks[0].nextDueAt).toBe("2027-01-05T08:00:00.000Z");
    const ocEvent = getDb().select().from(taskEvents).where(eq(taskEvents.taskId, onCompletion)).all().find((e) => e.type === "completed");
    expect(ocEvent?.content).toBe("Erledigt mit neuem Termin");

    const recurring = insertTask({
      title: "Serie",
      createdById: ownerId,
      recurrenceType: "rrule",
      recurrenceRule: "FREQ=DAILY;COUNT=5",
      baseDate: new Date("2026-12-28T09:00:00.000Z"),
    });
    const recurringProposal = propose([{ type: "complete_task", taskId: recurring }]);
    expect(recurringProposal.actions[0].summary).toBe("Serie „Serie“ abschließen");
    expect(recurringProposal.actions[0].effects.join(" ")).toContain("Serienabschluss");
    expect(recurringProposal.actions[0].changes).toEqual([]);
    const recurringRes = await confirm(recurringProposal.id, { digest: recurringProposal.digest, idempotencyKey: "rrule-key-0001" });
    expect(recurringRes.statusCode).toBe(200);
    const recurringRow = taskRow(recurring)!;
    expect(recurringRow.isCompleted).toBe(false);
    expect(recurringRow.lastCompletedAt).toBeTruthy();
    expect(recurringRow.completedAt).toBeTruthy();
    expect(recurringRes.json().proposal.result.updatedTasks[0].nextDueAt).toBeTruthy();

    // Bereits erledigte Aufgabe wird abgelehnt.
    const done = insertTask({ title: "Schon fertig", createdById: ownerId, isCompleted: true, completedAt: new Date() });
    expectAgentError(() => propose([{ type: "complete_task", taskId: done }]), "TASK_ALREADY_COMPLETED");
  });

  it("sichert Fälligkeits-/Planungswarnungen und Serien-Fälligkeitsänderungen ab", async () => {
    const t = insertTask({
      title: "Serienaufgabe",
      createdById: ownerId,
      recurrenceType: "rrule",
      recurrenceRule: "FREQ=WEEKLY;BYDAY=MO",
      baseDate: new Date("2026-12-28T09:00:00.000Z"),
    });
    const dueNext = "2027-01-11T09:00:00+01:00";
    const update = propose([{ type: "update_task", taskId: t, dueAt: dueNext }]);
    expect(update.actions[0].changes).toEqual([
      { field: "dueAt", label: "Fällig am", before: "2026-12-28T09:00:00.000Z", after: dueNext },
    ]);
    expect(update.actions[0].effects.join(" ")).toContain("Basisdatum");
    const updateRes = await confirm(update.id, { digest: update.digest, idempotencyKey: "rrule-date-0001" });
    expect(updateRes.statusCode).toBe(200);
    expect(taskRow(t)?.baseDate?.toISOString()).toBe("2027-01-11T08:00:00.000Z");
    expect(taskRow(t)?.dueAt).toBeNull();

    // Aufgabe mit Fälligkeit vor dem geplanten Datum: Warnung, aber erlaubt.
    const plannedLate = insertTask({
      title: "Spät geplant",
      createdById: ownerId,
      dueAt: new Date("2026-12-29T09:00:00.000Z"),
    });
    const schedule = propose([{ type: "schedule_task", taskId: plannedLate, plannedDate: "2026-12-31" }]);
    expect(schedule.actions[0].effects).toContain("Geplantes Datum liegt nach der Fälligkeit.");
    const createLate = propose([
      { type: "create_task", title: "Neu spät", dueAt: "2026-12-29T09:00:00+01:00", plannedDate: "2026-12-31" },
    ]);
    expect(createLate.actions[0].effects).toContain("Geplantes Datum liegt nach der Fälligkeit.");
  });

  it("listet nur eigene Vorschläge und gibt keinen fremden Vorschlag heraus", async () => {
    const t = insertTask({ title: "Meine", createdById: ownerId });
    const proposal = propose([{ type: "update_task", taskId: t, title: "Neu" }]);
    const otherTask = insertTask({ title: "Fremde", createdById: otherId });
    const otherProposal = propose([{ type: "update_task", taskId: otherTask, title: "Neu" }], { userId: otherId });

    const ownList = await app.inject({ method: "GET", url: "/api/agent/proposals", headers: headers(ownerToken) });
    expect(ownList.statusCode).toBe(200);
    expect(ownList.json().items.map((item: { id: string }) => item.id)).toEqual([proposal.id]);

    const otherList = await app.inject({ method: "GET", url: "/api/agent/proposals", headers: headers(otherToken) });
    expect(otherList.json().items.map((item: { id: string }) => item.id)).toEqual([otherProposal.id]);

    expect((await app.inject({ method: "GET", url: "/api/agent/proposals", headers: {} })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: `/api/agent/proposals/${proposal.id}`, headers: headers(adminToken) })).statusCode).toBe(404);

    const list = listAgentProposals(ownerId);
    expect(list.items).toHaveLength(1);
    expect(list.items[0].id).toBe(proposal.id);
    expect(getAgentProposal(ownerId, proposal.id).digest).toBe(proposal.digest);
    expect(() => getAgentProposal(ownerId, otherProposal.id)).toThrowError(AgentToolError);
    expect(() => confirmAgentProposal(ownerId, otherProposal.id, { digest: otherProposal.digest })).toThrowError(AgentToolError);
  });
});
