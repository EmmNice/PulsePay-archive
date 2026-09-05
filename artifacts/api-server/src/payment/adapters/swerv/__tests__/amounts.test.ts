/**
 * Amount-unit conversion.
 *
 * Swerv confirmed (2026-08-31) that card amounts are in the **smallest currency unit**:
 * $10.00 is sent as `1000`. That is the default these tests pin.
 *
 * The `major` override is still tested because this is a hundred-fold conversion and the
 * ability to correct it without a deploy is worth keeping — but note the guard has
 * flipped direction: only an explicit `major` disables the conversion, so a typo cannot
 * silently turn it off and start sending amounts a hundred times too small.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, it, expect, afterEach, beforeEach } from "vitest";
import {
  describeAmountUnit,
  fromWireAmount,
  swervAmountUnit,
  toWireAmount,
} from "../amounts.js";

afterEach(() => {
  delete process.env.SWERV_AMOUNT_UNIT;
});

describe("unit selection", () => {
  it("defaults to minor units, as Swerv confirmed", () => {
    expect(swervAmountUnit()).toBe("minor");
  });

  it("switches to major only on the exact string 'major'", () => {
    process.env.SWERV_AMOUNT_UNIT = "major";
    expect(swervAmountUnit()).toBe("major");
  });

  it.each(["MAJOR", "Major", "dollars", "naira", "true", "1", ""])(
    "treats %o as minor, so a typo cannot silently disable the conversion",
    (value) => {
      // The guard points the other way now: the dangerous mistake is turning the x100
      // conversion OFF and sending amounts a hundred times too small.
      process.env.SWERV_AMOUNT_UNIT = value;
      expect(swervAmountUnit()).toBe("minor");
    },
  );

  it("reports the active unit for the startup log, and flags an override", () => {
    expect(describeAmountUnit()).toContain("minor");
    process.env.SWERV_AMOUNT_UNIT = "major";
    expect(describeAmountUnit()).toContain("major");
    expect(describeAmountUnit()).toMatch(/overridden/i);
  });
});

describe("major mode (the explicit override)", () => {
  beforeEach(() => {
    process.env.SWERV_AMOUNT_UNIT = "major";
  });

  it("passes amounts through unchanged in both directions", () => {
    expect(toWireAmount(10, "USD")).toBe(10);
    expect(toWireAmount(10.5, "USD")).toBe(10.5);
    expect(fromWireAmount(10, "USD")).toBe(10);
    expect(fromWireAmount(1000, "NGN")).toBe(1000);
  });
});

describe("minor mode (the Swerv-confirmed default)", () => {
  it("multiplies on the way out and divides on the way in", () => {
    expect(toWireAmount(10, "USD")).toBe(1000);
    expect(fromWireAmount(1000, "USD")).toBe(10);
  });

  it("rounds rather than truncates, so a cent is not lost to binary representation", () => {
    // 10.15 * 100 === 1014.9999999999998 in IEEE-754. Truncating gives 1014,
    // which silently under-funds by a cent on every such amount.
    expect(toWireAmount(10.15, "USD")).toBe(1015);
    expect(toWireAmount(0.07, "USD")).toBe(7);
    expect(toWireAmount(29.29, "USD")).toBe(2929);
  });

  it("round-trips to the same major amount", () => {
    for (const amount of [0.01, 0.07, 1, 10.15, 29.29, 1234.56]) {
      expect(fromWireAmount(toWireAmount(amount, "USD"), "USD")).toBe(amount);
    }
  });

  it("returns 2dp on read rather than carrying binary dust", () => {
    expect(fromWireAmount(1015, "USD")).toBe(10.15);
    expect(fromWireAmount(1, "USD")).toBe(0.01);
  });
});

describe("defensive behaviour", () => {
  it("treats a missing balance as zero, because a card mid-issuance has none", () => {
    expect(fromWireAmount(undefined, "USD")).toBe(0);
    expect(fromWireAmount(null, "USD")).toBe(0);
  });

  it("refuses a non-numeric amount rather than producing NaN", () => {
    // A NaN here would be written to a numeric ledger column.
    expect(() => fromWireAmount("100" as unknown as number, "USD")).toThrow(TypeError);
    expect(() => fromWireAmount(Number.NaN, "USD")).toThrow(TypeError);
    expect(() => fromWireAmount(Number.POSITIVE_INFINITY, "USD")).toThrow(TypeError);
    expect(() => toWireAmount(Number.NaN, "USD")).toThrow(TypeError);
  });

  it("names the function and the offending value in the error", () => {
    expect(() => toWireAmount(Number.NaN, "USD")).toThrow(/toWireAmount/);
  });

  it("falls back to 100 minor units for an unknown currency instead of failing", () => {
    expect(toWireAmount(5, "GBP")).toBe(500);
    expect(fromWireAmount(500, "GBP")).toBe(5);
  });
});


/**
 * The integration doc has to agree with the code about which unit is the default.
 *
 * ## Why this is worth a test
 *
 * It had drifted. `docs/swerv-card-integration.md` §8 listed the `SWERV_AMOUNT_UNIT`
 * default as `major` and presented the question as unresolved, while the code defaulted
 * to `minor` and §10 of the SAME document recorded it as resolved. So the env-var table
 * an operator reads first stated the opposite of what the deployment actually does.
 *
 * That is a bad kind of stale for this particular variable. An operator investigating a
 * hundred-fold discrepancy on a card balance would read "default: major", conclude
 * amounts leave PulsePay unconverted, and go looking somewhere else entirely — the doc
 * would actively steer them away from the answer.
 *
 * Swerv's own Create Card page STILL says major, stated as an explicit correction
 * ("not 1,000 kobo"), and they have now confirmed minor twice in writing. So this is a
 * place where our doc has to actively contradict the vendor's published page, and a
 * reader who does not know that will "fix" the code in the wrong direction. Hence both
 * the prose and this test.
 */
