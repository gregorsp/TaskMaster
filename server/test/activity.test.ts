import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { scrypt, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { v7 as uuid } from "uuid";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { getDb, initDb } from "../src/db/client.js";
import { knowledgeJobs, notes, recordings, transcriptionJobs, users } from "../src/db/schema.js";
import { resetLoginThrottle } from "../src/lib/loginThrottle.js";
import { authGuard } from "../src/middleware/auth.hooks.js";
import { configureVaultRootForTests } from "../src/modules/vault/vault.paths.js";
import { writeEntityRegistry } from "../src/modules/entities/entity.registry.js";
import { emptyAnalysisState, emptyRegistry, type EntityAnalysisRun } from "../src/modules/entities/entity.types.js";
import {
  beginUserActivity,
  clearUserActivities,
  endUserActivity,
  getUserActivities,
  resetUserActivitiesForTests,
  USER_ACTIVITY_BUSY_CODE,
  USER_ACTIVITY_BUSY_MESSAGE,
  UserActivityBusyError,
  withUserActivity,
} from "../src/modules/activity/activity.service.js";

const PASSWORD = "activity12345";

let app: FastifyInstance;
let vaultRoot: string;
let ownerId: string;
let otherId: string;
let ownerToken: string;
let otherToken: string;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString("hex")}`)));
  });
}

function headers(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function seedUser(username: string): Promise<string> {
  const id = uuid();
  const salt = randomBytes(16).toString("hex");
  getDb()
    .insert(users)
    .values({
      id,
      username,
      email: `${username}@activity.test`,
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: username,
      createdAt: new Date(),
    })
    .run();
  return id;
}

async function login(email: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().accessToken as string;
}

async function fetchActivities(token: string, query = "") {
  const res = await app.inject({
    method: "GET",
    url: `/api/activity${query}`,
    headers: headers(token),
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().activities as Array<{ key: string; area: string; label: string; startedAt: string }>;
}

function seedKnowledgeJob(
  userId: string,
  kind: string,
  status: string,
  createdAt: Date,
  targetKey = `src:${uuid()}`
): void {
  getDb()
    .insert(knowledgeJobs)
    .values({
      id: uuid(),
      userId,
      kind,
      targetKey,
      status,
      createdAt,
      updatedAt: createdAt,
      startedAt: status === "running" ? createdAt : null,
    })
    .run();
}

/** Legt eine Audio-Notiz samt Aufnahme und Transkriptionsjob direkt in der DB an. */
function seedTranscriptionJob(userId: string, status: string, createdAt: Date): string {
  const noteId = uuid();
  const recordingId = uuid();
  getDb()
    .insert(notes)
    .values({ id: noteId, userId, kind: "audio", title: "Aufnahme", createdAt, updatedAt: createdAt })
    .run();
  getDb()
    .insert(recordings)
    .values({
      id: recordingId,
      userId,
      ownerType: "note",
      ownerId: noteId,
      filename: "audio.ogg",
      mimeType: "audio/ogg",
      startedAt: createdAt,
      createdAt,
    })
    .run();
  getDb()
    .insert(transcriptionJobs)
    .values({
      id: uuid(),
      recordingId,
      userId,
      status,
      createdAt,
      updatedAt: createdAt,
    })
    .run();
  return recordingId;
}

function makeRun(overrides: Partial<EntityAnalysisRun> = {}): EntityAnalysisRun {
  return {
    id: uuid(),
    mode: "backfill",
    queue: ["raw/notes/2026/note-a.md"],
    total: 5,
    processed: 2,
    failed: 0,
    currentPath: "raw/notes/2026/note-a.md",
    startedAt: "2026-11-01T10:00:00.000Z",
    provider: "gwdg",
    model: null,
    cancelRequested: false,
    ...overrides,
  };
}

function seedEntityAnalysis(userId: string, state: "idle" | "running" | "paused" | "completed", run: EntityAnalysisRun | null) {
  const base = emptyRegistry();
  writeEntityRegistry(userId, {
    ...base,
    analysis: {
      ...emptyAnalysisState(),
      state,
      run,
      pauseReason: state === "paused" ? "budget" : null,
      lastCompletedAt: state === "completed" ? "2026-11-01T11:00:00.000Z" : null,
    },
  });
}

beforeAll(async () => {
  vaultRoot = mkdtempSync(path.join(os.tmpdir(), "taskmaster-activity-"));
  configureVaultRootForTests(vaultRoot);
  app = await buildApp();
  // Nur für den Test: eine Route, die den Bereichs-Konflikt auslöst, damit die
  // 409-Übersetzung durch den globalen Error-Handler geprüft werden kann.
  app.get("/api/_test/activity-conflict", { preHandler: authGuard }, async (request) => {
    const userId = (request.user as { id: string }).id;
    return withUserActivity(
      userId,
      { key: "test:outer", area: "wiki", label: "Äußere Wiki-Aktion" },
      () =>
        withUserActivity(userId, { key: "test:inner", area: "wiki", label: "Innere Wiki-Aktion" }, async () => ({
          ok: true,
        }))
    );
  });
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
  resetUserActivitiesForTests();
  configureVaultRootForTests(vaultRoot);
  try {
    rmSync(vaultRoot, { recursive: true, force: true });
  } catch {
    // Windows kann Dateien kurz halten.
  }
  mkdirSync(vaultRoot, { recursive: true });
  ownerId = await seedUser("activity_owner");
  otherId = await seedUser("activity_other");
  ownerToken = await login("activity_owner@activity.test");
  otherToken = await login("activity_other@activity.test");
});

describe("Aktivitätsstatus (GET /api/activity)", () => {
  it("verlangt Login und liefert anfangs eine leere Liste", async () => {
    const unauth = await app.inject({ method: "GET", url: "/api/activity" });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().error.code).toBe("UNAUTHORIZED");
    expect(unauth.json().activities).toBeUndefined();

    expect(await fetchActivities(ownerToken)).toEqual([]);
    expect(await fetchActivities(otherToken)).toEqual([]);
  });

  it("zeigt laufende In-Memory-Aktivitäten über die API und räumt sie danach ab", async () => {
    const during = await withUserActivity(
      ownerId,
      { key: "wiki:compile", area: "wiki", label: "Wiki wird kompiliert" },
      async () => {
        // Während der Operation sichtbar – auch für einen parallelen Abruf.
        expect(getUserActivities(ownerId)).toHaveLength(1);
        return fetchActivities(ownerToken);
      }
    );
    expect(during).toHaveLength(1);
    expect(during[0]).toMatchObject({ key: "wiki:compile", area: "wiki", label: "Wiki wird kompiliert" });
    expect(Number.isNaN(Date.parse(during[0].startedAt))).toBe(false);

    // Nach dem Ende ist der Bereich wieder frei.
    expect(await fetchActivities(ownerToken)).toEqual([]);
    expect(getUserActivities(ownerId)).toEqual([]);

    // Auch ein Wurf innerhalb der Operation räumt zuverlässig auf.
    await expect(
      withUserActivity(ownerId, { key: "reflection:fail", area: "reflection", label: "Reflexion" }, async () => {
        throw new Error("kaputt");
      })
    ).rejects.toThrow("kaputt");
    expect(getUserActivities(ownerId)).toEqual([]);
    expect(await fetchActivities(ownerToken)).toEqual([]);
  });

  it("erlaubt pro Bereich nur eine In-Memory-Aktivität, aber verschiedene Bereiche parallel", async () => {
    beginUserActivity(ownerId, { key: "wiki:a", area: "wiki", label: "Wiki A" });
    expect(() => beginUserActivity(ownerId, { key: "wiki:b", area: "wiki", label: "Wiki B" })).toThrow(
      UserActivityBusyError
    );

    // Fehlerdetails für den globalen Error-Handler.
    try {
      beginUserActivity(ownerId, { key: "wiki:b", area: "wiki", label: "Wiki B" });
      throw new Error("erwarteter Konflikt blieb aus");
    } catch (err) {
      expect(err).toBeInstanceOf(UserActivityBusyError);
      expect((err as UserActivityBusyError).statusCode).toBe(409);
      expect((err as UserActivityBusyError).code).toBe(USER_ACTIVITY_BUSY_CODE);
      expect((err as UserActivityBusyError).message).toBe(USER_ACTIVITY_BUSY_MESSAGE);
    }

    // Andere Bereiche laufen parallel.
    beginUserActivity(ownerId, { key: "entities:a", area: "entities", label: "Entitäten" });
    beginUserActivity(ownerId, { key: "reflection:a", area: "reflection", label: "Reflexion" });
    expect(getUserActivities(ownerId).map((activity) => activity.area)).toEqual(["wiki", "entities", "reflection"]);

    // Ein Konflikt darf die bestehende Aktivität nicht verändern oder entfernen.
    await expect(
      withUserActivity(ownerId, { key: "wiki:b", area: "wiki", label: "Wiki B" }, async () => "nie")
    ).rejects.toBeInstanceOf(UserActivityBusyError);
    expect(getUserActivities(ownerId).find((activity) => activity.area === "wiki")?.key).toBe("wiki:a");

    endUserActivity(ownerId, "wiki:a");
    endUserActivity(ownerId, "entities:a");
    endUserActivity(ownerId, "reflection:a");
    endUserActivity(ownerId, "gibt-es-nicht");
    expect(getUserActivities(ownerId)).toEqual([]);

    // Auch derselbe Schlüssel schützt nicht vor dem Bereichs-Konflikt: Zwei
    // gleichzeitige Requests derselben Operation (z. B. Reflexions-Chat von
    // zwei Geräten) dürfen nicht parallel laufen.
    const sameKey = await withUserActivity(
      ownerId,
      { key: "suggestions:same", area: "suggestions", label: "Vorschläge" },
      async () => {
        expect(() =>
          beginUserActivity(ownerId, { key: "suggestions:same", area: "suggestions", label: "Nochmal" })
        ).toThrow(UserActivityBusyError);
        await expect(
          withUserActivity(ownerId, { key: "suggestions:same", area: "suggestions", label: "Nochmal" }, async () => "nie")
        ).rejects.toBeInstanceOf(UserActivityBusyError);
        return getUserActivities(ownerId);
      }
    );
    expect(sameKey).toHaveLength(1);
    expect(sameKey[0].label).toBe("Vorschläge");
    expect(getUserActivities(ownerId)).toEqual([]);
  });

  it("übersetzt den Bereichs-Konflikt über den globalen Error-Handler in 409 USER_ACTIVITY_BUSY", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/_test/activity-conflict",
      headers: headers(ownerToken),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: {
        code: "USER_ACTIVITY_BUSY",
        message: "In diesem Bereich verarbeitet dein Konto bereits etwas. Bitte warte, bis es fertig ist.",
      },
    });
    // Die äußere Aktivität wurde trotz des Fehlers abgeräumt.
    expect(getUserActivities(ownerId)).toEqual([]);
  });

  it("leitet Wissensjobs ab: task_suggestions → suggestions, andere Arten → wiki (nur pending/running)", async () => {
    const t0 = new Date("2026-11-01T09:00:00.000Z");
    const t1 = new Date("2026-11-01T09:05:00.000Z");
    const t2 = new Date("2026-11-01T09:10:00.000Z");

    // Abgeschlossene/fehlgeschlagene Jobs sind keine laufende Verarbeitung.
    seedKnowledgeJob(ownerId, "distillate", "done", t0);
    seedKnowledgeJob(ownerId, "wiki", "failed", t0);
    expect(await fetchActivities(ownerToken)).toEqual([]);

    seedKnowledgeJob(ownerId, "distillate", "running", t1);
    seedKnowledgeJob(ownerId, "wiki", "running", t2);
    seedKnowledgeJob(ownerId, "distillate", "pending", t0);
    seedKnowledgeJob(ownerId, "wiki", "pending", t0);
    seedKnowledgeJob(ownerId, "wiki", "pending", t0);
    seedKnowledgeJob(ownerId, "task_suggestions", "pending", t2);

    const activities = await fetchActivities(ownerToken);
    expect(activities).toHaveLength(2);
    expect(activities[0]).toEqual({
      key: "derived:knowledge:wiki",
      area: "wiki",
      label: "Wissensbasis: 2 laufend, 3 wartend",
      startedAt: t0.toISOString(),
    });
    expect(activities[1]).toEqual({
      key: "derived:knowledge:suggestions",
      area: "suggestions",
      label: "To-do-Vorschläge werden erzeugt (1 wartend)",
      startedAt: t2.toISOString(),
    });

    // Nur laufende oder nur wartende Jobs werden sauber benannt.
    getDb().delete(knowledgeJobs).run();
    seedKnowledgeJob(ownerId, "distillate", "running", t1);
    const onlyRunning = await fetchActivities(ownerToken);
    expect(onlyRunning).toHaveLength(1);
    expect(onlyRunning[0]).toMatchObject({ area: "wiki", label: "Wissensbasis: 1 laufend" });

    getDb().delete(knowledgeJobs).run();
    seedKnowledgeJob(ownerId, "task_suggestions", "running", t1);
    const onlySuggestions = await fetchActivities(ownerToken);
    expect(onlySuggestions).toHaveLength(1);
    expect(onlySuggestions[0]).toMatchObject({
      area: "suggestions",
      label: "To-do-Vorschläge werden erzeugt (1 laufend)",
    });
  });

  it("leitet Transkriptionsjobs ab (pending/claimed/running) und ignoriert done/failed", async () => {
    const t0 = new Date("2026-11-01T08:00:00.000Z");
    const t1 = new Date("2026-11-01T08:01:00.000Z");
    const t2 = new Date("2026-11-01T08:02:00.000Z");

    seedTranscriptionJob(ownerId, "done", t0);
    seedTranscriptionJob(ownerId, "failed", t0);
    expect(await fetchActivities(ownerToken)).toEqual([]);

    seedTranscriptionJob(ownerId, "pending", t1);
    seedTranscriptionJob(ownerId, "claimed", t2);
    seedTranscriptionJob(ownerId, "running", t2);

    const activities = await fetchActivities(ownerToken);
    expect(activities).toHaveLength(1);
    expect(activities[0]).toEqual({
      key: "derived:transcription:jobs",
      area: "transcription",
      label: "Transkription läuft (3)",
      startedAt: t1.toISOString(),
    });
  });

  it("leitet die Entitätsanalyse aus der Registry ab; pausierte/abgeschlossene Läufe sind nicht aktiv", async () => {
    // Keine Registry: keine abgeleitete Aktivität.
    expect(await fetchActivities(ownerToken)).toEqual([]);

    seedEntityAnalysis(ownerId, "running", makeRun({ processed: 2, total: 5 }));
    let activities = await fetchActivities(ownerToken);
    expect(activities).toHaveLength(1);
    expect(activities[0]).toEqual({
      key: "derived:entities:analysis",
      area: "entities",
      label: "Entitätsanalyse läuft (2/5)",
      startedAt: "2026-11-01T10:00:00.000Z",
    });

    // Pausiert: Der Run bleibt für die Fortsetzung erhalten, ist aber keine
    // laufende Verarbeitung.
    seedEntityAnalysis(ownerId, "paused", makeRun({ processed: 2, total: 5 }));
    expect(await fetchActivities(ownerToken)).toEqual([]);

    seedEntityAnalysis(ownerId, "completed", null);
    expect(await fetchActivities(ownerToken)).toEqual([]);

    // Laufender Zustand ohne Run-Details: generischer Label-Fallback.
    seedEntityAnalysis(ownerId, "running", null);
    activities = await fetchActivities(ownerToken);
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({ area: "entities", label: "Entitätsanalyse läuft" });
  });

  it("unterdrückt abgeleitete Dubletten, solange eine In-Memory-Aktivität desselben Bereichs läuft", async () => {
    const t0 = new Date("2026-11-01T09:00:00.000Z");
    seedKnowledgeJob(ownerId, "wiki", "running", t0);
    seedKnowledgeJob(ownerId, "task_suggestions", "pending", t0);
    seedTranscriptionJob(ownerId, "pending", t0);

    const during = await withUserActivity(
      ownerId,
      { key: "wiki:compile", area: "wiki", label: "Wiki wird kompiliert" },
      async () => fetchActivities(ownerToken)
    );
    // In-Memory-Wiki gewinnt; suggestions + transcription bleiben abgeleitet.
    expect(during.map((activity) => activity.area)).toEqual(["wiki", "suggestions", "transcription"]);
    expect(during[0]).toMatchObject({ key: "wiki:compile", label: "Wiki wird kompiliert" });
    expect(during.some((activity) => activity.key === "derived:knowledge:wiki")).toBe(false);

    // Nach dem Ende erscheint wieder die abgeleitete Wiki-Aktivität.
    const after = await fetchActivities(ownerToken);
    expect(after.map((activity) => activity.area)).toEqual(["wiki", "suggestions", "transcription"]);
    expect(after[0]).toMatchObject({ key: "derived:knowledge:wiki", label: "Wissensbasis: 1 laufend" });
  });

  it("isoliert Aktivitäten strikt pro Eigentümer (In-Memory und abgeleitet)", async () => {
    const t0 = new Date("2026-11-01T09:00:00.000Z");
    // Aktivitäten des anderen Nutzers anlegen – sie dürfen beim Eigentümer
    // nicht auftauchen und umgekehrt.
    beginUserActivity(otherId, { key: "other:reflection", area: "reflection", label: "Fremde Reflexion" });
    seedKnowledgeJob(otherId, "distillate", "running", t0);
    seedTranscriptionJob(otherId, "running", t0);
    seedEntityAnalysis(otherId, "running", makeRun({ processed: 1, total: 2 }));

    expect(await fetchActivities(ownerToken)).toEqual([]);
    // Auch ein manipulierter Query-Parameter öffnet keine Fremdsicht.
    expect(await fetchActivities(ownerToken, `?userId=${otherId}`)).toEqual([]);

    const otherActivities = await fetchActivities(otherToken);
    expect(otherActivities.map((activity) => activity.area).sort()).toEqual([
      "entities",
      "reflection",
      "transcription",
      "wiki",
    ]);

    // Eigene Aktivität parallel zum anderen Nutzer im selben Bereich erlaubt
    // (Exklusivität gilt je Nutzer und Bereich).
    beginUserActivity(ownerId, { key: "owner:reflection", area: "reflection", label: "Eigene Reflexion" });
    const own = await fetchActivities(ownerToken);
    expect(own).toEqual([
      expect.objectContaining({ key: "owner:reflection", area: "reflection", label: "Eigene Reflexion" }),
    ]);
    // Fremde In-Memory-Aktivität bleibt unberührt.
    expect(getUserActivities(otherId).some((activity) => activity.key === "other:reflection")).toBe(true);

    // clearUserActivities betrifft nur den angegebenen Nutzer.
    clearUserActivities(ownerId);
    expect(getUserActivities(ownerId)).toEqual([]);
    expect(getUserActivities(otherId).some((activity) => activity.key === "other:reflection")).toBe(true);
  });
});
