import { Box } from "@mui/material";
import { alpha, useTheme, type Theme } from "@mui/material/styles";
import { findQuoteSpan } from "./knowledgeShared";

/** Hervorhebung für Belegstellen – in hell und dunkel lesbar. */
export function highlightMarkSx(theme: Theme) {
  return {
    bgcolor: alpha(theme.palette.warning.main, theme.palette.mode === "dark" ? 0.38 : 0.32),
    color: "inherit",
    px: 0.35,
    py: 0.05,
    borderRadius: 0.75,
    boxDecorationBreak: "clone",
    WebkitBoxDecorationBreak: "clone",
  } as const;
}

interface HighlightedTextProps {
  text: string;
  quote: string;
}

/**
 * Zeigt einen Text und hebt die darin enthaltene Belegstelle (Zitat) hervor.
 * Findet das Zitat nicht exakt, wird ein normalisierter Vergleich versucht;
 * schlägt auch der fehl, bleibt der Text unverändert.
 */
export function HighlightedText({ text, quote }: HighlightedTextProps) {
  const theme = useTheme();
  const span = findQuoteSpan(text, quote);
  if (!span) return <>{text}</>;
  return (
    <>
      {text.slice(0, span.start)}
      <Box component="mark" sx={highlightMarkSx(theme)}>
        {text.slice(span.start, span.end)}
      </Box>
      {text.slice(span.end)}
    </>
  );
}
