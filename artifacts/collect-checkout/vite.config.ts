import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/*
 * The checkout build.
 *
 * A SEPARATE application from the merchant dashboard, the admin console and the consumer web
 * app — its own package, its own bundle, its own deployment, its own domain. There is
 * deliberately no `APP_TARGET` flag folding several apps into one artifact: the consumer repo
 * was burned by exactly that (an admin console served on a customer domain), and this app is
 * the one a member of the PUBLIC loads, which makes the separation matter most here.
 *
 * The API base URL is injected at build time and REQUIRED for a production build, so a
 * deployment cannot silently ship pointing at the wrong API.
 */
const port = Number(process.env.PORT ?? 3200);
if (Number.isNaN(port) || port <= 0) throw new Error(`Invalid PORT: "${process.env.PORT}"`);

const apiBaseUrl = process.env.COLLECT_API_BASE_URL ?? "";
const isBuild = process.argv.includes("build");
if (isBuild && !apiBaseUrl) {
  throw new Error(
    "COLLECT_API_BASE_URL must be set for a production build so checkout knows which " +
      "Collection API to call. In dev it defaults to the Vite proxy at /api.",
  );
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "src") },
    // One React instance across this app and the linked design-system source. See the same
    // note in collect-merchant/vite.config.ts.
    dedupe: ["react", "react-dom"],
  },
  define: {
    "import.meta.env.COLLECT_API_BASE_URL": JSON.stringify(apiBaseUrl),
  },
  server: {
    port,
    strictPort: true,
    host: "0.0.0.0",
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
