import { describe, it, expect } from "vitest";
import type { FeeTier } from "../pricing";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { PRICING_BRACKETS, bracketProviderCostCeiling, minimumFeeForAmountRange, getTierForAmount } =
  await import("../pricing");
const { psbDisbursementCost } = await import("../fees");
const { bracketRowsFrom, priceInForceAt } = await import("../migrate_pricing_brackets");
const { toKobo } = await import("../money");

describe("the bracket set the operator asked for", () => {
  it("is exactly the five requested amount brackets, in order", () => {
    expect(
      PRICING_BRACKETS.map((b) => [b.minAmount, b.maxAmount]),
    ).toEqual([
      [0, 9_999.99],
      [10_000, 49_999.99],
      [50_000, 199_999.99],
      [200_000, 499_999.99],
      [500_000, null],
    ]);
  });

  it("starts at zero and ends unbounded, so every amount matches something", () => {
    expect(PRICING_BRACKETS[0]!.minAmount).toBe(0);
    expect(PRICING_BRACKETS[PRICING_BRACKETS.length - 1]!.maxAmount).toBeNull();
    for (const b of PRICING_BRACKETS.slice(0, -1)) {
      expect(b.maxAmount).not.toBeNull();
    }
  });

  it("is contiguous in exact kobo: no gaps, no overlaps", () => {
    for (let i = 1; i < PRICING_BRACKETS.length; i++) {
      const prev = PRICING_BRACKETS[i - 1]!;
      const cur = PRICING_BRACKETS[i]!;
      const gapKobo = toKobo(cur.minAmount) - toKobo(prev.maxAmount!);
      expect(gapKobo, `${prev.label} → ${cur.label} must be exactly one kobo apart`).toBe(1);
    }
  });
});

describe("the backend selects the bracket from the amount", () => {
  const tiers: FeeTier[] = PRICING_BRACKETS.map((b, i) => ({
    id: i + 1,
    label: b.label,
    minAmount: b.minAmount,
    maxAmount: b.maxAmount,
    standardFee: 50,
    tokenFee: bracketProviderCostCeiling(b),
    isActive: true,
    sortOrder: i + 1,
  }));

  const cases: [number, string][] = [
    [100, "₦0 – ₦9,999"],
    [9_999, "₦0 – ₦9,999"],
    [9_999.99, "₦0 – ₦9,999"],
    [10_000, "₦10,000 – ₦49,999"],
    [49_999.99, "₦10,000 – ₦49,999"],
    [50_000, "₦50,000 – ₦199,999"],
    [199_999.99, "₦50,000 – ₦199,999"],
    [200_000, "₦200,000 – ₦499,999"],
    [499_999.99, "₦200,000 – ₦499,999"],
    [500_000, "₦500,000 and above"],
    [10_000_000, "₦500,000 and above"],
  ];

  for (const [amount, label] of cases) {
    it(`₦${amount.toLocaleString()} → ${label}`, () => {
      expect(getTierForAmount(amount, tiers)?.label).toBe(label);
    });
  }

  it("leaves no amount above the minimum unmatched", () => {
    const probes = [100, 9_999.98, 9_999.99, 10_000, 10_000.01, 49_999.99, 50_000,
                    199_999.99, 200_000, 499_999.99, 500_000, 500_000.01];
    for (const amount of probes) {
      expect(getTierForAmount(amount, tiers), `₦${amount} matched no bracket`).not.toBeNull();
    }
  });
});

describe("no bracket can be priced into a loss", () => {
  it("floors each bracket at the 9PSB cost at its TOP, the worst case", () => {
    expect(PRICING_BRACKETS.map((b) => bracketProviderCostCeiling(b))).toEqual([10, 20, 40, 40, 40]);
    expect(minimumFeeForAmountRange(null)).toBe(psbDisbursementCost(Number.POSITIVE_INFINITY));
  });

  it("never carries a below-cost price forward from the old bands", () => {
    const rows = bracketRowsFrom([{ minAmount: 0, maxAmount: null, standardFee: 25 }]);
    for (const r of rows) {
      const cost = parseFloat(r.tokenFee);
      expect(parseFloat(r.standardFee), `${r.label} priced below its ₦${cost} cost`).toBeGreaterThanOrEqual(cost);
    }
    expect(rows[0]!.standardFee).toBe("25.00");
    expect(rows[2]!.standardFee).toBe("40.00");
  });

  it("keeps a healthy operator price exactly as entered", () => {
    const rows = bracketRowsFrom([{ minAmount: 0, maxAmount: null, standardFee: 250 }]);
    expect(rows.map((r) => r.standardFee)).toEqual(["250.00", "250.00", "250.00", "250.00", "250.00"]);
  });

  it("derives the break-even token fee rather than inheriting a typed one", () => {
    const rows = bracketRowsFrom([]);
    expect(rows.map((r) => r.tokenFee)).toEqual(["10.00", "20.00", "40.00", "40.00", "40.00"]);
  });
});

describe("the realignment carries forward the price actually in force", () => {
  it("reads the old price at each new bracket's lower bound", () => {
    const old = [
      { minAmount: 0, maxAmount: 49_999.99, standardFee: 30 },
      { minAmount: 50_000, maxAmount: null, standardFee: 120 },
    ];
    expect(priceInForceAt(0, old)).toBe(30);
    expect(priceInForceAt(10_000, old)).toBe(30);
    expect(priceInForceAt(50_000, old)).toBe(120);
    expect(priceInForceAt(500_000, old)).toBe(120);

    const rows = bracketRowsFrom(old);
    expect(rows.map((r) => r.standardFee)).toEqual([
      "30.00",
      "30.00",
      "120.00",
      "120.00",
      "120.00",
    ]);
  });

  it("falls back to a safe default where no old band covered the bracket", () => {
    const rows = bracketRowsFrom([{ minAmount: 100_000, maxAmount: null, standardFee: 90 }]);
    expect(rows[0]!.standardFee).toBe("50.00");
    expect(rows[1]!.standardFee).toBe("50.00");
    expect(parseFloat(rows[0]!.standardFee)).toBeGreaterThanOrEqual(parseFloat(rows[0]!.tokenFee));
  });

  it("writes the canonical boundaries, not the old ones", () => {
    const rows = bracketRowsFrom([{ minAmount: 0, maxAmount: 5_000, standardFee: 50 }]);
    expect(rows.map((r) => [r.minAmount, r.maxAmount])).toEqual([
      ["0.00", "9999.99"],
      ["10000.00", "49999.99"],
      ["50000.00", "199999.99"],
      ["200000.00", "499999.99"],
      ["500000.00", null],
    ]);
    expect(rows.map((r) => r.sortOrder)).toEqual([1, 2, 3, 4, 5]);
  });
});
