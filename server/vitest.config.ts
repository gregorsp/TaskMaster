import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    // Jede Testdatei lädt eine eigene sql.js-WASM-Instanz. Auf Maschinen mit
    // vielen Kernen kann die Standardparallelität den Speicher sprengen und
    // zu sporadischen Hook-Timeouts führen; vier Worker reichen für die Suite.
    maxWorkers: 4,
    // Vault-/Migrations-/Git-Tests sind dateisystemlastig und teilen sich die
    // CPU mit den sql.js-Workern; 5 s Standardtimeout ist dafür zu knapp.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
