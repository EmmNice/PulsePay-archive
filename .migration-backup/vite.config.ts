import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { fileURLToPath } from "url";

// __dirname polyfill for ESM (required by Vercel Node 18/20)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Detect Replit dev env — NEVER load Replit plugins outside Replit
const isReplit = typeof process.env.REPL_ID === "string" && process.env.REPL_ID.length > 0;
const isDev = process.env.NODE_ENV !== "production";

export default defineConfig(async () => {
  const replitPlugins = (isReplit && isDev)
    ? await Promise.all([
        import("@replit/vite-plugin-runtime-error-modal").then((m) => m.default()),
        import("@replit/vite-plugin-cartographer").then((m) => m.cartographer()),
        import("@replit/vite-plugin-dev-banner").then((m) => m.devBanner()),
      ])
    : [];

  return {
    plugins: [react(), ...replitPlugins],
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "client", "src"),
        "@shared": path.resolve(__dirname, "shared"),
        "@assets": path.resolve(__dirname, "attached_assets"),
      },
    },
    root: path.resolve(__dirname, "client"),
    build: {
      outDir: path.resolve(__dirname, "dist/public"),
      emptyOutDir: true,
    },
    server: {
      fs: {
        strict: true,
        deny: ["**/.*"],
      },
    },
  };
});
