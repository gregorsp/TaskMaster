import { useState } from "react";
import { Box, Button, Chip, Divider, Stack, Typography } from "@mui/material";
import type { ReflectionSource } from "../../api/wikiApi";
import { formatDay } from "../../utils/format";

const SOURCE_KIND_LABELS: Record<string, string> = {
  note: "Notiz",
  journal_entry: "Tagebuch",
  journal_answer: "Tagebuch-Antwort",
  meditation: "Meditation",
  reflection: "Reflexion",
  document: "Dokument",
  transcript: "Transkript",
  audio: "Audio",
  wiki_index: "Wiki-Index",
  wiki_purpose: "Wiki-Zweck",
  wiki_log: "Wiki-Protokoll",
  wiki_page: "Wiki-Seite",
  pending_cards: "Prüfkarten",
};

function getSourceKindLabel(kind: string): string {
  return SOURCE_KIND_LABELS[kind] ?? kind;
}

function isLongExcerpt(excerpt: string): boolean {
  return excerpt.length > 160 || excerpt.split(/\r?\n/).length > 2;
}

function SourceItem({ source, cited }: { source: ReflectionSource; cited: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const excerpt = source.excerpt?.trim() ?? "";
  const collapsible = excerpt.length > 0 && isLongExcerpt(excerpt);
  const dateLabel = source.date ? formatDay(source.date) : null;
  const meta = [
    getSourceKindLabel(source.kind),
    dateLabel,
    source.derived ? "abgeleitet" : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Box
      component="li"
      sx={{
        px: 1.5,
        py: 1,
        borderTop: 1,
        borderColor: "divider",
        bgcolor: cited ? "action.selected" : "transparent",
        opacity: cited ? 1 : 0.68,
        "&:first-of-type": { borderTop: 0 },
      }}
    >
      <Stack direction="row" alignItems="flex-start" spacing={0.75} flexWrap="wrap" useFlexGap>
        <Typography variant="caption" sx={{ fontFamily: "monospace", fontWeight: 700, flexShrink: 0 }}>
          [{source.index}]
        </Typography>
        <Typography
          variant="caption"
          fontWeight={600}
          sx={{ overflowWrap: "anywhere", flex: "1 1 180px", minWidth: 0 }}
        >
          {source.title || source.path}
        </Typography>
        {cited && (
          <Chip
            label="zitiert"
            size="small"
            color="primary"
            sx={{ height: 20, fontSize: "0.68rem", "& .MuiChip-label": { px: 0.75 } }}
          />
        )}
      </Stack>
      {meta && (
        <Typography
          variant="caption"
          color="text.secondary"
          component="div"
          sx={{ mt: 0.25, overflowWrap: "anywhere" }}
        >
          {meta}
        </Typography>
      )}
      {excerpt && (
        <>
          <Typography
            variant="caption"
            component="div"
            color="text.secondary"
            sx={{
              mt: 0.5,
              display: expanded ? "block" : "-webkit-box",
              WebkitLineClamp: expanded ? "unset" : 2,
              WebkitBoxOrient: "vertical",
              overflow: expanded ? "visible" : "hidden",
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              lineHeight: 1.5,
              fontSize: "0.76rem",
            }}
          >
            {excerpt}
          </Typography>
          {collapsible && (
            <Button
              size="small"
              variant="text"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={expanded}
              aria-label={`Auszug ${source.index} ${expanded ? "ausblenden" : "anzeigen"}`}
              sx={{
                mt: 0.25,
                px: 0,
                minWidth: 0,
                fontSize: "0.72rem",
                textTransform: "none",
                lineHeight: 1.4,
              }}
            >
              {expanded ? "Weniger anzeigen" : "Auszug anzeigen"}
            </Button>
          )}
        </>
      )}
    </Box>
  );
}

interface ReflectionSourcesProps {
  sources: ReflectionSource[];
  citedSourceIndexes: number[];
}

/**
 * Quellen einer Reflexionsantwort: zitierte Auszüge hervorgehoben, nicht zitierte
 * gedimmt. Der Auszug ist auf zwei Zeilen gekürzt und lässt sich aufklappen.
 */
export function ReflectionSources({ sources, citedSourceIndexes }: ReflectionSourcesProps) {
  if (sources.length === 0) {
    return (
      <Typography
        variant="caption"
        color="text.secondary"
        component="p"
        sx={{ mt: 0.75, mx: 0.5 }}
      >
        Keine passenden Vault-Quellen gefunden – Antwort ohne Quellenbezug.
      </Typography>
    );
  }

  const citedSet = new Set(citedSourceIndexes);
  const citedCount = sources.filter((source) => citedSet.has(source.index) || source.cited).length;

  return (
    <Box
      sx={{
        mt: 1,
        border: 1,
        borderColor: "divider",
        borderRadius: 1.5,
        bgcolor: "background.paper",
        overflow: "hidden",
      }}
    >
      <Stack
        direction="row"
        alignItems="center"
        justifyContent="space-between"
        spacing={1}
        sx={{ px: 1.5, py: 0.85, bgcolor: "action.hover" }}
      >
        <Typography variant="caption" fontWeight={700} sx={{ letterSpacing: 0.2 }}>
          Quellen ({sources.length})
        </Typography>
        {citedCount > 0 && (
          <Typography variant="caption" color="text.secondary">
            {citedCount} zitiert
          </Typography>
        )}
      </Stack>
      <Divider />
      <Box component="ol" sx={{ listStyle: "none", m: 0, p: 0 }}>
        {sources.map((source) => (
          <SourceItem
            key={`${source.index}-${source.path}`}
            source={source}
            cited={citedSet.has(source.index) || source.cited}
          />
        ))}
      </Box>
    </Box>
  );
}
