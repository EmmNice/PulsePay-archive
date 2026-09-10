/**
 * No money value crosses this boundary carrying floating-point dust.
 *
 * ## The two real balances this is built from
 *
 * `fromWireAmount` rounded in `minor` mode and not in `major` mode. Production runs
 * `SWERV_AMOUNT_UNIT=major`, so the unrounded branch was the live one — and the provider computes
 * balances in binary floating point. Straight from the durable webhook inbox:
 *
 *     card.updated → "balance := 3.5199999999999996 USD"    (2.11 + 1.41)
 *     card.updated → "balance := 3.9299999999999997 USD"    (2.52 + 1.41)
 *
 * Both were stored into `numeric(10,2)` and rounded to 3.52 and 3.93, so no balance was ever wrong
 * on disk. The exposure was every guard and comparison that saw the value BEFORE the database did:
 * `balance >= amount` comparing 3.5199999999999996 against a customer asking for 3.52 refuses a
 * legitimate full withdrawal, and equality on money is unreliable full stop.
 *
 * Rounding is now symmetric across both units and both directions, and the precision comes from
 * the currency's own subdivision rather than an assumed two places.
 */
import { describe, it, expect, afterEach } from "vitest";
import { fromWireAmount, toWireAmount, readSwervAmount } from "../amounts.js";

const withUnit = (unit: "major" | "minor", run: () => void) => {
  const previous = process.env.SWERV_AMOUNT_UNIT;
  if (unit === "major") process.env.SWERV_AMOUNT_UNIT = "major";
  else delete process.env.SWERV_AMOUNT_UNIT;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env.SWERV_AMOUNT_UNIT;
    else process.env.SWERV_AMOUNT_UNIT = previous;
  }
};

afterEach(() => {
  delete process.env.SWERV_AMOUNT_UNIT;
});

describe("the exact balances production received", () => {
  it("reads 3.5199999999999996 as 3.52 in major mode, which is the live mode", () => {
    withUnit("major", () => {
      expect(fromWireAmount(3.5199999999999996, "USD")).toBe(3.52);
    });
  });

  it("reads 3.9299999999999997 as 3.93", () => {
    withUnit("major", () => {
      expect(fromWireAmount(3.9299999999999997, "USD")).toBe(3.93);
    });
  });

  it("makes the withdrawal guard behave — the dusty balance now covers the exact amount", () => {
    /*
     * The concrete consequence. A customer whose card holds $3.52 asking to withdraw $3.52 was
     * compared against 3.5199999999999996 and refused.
     */
    withUnit("major", () => {
      const balance = fromWireAmount(3.5199999999999996, "USD");
      expect(balance >= 3.52).toBe(true);
      expect(balance === 3.52).toBe(true);
    });
  });
});

describe("rounding is symmetric across both units", () => {
  it("rounds on read in major mode", () => {
    withUnit("major", () => {
      expect(fromWireAmount(10.149999999999999, "USD")).toBe(10.15);
    });
  });

  it("rounds on read in minor mode", () => {
    withUnit("minor", () => {
      expect(fromWireAmount(1015, "USD")).toBe(10.15);
    });
  });

  it("rounds on WRITE in major mode, so dust is never sent to the provider", () => {
    /*
     * Worse than receiving dust: the provider has no `numeric` column to clean it up on, and an
     * `integer`-typed field given a fractional value is a rejected request or a silent truncation.
     */
    withUnit("major", () => {
      // 10.15 * 3 === 30.449999999999996 in binary floating point.
      expect(toWireAmount(10.15 * 3, "USD")).toBe(30.45);
      // 0.1 + 0.2 === 0.30000000000000004, the canonical example.
      expect(toWireAmount(0.1 + 0.2, "USD")).toBe(0.3);
    });
  });

  it("rounds on write in minor mode", () => {
    withUnit("minor", () => {
      expect(toWireAmount(10.15, "USD")).toBe(1015);
      // The case the original comment named: 10.15 * 100 === 1014.9999999999998
      expect(Number.isInteger(toWireAmount(10.15, "USD"))).toBe(true);
    });
  });
});

