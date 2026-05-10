import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";

// The frontend talks to the backend same-origin via these proxied prefixes,
// so no CORS or absolute URLs are needed in dev. Override the target with
// PROXY_TARGET if your backend runs on a different port.
const target = process.env.PROXY_TARGET ?? "http://localhost:1455";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": path.resolve(__dirname, "src") },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": target,
      "/v1": target,
      "/auth": target,
    },
  },
});
