import { FastifyInstance } from "fastify";
import { registerSchema, loginSchema } from "./auth.schema.js";
import {
  registerUser, authenticateUser, getUserById, getUserAuthState, revokeSessions, updateCurrentUser, changePassword,
  getCurrentUserCapacity, updateCurrentUserCapacity, updateCurrentUserHabitConfirm,
  updateCurrentUserTranscriptionLanguage, updateCurrentUserDefaultPrivate, updateCurrentUserPomodoroSettings,
} from "./auth.service.js";
import { authGuard } from "../../middleware/auth.hooks.js";
import { config } from "../../config.js";
import { z } from "zod";
import { saveProfilePicture, deleteProfilePictureFiles, getProfilePictureUrl } from "./profile.service.js";
import { getDb } from "../../db/client.js";
import { users } from "../../db/schema.js";
import { eq } from "drizzle-orm";
import { capacitySchema } from "../../lib/capacity.js";
import { pomodoroSettingsSchema } from "../../lib/pomodoro.js";
import { checkLoginAllowed, recordLoginFailure, recordLoginSuccess } from "../../lib/loginThrottle.js";
import { clearUserAiKey, saveUserAiKey, setDefaultAiProvider } from "../ai/keyStore.js";
import { listProviderModels, saveModelPreferences } from "../ai/models.js";

const updateProfileSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  email: z.string().email().max(255).optional(),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(128),
});

const updateCapacitySchema = z.object({
  capacity: capacitySchema.nullable(),
});

const updateHabitConfirmSchema = z.object({
  confirmHabitCompletion: z.boolean(),
});

const updateTranscriptionLanguageSchema = z.object({
  transcriptionLanguage: z.enum(["de", "en", "auto"]),
});

const updateDefaultPrivateSchema = z.object({
  defaultPrivate: z.boolean(),
});

const aiProviderSchema = z.enum(["gwdg", "gemini", "deepseek"]);

const updateAiKeySchema = z.object({
  provider: aiProviderSchema,
  key: z.string().min(8).max(512),
});

const updateAiProviderSchema = z.object({
  provider: aiProviderSchema,
});

const aiModelsQuerySchema = z.object({
  provider: aiProviderSchema,
  refresh: z.enum(["1", "true", "0", "false"]).optional(),
});

