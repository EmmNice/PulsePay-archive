/*
 * Runs the Fin benchmark and writes the baseline the regression test compares against.
 *
 *   pnpm exec tsx scripts/fin-benchmark.ts            print the report
 *   pnpm exec tsx scripts/fin-benchmark.ts --write    also update benchmark/baseline.json
 *
 * Update the baseline only when a change has been reviewed and the new numbers are intended.
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { HELDOUT } from "../src/fin/intelligence/benchmark/heldout.js";
import { HELDOUT_B } from "../src/fin/intelligence/benchmark/heldoutB.js";
import { HELDOUT_C } from "../src/fin/intelligence/benchmark/heldoutC.js";
import { HELDOUT_D } from "../src/fin/intelligence/benchmark/heldoutD.js";
import { reportMarkdown, runBenchmark } from "../src/fin/intelligence/benchmark/runner.js";
import { SCENARIOS } from "../src/fin/intelligence/benchmark/scenarios.js";

const here = dirname(fileURLToPath(import.meta.url));
const sets = { generated: SCENARIOS, heldout: HELDOUT, heldoutB: HELDOUT_B, heldoutC: HELDOUT_C, heldoutD: HELDOUT_D } as const;
const baseline: Record<string, unknown> = {};
for (const [name, scenarios] of Object.entries(sets)) {
  const r = runBenchmark(scenarios);
  console.log(`\n## ${name}\n\n${reportMarkdown(r)}`);
  baseline[name] = { scenarios: r.scenarios, scenariosPassed: r.scenariosPassed, byDimension: r.byDimension };
}
if (process.argv.includes("--write")) {
  const file = join(here, "../src/fin/intelligence/benchmark/baseline.json");
  writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`\nWrote ${file}`);
}
