import { defineConfig } from "vite";

export default defineConfig({
  server: {
    port: 4173,
  },
  build: {
    // MapLibre GL (~1 MB, lazy-loaded) and the bundled offline Joseph Town Pack are big by design.
    chunkSizeWarningLimit: 1200,
  },
});
