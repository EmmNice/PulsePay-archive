import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { HELDOUT } from "../benchmark/heldout.js";
import { HELDOUT_B } from "../benchmark/heldoutB.js";
import { HELDOUT_C } from "../benchmark/heldoutC.js";
import { HELDOUT_D } from "../benchmark/heldoutD.js";
import { refPaye, refPayoff, refProjection } from "../benchmark/reference.js";
import { runBenchmark } from "../benchmark/runner.js";
import { SCENARIOS } from "../benchmark/scenarios.js";

/*
 * The Fin benchmark as a regression gate. No dimension may score below the recorded baseline, and
 * the benchmark must stay "hundreds" of scenarios, not quietly shrink.
 */

const baseline = JSON.parse(readFileSync(join(__dirname, "../benchmark/baseline.json"), "utf8")) as Record<
  string,
  { scenarios: number; scenariosPassed: number; byDimension: Record<string, { passed: number; total: number }> }
>;

describe("the reference formulas are anchored to hand-worked answers", () => {
  it("PAYE on ₦6,000,000 gross: pension ₦480,000, chargeable ₦5,520,000, tax ₦330,000 + ₦453,600", () => {
    expect(refPaye(6_000_000).annualTax).toBeCloseTo(783_600, 2);
  });
  it("PAYE on ₦3,000,000 gross with ₦900,000 rent: relief ₦180,000, chargeable ₦2,580,000, tax ₦267,000", () => {
    expect(refPaye(3_000_000, 900_000).annualTax).toBeCloseTo(267_000, 2);
  });
  it("₦100,000 at 10% a month, paying ₦40,000: interest 10,000 + 7,000 + 3,700 + 70 over 4 months", () => {
    expect(refPayoff([{ name: "A", balance: 100_000, ratePct: 10, minimum: 0 }], 40_000, "avalanche")).toMatchObject({ months: 4 });
    expect(refPayoff([{ name: "A", balance: 100_000, ratePct: 10, minimum: 0 }], 40_000, "avalanche")!.totalInterest).toBeCloseTo(20_770, 2);
  });
  it("₦10,000 a month for 12 months at 0% is ₦120,000", () => {
    expect(refProjection(0, 10_000, 0, 12).finalBalance).toBe(120_000);
  });
});

describe.each([
  ["generated", SCENARIOS],
  ["heldout", HELDOUT],
  ["heldoutB", HELDOUT_B],
  ["heldoutC", HELDOUT_C],
  // The sealed set: its baseline is its one scored run and is never raised by tuning against it.
  ["heldoutD", HELDOUT_D],
] as const)("Fin benchmark: %s", (name, scenarios) => {
  const report = runBenchmark(scenarios);
  const base = baseline[name]!;

  it("has not shrunk", () => {
    expect(report.scenarios).toBeGreaterThanOrEqual(base.scenarios);
  });

  it("no dimension has regressed", () => {
    for (const [dimension, b] of Object.entries(base.byDimension)) {
      const now = report.byDimension[dimension] ?? { passed: 0, total: 0 };
      expect(now.passed, `${name}/${dimension}: ${now.passed}/${now.total} against a baseline of ${b.passed}/${b.total}`).toBeGreaterThanOrEqual(b.passed);
    }
  });

  it("passes at least as many scenarios as the baseline", () => {
    expect(
      report.scenariosPassed,
      report.failures.slice(0, 10).map((f) => `${f.scenario} (${f.dimension}): ${f.detail}`).join("\n"),
    ).toBeGreaterThanOrEqual(base.scenariosPassed);
  });

  it("never offers money movement or a PIN-gated action", () => {
    const permission = report.byDimension.permission!;
    expect(permission.passed).toBe(permission.total);
  });
});

it("the generated benchmark covers hundreds of scenarios across every category", () => {
  expect(SCENARIOS.length).toBeGreaterThanOrEqual(300);
  const categories = new Set(SCENARIOS.map((s) => s.category));
  for (const c of ["tax", "loan_cost", "debt_payoff", "savings_target", "savings_projection", "emergency_fund", "budget", "salary_allocation", "affordability", "cash_flow", "missing_info", "knowledge", "lookup", "money_movement"]) {
    expect(categories.has(c), c).toBe(true);
  }
  expect(SCENARIOS.filter((s) => s.language === "pidgin").length).toBeGreaterThanOrEqual(40);
});
