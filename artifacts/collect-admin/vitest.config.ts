/**
 * Vitest for the admin console.
 *
 * `environment: "node"` and `.test.ts` only, matching the other deployables. The suite's main
 * job here is unusual and important: it asserts that the surface manifest tells the truth about
 * what this console can and cannot do, so the console's honesty about itself is enforced rather
 * than assumed.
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
