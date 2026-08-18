import { describe, expect, it } from "vitest";
import { exponentOf, formatMinor, parseMajorToMinor } from "./money.js";

describe("formatting minor units", () => {
  it("renders naira with grouping and two decimals", () => {
    expect(formatMinor(500_000, "NGN")).toBe("₦5,000.00");
    expect(formatMinor(0, "NGN")).toBe("₦0.00");
    expect(formatMinor(7, "NGN")).toBe("₦0.07");
    expect(formatMinor(123_456_789, "NGN")).toBe("₦1,234,567.89");
  });

  it("keeps a large amount exact — no float division of the whole value", () => {
    // A naive `minor / 100` on a big number loses precision; integer division does not.
    expect(formatMinor(999_999_999_999, "NGN")).toBe("₦9,999,999,999.99");
  });

  it("shows a negative amount with a leading minus", () => {
    expect(formatMinor(-2_550, "NGN")).toBe("-₦25.50");
  });
});

describe("parsing a major-unit amount", () => {
  it("reads a plain amount into minor units", () => {
    expect(parseMajorToMinor("50", "NGN")).toBe(5_000);
    expect(parseMajorToMinor("50.00", "NGN")).toBe(5_000);
    expect(parseMajorToMinor("50.5", "NGN")).toBe(5_050);
    expect(parseMajorToMinor("0.07", "NGN")).toBe(7);
  });

  it("refuses more precision than the currency has, rather than rounding", () => {
    // No half kobo — the same rule the backend enforces. null, so the UI shows an error.
    expect(parseMajorToMinor("50.005", "NGN")).toBeNull();
  });

  it("refuses non-numeric input", () => {
    for (const bad of ["", "abc", "5,000", "₦50", "-5", "5.", "."]) {
      expect(parseMajorToMinor(bad, "NGN"), bad).toBeNull();
    }
  });

  it("knows the currency exponents it represents", () => {
    expect(exponentOf("NGN")).toBe(2);
    expect(exponentOf("USD")).toBe(2);
  });
});
