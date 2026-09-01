/**
 * The startup log must report the amount unit the adapter actually uses.
 *
 * ## The bug
 *
 * `logPaymentProviderStatus` computed the unit independently:
 *
 *     amountUnit = process.env.SWERV_AMOUNT_UNIT === "minor" ? "minor" : "major"
 *
 * which is the exact inverse of the real rule in `amounts.ts`:
 *
 *     swervAmountUnit() = process.env.SWERV_AMOUNT_UNIT === "major" ? "major" : "minor"
 *
 * Swerv confirmed the smallest-currency-unit convention, so minor is correct and is the
 * default. With the variable unset — which is every environment — the adapter multiplied by
 * 100 while the startup banner announced `amountUnit=major`.
 *
 * This is the worst field in the system to be wrong about in a log. A wrong unit is a
 * hundred-fold money error on a card balance, this line is precisely what an operator reads
 * to check it before enabling funding, and it stated the opposite of the truth with
 * confidence. `describeAmountUnit()` had been written for this log and wired into nothing.
 *
 * The fix is structural: one copy of the rule, and the log asks it. These tests hold that.
 */
import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { swervAmountUnit, describeAmountUnit, toWireAmount } = await import(
  "../../adapters/swerv/amounts"
);

const CONFIG_RAW = fs.readFileSync(path.join(__dirname, "..", "PaymentConfig.ts"), "utf8");

/**
 * The file with comments removed.
 *
 * Needed because the fix's own docblock QUOTES the buggy expression in order to explain it,
 * so a negative assertion against the raw text matches the explanation and fails. Asserting
 * on prose rather than on code is a trap that has already produced two false failures in
 * this codebase; the comparison has to be against what actually executes.
 */
const CONFIG_SRC = CONFIG_RAW.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

const ORIGINAL = process.env.SWERV_AMOUNT_UNIT;
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.SWERV_AMOUNT_UNIT;
  else process.env.SWERV_AMOUNT_UNIT = ORIGINAL;
});

describe("the rule has exactly one implementation", () => {
  it("the config log calls swervAmountUnit rather than reading the env var", () => {
    expect(CONFIG_SRC).toMatch(/swervAmountUnit\(\)/);
    expect(CONFIG_SRC).toMatch(/amountUnit=\$\{swervUnit\}/);
  });

  it("the comment-stripper actually works, so the negative assertions mean something", () => {
    // A stripper that silently removed everything would make every "not.toMatch" below pass
    // for ever. Pin both directions.
    expect(CONFIG_SRC).toMatch(/export const paymentConfig/);
    expect(CONFIG_SRC.length).toBeLessThan(CONFIG_RAW.length);
    expect(CONFIG_RAW).toMatch(/SWERV_AMOUNT_UNIT === "minor"/); // present in the docblock
    expect(CONFIG_SRC).not.toMatch(/SWERV_AMOUNT_UNIT === "minor"/); // absent from the code
  });

  it("the config no longer re-derives the unit from process.env", () => {
    // The precise shape of the bug, and its mirror image, so a "fix" that merely flips the
    // comparison cannot pass — flipping it would be correct today and wrong the moment the
    // default changes, because it would still be a second copy.
    expect(CONFIG_SRC).not.toMatch(/SWERV_AMOUNT_UNIT === "minor"/);
    expect(CONFIG_SRC).not.toMatch(/SWERV_AMOUNT_UNIT === "major"\s*\?\s*"major"/);
  });
});

describe("the default is minor, because Swerv confirmed it", () => {
  it("sends minor units when the variable is unset", () => {
    delete process.env.SWERV_AMOUNT_UNIT;
    expect(swervAmountUnit()).toBe("minor");
    // $12.34 becomes 1234 cents. The assertion that would have caught the original defect.
    expect(toWireAmount(12.34, "USD")).toBe(1234);
  });

  it("honours an explicit minor", () => {
    process.env.SWERV_AMOUNT_UNIT = "minor";
    expect(swervAmountUnit()).toBe("minor");
  });

  it("only an exact 'major' disables the conversion", () => {
    /*
     * The guard direction matters: a typo must not silently switch off the ×100 and start
     * sending amounts a hundred times too small. Anything that is not exactly "major" means
     * minor.
     */
    for (const typo of ["Major", "MAJOR", " major", "maior", "1", "true", ""]) {
      process.env.SWERV_AMOUNT_UNIT = typo;
      expect(swervAmountUnit(), `"${typo}" must not enable major`).toBe("minor");
    }
    process.env.SWERV_AMOUNT_UNIT = "major";
    expect(swervAmountUnit()).toBe("major");
    expect(toWireAmount(12.34, "USD")).toBe(12.34);
  });
});

describe("overriding to major is announced, not silent", () => {
  it("the config warns when the override is active", () => {
    // It contradicts what Swerv confirmed, so it must be visible on every boot rather than
    // discovered by reconciling a balance that is out by 100×.
    expect(CONFIG_SRC).toMatch(/swervUnit === "major"/);
    expect(CONFIG_SRC).toMatch(/describeAmountUnit\(\)/);
  });

  it("the description names the override and the contradiction", () => {
    process.env.SWERV_AMOUNT_UNIT = "major";
    const text = describeAmountUnit();
    expect(text).toMatch(/overridden/i);
    expect(text).toMatch(/contrary to Swerv/i);
  });

  it("the description states the conversion in the default case", () => {
    delete process.env.SWERV_AMOUNT_UNIT;
    const text = describeAmountUnit();
    expect(text).toMatch(/minor/);
    expect(text).toMatch(/Swerv-confirmed/i);
  });
});
