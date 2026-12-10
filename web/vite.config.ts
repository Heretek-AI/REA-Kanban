import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Dev-proxy target from env (VITE_API_PORT, then PORT, fallback 4173)
// so the Vite dev server follows the backend port instead of a
// hardcoded one (#30).
const apiPort = process.env.VITE_API_PORT ?? process.env.PORT ?? "4173";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": resolve(import.meta.dirname, "src") },
  },
  server: {
    proxy: {
      "/api": `http://127.0.0.1:${apiPort}`,
      "/ws": `ws://127.0.0.1:${apiPort}`,
    },
  },
});
