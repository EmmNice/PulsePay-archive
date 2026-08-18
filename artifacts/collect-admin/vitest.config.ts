/**
 * Vitest for the admin console.
 *
 * `environment: "node"` and `.test.ts` only, matching the other deployables. The React
 * components are kept thin: the decisions worth testing live in pure modules — the API client's
 * query building and error classification, the session state machine, and the surface manifest —
 * so a DOM implementation would earn no confidence here and is not pulled in.
 *
 * The manifest test is the unusual one and it still earns its place: it asserts that no screen is
 * offered to a role whose endpoint would refuse it, so the navigation cannot quietly start lying
 * about what an operator can do.
 */
import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
