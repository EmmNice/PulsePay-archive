import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/*
 * The merchant dashboard build.
 *
 * A SEPARATE application from the consumer web app, the checkout app and the admin
 * console — its own package, its own bundle, its own deployment. There is deliberately no
 * `APP_TARGET` flag folding several apps into one artifact: the consumer repo was burned
 * by exactly that (an admin console served on a customer domain), and Phase 1 recorded the
 * decision to keep these physically separate instead.
 *
 * The API base URL is injected at build time. It is REQUIRED for a production build rather
 * than defaulted, so a deployment cannot silently ship pointing at the wrong API — the
 * same "refuse to guess" posture the backend takes towards its own configuration.
 */
const port = Number(process.env.PORT ?? 3100);
if (Number.isNaN(port) || port <= 0) throw new Error(`Invalid PORT: "${process.env.PORT}"`);

const apiBaseUrl = process.env.COLLECT_API_BASE_URL ?? "";
const isBuild = process.argv.includes("build");
if (isBuild && !apiBaseUrl) {
  throw new Error(
    "COLLECT_API_BASE_URL must be set for a production build so the dashboard knows which " +
      "Collection API to call. In dev it defaults to the Vite proxy at /api.",
  );
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "src") },
    /*
     * ONE React instance, always.
     *
     * `@workspace/collect-ui` is a linked workspace package consumed as source, and it
     * carries its own React for its own type-checking. Without deduping, Vite would resolve
     * `react` from the design system's `node_modules` when bundling its files and from this
     * app's when bundling ours — two copies, two hook dispatchers, and every component in
     * the design system throwing "invalid hook call" at runtime.
     */
    dedupe: ["react", "react-dom"],
  },
  define: {
    // Empty string in dev → the client uses the same-origin `/api` proxy below.
    "import.meta.env.COLLECT_API_BASE_URL": JSON.stringify(apiBaseUrl),
  },
  server: {
    port,
    strictPort: true,
    host: "0.0.0.0",
    // In development the dashboard and the API are the same origin via this proxy, so the
    // session cookie is first-party and SameSite=Lax works without cross-site cookies.
    proxy: {
      "/api": {
        target: process.env.COLLECT_API_DEV_TARGET ?? "http://localhost:8080",
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api/, ""),
      },
    },
  },
  preview: { port, host: "0.0.0.0" },
  build: { outDir: path.resolve(import.meta.dirname, "dist"), emptyOutDir: true },
});