const updateAiModelsSchema = z
  .object({
    provider: aiProviderSchema,
    model: z.string().trim().min(1).max(200).nullable().optional(),
    toolModel: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .refine((value) => value.model !== undefined || value.toolModel !== undefined, {
    message: "Mindestens eines der Felder model oder toolModel angeben.",
  });

export async function authRoutes(app: FastifyInstance) {
  app.post("/register", async (request, reply) => {
    const input = registerSchema.parse(request.body);
    const user = await registerUser(input);
    return reply.status(201).send({ user });
  });

  app.post("/login", async (request, reply) => {
    const input = loginSchema.parse(request.body);
    const throttle = checkLoginAllowed(input.email, request.ip);
    if (!throttle.allowed) {
      reply.header("Retry-After", String(throttle.retryAfterSec));
      return reply.status(429).send({
        error: {
          code: "RATE_LIMITED",
          message: "Zu viele fehlgeschlagene Anmeldeversuche. Bitte später erneut versuchen.",
        },
      });
    }

    let auth: Awaited<ReturnType<typeof authenticateUser>>;
    try {
      auth = await authenticateUser(input.email, input.password);
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 401) {
        recordLoginFailure(input.email, request.ip);
      }
      throw err;
    }
    recordLoginSuccess(input.email);
    const { user, tokenVersion } = auth;

    const accessToken = app.jwt.sign(
      { id: user.id, isAdmin: user.isAdmin, tv: tokenVersion },
      { expiresIn: config.accessTtl },
    );
    const refreshToken = app.jwt.sign(
      { id: user.id, type: "refresh", tv: tokenVersion },
      { expiresIn: config.refreshTtl },
    );

    reply.setCookie("refreshToken", refreshToken, {
      httpOnly: true,
      sameSite: "lax",
      secure: config.isProd,
      path: "/api/auth/refresh",
      maxAge: 7 * 24 * 60 * 60,
    });

    return reply.send({ accessToken, user });
  });

  app.post("/refresh", async (request, reply) => {
    const token = request.cookies?.refreshToken;
    if (!token) {
      return reply.status(401).send({ error: { code: "NO_REFRESH_TOKEN", message: "No refresh token provided" } });
    }

    try {
      const payload = await app.jwt.verify<{ id: string; type: string; tv?: number }>(token);
      if (payload.type !== "refresh") {
        return reply.status(401).send({ error: { code: "INVALID_REFRESH_TOKEN", message: "Invalid refresh token" } });
      }

      const user = await getUserById(payload.id);
      const auth = getUserAuthState(payload.id);
      if (!user || !auth) {
        reply.clearCookie("refreshToken", { path: "/api/auth/refresh" });
        return reply.status(401).send({ error: { code: "USER_NOT_FOUND", message: "User not found" } });
      }
      if ((payload.tv ?? 0) !== auth.tokenVersion) {
        reply.clearCookie("refreshToken", { path: "/api/auth/refresh" });
        return reply.status(401).send({ error: { code: "INVALID_REFRESH_TOKEN", message: "Refresh token revoked" } });
      }

      const accessToken = app.jwt.sign(
        { id: user.id, isAdmin: user.isAdmin, tv: auth.tokenVersion },
        { expiresIn: config.accessTtl },
      );

      return reply.send({ accessToken, user });
    } catch {
      return reply.status(401).send({ error: { code: "INVALID_REFRESH_TOKEN", message: "Invalid refresh token" } });
    }
  });

  app.post("/logout", { preHandler: authGuard }, async (request, reply) => {
    const authUser = request.user as { id: string; isAdmin: boolean };
    revokeSessions(authUser.id);
    reply.clearCookie("refreshToken", { path: "/api/auth/refresh" });
    return reply.send({ ok: true });
  });

  app.get("/me", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const user = await getUserById(authUser.id);
    if (!user) {
      return reply.status(404).send({ error: { code: "USER_NOT_FOUND", message: "User not found" } });
    }
    return reply.send({ user });
  });

  app.put("/me", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const input = updateProfileSchema.parse(request.body);

    try {
      const user = await updateCurrentUser(authUser.id, input);
      return reply.send({ user });
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply.status(e.statusCode || 400).send({ error: { code: e.code || "UPDATE_FAILED", message: e.message } });
    }
  });

  app.put("/me/password", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const input = changePasswordSchema.parse(request.body);

    try {
      await changePassword(authUser.id, input.currentPassword, input.newPassword);
      return reply.send({ ok: true });
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply.status(e.statusCode || 400).send({ error: { code: e.code || "PASSWORD_CHANGE_FAILED", message: e.message } });
    }
  });

  app.get("/me/capacity", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    try {
      return reply.send({ capacity: getCurrentUserCapacity(authUser.id) });
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply.status(e.statusCode || 500).send({ error: { code: e.code || "INTERNAL_ERROR", message: e.message } });
    }
  });

  app.put("/me/capacity", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const input = updateCapacitySchema.parse(request.body);

    try {
      return reply.send({ capacity: updateCurrentUserCapacity(authUser.id, input.capacity) });
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply.status(e.statusCode || 500).send({ error: { code: e.code || "UPDATE_FAILED", message: e.message } });
    }
  });

  app.put("/me/habit-confirm", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const input = updateHabitConfirmSchema.parse(request.body);

    try {
      return reply.send({ user: await updateCurrentUserHabitConfirm(authUser.id, input.confirmHabitCompletion) });
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply.status(e.statusCode || 500).send({ error: { code: e.code || "UPDATE_FAILED", message: e.message } });
    }
  });

  app.put("/me/pomodoro-settings", { preHandler: authGuard }, async (request) => {
    const { user: authUser } = request as { user: { id: string } };
    return { user: updateCurrentUserPomodoroSettings(authUser.id, pomodoroSettingsSchema.parse(request.body)) };
  });

  app.put("/me/transcription-language", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const input = updateTranscriptionLanguageSchema.parse(request.body);

    try {
      return reply.send({
        user: updateCurrentUserTranscriptionLanguage(authUser.id, input.transcriptionLanguage),
      });
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply.status(e.statusCode || 500).send({ error: { code: e.code || "UPDATE_FAILED", message: e.message } });
    }
  });

  app.put("/me/default-private", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const input = updateDefaultPrivateSchema.parse(request.body);

    try {
      return reply.send({ user: updateCurrentUserDefaultPrivate(authUser.id, input.defaultPrivate) });
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply.status(e.statusCode || 500).send({ error: { code: e.code || "UPDATE_FAILED", message: e.message } });
    }
  });

  app.put("/me/ai-key", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const input = updateAiKeySchema.parse(request.body);

    try {
      saveUserAiKey(authUser.id, input.provider, input.key);
      const user = await getUserById(authUser.id);
      return reply.send({ user });
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply.status(e.statusCode || 500).send({ error: { code: e.code || "UPDATE_FAILED", message: e.message } });
    }
  });

  app.delete("/me/ai-key", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const input = z.object({ provider: aiProviderSchema.optional() }).parse(request.query ?? {});

    try {
      clearUserAiKey(authUser.id, input.provider ?? null);
      return reply.send({ user: await getUserById(authUser.id) });
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply.status(e.statusCode || 500).send({ error: { code: e.code || "UPDATE_FAILED", message: e.message } });
    }
  });

  app.put("/me/ai-provider", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const input = updateAiProviderSchema.parse(request.body);

    try {
      setDefaultAiProvider(authUser.id, input.provider);
      return reply.send({ user: await getUserById(authUser.id) });
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply.status(e.statusCode || 500).send({ error: { code: e.code || "UPDATE_FAILED", message: e.message } });
    }
  });

  // -- Phase 8: dynamische Modelllisten und globale Modellwahl ----------------

  app.get("/me/ai-models", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const query = aiModelsQuerySchema.parse(request.query ?? {});
    try {
      const result = await listProviderModels(authUser.id, query.provider, {
        refresh: query.refresh === "1" || query.refresh === "true",
      });
      return reply.send(result);
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply
        .status(e.statusCode || 500)
        .send({ error: { code: e.code || "AI_MODELS_FAILED", message: e.message } });
    }
  });

  app.put("/me/ai-models", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const input = updateAiModelsSchema.parse(request.body ?? {});
    try {
      const result = await saveModelPreferences(authUser.id, input.provider, {
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.toolModel !== undefined ? { toolModel: input.toolModel } : {}),
      });
      return reply.send(result);
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply
        .status(e.statusCode || 500)
        .send({ error: { code: e.code || "AI_MODELS_UPDATE_FAILED", message: e.message } });
    }
  });

  app.post("/me/profile-picture", { preHandler: authGuard }, async (request, reply) => {    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const data = await request.file();

    if (!data) {
      return reply.status(400).send({ error: { code: "NO_FILE", message: "No file uploaded" } });
    }

    const buffer = await data.toBuffer();

    try {
      const db = getDb();
      const currentUser = db.select({ profilePicture: users.profilePicture }).from(users).where(eq(users.id, authUser.id)).get();

      const pictureId = await saveProfilePicture(buffer, data.filename);

      deleteProfilePictureFiles(currentUser?.profilePicture ?? null);

      db.update(users).set({ profilePicture: pictureId }).where(eq(users.id, authUser.id)).run();

      return reply.send({ profilePicture: getProfilePictureUrl(pictureId) });
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      return reply.status(e.statusCode || 400).send({ error: { code: e.code || "UPLOAD_FAILED", message: e.message } });
    }
  });

  app.delete("/me/profile-picture", { preHandler: authGuard }, async (request, reply) => {
    const { user: authUser } = request as { user: { id: string; isAdmin: boolean } };
    const db = getDb();

    const currentUser = db.select({ profilePicture: users.profilePicture }).from(users).where(eq(users.id, authUser.id)).get();

    if (!currentUser?.profilePicture) {
      return reply.send({ ok: true });
    }

    deleteProfilePictureFiles(currentUser.profilePicture);
    db.update(users).set({ profilePicture: null }).where(eq(users.id, authUser.id)).run();

    return reply.send({ ok: true });
  });
}
