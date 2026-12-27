import { and, eq } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { vaultMigrationItems } from "../../db/schema.js";
import type { LegacyVaultDomain } from "./vault.types.js";

/**
 * Alt-Daten, die nach verifizierter Migration im Vault liegen, werden aus den
 * bisherigen Ansichten/Statistiken ausgeblendet, solange die Alt-Kopie noch auf
 * ihre endgültige Löschung wartet. Die Zuordnung steht in `vault_migration_items`.
 * Nur `status = 'done'` zählt – Fehler bleiben sichtbar.
 */
export function getMigratedLegacyIds(userId: string, domain: LegacyVaultDomain): string[] {
  try {
    return getDb()
      .select({ sourceId: vaultMigrationItems.sourceId })
      .from(vaultMigrationItems)
      .where(
        and(
          eq(vaultMigrationItems.userId, userId),
          eq(vaultMigrationItems.domain, domain),
          eq(vaultMigrationItems.status, "done")
        )
      )
      .all()
      .map((row) => row.sourceId);
  } catch {
    // Vor Migration 0025 / im Maintenance-Modus gibt es die Tabelle nicht.
    return [];
  }
}

export function isLegacyMigrated(userId: string, domain: LegacyVaultDomain, sourceId: string): boolean {
  try {
    const row = getDb()
      .select({ sourceId: vaultMigrationItems.sourceId })
      .from(vaultMigrationItems)
      .where(
        and(
          eq(vaultMigrationItems.userId, userId),
          eq(vaultMigrationItems.domain, domain),
          eq(vaultMigrationItems.sourceId, sourceId),
          eq(vaultMigrationItems.status, "done")
        )
      )
      .get();
    return Boolean(row);
  } catch {
    return false;
  }
}
