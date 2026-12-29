import { Box, Chip, Stack, Tooltip, Typography } from "@mui/material";
import { EditNote as EditNoteIcon } from "@mui/icons-material";
import type { AiBlock, KnowledgeCitation } from "../../api/knowledgeApi";
import { formatDay } from "../../utils/format";
import {
  knowledgeSourceKindLabel,
  truncateText,
} from "./knowledgeShared";

interface AiBlockViewProps {
  block: AiBlock;
  onOpenCitation: (citation: KnowledgeCitation) => void;
  /** Steckbrief-Einträge erhalten einen kleinen Aufzählungspunkt. */
  bullet?: boolean;
}

/**
 * Eine belegte Aussage der KI-Wissensseite. Der reine Aussage-Text steht in
 * einem eigenen `[data-block-id]`-Span, damit die Mausauswahl exakt einem Block
 * zugeordnet und als Korrekturvorschlag übergeben werden kann. Die
 * Zitat-Chips stehen außerhalb dieses Spans und werden bei der Auswahl
 * ausgeblendet.
 */
export function AiBlockView({ block, onOpenCitation, bullet = false }: AiBlockViewProps) {
  const isUserCorrection =
    block.origin === "user_correction" || Boolean(block.correctionId);
  const correctionTooltip = block.feedback?.trim()
    ? `Nutzerkorrektur – Feedback: ${block.feedback.trim()}`
    : "Vom Nutzer übernommene Korrektur";

  return (
    <Box
      component="div"
      sx={{
        minWidth: 0,
        ...(isUserCorrection
          ? {
              pl: 1.25,
              borderLeft: "3px solid",
              borderLeftColor: "success.main",
            }
          : {}),
      }}
    >
      {block.label?.trim() && (
        <Typography
          variant="subtitle2"
          component="div"
          sx={{ fontWeight: 700, mb: 0.25, overflowWrap: "anywhere" }}
        >
          {block.label.trim()}
        </Typography>
      )}
      <Typography
        component="p"
        variant="body2"
        sx={{
          m: 0,
          lineHeight: 1.7,
          overflowWrap: "anywhere",
          color: "text.primary",
        }}
      >
        {bullet && (
          <Box
            component="span"
            aria-hidden
            sx={{
              display: "inline-block",
              width: 6,
              height: 6,
              borderRadius: "50%",
              bgcolor: "primary.main",
              mr: 1,
              verticalAlign: "middle",
            }}
          />
        )}
        <Box
          component="span"
          data-block-id={block.id}
          sx={{
            whiteSpace: "pre-wrap",
            cursor: "text",
            borderRadius: 0.5,
            "&::selection": { bgcolor: "warning.light" },
          }}
        >
          {block.text}
        </Box>
        {block.citations.length > 0 && (
          <Box
            component="span"
            sx={{ ml: 0.35, whiteSpace: "nowrap", verticalAlign: "baseline" }}
          >
            {block.citations.map((citation, index) => {
              const tooltipMeta = [
                knowledgeSourceKindLabel(citation.sourceKind),
                citation.sourceDate ? formatDay(citation.sourceDate) : null,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <Tooltip
                  key={`${block.id}-citation-${index}-${citation.sourceKey}`}
                  arrow
                  title={
                    <Box>
                      <Typography variant="caption" component="div" sx={{ fontWeight: 700 }}>
                        {citation.sourceTitle || "Quelle"}
                      </Typography>
                      {tooltipMeta && (
                        <Typography variant="caption" component="div" sx={{ opacity: 0.85 }}>
                          {tooltipMeta}
                        </Typography>
                      )}
                      {citation.quote && (
                        <Typography
                          variant="caption"
                          component="div"
                          sx={{ mt: 0.5, opacity: 0.9, fontStyle: "italic" }}
                        >
                          „{truncateText(citation.quote, 140)}“
                        </Typography>
                      )}
                    </Box>
                  }
                >
                  <Box
                    component="span"
                    data-citation-chip
                    sx={{ display: "inline-block", ml: 0.35, verticalAlign: "baseline" }}
                  >
                    <Chip
                      component="button"
                      clickable
                      size="small"
                      variant="outlined"
                      label={`[${index + 1}]`}
                      onClick={() => onOpenCitation(citation)}
                      aria-label={`Beleg ${index + 1} öffnen: ${citation.sourceTitle || "Quelle"}`}
                      sx={{
                        height: 20,
                        minWidth: 24,
                        fontSize: "0.7rem",
                        fontWeight: 700,
                        verticalAlign: "baseline",
                        borderColor: "warning.main",
                        color: "warning.dark",
                        "& .MuiChip-label": { px: 0.65 },
                      }}
                    />
                  </Box>
                </Tooltip>
              );
            })}
          </Box>
        )}
      </Typography>
      {isUserCorrection && (
        <Stack
          direction="row"
          spacing={0.75}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ mt: 0.75 }}
        >
          <Tooltip title={correctionTooltip} arrow>
            <Chip
              size="small"
              color="success"
              variant="outlined"
              icon={<EditNoteIcon />}
              label="Nutzerkorrektur"
              sx={{ height: 22, fontSize: "0.7rem" }}
            />
          </Tooltip>
          {block.feedback?.trim() && (
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ overflowWrap: "anywhere", lineHeight: 1.5 }}
            >
              Feedback: „{block.feedback.trim()}“
            </Typography>
          )}
        </Stack>
      )}
    </Box>
  );
}
