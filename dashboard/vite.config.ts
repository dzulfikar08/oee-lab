import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

export default defineConfig({
  plugins: [solid()],
  // dev: one plant on :8787 (SITE=sg01); /plants is answered by server.ts in the container
  server: { port: 5173, proxy: { "/api/sg01": { target: "http://localhost:8787", rewrite: (p) => p.replace(/^\/api\/sg01/, "/api") } } },
  build: { target: "es2022" },
});
