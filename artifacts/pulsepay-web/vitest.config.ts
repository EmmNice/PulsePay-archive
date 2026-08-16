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
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      /*
       * The two build-target aliases, resolved here to the CUSTOMER variants.
       *
       * `vite.config.ts` picks these per `APP_TARGET` so that each build contains only
       * one application. Tests import modules that reference them, so they have to
       * resolve to something — and the customer variants are the right default,
       * because a test that renders the app should get the app the public sees.
       *
       * `bundle-separation.test.ts` does not rely on these: it shells out to a real
       * `vite build` for each target and inspects the output, which is the only way to
       * assert on what a deployment actually contains.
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
