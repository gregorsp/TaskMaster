import { Box, LinearProgress, Skeleton, Typography } from "@mui/material";

/**
 * Theme-treuer Start-/Prüf-Platzhalter für die Boot-Gates der App.
 *
 * Ersetzt das frühere `return null` (weiße/leere Seite beim harten Reload)
 * und den globalen dunklen Backdrop: Der Bildschirm nutzt `background.default`
 * (hell im hellen, dunkel im dunklen Theme), zeigt angedeutete App-Skelett-
 * blöcke und eine dünne `LinearProgress` – keinen `CircularProgress` und
 * keinen Vollbild-Dark-Overlay. Solange Auth-/Migrationsprüfung läuft, sieht
 * der Nutzer sofort einen stimmigen App-Rahmen.
 */
export interface BootScreenProps {
  /** Optionaler Statustext; Standard „App wird geladen …“. */
  label?: string;
}

export const BOOT_SCREEN_DEFAULT_LABEL = "App wird geladen …";

export function BootScreen({ label }: BootScreenProps) {
  const statusText = label?.trim() || BOOT_SCREEN_DEFAULT_LABEL;

  return (
    <Box
      aria-busy="true"
      sx={{
        minHeight: "100vh",
        bgcolor: "background.default",
        color: "text.primary",
        display: "flex",
        flexDirection: "column",
      }}
    >
      <LinearProgress aria-label={statusText} sx={{ height: 3, flexShrink: 0 }} />
      <Box
        sx={{
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          px: 2,
          py: 4,
        }}
      >
        <Box sx={{ width: "100%", maxWidth: 860 }}>
          <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, mb: 3 }}>
            <Skeleton variant="rounded" width={36} height={36} sx={{ borderRadius: 1.5 }} />
            <Skeleton variant="text" width={150} height={36} />
          </Box>
          <Box sx={{ display: "flex", gap: 3, alignItems: "flex-start" }}>
            <Box sx={{ display: { xs: "none", sm: "block" }, width: 184, flexShrink: 0 }}>
              {[0, 1, 2, 3, 4, 5].map((index) => (
                <Skeleton
                  key={index}
                  variant="rounded"
                  height={34}
                  sx={{ mb: 1.25, borderRadius: 1.5 }}
                />
              ))}
            </Box>
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Skeleton variant="rounded" height={112} sx={{ mb: 2, borderRadius: 2 }} />
              {[0, 1, 2].map((index) => (
                <Skeleton
                  key={index}
                  variant="rounded"
                  height={52}
                  sx={{ mb: 1.25, borderRadius: 2 }}
                />
              ))}
            </Box>
          </Box>
        </Box>
      </Box>
      <Box role="status" aria-live="polite" sx={{ textAlign: "center", pb: 3, px: 2 }}>
        <Typography variant="body2" color="text.secondary">
          {statusText}
        </Typography>
      </Box>
    </Box>
  );
}

export default BootScreen;
