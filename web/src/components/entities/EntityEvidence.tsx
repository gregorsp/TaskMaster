import { Link as RouterLink } from "react-router-dom";
import { Box, Button, Typography } from "@mui/material";
import { OpenInNew as OpenInNewIcon } from "@mui/icons-material";

/**
 * Beleg-Anzeige für Entitäts-Erwähnungen und offene Fragen.
 *
 * Der Server liefert zu jeder Erwähnung/Frage ein wörtliches Zitat aus der
 * analysierten Quelle (`quote`) und die Kennzeichnung `quoteStale`. Hier wird
 * das Zitat als hervorgehobener „Beleg“-Block dargestellt; die genannte
 * Oberfläche wird – wenn auffindbar – markiert. Zusätzlich verlinkt
 * „Quelle öffnen“ auf die schreibgeschützte Quellenansicht (`/source?key=…`).
 */

export const ENTITY_QUOTE_STALE_HINT =
  "Quelle hat sich seit der Analyse geändert – Zitat ggf. veraltet.";

/**
 * Leitet aus einem Entitäts-Quellpfad den Schlüssel der Wissensquellen-API ab.
 *
 * - Vault-Raw-Pfade `raw/...` → `vault:<pfad>` (siehe knowledge.sources.ts).
 * - Datenbank-Quellen `note:`, `meditation:`, `journal_entry:`,
 *   `journal_answer:` sowie bereits vollständige `vault:`-Schlüssel bleiben
 *   unverändert.
 * - Unbekannte Formate liefern `null` (kein Link).
 */
export function entitySourceKey(rawPath: string | null | undefined): string | null {
  if (typeof rawPath !== "string") return null;
  const value = rawPath.trim();
  if (!value) return null;
  if (/^(?:note|meditation|journal_entry|journal_answer|vault):/.test(value)) return value;
  if (value.startsWith("raw/")) return `vault:${value}`;
  return null;
}

export interface EvidenceQuoteParts {
  before: string;
  match: string;
  after: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Zerlegt ein Belegzitat rund um die genannte Oberfläche, damit sie im Zitat
 * hervorgehoben werden kann. Berücksichtigt Groß-/Kleinschreibung und
 * Zeilenumbrüche/Mehrfach-Leerzeichen; `null`, wenn die Oberfläche nicht
 * wörtlich im Zitat vorkommt.
 */
export function splitEvidenceQuote(
  quote: string | null | undefined,
  surface: string
): EvidenceQuoteParts | null {
  if (typeof quote !== "string" || !quote) return null;
  const needle = typeof surface === "string" ? surface.normalize("NFC").trim().replace(/\s+/g, " ") : "";
  if (!needle) return null;
  const tokens = needle.split(" ").filter(Boolean);
  const patterns: RegExp[] = [new RegExp(escapeRegExp(needle), "iu")];
  if (tokens.length > 1) {
    patterns.push(new RegExp(tokens.map(escapeRegExp).join("\\s+"), "iu"));
  }
  for (const pattern of patterns) {
    const match = pattern.exec(quote);
    if (!match || match.index === undefined) continue;
    return {
      before: quote.slice(0, match.index),
      match: match[0],
      after: quote.slice(match.index + match[0].length),
    };
  }
  return null;
}

interface HighlightedQuoteProps {
  quote: string;
  surface: string;
}

function HighlightedQuote({ quote, surface }: HighlightedQuoteProps) {
  const parts = splitEvidenceQuote(quote, surface);
  if (!parts) return <>{quote}</>;
  return (
    <>
      {parts.before}
      <Box
        component="mark"
        sx={{
          bgcolor: "rgba(255, 193, 7, 0.32)",
          color: "inherit",
          px: 0.25,
          py: 0.05,
          borderRadius: 0.5,
          fontWeight: 600,
        }}
      >
        {parts.match}
      </Box>
      {parts.after}
    </>
  );
}

export interface EntityEvidenceQuoteProps {
  quote: string | null | undefined;
  quoteStale?: boolean;
  /** Genannte Oberfläche, die im Zitat hervorgehoben wird. */
  surface: string;
  /** Quellpfad für den „Quelle öffnen“-Link (optional). */
  rawPath?: string | null;
}

/**
 * „Beleg“-Block: hervorgehobenes wörtliches Zitat, optionaler Veraltet-Hinweis
 * und Link auf die Quellenansicht.
 */
export function EntityEvidenceQuote({
  quote,
  quoteStale = false,
  surface,
  rawPath,
}: EntityEvidenceQuoteProps) {
  const sourceKey = entitySourceKey(rawPath);
  return (
    <Box
      component="blockquote"
      aria-label={`Beleg für „${surface}“`}
      sx={{
        m: 0,
        mt: 0.75,
        pl: 1.25,
        pr: 1,
        py: 0.75,
        borderLeft: 3,
        borderColor: "primary.main",
        borderRadius: 1,
        bgcolor: "action.selected",
      }}
    >
      <Typography
        variant="caption"
        color="text.secondary"
        fontWeight={700}
        display="block"
        sx={{ letterSpacing: 0.4, textTransform: "uppercase" }}
      >
        Beleg
      </Typography>
      {typeof quote === "string" && quote.trim() ? (
        <Typography
          variant="body2"
          component="p"
          sx={{
            mt: 0.25,
            m: 0,
            fontStyle: "italic",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
            lineHeight: 1.55,
          }}
        >
          <HighlightedQuote quote={quote} surface={surface} />
        </Typography>
      ) : (
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.25 }}>
          Kein wörtliches Zitat verfügbar.
        </Typography>
      )}
      {quoteStale && (
        <Typography
          variant="caption"
          role="note"
          sx={{
            display: "block",
            mt: 0.75,
            px: 0.75,
            py: 0.4,
            borderRadius: 0.75,
            bgcolor: "warning.main",
            color: "warning.contrastText",
            fontWeight: 600,
            lineHeight: 1.4,
          }}
        >
          {ENTITY_QUOTE_STALE_HINT}
        </Typography>
      )}
      {sourceKey && (
        <Box sx={{ mt: 0.5 }}>
          <Button
            component={RouterLink}
            to={`/source?key=${encodeURIComponent(sourceKey)}`}
            size="small"
            variant="text"
            endIcon={<OpenInNewIcon fontSize="small" />}
            aria-label={`Quelle zu „${surface}“ öffnen`}
            sx={{ ml: -0.5, minWidth: 0 }}
          >
            Quelle öffnen
          </Button>
        </Box>
      )}
    </Box>
  );
}
