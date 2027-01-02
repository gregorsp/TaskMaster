/**
 * Gemeinsame Lese-Helfer für Metadaten gespeicherter Reflexionen
 * (Frontmatter: `phase`, `preset_id`, `preset_name`, `preset_kind`,
 * `preset_version`, `analysis_id`, `provider`, `model`).
 */

export type SavedReflectionPhase = "analysis" | "chat" | "legacy";

export const SAVED_REFLECTION_PHASE_LABELS: Record<SavedReflectionPhase, string> = {
  analysis: "Analyse",
  chat: "Chat",
  legacy: "Antwort",
};

/** Liest einen nicht-leeren String aus der Frontmatter. */
export function frontmatterText(
  frontmatter: Record<string, unknown> | undefined,
  key: string
): string | null {
  const value = frontmatter?.[key];
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function frontmatterScalar(
  frontmatter: Record<string, unknown> | undefined,
  key: string
): string | null {
  const value = frontmatter?.[key];
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return frontmatterText(frontmatter, key);
}

/**
 * Phase einer gespeicherten Rohreflexion. Altbestand ohne `phase` gilt als
 * gespeicherte Antwort (vor der Analyse→Chat-Umstellung).
 */
export function getSavedReflectionPhase(
  frontmatter: Record<string, unknown> | undefined
): SavedReflectionPhase {
  const phase = frontmatterText(frontmatter, "phase");
  if (phase === "analysis") return "analysis";
  if (phase === "chat") return "chat";
  return "legacy";
}

export interface SavedReflectionPresetInfo {
  name: string | null;
  kind: string | null;
  version: string | null;
}

/**
 * Stil-Provenienz einer gespeicherten Reflexion. Altbestand ohne Preset-Felder
 * wird als „Frei / Ausgewogen (Altbestand)“ ausgewiesen.
 */
export function getSavedReflectionPreset(
  frontmatter: Record<string, unknown> | undefined,
  phase: SavedReflectionPhase
): SavedReflectionPresetInfo {
  const presetName = frontmatterText(frontmatter, "preset_name");
  const presetId = frontmatterText(frontmatter, "preset_id");
  const name =
    presetName ?? (phase === "legacy" ? "Frei / Ausgewogen (Altbestand)" : presetId);
  const kind =
    frontmatterText(frontmatter, "preset_kind") ?? (phase === "legacy" ? "legacy" : null);
  const version = frontmatterScalar(frontmatter, "preset_version");
  return { name, kind, version };
}

export function getSavedPresetKindLabel(kind: string | null): string | null {
  if (!kind) return null;
  if (kind === "builtin") return "Mitgelieferter Stil";
  if (kind === "custom") return "Eigener Stil";
  if (kind === "legacy") return "Altbestand";
  return kind;
}

/** Baut die Chip-Beschriftung für den Stil inklusive Version, falls vorhanden. */
export function getSavedPresetChipLabel(info: SavedReflectionPresetInfo): string | null {
  if (!info.name) return null;
  return `Stil: ${info.name}${info.version ? ` · v${info.version}` : ""}`;
}
