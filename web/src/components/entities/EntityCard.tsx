import { useState } from "react";
import {
  Box,
  Button,
  Chip,
  Collapse,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import {
  ExpandLess as ExpandLessIcon,
  ExpandMore as ExpandMoreIcon,
} from "@mui/icons-material";
import {
  ENTITY_TYPE_LABELS,
  type EffectiveEntityView,
} from "../../api/entitiesApi";
import { AI_PROVIDER_LABELS } from "../../api/aiModelsApi";
import { formatDateTime, formatDay } from "../../utils/format";
import { EntityEvidenceQuote } from "./EntityEvidence";
import { formatConfidence, formatSourceKind } from "./entitiesShared";

interface OriginBadge {
  label: string;
  color: "info" | "secondary" | "primary";
}

/** Zeigt die Herkunft als Badges; kombinierte Herkünfte (z. B. KI + manuell) bleiben sichtbar. */
function getOriginBadges(entity: EffectiveEntityView): OriginBadge[] {
  const badges: OriginBadge[] = [];
  if (entity.explicit) badges.push({ label: "Explizit", color: "info" });
  if (entity.manual) badges.push({ label: "Manuell", color: "secondary" });
  if (entity.ai) badges.push({ label: "KI-erkannt", color: "primary" });
  if (badges.length === 0) {
    if (entity.origin === "explicit") badges.push({ label: "Explizit", color: "info" });
    else if (entity.origin === "manual") badges.push({ label: "Manuell", color: "secondary" });
    else badges.push({ label: "KI-erkannt", color: "primary" });
  }
  return badges;
}

function formatDateRange(entity: EffectiveEntityView): string | null {
  const { firstDate, lastDate } = entity;
  if (!firstDate && !lastDate) return null;
  if (firstDate && lastDate && firstDate !== lastDate) {
    return `${formatDay(firstDate)} – ${formatDay(lastDate)}`;
  }
  return formatDay(firstDate ?? lastDate);
}

interface EntityCardProps {
  entity: EffectiveEntityView;
  actionsDisabled: boolean;
  onRename: (entity: EffectiveEntityView) => void;
  onChangeType: (entity: EffectiveEntityView) => void;
  onMerge: (entity: EffectiveEntityView) => void;
  onSplit: (entity: EffectiveEntityView) => void;
  onIgnore: (entity: EffectiveEntityView) => void;
  onRemove: (entity: EffectiveEntityView) => void;
}

/**
 * Ein Eintrag der Entitätenliste mit Herkunft, Konfidenz, Aliasen, Quellen
 * (aufklappbar mit Raw-Pfad) und den Bearbeitungsaktionen.
 */
export function EntityCard({
  entity,
  actionsDisabled,
  onRename,
  onChangeType,
  onMerge,
  onSplit,
  onIgnore,
  onRemove,
}: EntityCardProps) {
  const [expanded, setExpanded] = useState(false);
  const badges = getOriginBadges(entity);
  const sourceCount = entity.sources.length;
  const dateRange = formatDateRange(entity);
  const sourceWord = sourceCount === 1 ? "Quelle" : "Quellen";
  const explicitLocked = entity.explicit;

  return (
    <Paper
      component="article"
      variant="outlined"
      aria-label={`Entität ${entity.name}`}
      sx={{
        p: { xs: 1.75, sm: 2 },
        borderRadius: 2,
        borderColor: explicitLocked ? "info.main" : "divider",
      }}
    >
      <Stack
        direction="row"
        spacing={1}
        alignItems="flex-start"
        justifyContent="space-between"
        useFlexGap
        flexWrap="wrap"
      >
        <Box sx={{ minWidth: 0, flex: "1 1 260px" }}>
          <Stack
            direction="row"
            spacing={0.75}
            alignItems="center"
            flexWrap="wrap"
            useFlexGap
          >
            <Typography
              variant="subtitle1"
              component="h3"
              fontWeight={600}
              sx={{ overflowWrap: "anywhere", lineHeight: 1.35 }}
            >
              {entity.name}
            </Typography>
            <Chip
              size="small"
              variant="outlined"
              label={ENTITY_TYPE_LABELS[entity.type]}
            />
            {badges.map((badge) => (
              <Chip
                key={badge.label}
                size="small"
                variant="outlined"
                color={badge.color}
                label={badge.label}
              />
            ))}
            <Chip
              size="small"
              variant="outlined"
              label={
                entity.confidence != null
                  ? `KI-Konfidenz ${formatConfidence(entity.confidence)}`
                  : "ohne KI-Konfidenz"
              }
              title="Selbsteinschätzung des Modells, nicht kalibriert"
            />
          </Stack>

          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75 }}>
            {entity.count} {sourceWord}
            {entity.explicitCount > 0 ? ` · ${entity.explicitCount} explizit` : ""}
            {entity.aiCount > 0 ? ` · ${entity.aiCount} mit KI-Erwähnung` : ""}
            {dateRange ? ` · ${dateRange}` : ""}
          </Typography>

          {entity.aliases.length > 0 && (
            <Typography
              variant="body2"
              color="text.secondary"
              sx={{ mt: 0.5, overflowWrap: "anywhere" }}
            >
              <Box component="span" sx={{ color: "text.primary", fontWeight: 600 }}>
                Aliase:
              </Box>{" "}
              {entity.aliases.join(", ")}
            </Typography>
          )}

          {explicitLocked && (
            <Typography
              variant="caption"
              color="text.secondary"
              display="block"
              sx={{ mt: 0.75 }}
            >
              Expliziter Marker: Der Typ ist fest vorgegeben und Entfernen ist nicht möglich –
              Ignorieren bleibt möglich. Der Raw-Marker bleibt unverändert.
            </Typography>
          )}
        </Box>
      </Stack>

      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        flexWrap="wrap"
        useFlexGap
        sx={{ mt: 1.5 }}
      >
        <Button
          size="small"
          variant="outlined"
          onClick={() => onRename(entity)}
          disabled={actionsDisabled}
          aria-label={`${entity.name} umbenennen`}
        >
          Umbenennen
        </Button>
        <Button
          size="small"
          variant="outlined"
          onClick={() => onChangeType(entity)}
          disabled={actionsDisabled || explicitLocked}
          title={
            explicitLocked
              ? "Explizite Marker haben einen festen Typ."
              : "Typ dieser Entität ändern"
          }
          aria-label={`Typ von ${entity.name} ändern`}
        >
          Typ ändern
        </Button>
        <Button
          size="small"
          variant="outlined"
          onClick={() => onMerge(entity)}
          disabled={actionsDisabled}
          aria-label={`${entity.name} mit anderen Entitäten zusammenführen`}
        >
          Zusammenführen
        </Button>
        <Button
          size="small"
          variant="outlined"
          onClick={() => onSplit(entity)}
          disabled={actionsDisabled}
          aria-label={`${entity.name} trennen`}
        >
          Trennen
        </Button>
        <Button
          size="small"
          variant="outlined"
          onClick={() => onIgnore(entity)}
          disabled={actionsDisabled}
          aria-label={`${entity.name} ignorieren`}
        >
          Ignorieren
        </Button>
        <Button
          size="small"
          variant="outlined"
          color="error"
          onClick={() => onRemove(entity)}
          disabled={actionsDisabled || explicitLocked}
          title={
            explicitLocked
              ? "Explizite Marker können nicht entfernt werden – bitte ignorieren."
              : "Entität entfernen"
          }
          aria-label={`${entity.name} entfernen`}
        >
          Entfernen
        </Button>
        {sourceCount > 0 && (
          <Button
            size="small"
            onClick={() => setExpanded((value) => !value)}
            endIcon={expanded ? <ExpandLessIcon /> : <ExpandMoreIcon />}
            aria-expanded={expanded}
            aria-controls={`entity-sources-${entity.id}`}
            aria-label={`Quellen von ${entity.name} ${expanded ? "ausblenden" : "anzeigen"}`}
          >
            {expanded ? "Quellen ausblenden" : `Quellen anzeigen (${sourceCount})`}
          </Button>
        )}
      </Stack>

      {sourceCount > 0 && (
        <Collapse in={expanded} timeout="auto" unmountOnExit>
          <Box id={`entity-sources-${entity.id}`} sx={{ mt: 1.5 }}>
            {entity.sources.map((source, index) => (
              <Box
                key={`${source.path}-${index}`}
                sx={{ py: 1.25, borderTop: 1, borderColor: "divider" }}
              >
                <Stack
                  direction="row"
                  spacing={0.75}
                  alignItems="center"
                  flexWrap="wrap"
                  useFlexGap
                >
                  <Typography
                    variant="body2"
                    component="span"
                    fontWeight={600}
                    sx={{ overflowWrap: "anywhere" }}
                  >
                    {source.title || "Ohne Titel"}
                  </Typography>
                  <Chip
                    size="small"
                    variant="outlined"
                    label={formatSourceKind(source.kind)}
                  />
                  {source.date && (
                    <Chip size="small" variant="outlined" label={formatDay(source.date)} />
                  )}
                  {source.explicit && (
                    <Chip size="small" color="info" variant="outlined" label="explizit" />
                  )}
                  {source.mentions.length > 0 && (
                    <Chip
                      size="small"
                      variant="outlined"
                      label={`${source.mentions.length} KI-Erwähnung${source.mentions.length === 1 ? "" : "en"}`}
                    />
                  )}
                </Stack>
                <Typography
                  variant="caption"
                  color="text.secondary"
                  component="div"
                  sx={{
                    mt: 0.35,
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
                    overflowWrap: "anywhere",
                  }}
                >
                  {source.path}
                </Typography>
                {source.mentions.length > 0 && (
                  <Stack spacing={1} sx={{ mt: 0.75 }}>
                    {source.mentions.map((mention) => (
                      <Box key={mention.id}>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          component="div"
                          sx={{ overflowWrap: "anywhere" }}
                        >
                          KI-Erwähnung „{mention.surface}“ ·{" "}
                          {formatConfidence(mention.confidence)} ·{" "}
                          {AI_PROVIDER_LABELS[mention.provider] ?? mention.provider} ·{" "}
                          {mention.model} · {formatDateTime(mention.analyzedAt)}
                        </Typography>
                        <EntityEvidenceQuote
                          quote={mention.quote}
                          quoteStale={mention.quoteStale}
                          surface={mention.surface}
                          rawPath={mention.rawPath}
                        />
                      </Box>
                    ))}
                  </Stack>
                )}
              </Box>
            ))}
          </Box>
        </Collapse>
      )}
    </Paper>
  );
}