describe("a value survives a full round trip unchanged", () => {
  /*
   * The property that matters more than any single case: converting to the wire and back must be
   * the identity on any amount the currency can actually express. A rounding rule applied on only
   * one side would fail this.
   */
  const amounts = [0, 0.01, 0.3, 1, 1.41, 2.11, 3.52, 10.15, 99.99, 1000, 12345.67];

  it.each(amounts)("major mode: %p", (amount) => {
    withUnit("major", () => {
      expect(fromWireAmount(toWireAmount(amount, "USD"), "USD")).toBe(amount);
    });
  });

  it.each(amounts)("minor mode: %p", (amount) => {
    withUnit("minor", () => {
      expect(fromWireAmount(toWireAmount(amount, "USD"), "USD")).toBe(amount);
    });
  });

  it("holds for naira as well as dollars", () => {
    withUnit("major", () => {
      for (const amount of [1, 1000, 2500.5, 1_000_000]) {
        expect(fromWireAmount(toWireAmount(amount, "NGN"), "NGN")).toBe(amount);
      }
    });
  });
});

describe("precision comes from the currency, not from a hardcoded 2", () => {
  it("uses the subdivision declared for the currency", () => {
    /*
     * `MINOR_UNITS_PER_MAJOR` is the single declaration of how finely a currency divides, and both
     * rounding and unit conversion read it. An unknown currency falls back to 100, which is stated
     * in that map rather than repeated as a literal at each call site.
     */
    withUnit("major", () => {
      expect(fromWireAmount(1.014, "USD")).toBe(1.01);
      expect(fromWireAmount(1.016, "NGN")).toBe(1.02);
      // An unlisted currency still gets a defined, documented precision.
      expect(fromWireAmount(1.004, "GBP")).toBe(1);
    });
  });

  it("rounds an exact half-cent DOWN, which is a float artefact and not a choice", () => {
    /*
     * ── STATED RATHER THAN CLAIMED ────────────────────────────────────────────
     *
     * `Math.round(1.005 * 100) / 100` is 1.00, not 1.01. Not a bug in the rounding: `1.005` is
     * stored as 1.00499999999999989, so it genuinely IS below the half. Any implementation built
     * on binary doubles behaves this way.
     *
     * It is asserted rather than hidden because the honest boundary of this function is worth
     * writing down. It does not matter for this integration — the provider sends amounts already
     * at two decimal places, so an exact half-cent never arrives — and a currency needing
     * true decimal half-up rounding would need integer minor units throughout, not a rounding
     * tweak here.
     *
     * If a future currency or a fee calculation ever produces exact half-units, this is the
     * assertion that will fail and point at the real fix.
     */
    withUnit("major", () => {
      expect(fromWireAmount(1.005, "USD")).toBe(1);
      // Whereas a value genuinely above the half rounds up, as expected.
      expect(fromWireAmount(1.0051, "USD")).toBe(1.01);
    });
  });
});

describe("what rounding must NOT do", () => {
  it("still refuses a non-numeric amount rather than rounding it to zero", () => {
    // A NaN reaching the ledger is the failure this assertion exists to prevent.
    expect(() => fromWireAmount("12.34" as unknown as number, "USD")).toThrow(TypeError);
    expect(() => toWireAmount(Number.NaN, "USD")).toThrow(TypeError);
    expect(() => fromWireAmount(Number.POSITIVE_INFINITY, "USD")).toThrow(TypeError);
  });

  it("still returns 0 for an absent balance, which is normal mid-issuance", () => {
    expect(fromWireAmount(null, "USD")).toBe(0);
    expect(fromWireAmount(undefined, "USD")).toBe(0);
  });

  it("leaves the fractional-value inference intact", () => {
    /*
     * `readSwervAmount` treats a fractional wire value as proof of major units — a minor unit
     * cannot be subdivided. Rounding must not disturb that, and must not round `0.3` away.
     */
    withUnit("minor", () => {
      const result = readSwervAmount(0.3, "USD");
      expect(result.major).toBe(0.3);
      expect(result.unit).toBe("major");
      expect(result.inferred).toBe(true);
      expect(result.raw).toBe(0.3);
    });
  });

  it("keeps the raw provider value, so a wrong interpretation stays correctable", () => {
    withUnit("minor", () => {
      expect(readSwervAmount(1000, "USD").raw).toBe(1000);
    });
  });
});
