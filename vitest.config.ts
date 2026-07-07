import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["server/payment/__tests__/**/*.test.ts"],
    exclude: ["node_modules", "dist"],
    // Each test file gets a fresh module registry — prevents cross-test pollution
    isolate: true,
    // Show individual test names in output
    reporter: "verbose",
    // Global setup: silence console.warn/log noise from provider init messages
    setupFiles: ["server/payment/__tests__/setup.ts"],
    // Generous timeout for retry backoff tests
    testTimeout: 20_000,
    hookTimeout: 10_000,
  },
  resolve: {
    alias: {
      "@shared": path.resolve(__dirname, "shared"),
    },
  },
});
