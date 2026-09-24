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
    withUnit("major", () => {
      expect(toWireAmount(10.15 * 3, "USD")).toBe(30.45);
      expect(toWireAmount(0.1 + 0.2, "USD")).toBe(0.3);
    });
  });

  it("rounds on write in minor mode", () => {
    withUnit("minor", () => {
      expect(toWireAmount(10.15, "USD")).toBe(1015);
      expect(Number.isInteger(toWireAmount(10.15, "USD"))).toBe(true);
    });
  });
});

describe("a value survives a full round trip unchanged", () => {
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
    withUnit("major", () => {
      expect(fromWireAmount(1.014, "USD")).toBe(1.01);
      expect(fromWireAmount(1.016, "NGN")).toBe(1.02);
      expect(fromWireAmount(1.004, "GBP")).toBe(1);
    });
  });

  it("rounds an exact half-cent DOWN, which is a float artefact and not a choice", () => {
    withUnit("major", () => {
      expect(fromWireAmount(1.005, "USD")).toBe(1);
      expect(fromWireAmount(1.0051, "USD")).toBe(1.01);
    });
  });
});

describe("what rounding must NOT do", () => {
  it("still refuses a non-numeric amount rather than rounding it to zero", () => {
    expect(() => fromWireAmount("12.34" as unknown as number, "USD")).toThrow(TypeError);
    expect(() => toWireAmount(Number.NaN, "USD")).toThrow(TypeError);
    expect(() => fromWireAmount(Number.POSITIVE_INFINITY, "USD")).toThrow(TypeError);
  });

  it("still returns 0 for an absent balance, which is normal mid-issuance", () => {
    expect(fromWireAmount(null, "USD")).toBe(0);
    expect(fromWireAmount(undefined, "USD")).toBe(0);
  });

  it("leaves the fractional-value inference intact", () => {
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
