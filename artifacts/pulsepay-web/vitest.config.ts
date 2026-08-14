/**
 * Vitest config for the web app.
 *
 * `environment: "node"` with a hand-rolled Storage stub rather than jsdom: the
 * only browser API these tests need is localStorage/sessionStorage, and pulling
 * in a full DOM implementation to get two key-value maps is a large dependency
 * for no extra confidence. Add jsdom if and when a test needs to render.
 */
import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "src") },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    setupFiles: ["./vitest.setup.ts"],
  },
});
