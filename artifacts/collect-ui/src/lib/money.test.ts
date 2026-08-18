import { describe, expect, it } from "vitest";
import { amountParts, exponentOf, formatMinor, symbolOf } from "./money.js";

describe("formatMinor", () => {
  it("formats naira from kobo with grouping and two decimals", () => {
    expect(formatMinor(500_000, "NGN")).toBe("₦5,000.00");
    expect(formatMinor(510_200, "NGN")).toBe("₦5,102.00");
    expect(formatMinor(1, "NGN")).toBe("₦0.01");
    expect(formatMinor(0, "NGN")).toBe("₦0.00");
  });

  it("stays exact for a large amount, where float division would not", () => {
    /*
     * The reason the whole/remainder split exists. 999_999_999_999 kobo is ₦9,999,999,999.99;
     * deriving it as `minor / 100` then formatting invites a floating-point artefact in the
     * last digit of a figure a merchant is reconciling against their bank.
     */
    expect(formatMinor(999_999_999_999, "NGN")).toBe("₦9,999,999,999.99");
    expect(formatMinor(Number.MAX_SAFE_INTEGER - 6, "NGN")).toBe("₦90,071,992,547,409.85");
  });

  it("renders a negative amount with the sign before the symbol", () => {
    expect(formatMinor(-250_050, "NGN")).toBe("-₦2,500.50");
  });

  it("adds an explicit plus only when asked, and only for a positive amount", () => {
    expect(formatMinor(1_000, "NGN", { signed: true })).toBe("+₦10.00");
    expect(formatMinor(-1_000, "NGN", { signed: true })).toBe("-₦10.00");
    expect(formatMinor(0, "NGN", { signed: true })).toBe("₦0.00");
  });

  it("omits the symbol in bare mode, for a column with a currency header", () => {
    expect(formatMinor(500_000, "NGN", { bare: true })).toBe("5,000.00");
  });

  it("renders a dash rather than NaN when there is no figure", () => {
    // "NaN" where an amount belongs is worse than admitting there is no number.
    expect(formatMinor(Number.NaN, "NGN")).toBe("₦—");
    expect(formatMinor(Number.POSITIVE_INFINITY, "NGN", { bare: true })).toBe("—");
  });

  it("truncates rather than rounding a non-integer input", () => {
    // A non-integer minor value is a caller bug; truncating keeps it deterministic and never
    // invents a kobo that was not there.
    expect(formatMinor(100.9, "NGN")).toBe("₦1.00");
  });

  it("handles the other represented currencies", () => {
    expect(formatMinor(123_456, "USD")).toBe("$1,234.56");
    expect(formatMinor(123_456, "EUR")).toBe("€1,234.56");
    expect(formatMinor(123_456, "GBP")).toBe("£1,234.56");
  });

  it("falls back to the code for an unknown currency instead of guessing a symbol", () => {
    expect(formatMinor(120_000, "KES")).toBe("KES 1,200.00");
  });
});

describe("exponentOf / symbolOf", () => {
  it("knows the represented currencies", () => {
    expect(exponentOf("NGN")).toBe(2);
    expect(symbolOf("NGN")).toBe("₦");
    expect(symbolOf("GBP")).toBe("£");
  });

  it("defaults an unknown currency to two decimals", () => {
    expect(exponentOf("ZZZ")).toBe(2);
  });
});

describe("amountParts", () => {
  it("splits an amount so a design can size the fraction differently", () => {
    expect(amountParts(510_200, "NGN")).toEqual({
      sign: "",
      symbol: "₦",
      whole: "5,102",
      fraction: ".00",
    });
  });

  it("carries the sign separately from the symbol", () => {
    expect(amountParts(-99, "NGN")).toEqual({
      sign: "-",
      symbol: "₦",
      whole: "0",
      fraction: ".99",
    });
  });

  it("reports a dash for a non-finite amount", () => {
    expect(amountParts(Number.NaN, "NGN").whole).toBe("—");
  });
});

describe("the module deliberately offers no inverse", () => {
  it("exports no parse/unformat function", async () => {
    /*
     * THE INVARIANT. Display is a dead end: there is no way to turn a rendered string back
     * into an amount, so a rounded or grouped figure can never re-enter arithmetic. Amounts
     * sent to the API are composed in minor units directly.
     */
    const module = await import("./money.js");
    const names = Object.keys(module);
    expect(names.some((name) => /parse|unformat|toMinor|fromDisplay/i.test(name))).toBe(false);
    expect(names.sort()).toEqual(["amountParts", "exponentOf", "formatMinor", "symbolOf"]);
  });
});
