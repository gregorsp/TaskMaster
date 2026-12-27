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
    const row = getDb()
      .select({ id: users.id, isAdmin: users.isAdmin, tokenVersion: users.tokenVersion })
      .from(users)
      .where(eq(users.id, payload.id))
      .get();
    if (!row || (payload.tv ?? 0) !== row.tokenVersion) throw new Error("Invalid session");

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
