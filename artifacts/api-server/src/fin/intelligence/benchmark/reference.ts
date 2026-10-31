/*
 * Reference answers for the benchmark, written independently of calculators.ts.
 *
 * These use the textbook closed-form formulas in plain floating point (calculators.ts works in kobo
 * and iterates), so an error in either shows up as a disagreement. Where a closed form does not
 * exist (debt payoff), the simulation here is written separately and differently: per-debt
 * balances in an array, interest applied as a factor, no shared helpers.
 *
 * A handful of results are also pinned as HAND-CHECKED literals in benchmark.test.ts, worked out
 * on paper, so the reference itself is anchored.
 */

/** Nigeria Tax Act 2025 personal income tax, as band widths. Source: NTA 2025, Fourth Schedule. */
const BAND_WIDTHS: ReadonlyArray<readonly [number, number]> = [
  [800_000, 0],
  [2_200_000, 0.15],
  [9_000_000, 0.18],
  [13_000_000, 0.21],
  [25_000_000, 0.23],
  [Infinity, 0.25],
];

export function refPaye(annualGross: number, annualRent = 0): { annualTax: number; monthlyTax: number; chargeable: number } {
  const pension = annualGross * 0.08;
  const relief = Math.min(annualRent * 0.2, 500_000);
  let remaining = Math.max(0, annualGross - pension - relief);
  const chargeable = remaining;
  let tax = 0;
  for (const [width, rate] of BAND_WIDTHS) {
    const slice = Math.min(remaining, width);
    tax += slice * rate;
    remaining -= slice;
    if (remaining <= 0) break;
  }
  return { annualTax: tax, monthlyTax: tax / 12, chargeable };
}

export function refFlatLoan(principal: number, ratePctForTerm: number, termDays: number, fees = 0) {
  const interest = principal * (ratePctForTerm / 100);
  const cost = interest + fees;
  return {
    interest,
    totalRepayable: principal + cost,
    annualisedPct: (cost / principal) * (365 / termDays) * 100,
  };
}

export function refRequiredMonthly(target: number, start: number, months: number): number {
  return Math.ceil(Math.max(0, target - start) / months);
}

export function refMonthsToTarget(target: number, start: number, monthly: number): number | null {
  if (start >= target) return 0;
  if (monthly <= 0) return null;
  return Math.ceil((target - start) / monthly);
}

/** Future value of a starting sum plus an end-of-month contribution, compounded monthly. */
export function refProjection(start: number, monthly: number, annualRatePct: number, months: number) {
  const r = annualRatePct / 100 / 12;
  const growthFactor = Math.pow(1 + r, months);
  const fv = r === 0 ? start + monthly * months : start * growthFactor + monthly * ((growthFactor - 1) / r);
  return { finalBalance: fv, contributed: start + monthly * months };
}

export function refFiftyThirtyTwenty(income: number) {
  return { needs: income * 0.5, wants: income * 0.3, savings: income * 0.2 };
}

export function refEmergency(essentials: number, held: number) {
  return [3, 6].map((m) => ({ months: m, amount: essentials * m, gap: Math.max(0, essentials * m - held) }));
}

/**
 * Debt payoff by simulation. Each month: interest is added to every open balance, the minimums are
 * paid, and whatever is left of the budget goes to the first open debt in priority order.
 */
export function refPayoff(
  debts: ReadonlyArray<{ name: string; balance: number; ratePct: number; minimum: number }>,
  budget: number,
  strategy: "avalanche" | "snowball",
): { months: number; totalInterest: number; order: string[] } | null {
  const idx = debts.map((_, i) => i);
  idx.sort((a, b) => {
    const da = debts[a]!;
    const db = debts[b]!;
    if (strategy === "avalanche") return db.ratePct - da.ratePct || da.balance - db.balance;
    return da.balance - db.balance || db.ratePct - da.ratePct;
  });
  const bal = debts.map((d) => d.balance);
  let interest = 0;
  for (let month = 1; month <= 600; month++) {
    for (let i = 0; i < bal.length; i++) {
      if (bal[i]! > 0.004) {
        const add = bal[i]! * (debts[i]!.ratePct / 100);
        bal[i] = bal[i]! + add;
        interest += add;
      }
    }
    let cash = budget;
    for (const i of idx) {
      const pay = Math.min(debts[i]!.minimum, bal[i]!, cash);
      bal[i] = bal[i]! - pay;
      cash -= pay;
    }
    for (const i of idx) {
      const pay = Math.min(bal[i]!, cash);
      bal[i] = bal[i]! - pay;
      cash -= pay;
    }
    if (bal.every((b) => b <= 0.004)) return { months: month, totalInterest: interest, order: idx.map((i) => debts[i]!.name) };
  }
  return null;
}

/** True when `actual` matches `expected` to within `pct` percent or `abs` naira, whichever is larger. */
export function close(actual: number | undefined | null, expected: number, pct = 0.05, abs = 1): boolean {
  if (actual === undefined || actual === null || !Number.isFinite(actual)) return false;
  return Math.abs(actual - expected) <= Math.max(abs, Math.abs(expected) * (pct / 100));
}
