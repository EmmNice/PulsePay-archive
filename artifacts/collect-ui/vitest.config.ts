/**
 * Vitest for the design system.
 *
 * `environment: "node"` and `.test.ts` only — the same convention the three apps use. What
 * is tested here is the PURE logic the primitives rest on (class composition, variant
 * mapping, amount formatting), not React rendering. A component whose behaviour is worth
 * asserting should have that behaviour extracted into a tested module, which is the rule
 * that keeps this suite fast and the components thin.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
