import { eq } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { userEntityAiSettings, userKnowledgeSettings } from "../../db/schema.js";
import { isAiProvider, type AiProvider } from "../ai/types.js";

/**
 * Einstellungen der KI-Entitätserkennung (Migration 0029).
 * Die Entity-Registry selbst liegt im Vault; hier stehen nur Schalter,
 * Anbieterwahl, Schwellen und die Freigabe externer Anbieter.
 */

export interface EntityAiSettings {
  enabled: boolean;
  analysisProvider: AiProvider;
  autoThreshold: number;
  questionThreshold: number;
  includeLocalOnly: boolean;
  externalProviders: AiProvider[];
  updatedAt: string | null;
}

export function defaultEntityAiSettings(): EntityAiSettings {
  return {
    enabled: false,
    analysisProvider: "gwdg",
    autoThreshold: 80,
    questionThreshold: 40,
    includeLocalOnly: false,
    externalProviders: [],
    updatedAt: null,
  };
}

function parseExternalProviders(value: unknown): AiProvider[] {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const result: AiProvider[] = [];
  for (const item of parsed) {
    if ((item === "gemini" || item === "deepseek") && !result.includes(item)) result.push(item);
  }
  return result;
}

export function getEntityAiSettings(userId: string): EntityAiSettings {
  try {
    const row = getDb()
      .select()
      .from(userEntityAiSettings)
      .where(eq(userEntityAiSettings.userId, userId))
      .get();
    if (!row) return defaultEntityAiSettings();
    return {
      enabled: Boolean(row.enabled),
      analysisProvider: isAiProvider(row.analysisProvider) ? row.analysisProvider : "gwdg",
      autoThreshold: row.autoThreshold,
      questionThreshold: row.questionThreshold,
      includeLocalOnly: Boolean(row.includeLocalOnly),
      externalProviders: parseExternalProviders(row.externalProvidersJson),
      updatedAt:
        typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt)
          ? new Date(row.updatedAt).toISOString()
          : null,
    };
  } catch {
    return defaultEntityAiSettings();
  }
}

/** True, wenn der separate Entitäts-KI-Schalter gespeichert aktiviert ist (roher Wert). */
export function isEntityAiEnabled(userId: string): boolean {
  return getEntityAiSettings(userId).enabled;
}

/**
 * True, wenn die Wiki-Automatik (`user_knowledge_settings.auto_maintain_wiki`)
 * aktiv ist. Wird bewusst direkt aus der DB gelesen, damit `entity.settings`
 * nicht vom knowledge-Modul importiert (Zyklusvermeidung).
 */
export function isWikiAutoMaintainEnabled(userId: string): boolean {
  try {
    const row = getDb()
      .select({ autoMaintainWiki: userKnowledgeSettings.autoMaintainWiki })
      .from(userKnowledgeSettings)
      .where(eq(userKnowledgeSettings.userId, userId))
      .get();
    return Boolean(row?.autoMaintainWiki);
  } catch {
    return false;
  }
}

/**
 * Wirksame Aktivierung der Entitäts-KI: eigener Schalter ODER Wiki-Automatik.
 *
 * Der gespeicherte `enabled`-Wert bleibt roh und unverändert; alle
 * wirksamen Prüfungen (Analyse-Loop, Scheduler, Sichtbarkeit im Wiki, Fragen,
 * manuelle Analyse-Endpunkte) verwenden diese ODER-Logik.
 */
export function isEntityAiEffectivelyEnabled(userId: string): boolean {
  if (isEntityAiEnabled(userId)) return true;
  return isWikiAutoMaintainEnabled(userId);
}

export function saveEntityAiSettings(userId: string, next: EntityAiSettings): EntityAiSettings {
  const now = new Date();
  const values = {
    enabled: next.enabled ? 1 : 0,
    analysisProvider: next.analysisProvider,
    autoThreshold: next.autoThreshold,
    questionThreshold: next.questionThreshold,
    includeLocalOnly: next.includeLocalOnly ? 1 : 0,
    externalProvidersJson: JSON.stringify(next.externalProviders),
    updatedAt: now.getTime(),
  };
  const db = getDb();
  const existing = db
    .select({ userId: userEntityAiSettings.userId })
    .from(userEntityAiSettings)
    .where(eq(userEntityAiSettings.userId, userId))
    .get();
  if (existing) {
    db.update(userEntityAiSettings).set(values).where(eq(userEntityAiSettings.userId, userId)).run();
  } else {
    db.insert(userEntityAiSettings).values({ userId, ...values }).run();
  }
  return { ...next, updatedAt: now.toISOString() };
}

/** Der wirksame Analyse-Anbieter: gesperrte externe Auswahl fällt sichtbar auf GWDG zurück. */
export function effectiveAnalysisProvider(settings: EntityAiSettings): {
  provider: AiProvider;
  fellBack: boolean;
} {
  if (
    settings.analysisProvider !== "gwdg" &&
    !settings.externalProviders.includes(settings.analysisProvider)
  ) {
    return { provider: "gwdg", fellBack: true };
  }
  return { provider: settings.analysisProvider, fellBack: false };
}
