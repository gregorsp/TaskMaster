import {
  useCallback,
  useEffect,
  useId,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useLocation } from "react-router-dom";
import { Box, IconButton, Popover, Tooltip, type SxProps, type Theme } from "@mui/material";
import { InfoOutlined as InfoIcon } from "@mui/icons-material";

/**
 * Zugänglicher `(i)`-Button mit Popover für Meta- und Erklärtexte, die aus dem
 * Lesefluss heraus in einen Info-Bereich wandern (Seiteninfo, Wissensbasis,
 * Wissensgraph, „Über das Wiki“).
 *
 * - Echter `<button>` (IconButton), `aria-label`, `aria-haspopup="dialog"`,
 *   `aria-expanded` und `aria-controls` (solange geöffnet).
 * - Popover mit `role="dialog"` und `aria-label`; Esc/Klick außerhalb schließt.
 * - `children` kann eine Render-Funktion `(close) => ReactNode` sein, damit
 *   Aktionen/Navigation im Popover es vorher schließen können.
 */
export interface WikiInfoButtonProps {
  /** Beschriftung für Tooltip, aria-label und Dialogname, z. B. „Über diese Seite“. */
  label: string;
  children: ReactNode | ((close: () => void) => ReactNode);
  size?: "small" | "medium";
  /** Breite des Popover-Papiers ab `sm` (px). */
  paperWidth?: number;
  sx?: SxProps<Theme>;
}

export function WikiInfoButton({
  label,
  children,
  size = "small",
  paperWidth = 460,
  sx,
}: WikiInfoButtonProps) {
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const open = anchorEl !== null;
  const dialogId = useId();
  const location = useLocation();

  // Bei Navigation/Tab-Wechsel (auch Browser-Zurück) ein offenes Popover
  // schließen, damit es nicht über dem neuen Tab hängen bleibt.
  useEffect(() => {
    setAnchorEl(null);
  }, [location.pathname, location.search]);

  const handleOpen = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    setAnchorEl(event.currentTarget);
  }, []);
  const handleClose = useCallback(() => {
    setAnchorEl(null);
  }, []);

  return (
    <>
      <Tooltip title={label}>
        <IconButton
          size={size}
          onClick={handleOpen}
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={dialogId}
          sx={sx}
        >
          <InfoIcon fontSize={size === "small" ? "small" : "medium"} />
        </IconButton>
      </Tooltip>
      <Popover
        open={open}
        anchorEl={anchorEl}
        onClose={handleClose}
        anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
        transformOrigin={{ vertical: "top", horizontal: "right" }}
        slotProps={{
          paper: {
            sx: {
              mt: 0.75,
              p: { xs: 1.75, sm: 2 },
              width: { xs: "calc(100vw - 24px)", sm: paperWidth },
              maxWidth: "calc(100vw - 24px)",
              maxHeight: { xs: "72vh", sm: "72vh" },
              overflowY: "auto",
            },
          },
        }}
      >
        <Box id={dialogId} role="dialog" aria-label={label} sx={{ minWidth: 0 }}>
          {typeof children === "function" ? children(handleClose) : children}
        </Box>
      </Popover>
    </>
  );
}

export default WikiInfoButton;
