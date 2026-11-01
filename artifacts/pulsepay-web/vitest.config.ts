/**
 * Vitest config for the web app. Uses the node environment with a Storage stub instead of jsdom,
 * since tests only need localStorage/sessionStorage. Add jsdom when a test needs to render.
 */
import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      /*
       * Build-target aliases, resolved to the customer variants. `vite.config.ts` picks them per
       * `APP_TARGET`; tests still need them to resolve. `bundle-separation.test.ts` checks real builds.
       */
      "@app-root": path.resolve(import.meta.dirname, "src/CustomerApp.tsx"),
      "@admin-headers": path.resolve(
        import.meta.dirname,
        "src/lib/adminHeaders.customer.ts",
      ),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    setupFiles: ["./vitest.setup.ts"],
  },
});
