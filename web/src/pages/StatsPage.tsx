import { useState } from "react";
import { Box, Stack, Typography } from "@mui/material";
import { AudioStatsPanel } from "../components/stats/AudioStatsPanel";
import { MeditationStatsPanel } from "../components/stats/MeditationStatsPanel";
import { RangeSelector } from "../components/stats/RangeSelector";
import { TaskStatsPanel } from "../components/stats/TaskStatsPanel";
import type { StatsRangeSelection } from "../api/statsApi";

/**
 * Statistik-Seite mit drei Sektionen. Die Zeitraumwahl gilt für alle
 * Sektionen; jede lädt und fehlert unabhängig. Es werden ausschließlich
 * die eigenen Daten angezeigt.
 */
export function StatsPage() {
  const [range, setRange] = useState<StatsRangeSelection>({ preset: "30d" });

  return (
    <Box>
      <Stack direction="row" alignItems="center" justifyContent="space-between" flexWrap="wrap" gap={1} mb={2}>
        <Typography variant="h4">Statistik</Typography>
        <RangeSelector value={range} onChange={setRange} />
      </Stack>

      <Stack spacing={3}>
        <TaskStatsPanel scope="mine" range={range} />
        <MeditationStatsPanel scope="mine" range={range} />
        <AudioStatsPanel scope="mine" range={range} />
      </Stack>
    </Box>
  );
}
