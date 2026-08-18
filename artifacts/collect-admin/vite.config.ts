import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/*
 * The admin console build.
 *
 * THE MOST IMPORTANT SEPARATION IN THE PRODUCT. This is the console that can see across
 * merchants, and the consumer repo was burned by exactly one mistake: an admin surface folded
 * into a shared bundle and served on a customer domain. So there is no `APP_TARGET` flag, no
 * shared artifact and no shared origin — this app builds alone and deploys alone, behind
 * whatever network controls the platform puts in front of it.
 *
 * The API base URL is injected at build time and REQUIRED for a production build.
 */
const port = Number(process.env.PORT ?? 3300);
if (Number.isNaN(port) || port <= 0) throw new Error(`Invalid PORT: "${process.env.PORT}"`);

const apiBaseUrl = process.env.COLLECT_API_BASE_URL ?? "";
const isBuild = process.argv.includes("build");
if (isBuild && !apiBaseUrl) {
  throw new Error(
    "COLLECT_API_BASE_URL must be set for a production build so the admin console knows which " +
      "Collection API to call. In dev it defaults to the Vite proxy at /api.",
  );
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "src") },
    // One React instance across this app and the linked design-system source.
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
