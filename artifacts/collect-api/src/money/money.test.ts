import { describe, expect, it } from "vitest";
import {
  AmountParseError,
  AmountRangeError,
  CurrencyMismatchError,
  UnknownCurrencyError,
} from "./errors.js";
import { allCurrencies, currency, exponentOf, isCurrencyCode } from "./currency.js";
import {
  MAX_SAFE_MINOR,
  absolute,
  add,
  allocate,
  applyRate,
  clamp,
  compare,
  equals,
  format,
  fromDecimalString,
  fromMinor,
  fromStoredMinor,
  greaterThan,
  isNegative,
  isZero,
  max,
  min,
  multiplyByInteger,
  negate,
  parsePercentageToBasisPoints,
  subtract,
  sum,
  toDecimalString,
  toMajorUnitNumber,
  tryFromDecimalString,
  zero,
} from "./money.js";

const ngn = (minor: number) => fromMinor(minor, "NGN");
const usd = (minor: number) => fromMinor(minor, "USD");

describe("currency registry", () => {
  it("knows the four currencies the platform must represent", () => {
    expect(allCurrencies().map((c) => c.code)).toEqual(["NGN", "USD", "EUR", "GBP"]);
  });

  it("rejects an unknown code rather than defaulting to NGN", () => {
    expect(() => currency("ZAR")).toThrow(UnknownCurrencyError);
    expect(isCurrencyCode("ZAR")).toBe(false);
  });

  it("exposes an exponent per currency instead of assuming two decimals", () => {
    // All four happen to be 2 today. The point is that callers read it rather
    // than hard-coding 100, so a 0- or 3-decimal currency needs no code change.
    for (const def of allCurrencies()) {
      expect(exponentOf(def.code)).toBe(def.exponent);
    }
  });
});

describe("construction", () => {
  it("builds from minor units", () => {
    expect(ngn(5000)).toEqual({ minor: 5000, currency: "NGN" });
  });

  it("rejects a fractional minor unit, because there is no half kobo", () => {
    // This is the guard that catches float arithmetic upstream.
    expect(() => ngn(100.5)).toThrow(AmountRangeError);
  });

  it("rejects non-finite amounts", () => {
    expect(() => ngn(Number.NaN)).toThrow(AmountRangeError);
    expect(() => ngn(Number.POSITIVE_INFINITY)).toThrow(AmountRangeError);
  });

  it("rejects amounts beyond exact integer representation", () => {
    expect(() => ngn(MAX_SAFE_MINOR + 2)).toThrow(AmountRangeError);
  });

  it("is immutable", () => {
    const amount = ngn(100);
    expect(() => {
      (amount as { minor: number }).minor = 999;
    }).toThrow();
  });
});

describe("decimal string parsing", () => {
  it("parses exact decimals without floating point", () => {
    expect(fromDecimalString("1234.56", "NGN").minor).toBe(123456);
    expect(fromDecimalString("0.01", "NGN").minor).toBe(1);
    expect(fromDecimalString("0", "NGN").minor).toBe(0);
  });

  it("right-pads a short fraction", () => {
    expect(fromDecimalString("1.5", "NGN").minor).toBe(150);
    expect(fromDecimalString("1", "NGN").minor).toBe(100);
  });

  it("handles negatives", () => {
    expect(fromDecimalString("-1.05", "NGN").minor).toBe(-105);
  });

  it("parses values parseFloat would corrupt", () => {
    // parseFloat("0.07") * 100 === 7.000000000000001
    expect(fromDecimalString("0.07", "NGN").minor).toBe(7);
    expect(fromDecimalString("1.11", "NGN").minor).toBe(111);
    expect(fromDecimalString("8.13", "NGN").minor).toBe(813);
    expect(fromDecimalString("1234567.89", "NGN").minor).toBe(123456789);
  });

  it("rejects more precision than the currency has, rather than truncating money away", () => {
    expect(() => fromDecimalString("10.999", "NGN")).toThrow(AmountParseError);
  });

  it("rejects malformed input instead of coercing it", () => {
    for (const bad of ["", " ", ".", "1.", "+1.00", "1,000.00", "1e3", "abc", "1.0.0", " 1.00 "]) {
      expect(() => fromDecimalString(bad, "NGN"), `"${bad}" should be rejected`).toThrow(
        AmountParseError,
      );
    }
  });

  it("tryFromDecimalString returns null rather than throwing, for bulk provider data", () => {
    expect(tryFromDecimalString("nonsense", "NGN")).toBeNull();
    expect(tryFromDecimalString(undefined, "NGN")).toBeNull();
    expect(tryFromDecimalString("12.34", "NGN")?.minor).toBe(1234);
  });
});

