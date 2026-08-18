/**
 * Vitest for the checkout app.
 *
 * `environment: "node"` and `.test.ts` only, matching the other two deployables. What is
 * tested here is the pure logic the payer's experience depends on: which amount to display,
 * whether to keep polling, and which phase the checkout is in. Those are the decisions that
 * cost money if they are wrong, and none of them needs a DOM.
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
