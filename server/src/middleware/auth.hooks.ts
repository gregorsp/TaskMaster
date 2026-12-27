import { FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { users } from "../db/schema.js";

export async function authGuard(request: FastifyRequest, reply: FastifyReply) {
  try {
    const payload = await request.jwtVerify<{ id: string; type?: string; tv?: number }>();
    if (!payload?.id || payload.type === "refresh") throw new Error("Not an access token");

    // Rollen und Existenz nicht aus dem Token-Snapshot übernehmen: Eine
    // Demotion oder Löschung soll sofort greifen, nicht erst nach Ablauf des
    // Access-Tokens.
    let row: { id: string; isAdmin: boolean; tokenVersion?: number } | undefined;
    try {
      row = getDb()
        .select({ id: users.id, isAdmin: users.isAdmin, tokenVersion: users.tokenVersion })
        .from(users)
        .where(eq(users.id, payload.id))
        .get();
    } catch (error) {
      // Upgrade-Pfad: Im Maintenance-Modus kann die DB noch vor Migration 0023
      // stehen. Dann bleibt die Rollenprüfung aktiv, nur der Token-Vergleich
      // entfällt, bis der Admin die Migration angestoßen hat.
      if (!String((error as Error).message).includes("token_version")) throw error;
      row = getDb()
        .select({ id: users.id, isAdmin: users.isAdmin })
        .from(users)
        .where(eq(users.id, payload.id))
        .get();
    }
    if (!row) throw new Error("User not found");
    if (typeof row.tokenVersion === "number" && (payload.tv ?? 0) !== row.tokenVersion) {
      throw new Error("Invalid session");
    }

    request.user = { id: row.id, isAdmin: row.isAdmin };
  } catch {
    return reply.status(401).send({ error: { code: "UNAUTHORIZED", message: "Invalid or expired token" } });
  }
}

export async function adminGuard(request: FastifyRequest, reply: FastifyReply) {
  const payload = request.user as { id: string; isAdmin: boolean };
  if (!payload?.isAdmin) {
    return reply.status(403).send({ error: { code: "FORBIDDEN", message: "Admin access required" } });
  }
}