describe("rendering", () => {
  it("round-trips through a decimal string exactly", () => {
    for (const value of ["0.00", "0.01", "1.00", "1234.56", "-1.05", "99999999.99"]) {
      expect(toDecimalString(fromDecimalString(value, "NGN"))).toBe(value);
    }
  });

  it("pads small amounts correctly", () => {
    expect(toDecimalString(ngn(1))).toBe("0.01");
    expect(toDecimalString(ngn(0))).toBe("0.00");
    expect(toDecimalString(ngn(-1))).toBe("-0.01");
  });

  it("formats for display with the right symbol and grouping", () => {
    expect(format(ngn(123456789))).toBe("₦1,234,567.89");
    expect(format(usd(50))).toBe("$0.50");
    expect(format(ngn(-100))).toBe("-₦1.00");
    expect(format(ngn(100))).toBe("₦1.00");
  });
});

describe("currency safety", () => {
  it("refuses to add different currencies", () => {
    expect(() => add(ngn(100), usd(100))).toThrow(CurrencyMismatchError);
  });

  it("refuses to subtract, compare or clamp across currencies", () => {
    expect(() => subtract(ngn(100), usd(100))).toThrow(CurrencyMismatchError);
    expect(() => compare(ngn(100), usd(100))).toThrow(CurrencyMismatchError);
    expect(() => clamp(ngn(100), usd(0), ngn(200))).toThrow(CurrencyMismatchError);
  });

  it("treats equal amounts in different currencies as unequal without throwing", () => {
    // equals() is a predicate, so it answers false rather than exploding.
    expect(equals(ngn(100), usd(100))).toBe(false);
  });

  it("rejects a mismatched element inside sum", () => {
    expect(() => sum("NGN", [ngn(100), usd(100)])).toThrow(CurrencyMismatchError);
  });
});

describe("arithmetic", () => {
  it("adds and subtracts exactly", () => {
    expect(add(ngn(1999), ngn(1)).minor).toBe(2000);
    expect(subtract(ngn(2000), ngn(1)).minor).toBe(1999);
  });

  it("sums an empty list to a correctly-denominated zero", () => {
    // The currency is a parameter precisely so this case is well-defined.
    expect(sum("NGN", [])).toEqual(zero("NGN"));
  });

  it("negates and absolutes", () => {
    expect(negate(ngn(100)).minor).toBe(-100);
    expect(absolute(ngn(-100)).minor).toBe(100);
  });

  it("multiplies by integers and rejects fractional factors", () => {
    expect(multiplyByInteger(ngn(150), 3).minor).toBe(450);
    expect(() => multiplyByInteger(ngn(150), 1.5)).toThrow(AmountRangeError);
  });

  it("detects overflow in multiplication rather than losing precision", () => {
    expect(() => multiplyByInteger(ngn(MAX_SAFE_MINOR), 2)).toThrow(AmountRangeError);
  });

  it("keeps a long running sum exact where floats would drift", () => {
    // 0.1 + 0.2 !== 0.3 in floating point; in minor units it is just 10+20=30.
    let total = zero("NGN");
    for (let i = 0; i < 1000; i++) total = add(total, fromDecimalString("0.07", "NGN"));
    expect(total.minor).toBe(7000);
    expect(toDecimalString(total)).toBe("70.00");
  });
});

describe("rates", () => {
  it("applies a percentage given in basis points", () => {
    // 1.4% of ₦10,000.00 is ₦140.00, i.e. 14,000 kobo.
    const fee = applyRate(fromDecimalString("10000.00", "NGN"), 140);
    expect(fee.minor).toBe(14_000);
    expect(toDecimalString(fee)).toBe("140.00");
  });

  it("applies 7.5% VAT exactly", () => {
    expect(applyRate(fromDecimalString("100.00", "NGN"), 750).minor).toBe(750);
  });

  it("rounds half up, deterministically", () => {
    // 0.5% of ₦0.03 = 0.015 kobo -> 0.02
    expect(applyRate(ngn(3), 50).minor).toBe(0);
    // 50% of 5 kobo = 2.5 -> 3, not 2
    expect(applyRate(ngn(5), 5000).minor).toBe(3);
    // and on the negative side, half-up on magnitude
    expect(applyRate(ngn(-5), 5000).minor).toBe(-3);
  });

  it("rejects a fractional basis-point rate", () => {
    expect(() => applyRate(ngn(100), 1.5)).toThrow(AmountRangeError);
  });

  it("parses configuration percentages into basis points", () => {
    expect(parsePercentageToBasisPoints("1.4")).toBe(140);
    expect(parsePercentageToBasisPoints("7.5")).toBe(750);
    expect(parsePercentageToBasisPoints("100")).toBe(10_000);
    expect(parsePercentageToBasisPoints("0.01")).toBe(1);
  });

  it("rejects a percentage finer than basis-point granularity", () => {
    expect(() => parsePercentageToBasisPoints("1.234")).toThrow(AmountParseError);
  });
});

