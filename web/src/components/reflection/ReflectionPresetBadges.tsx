import { Chip, Stack } from "@mui/material";
import type { ReflectionEvidence, ReflectionPresetView } from "../../api/wikiApi";

const EVIDENCE_FALLBACK_LABELS: Record<ReflectionEvidence, string> = {
  neutral: "Neutral",
  evidence: "Evidenzorientiert",
  historical: "Historisch inspiriert",
};

const EVIDENCE_COLORS: Record<ReflectionEvidence, "default" | "success" | "warning"> = {
  neutral: "default",
  evidence: "success",
  historical: "warning",
};

type BadgePreset = Pick<
  ReflectionPresetView,
  "evidence" | "evidenceLabel" | "experimental" | "overridden" | "isDefault"
>;

interface ReflectionPresetBadgesProps {
  preset: BadgePreset;
  showDefault?: boolean;
  showOverridden?: boolean;
  size?: "small" | "medium";
}

/**
 * Chips für Evidenz-Einordnung, „Experimentell“, persönliche Überschreibung
 * und Standardstil. Die Evidenz-Labels kommen vom Server; nur wenn keines
 * mitkommt, greift eine neutrale Zuordnung.
 */
export function ReflectionPresetBadges({
  preset,
  showDefault = true,
  showOverridden = true,
  size = "small",
}: ReflectionPresetBadgesProps) {
  const evidenceLabel = preset.evidenceLabel?.trim() || EVIDENCE_FALLBACK_LABELS[preset.evidence] || "Neutral";
  return (
    <Stack direction="row" spacing={0.5} useFlexGap flexWrap="wrap" alignItems="center">
      <Chip
        size={size}
        variant="outlined"
        color={EVIDENCE_COLORS[preset.evidence] ?? "default"}
        label={evidenceLabel}
      />
      {preset.experimental && (
        <Chip size={size} variant="outlined" color="warning" label="Experimentell" />
      )}
      {showOverridden && preset.overridden && (
        <Chip size={size} variant="outlined" color="info" label="überschrieben" />
      )}
      {showDefault && preset.isDefault && (
        <Chip size={size} variant="outlined" color="primary" label="Standard" />
      )}
    </Stack>
  );
}
