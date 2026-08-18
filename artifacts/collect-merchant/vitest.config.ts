/**
 * Vitest for the merchant dashboard.
 *
 * `environment: "node"`, and every test file is a `.test.ts` over PURE logic — the API
 * client, money formatting, the session reducer, the route/permission map. The React
 * components are kept thin enough that their behaviour lives in those tested modules, so a
 * DOM implementation earns no confidence here and is not pulled in. If a component ever
 * grows logic worth rendering, add jsdom then.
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