describe("allocate", () => {
  it("never loses or invents a minor unit", () => {
    // ₦0.05 three ways cannot divide evenly.
    const parts = allocate(ngn(5), [1, 1, 1]);
    expect(parts.map((p) => p.minor)).toEqual([2, 2, 1]);
    expect(sum("NGN", parts).minor).toBe(5);
  });

  it("respects weights", () => {
    // The 2:3:5 split from Flutterwave's own split-payment documentation.
    const parts = allocate(fromDecimalString("15500.00", "NGN"), [2, 3, 5]);
    expect(parts.map(toDecimalString)).toEqual(["3100.00", "4650.00", "7750.00"]);
    expect(sum("NGN", parts).minor).toBe(1_550_000);
  });

  it("is exact for pathological splits", () => {
    const parts = allocate(ngn(1), [1, 1, 1]);
    expect(parts.map((p) => p.minor)).toEqual([1, 0, 0]);
    expect(sum("NGN", parts).minor).toBe(1);
  });

  it("holds the sum invariant across many random splits", () => {
    // The property that makes a ledger balance: parts always re-sum to total.
    for (let i = 0; i < 500; i++) {
      const total = ngn(Math.floor(Math.random() * 1_000_000));
      const weights = Array.from(
        { length: 1 + Math.floor(Math.random() * 6) },
        () => Math.floor(Math.random() * 10),
      );
      if (weights.reduce((a, b) => a + b, 0) === 0) continue;
      expect(sum("NGN", allocate(total, weights)).minor).toBe(total.minor);
    }
  });

  it("splits a reversal the same way, preserving sign", () => {
    const parts = allocate(ngn(-5), [1, 1, 1]);
    expect(parts.map((p) => p.minor)).toEqual([-2, -2, -1]);
    expect(sum("NGN", parts).minor).toBe(-5);
  });

  it("allocates zero-weight entries nothing", () => {
    const parts = allocate(ngn(100), [1, 0]);
    expect(parts.map((p) => p.minor)).toEqual([100, 0]);
  });

  it("rejects degenerate weights", () => {
    expect(() => allocate(ngn(100), [])).toThrow(AmountRangeError);
    expect(() => allocate(ngn(100), [0, 0])).toThrow(AmountRangeError);
    expect(() => allocate(ngn(100), [-1, 2])).toThrow(AmountRangeError);
    expect(() => allocate(ngn(100), [1.5, 2])).toThrow(AmountRangeError);
  });
});

describe("comparison", () => {
  it("orders amounts", () => {
    expect(greaterThan(ngn(200), ngn(100))).toBe(true);
    expect(compare(ngn(100), ngn(100))).toBe(0);
    expect(min(ngn(100), ngn(200)).minor).toBe(100);
    expect(max(ngn(100), ngn(200)).minor).toBe(200);
  });

  it("clamps within bounds", () => {
    expect(clamp(ngn(500), ngn(100), ngn(200)).minor).toBe(200);
    expect(clamp(ngn(50), ngn(100), ngn(200)).minor).toBe(100);
    expect(clamp(ngn(150), ngn(100), ngn(200)).minor).toBe(150);
  });

  it("rejects inverted clamp bounds instead of silently returning nonsense", () => {
    expect(() => clamp(ngn(150), ngn(200), ngn(100))).toThrow(AmountRangeError);
  });

  it("answers zero and sign predicates", () => {
    expect(isZero(zero("NGN"))).toBe(true);
    expect(isNegative(ngn(-1))).toBe(true);
  });
});

describe("persistence", () => {
  it("reads BIGINT columns arriving as number, string or bigint", () => {
    expect(fromStoredMinor(5000, "NGN").minor).toBe(5000);
    expect(fromStoredMinor("5000", "NGN").minor).toBe(5000);
    expect(fromStoredMinor(5000n, "NGN").minor).toBe(5000);
    expect(fromStoredMinor("-5000", "NGN").minor).toBe(-5000);
  });

  it("rejects a decimal point in a minor-unit column", () => {
    // If this ever appears, the column type or a write path is wrong, and
    // rounding it here would hide that.
    expect(() => fromStoredMinor("50.00", "NGN")).toThrow(AmountParseError);
  });

  it("rejects a stored value beyond the exact JavaScript range", () => {
    expect(() => fromStoredMinor(BigInt(MAX_SAFE_MINOR) * 10n, "NGN")).toThrow(AmountRangeError);
  });

  it("converts to a major-unit number for display only", () => {
    expect(toMajorUnitNumber(ngn(123456))).toBeCloseTo(1234.56, 2);
  });
});
