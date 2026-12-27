import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { scrypt, randomBytes } from "node:crypto";
import { v7 as uuid } from "uuid";
import { migrate } from "drizzle-orm/sql-js/migrator";
import { buildApp } from "../src/app.js";
import { closeDb, getDb, getRawDb, initDb } from "../src/db/client.js";
import { users } from "../src/db/schema.js";

const PASSWORD = "migrationpass123";
let app: FastifyInstance;

function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, k) => (err ? reject(err) : resolve(salt + ":" + k.toString("hex"))));
  });
}

beforeAll(async () => {
  await initDb();
  migrate(getDb(), { migrationsFolder: "./src/db/migrations" });

  const salt = randomBytes(16).toString("hex");
  getDb()
    .insert(users)
    .values({
      id: uuid(),
      username: "mig_admin",
      email: "mig_admin@test.com",
      passwordHash: await hashPassword(PASSWORD, salt),
      displayName: "Migration Admin",
      isAdmin: true,
      createdAt: new Date(),
    })
    .run();

  // Simuliere eine produktive DB auf Schema 20 (vor Phase 1/2), die im
  // Maintenance-Modus auf die Migration wartet.
  getRawDb().run("DROP TABLE IF EXISTS user_ai_keys");
  getRawDb().run("DROP TABLE IF EXISTS ai_jobs");
  getRawDb().run("DROP TABLE IF EXISTS ai_daily_usage");
  getRawDb().run("ALTER TABLE users DROP COLUMN token_version");
  getRawDb().run("UPDATE app_meta SET value = '20' WHERE key = 'schema_version'");

  app = await buildApp({ migrationMode: true });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe("Maintenance-Modus mit altem Schema", () => {
  it("erlaubt Admin-Login und Migrationsstatus auch ohne neue Spalten/Tabellen", async () => {
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "mig_admin@test.com", password: PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    const token = login.json().accessToken as string;
    expect(login.json().user.isAdmin).toBe(true);

    const status = await app.inject({
      method: "GET",
      url: "/api/migration/status",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json().migrationRequired).toBe(true);
  });
});
