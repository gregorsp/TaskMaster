import { and, eq } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { userAiKeys, users } from "../../db/schema.js";
import { decryptSecret, encryptSecret } from "../../lib/secrets.js";
import { AI_PROVIDER_LABELS, AiFailure, isAiProvider, type AiProvider } from "./types.js";

export type AiKeyFlags = Record<AiProvider, boolean>;

function emptyFlags(): AiKeyFlags {
  return { gwdg: false, gemini: false, deepseek: false };
}

/** False, solange die DB vor Migration 0024 läuft (z. B. im Maintenance-Modus). */
export function isAiKeyStoreAvailable(): boolean {
  try {
    getDb().select({ provider: userAiKeys.provider }).from(userAiKeys).limit(1).all();
    return true;
  } catch {
    return false;
  }
}

/** Nur boolesche Statusflags – niemals der Schlüssel selbst. */
export function getAiKeyFlags(userId: string): AiKeyFlags {
  const flags = emptyFlags();
  const rows = getDb()
    .select({ provider: userAiKeys.provider })
    .from(userAiKeys)
    .where(eq(userAiKeys.userId, userId))
    .all();
  for (const row of rows) {
    if (isAiProvider(row.provider)) flags[row.provider] = true;
  }
  return flags;
}

export function getDefaultAiProvider(userId: string): AiProvider | null {
  const row = getDb().select({ provider: users.aiProvider }).from(users).where(eq(users.id, userId)).get();
  return isAiProvider(row?.provider) ? row.provider : null;
}

/** Liefert den entschlüsselten Schlüssel nur an den Server-Prozess. */
export function getDecryptedAiKey(userId: string, provider: AiProvider): string {
  const row = getDb()
    .select({ encrypted: userAiKeys.encryptedKey })
    .from(userAiKeys)
    .where(and(eq(userAiKeys.userId, userId), eq(userAiKeys.provider, provider)))
    .get();
  if (!row) {
    throw new AiFailure({
      code: "AI_KEY_MISSING",
      httpStatus: 400,
      message: `Kein API-Schlüssel für ${AI_PROVIDER_LABELS[provider]} hinterlegt.`,
      provider,
    });
  }
  const key = decryptSecret(row.encrypted);
  if (!key) {
    throw new AiFailure({
      code: "AI_KEY_UNREADABLE",
      httpStatus: 400,
      message: "Der gespeicherte API-Schlüssel konnte nicht entschlüsselt werden. Bitte neu hinterlegen.",
      provider,
    });
  }
  return key;
}

export function resolveAiProvider(userId: string, override?: AiProvider | null): AiProvider {
  const provider = override ?? getDefaultAiProvider(userId);
  if (!provider) {
    throw new AiFailure({
      code: "AI_PROVIDER_NOT_SET",
      httpStatus: 400,
      message: "Bitte in den Einstellungen einen KI-Anbieter auswählen und einen API-Schlüssel hinterlegen.",
    });
  }
  getDecryptedAiKey(userId, provider);
  return provider;
}

/** Speichert/aktualisiert den eigenen Schlüssel und macht den Anbieter zum Standard. */
export function saveUserAiKey(userId: string, provider: AiProvider, plainKey: string): void {
  if (!isAiProvider(provider)) {
    throw new AiFailure({ code: "AI_PROVIDER_INVALID", httpStatus: 400, message: "Unbekannter KI-Anbieter." });
  }
  const key = plainKey.trim();
  if (key.length < 8) {
    throw new AiFailure({ code: "AI_KEY_INVALID", httpStatus: 400, message: "Der API-Schlüssel ist zu kurz." });
  }
  const db = getDb();
  const encrypted = encryptSecret(key);
  const now = new Date();
  const existing = db
    .select({ provider: userAiKeys.provider })
    .from(userAiKeys)
    .where(and(eq(userAiKeys.userId, userId), eq(userAiKeys.provider, provider)))
    .get();

  if (existing) {
    db.update(userAiKeys)
      .set({ encryptedKey: encrypted, updatedAt: now })
      .where(and(eq(userAiKeys.userId, userId), eq(userAiKeys.provider, provider)))
      .run();
  } else {
    db.insert(userAiKeys).values({ userId, provider, encryptedKey: encrypted, updatedAt: now }).run();
  }

  db.update(users).set({ aiProvider: provider }).where(eq(users.id, userId)).run();
}

/** Setzt den Standardanbieter; der Schlüssel muss bereits hinterlegt sein. */
export function setDefaultAiProvider(userId: string, provider: AiProvider): void {
  if (!isAiProvider(provider)) {
    throw new AiFailure({ code: "AI_PROVIDER_INVALID", httpStatus: 400, message: "Unbekannter KI-Anbieter." });
  }
  const flags = getAiKeyFlags(userId);
  if (!flags[provider]) {
    throw new AiFailure({
      code: "AI_KEY_MISSING",
      httpStatus: 400,
      message: `Kein API-Schlüssel für ${AI_PROVIDER_LABELS[provider]} hinterlegt.`,
      provider,
    });
  }
  const user = getDb().select({ id: users.id }).from(users).where(eq(users.id, userId)).get();
  if (!user) {
    throw new AiFailure({ code: "USER_NOT_FOUND", httpStatus: 404, message: "Nutzer nicht gefunden." });
  }
  getDb().update(users).set({ aiProvider: provider }).where(eq(users.id, userId)).run();
}

/**
 * Löscht den Schlüssel eines Anbieters (ohne provider: den des aktuellen
 * Standardanbieters). War es der Standardanbieter, wird bewusst KEIN anderer
 * Anbieter automatisch aktiv – der Nutzer wählt den neuen Standard selbst.
 */
export function clearUserAiKey(userId: string, provider?: AiProvider | null): void {
  const db = getDb();
  const active = getDefaultAiProvider(userId);
  const target = provider ?? active;
  if (!target) return;

  db.delete(userAiKeys)
    .where(and(eq(userAiKeys.userId, userId), eq(userAiKeys.provider, target)))
    .run();
  if (active === target) {
    db.update(users).set({ aiProvider: null }).where(eq(users.id, userId)).run();
  }
}
