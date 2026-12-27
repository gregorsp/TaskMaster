import "@fastify/jwt";

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { id: string; isAdmin?: boolean; type?: string; tv?: number };
    user: { id: string; isAdmin: boolean };
  }
}
