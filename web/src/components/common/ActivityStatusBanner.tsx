import type { SxProps, Theme } from "@mui/material";
import { Box, LinearProgress, Typography } from "@mui/material";

/**
 * Kompakter, nicht blockierender Statusbanner für Bereiche, die nur den
 * Fortschritt eines anderen Bereichs anzeigen (z. B. Notizen, während die
 * Transkription auf dem Konto läuft).
 *
 * Anders als `BusyArea` wird der Inhalt weder abgedimmt noch gesperrt: Der
 * Banner zeigt lediglich eine dünne `LinearProgress` und eine Statuszeile
 * (`role="status"`, `aria-live="polite"`). Den Zustand liefert
 * `useActivity().isAreaBusy("transcription")`.
 */
export interface ActivityStatusBannerProps {
  /** Sichtbarer Statustext, z. B. „Transkription läuft (2)“. */
  label: string;
  /** Optionaler Fortschritt 0–100; ohne Angabe läuft die Leiste unbestimmt. */
  progress?: number;
  /** Zusätzliche Layout-Styles für den Banner. */
  sx?: SxProps<Theme>;
}

export function ActivityStatusBanner({ label, progress, sx }: ActivityStatusBannerProps) {
  const statusText = label.trim();
  if (!statusText) return null;
  const determinate = typeof progress === "number" && Number.isFinite(progress);
  const value = determinate ? Math.max(0, Math.min(100, progress)) : undefined;

  return (
    <Box
      role="status"
      aria-live="polite"
      sx={{
        mb: 2,
        px: 1.5,
        py: 1.25,
        border: 1,
        borderColor: "divider",
        borderRadius: 1,
        bgcolor: "background.paper",
        ...sx,
      }}
    >
      <LinearProgress
        variant={determinate ? "determinate" : "indeterminate"}
        value={value}
        aria-label={statusText}
        sx={{ height: 4, borderRadius: 1, mb: 0.75 }}
      />
      <Typography
        variant="body2"
        sx={{ color: "text.secondary", fontWeight: 500, lineHeight: 1.4 }}
      >
        {statusText}
      </Typography>
    </Box>
  );
}

export default ActivityStatusBanner;
