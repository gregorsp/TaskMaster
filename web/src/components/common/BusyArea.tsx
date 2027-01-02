import type { ReactNode } from "react";
import { Box, LinearProgress, Typography, type SxProps, type Theme } from "@mui/material";

/**
 * Lokaler Lade-/Verarbeitungsbereich statt globalem Vollbild-Overlay.
 *
 * Solange `busy` gilt, zeigt der Bereich oben eine dünne `LinearProgress`
 * (bestimmter Fortschritt, wenn `progress` 0–100 übergeben wird, sonst
 * unbestimmt) und eine sichtbare Statuszeile (`role="status"`,
 * `aria-live="polite"`). Der Inhalt bleibt sichtbar (kein Leeren/Unmounten),
 * wird aber abgedimmt und ist nicht bedienbar: `pointer-events: none`,
 * `inert` und eine transparente Overlay-Fläche fangen Klicks/Tastatur ab.
 * Der Wrapper trägt `aria-busy`.
 *
 * Der Bereich ist rein präsentational; den Zustand liefert
 * `useActivity().isAreaBusy(area)`.
 */
export interface BusyAreaProps {
  /** `true`, solange der Bereich verarbeitet wird. */
  busy: boolean;
  /** Sichtbarer Statustext, z. B. „Wiki wird kompiliert …“. */
  label?: string;
  /** Optionaler Fortschritt 0–100; ohne Angabe läuft die Leiste unbestimmt. */
  progress?: number;
  children: ReactNode;
  /** Zusätzliche Layout-Styles für den äußeren Wrapper. */
  sx?: SxProps<Theme>;
  /** Erzwingt volle Breite als Block (z. B. in Flex-/Inline-Umgebungen). */
  block?: boolean;
}

export const BUSY_AREA_DEFAULT_LABEL = "Wird verarbeitet …";

export function BusyArea({ busy, label, progress, children, sx, block = false }: BusyAreaProps) {
  const statusText = label?.trim() || BUSY_AREA_DEFAULT_LABEL;
  const determinate = typeof progress === "number" && Number.isFinite(progress);
  const value = determinate ? Math.max(0, Math.min(100, progress)) : undefined;

  return (
    <Box sx={sx} aria-busy={busy}>
      <Box
        sx={{
          position: "relative",
          ...(block ? { display: "block", width: "100%" } : {}),
        }}
      >
        {busy ? (
          <Box sx={{ mb: 1 }}>
            <LinearProgress
              variant={determinate ? "determinate" : "indeterminate"}
              value={value}
              aria-label={statusText}
              sx={{ height: 4, borderRadius: 1 }}
            />
            <Typography
              role="status"
              aria-live="polite"
              variant="body2"
              sx={{ mt: 0.75, color: "text.secondary", fontWeight: 500, lineHeight: 1.4 }}
            >
              {statusText}
            </Typography>
          </Box>
        ) : null}
        <Box sx={{ position: "relative" }}>
          <Box
            inert={busy ? true : undefined}
            sx={{
              opacity: busy ? 0.55 : 1,
              transition: "opacity 150ms ease",
              pointerEvents: busy ? "none" : "auto",
              userSelect: busy ? "none" : undefined,
            }}
          >
            {children}
          </Box>
          {busy ? (
            <Box
              aria-hidden="true"
              onClickCapture={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onPointerDownCapture={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onKeyDownCapture={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              sx={{
                position: "absolute",
                inset: 0,
                zIndex: 2,
                cursor: "progress",
                pointerEvents: "auto",
                bgcolor: "transparent",
              }}
            />
          ) : null}
        </Box>
      </Box>
    </Box>
  );
}

export default BusyArea;
