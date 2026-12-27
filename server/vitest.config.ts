import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    // Jede Testdatei lädt eine eigene sql.js-WASM-Instanz. Auf Maschinen mit
    // vielen Kernen kann die Standardparallelität den Speicher sprengen und
    // zu sporadischen Hook-Timeouts führen; vier Worker reichen für die Suite.
    maxWorkers: 4,
  },
});
