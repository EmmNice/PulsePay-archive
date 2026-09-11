/**
 * The five transfer pricing brackets: contiguous, gapless, and never priced below cost.
 *
 * ## What these guard
 *
 * The operator's decision is a fixed set of amount brackets, each with one price they enter:
 *
 *     ₦0 – ₦9,999 · ₦10,000 – ₦49,999 · ₦50,000 – ₦199,999 · ₦200,000 – ₦499,999 · ₦500,000+
 *
 * Three separate things can go wrong with that, and each has actually happened in this codebase:
 *
 *   1. **A GAP.** Bands were once a full naira apart (…max 5000, next min 5001), so ₦5,000.50
 *      matched no band and fell through to the flat-rate fallback — a different price from the one
 *      the screen showed. Contiguity is asserted in exact kobo below, not by eye.
 *
 *   2. **A PRICE BELOW COST.** 9PSB charge ₦10/₦20/₦40 by transfer size whatever we charge. A ₦25
 *      token fee once sat on a band reaching ₦50,000, where the cost is ₦40, so every free-token
 *      transfer at the top of that band lost ₦15 — silently, because the transfer succeeded.
 *
 *   3. **DRIFT between the screen and the engine.** If the admin form carries its own copy of the
 *      boundaries, the two can disagree, and then the price shown is not the price charged.
 *      `PRICING_BRACKETS` is the single source of truth and the seed, the migration and the UI all
 *      derive from it.
 */
import { describe, it, expect } from "vitest";
import type { FeeTier } from "../pricing";

/*
 * Set before the modules load, and load them dynamically for that reason.
 *
 * `pricing.ts` imports `db`, which resolves DATABASE_URL at module scope and throws without one.
 * A static `import` is hoisted above any assignment in this file, so the env var has to be in place
 * before the import evaluates — hence top-level await rather than a plain import. Nothing connects:
 * the pool is constructed lazily and these are pure functions.
 */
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
    // Only the last bracket may be unbounded — an unbounded middle bracket would make every
    // bracket above it unreachable.
    for (const b of PRICING_BRACKETS.slice(0, -1)) {
      expect(b.maxAmount).not.toBeNull();
    }
  });

  it("is contiguous in exact kobo: no gaps, no overlaps", () => {
    for (let i = 1; i < PRICING_BRACKETS.length; i++) {
      const prev = PRICING_BRACKETS[i - 1]!;
      const cur = PRICING_BRACKETS[i]!;
      /*
       * Compared in integer kobo deliberately. In naira floats the adjacent pair
       * 9,999.99 → 10,000.00 differs by 0.010000000000218, which a `=== 0.01` test reads as a gap
       * on bands that are in fact contiguous. This is the same reasoning as auditPricingTiers.
       */
      const gapKobo = toKobo(cur.minAmount) - toKobo(prev.maxAmount!);
      expect(gapKobo, `${prev.label} → ${cur.label} must be exactly one kobo apart`).toBe(1);
    }
  });
});

describe("the backend selects the bracket from the amount", () => {
  /** The brackets as the fee engine sees them, priced at a safe flat ₦50. */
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

  /*
   * Every boundary, from both sides. Off-by-one-kobo at a boundary is the entire failure mode
   * here, so the cases are the exact edges rather than comfortable mid-bracket amounts.
   */
  const cases: [number, string][] = [
    [100, "₦0 – ₦9,999"],           // the minimum transfer
    [9_999, "₦0 – ₦9,999"],
    [9_999.99, "₦0 – ₦9,999"],      // top of bracket 1, to the kobo
    [10_000, "₦10,000 – ₦49,999"],  // bottom of bracket 2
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
    // Walks the kobo either side of every boundary; an unmatched amount silently falls through to
    // the flat-rate fallback, which is a different price from the one the screen shows.
    const probes = [100, 9_999.98, 9_999.99, 10_000, 10_000.01, 49_999.99, 50_000,
                    199_999.99, 200_000, 499_999.99, 500_000, 500_000.01];
    for (const amount of probes) {
      expect(getTierForAmount(amount, tiers), `₦${amount} matched no bracket`).not.toBeNull();
    }
  });
});

describe("no bracket can be priced into a loss", () => {
  it("floors each bracket at the 9PSB cost at its TOP, the worst case", () => {
    // Cost is monotonic in amount, so the top of the bracket is where a price is most likely to be
    // underwater. An unbounded bracket is worst-case the top rate.
    expect(PRICING_BRACKETS.map((b) => bracketProviderCostCeiling(b))).toEqual([10, 20, 40, 40, 40]);
    expect(minimumFeeForAmountRange(null)).toBe(psbDisbursementCost(Number.POSITIVE_INFINITY));
  });

  it("never carries a below-cost price forward from the old bands", () => {
    /*
     * The realignment inherits the operator's price, but not a loss. This is the exact defect
     * migrate_flat_pricing had to repair: a ₦25 fee on a band whose top costs ₦40.
     */
    const rows = bracketRowsFrom([{ minAmount: 0, maxAmount: null, standardFee: 25 }]);
    for (const r of rows) {
      const cost = parseFloat(r.tokenFee);
      expect(parseFloat(r.standardFee), `${r.label} priced below its ₦${cost} cost`).toBeGreaterThanOrEqual(cost);
    }
    // The ₦25 survives only where it is genuinely above cost (the ₦10 bracket).
    expect(rows[0]!.standardFee).toBe("25.00");
    // …and is lifted to cost where it was not.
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
    // Two old bands: ₦30 under ₦50k, ₦120 above it.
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
      "30.00",  // ₦0 – ₦9,999      inherits the ₦30 band
      "30.00",  // ₦10,000 – ₦49,999
      "120.00", // ₦50,000 – ₦199,999 inherits the ₦120 band
      "120.00", // ₦200,000 – ₦499,999
      "120.00", // ₦500,000+
    ]);
  });

  it("falls back to a safe default where no old band covered the bracket", () => {
    // An old set that started at ₦100,000 leaves the lower brackets with nothing to inherit.
    const rows = bracketRowsFrom([{ minAmount: 100_000, maxAmount: null, standardFee: 90 }]);
    expect(rows[0]!.standardFee).toBe("50.00"); // fallback, and above the ₦10 cost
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
    // Ordering is positional, so the screen lists them smallest-first without the operator
    // maintaining a sort column by hand.
    expect(rows.map((r) => r.sortOrder)).toEqual([1, 2, 3, 4, 5]);
  });
});
