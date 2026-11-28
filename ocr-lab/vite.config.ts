import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The Bun server mounts this build at /app/. Vite's dev server proxies the
// API so the dashboard can be developed without rebuilding the server.
export default defineConfig({
  root: "web",
  base: "/app/",
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": "http://127.0.0.1:8790",
      "/metrics": "http://127.0.0.1:8790",
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
  },
});
