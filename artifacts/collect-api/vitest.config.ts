import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Migration tests each spin up their own in-process Postgres (PGlite).
    // They are independent, but they are also memory-hungry, so the pool is
    // bounded rather than left to scale with core count.
    //
    // `maxWorkers` is top-level in Vitest 4; the old nested `poolOptions.forks`
    // form was removed and is silently ignored rather than erroring.
    pool: "forks",
    maxWorkers: 4,
    // A migration suite that builds the whole schema takes longer than the
    // 5s default, and a timeout there looks like a schema bug rather than a
    // slow test, which wastes a lot of debugging time.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    reporters: ["default"],
    setupFiles: ["src/__tests__/support/blocked.ts"],
  },
});
