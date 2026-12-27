import { FastifyInstance } from "fastify";
import { z } from "zod";
import { authGuard } from "../../middleware/auth.hooks.js";
import {
  createVaultEntry,
  getVaultEntry,
  getVaultHistory,
  getVaultStatus,
  listVaultEntries,
  rebuildUserVaultIndex,
  searchVault,
  VAULT_ENTRY_KINDS,
} from "./vault.service.js";
import {
  abortVaultMigration,
  cleanupMigratedLegacyData,
  getVaultMigrationStatus,
  setVaultMigrationMode,
  startVaultMigration,
} from "./vault.migration.js";
import { verifyVaultIntegrity } from "./vault.store.js";

/**
 * Vault-API. Alle Endpunkte sind ausschließlich an die angemeldete Sitzung
 * gebunden: die Nutzer-ID kommt immer aus `request.user`, nie aus Parametern
 * oder Body. Es gibt bewusst keine Admin-Variante und keine `scope=all`-Sicht.
 */

const entryKindSchema = z.enum(VAULT_ENTRY_KINDS);

const listEntriesQuery = z.object({
  kind: entryKindSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

const createEntrySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("note"),
    title: z.string().trim().min(1).max(300).optional(),
    body: z.string().max(100_000).default(""),
  }),
  z.object({
    kind: z.literal("journal_entry"),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).max(10),
    text: z.string().max(100_000).default(""),
  }),
  z.object({
    kind: z.literal("meditation"),
    startedAt: z.string().datetime({ offset: true }).optional(),
    durationSec: z.number().int().min(0).max(86_400).optional(),
    note: z.string().max(100_000).optional(),
    concentration: z.number().int().min(1).max(5).nullable().optional(),
  }),
]);

const searchQuery = z.object({
  q: z.string().trim().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const gitLogQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const migrationSettingsSchema = z.object({
  mode: z.enum(["manual", "auto"]),
});

export async function vaultRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authGuard);

  app.get("/status", async (request) => {
    const user = request.user as { id: string };
    return getVaultStatus(user.id);
  });

  app.get("/entries", async (request) => {
    const user = request.user as { id: string };
    const query = listEntriesQuery.parse(request.query ?? {});
    return listVaultEntries(user.id, query);
  });

  app.post("/entries", async (request, reply) => {
    const user = request.user as { id: string };
    const input = createEntrySchema.parse(request.body ?? {});
    const entry = await createVaultEntry(user.id, input);
    return reply.status(201).send(entry);
  });

  app.get("/entries/:kind/:id", async (request, reply) => {
    const user = request.user as { id: string };
    const { kind, id } = request.params as { kind: string; id: string };
    const entry = getVaultEntry(user.id, kind, id);
    if (!entry) {
      return reply.status(404).send({ error: { code: "VAULT_ENTRY_NOT_FOUND", message: "Vault-Eintrag nicht gefunden." } });
    }
    return entry;
  });

  app.get("/search", async (request) => {
    const user = request.user as { id: string };
    const query = searchQuery.parse(request.query ?? {});
    const results = await searchVault(user.id, query.q, query.limit);
    return { query: query.q, results };
  });

  app.post("/index/rebuild", async (request) => {
    const user = request.user as { id: string };
    return rebuildUserVaultIndex(user.id);
  });

  app.post("/verify", async (request) => {
    const user = request.user as { id: string };
    return verifyVaultIntegrity(user.id);
  });

  app.get("/git/log", async (request) => {
    const user = request.user as { id: string };
    const query = gitLogQuery.parse(request.query ?? {});
    return { commits: await getVaultHistory(user.id, query.limit) };
  });

  app.get("/migration/status", async (request) => {
    const user = request.user as { id: string };
    return getVaultMigrationStatus(user.id);
  });

  app.put("/migration/settings", async (request) => {
    const user = request.user as { id: string };
    const input = migrationSettingsSchema.parse(request.body ?? {});
    return setVaultMigrationMode(user.id, input.mode);
  });

  app.post("/migration/run", async (request, reply) => {
    const user = request.user as { id: string };
    const run = startVaultMigration(user.id);
    return reply.status(202).send({ run });
  });

  app.post("/migration/abort", async (request) => {
    const user = request.user as { id: string };
    return { aborted: abortVaultMigration(user.id) };
  });

  app.post("/migration/cleanup", async (request) => {
    const user = request.user as { id: string };
    return cleanupMigratedLegacyData(user.id);
  });
}
