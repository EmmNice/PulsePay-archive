import { describe, expect, it } from "vitest";

import { canQuoteTotal, utilityCharge, utilityTotal } from "../utilityFee";

describe("utilityCharge adds the fee", () => {
  it("adds a ₦200 fee to the real DSTV package prices", () => {
    expect(utilityCharge(2150, 200).total).toBe(2350);
    expect(utilityCharge(2950, 200).total).toBe(3150);
    expect(utilityCharge(5300, 200).total).toBe(5500);
  });

  it("never produces a total below the base — the whole point", () => {
    for (const base of [500, 1100, 2150, 9000, 24500]) {
      for (const fee of [0, 50, 100, 200]) {
        expect(utilityCharge(base, fee).total).toBeGreaterThanOrEqual(base);
      }
    }
  });

  it("itemises the parts so a sheet can show them separately", () => {
    expect(utilityCharge(2150, 200)).toEqual({ base: 2150, fee: 200, total: 2350 });
  });

  it("leaves the total equal to the base when the fee is off", () => {
    expect(utilityCharge(2150, 0)).toEqual({ base: 2150, fee: 0, total: 2150 });
  });

  it("treats a negative fee as zero rather than as a discount", () => {
    expect(utilityCharge(2150, -200)).toEqual({ base: 2150, fee: 0, total: 2150 });
  });

  it("ignores a non-finite or missing fee in the itemised breakdown", () => {
    expect(utilityCharge(2150, Number.NaN).total).toBe(2150);
    expect(utilityCharge(2150, null).total).toBe(2150);
    expect(utilityCharge(2150, undefined).total).toBe(2150);
  });

  it("computes in kobo, so a fractional fee cannot drift from the debit", () => {
    expect(utilityCharge(1000.1, 0.2).total).toBe(1000.3);
    expect(utilityCharge(2150.55, 100.05).total).toBe(2250.6);
  });

  it("floors a nonsense base at zero rather than propagating it", () => {
    expect(utilityCharge(-50, 200).total).toBe(200);
    expect(utilityCharge(Number.NaN, 200).base).toBe(0);
  });
});

describe("canQuoteTotal", () => {
  it("accepts a known fee, including zero", () => {
    expect(canQuoteTotal(0)).toBe(true);
    expect(canQuoteTotal(200)).toBe(true);
  });

  it("rejects an unknown fee, so a total is never guessed", () => {
    expect(canQuoteTotal(null)).toBe(false);
    expect(canQuoteTotal(undefined)).toBe(false);
    expect(canQuoteTotal(Number.NaN)).toBe(false);
    expect(canQuoteTotal(-1)).toBe(false);
  });
});

describe("utilityTotal is the headline figure, and refuses to guess", () => {
  it("is the bill plus the fee once the fee is known", () => {
    expect(utilityTotal(2150, 200)).toBe(2350);
    expect(utilityTotal(2150, 0)).toBe(2150);
  });

  it("is null, never the bare bill, while the fee is unknown", () => {
    // Showing ₦2,150 as the total when the customer will be charged ₦2,350 is a wrong price.
    expect(utilityTotal(2150, null)).toBeNull();
    expect(utilityTotal(2150, undefined)).toBeNull();
    expect(utilityTotal(2150, Number.NaN)).toBeNull();
  });

  it("agrees with the itemised breakdown whenever both can be shown", () => {
    for (const [base, fee] of [[2150, 200], [1000.1, 0.2], [24500, 0]] as const) {
      expect(utilityTotal(base, fee)).toBe(utilityCharge(base, fee).total);
    }
  });
});