describe("the integration doc agrees with the code", () => {
  const DOC = readFileSync(
    join(__dirname, "..", "..", "..", "..", "..", "..", "..", "docs", "swerv-card-integration.md"),
    "utf8",
  );

  it("the doc exists where this test expects it", () => {
    // Guards the relative path above: a moved doc must fail loudly rather than make every
    // assertion below vacuous.
    expect(DOC).toContain("SWERV_AMOUNT_UNIT");
  });

  it("the env-var table does not advertise `major` as the default", () => {
    const row = DOC.split("\n").find((l) => l.includes("| `SWERV_AMOUNT_UNIT`"));
    expect(row, "the SWERV_AMOUNT_UNIT row is missing from the env table").toBeTruthy();
    expect(row).toContain("`minor`");
    expect(row).not.toMatch(/\|\s*`major`\s*\|/);
  });

  it("the table's stated default is the one the code actually applies", () => {
    const row = DOC.split("\n").find((l) => l.includes("| `SWERV_AMOUNT_UNIT`"))!;
    // Whichever unit the row names as the default must be what swervAmountUnit() returns
    // with no override set. This is the assertion that would have caught the drift.
    delete process.env.SWERV_AMOUNT_UNIT;
    const documented = row.includes("`minor`") ? "minor" : "major";
    expect(swervAmountUnit()).toBe(documented);
  });

  it("warns the reader that Swerv's own page still contradicts it", () => {
    /*
     * Not decoration. Without this warning the most likely failure mode is a future
     * engineer reading the vendor's Create Card page, finding it unambiguous, and
     * flipping the default — turning off a conversion that is correct.
     */
    expect(DOC).toMatch(/still (live|says)/i);
    expect(DOC).toMatch(/not 1,000 kobo/);
  });

  it("records that the confirmation happened more than once", () => {
    // One verbal confirmation against a published page saying otherwise is thin evidence
    // for a 100× money conversion. Two is what makes overriding the page defensible.
    expect(DOC).toContain("2026-08-31");
    expect(DOC).toContain("2026-09-05");
  });
});
