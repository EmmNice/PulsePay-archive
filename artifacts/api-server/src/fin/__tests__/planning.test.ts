import { describe, it, expect } from "vitest";

import { detectRecurring, upcomingCommitments, MIN_OCCURRENCES } from "../recurring.js";
import {
  buildCashFlow,
  dailyRunRate,
  assessAffordability,
  planSavings,
  daysLeftInMonth,
  MIN_RUN_RATE_DAYS,
} from "../cashflow.js";
import { buildHealthIndicator, weakestDimension, INDICATOR_DISCLOSURE } from "../health.js";

const DAY = 86_400_000;
const NOW = new Date("2026-08-20T12:00:00Z");

function debit(daysAgo: number, amount: number, counterparty: string, type = "bank_transfer") {
  return {
    amount,
    type,
    direction: "DEBIT",
    status: "completed",
    createdAt: new Date(NOW.getTime() - daysAgo * DAY),
    counterparty,
  };
}

describe("a pattern is only called recurring when the data shows a rhythm", () => {
  it("needs three occurrences, not two", () => {
    expect(MIN_OCCURRENCES).toBe(3);
    const two = detectRecurring([debit(60, 150_000, "LANDLORD"), debit(30, 150_000, "LANDLORD")], NOW);
    expect(two).toEqual([]);

    const three = detectRecurring(
      [debit(90, 150_000, "LANDLORD"), debit(60, 150_000, "LANDLORD"), debit(30, 150_000, "LANDLORD")],
      NOW,
    );
    expect(three).toHaveLength(1);
    expect(three[0]!.cadence).toBe("monthly");
    expect(three[0]!.payee).toBe("LANDLORD");
  });

  it("tolerates a price rise, because it is still the same commitment", () => {
    const found = detectRecurring(
      [debit(90, 150_000, "LANDLORD"), debit(60, 155_000, "LANDLORD"), debit(30, 160_000, "LANDLORD")],
      NOW,
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.typicalAmount).toBe(155_000);
  });

  it("refuses wildly different amounts to the same person", () => {
    const found = detectRecurring(
      [debit(60, 2_000, "CHIDI"), debit(30, 5_000, "CHIDI"), debit(1, 180_000, "CHIDI")],
      NOW,
    );
    expect(found).toEqual([]);
  });

  it("refuses a set of intervals that is not actually regular", () => {
    const found = detectRecurring(
      [debit(74, 5_000, "GYM"), debit(14, 5_000, "GYM"), debit(7, 5_000, "GYM"), debit(0, 5_000, "GYM")],
      NOW,
    );
    expect(found.every((p) => p.cadence !== "monthly")).toBe(true);
  });

  it("gives no expected date for an irregular rhythm", () => {
    const found = detectRecurring(
      [debit(50, 5_000, "SHOP"), debit(30, 5_000, "SHOP"), debit(3, 5_000, "SHOP")],
      NOW,
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.cadence).toBe("irregular");
    expect(found[0]!.expectedNext).toBeNull();
  });

  it("will not invent a payee", () => {
    const found = detectRecurring(
      [
        { amount: 20_000, type: "transfer_out", direction: "DEBIT", createdAt: new Date(NOW.getTime() - 90 * DAY) },
        { amount: 20_000, type: "transfer_out", direction: "DEBIT", createdAt: new Date(NOW.getTime() - 60 * DAY) },
        { amount: 20_000, type: "transfer_out", direction: "DEBIT", createdAt: new Date(NOW.getTime() - 30 * DAY) },
      ],
      NOW,
    );
    expect(found).toEqual([]);
  });

  it("leaves fees out of the customer's commitments", () => {
    const found = detectRecurring(
      [
        debit(90, 1_000, "PulsePay", "card_maintenance_fee"),
        debit(60, 1_000, "PulsePay", "card_maintenance_fee"),
        debit(30, 1_000, "PulsePay", "card_maintenance_fee"),
      ],
      NOW,
    );
    expect(found).toEqual([]);
  });

  it("never treats money arriving as a recurring expense", () => {
    const salary = [90, 60, 30].map((d) => ({
      amount: 400_000,
      type: "transfer_in",
      direction: "CREDIT",
      createdAt: new Date(NOW.getTime() - d * DAY),
      counterparty: "EMPLOYER LTD",
    }));
    expect(detectRecurring(salary, NOW)).toEqual([]);
  });
});

describe("scheduled payments are facts, and are filtered accordingly", () => {
  const at = (days: number) => new Date(NOW.getTime() + days * DAY);

  it("lists what is due, soonest first", () => {
    const out = upcomingCommitments(
      [
        { name: "Netflix", amount: "6500", frequency: "monthly", nextPaymentDate: at(20), status: "ACTIVE" },
        { name: "Gym", amount: "15000", frequency: "monthly", nextPaymentDate: at(3), status: "ACTIVE" },
      ],
      NOW,
    );
    expect(out.map((c) => c.name)).toEqual(["Gym", "Netflix"]);
    expect(out[0]!.daysAway).toBe(3);
  });

  it("drops cancelled and suspended instructions, because nothing will be collected", () => {
    const out = upcomingCommitments(
      [
        { name: "Old", amount: "1000", nextPaymentDate: at(2), status: "CANCELLED" },
        { name: "Paused", amount: "1000", nextPaymentDate: at(2), status: "SUSPENDED" },
        { name: "Inactive", amount: "1000", nextPaymentDate: at(2), isActive: false },
      ],
      NOW,
    );
    expect(out).toEqual([]);
  });

  it("KEEPS a past-due instruction, which is the most urgent kind", () => {
    const out = upcomingCommitments(
      [{ name: "Rent", amount: "150000", nextPaymentDate: at(-4), status: "PAST_DUE" }],
      NOW,
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.daysAway).toBe(-4);
    expect(out[0]!.status).toBe("PAST_DUE");
  });

  it("ignores anything beyond the horizon", () => {
    const out = upcomingCommitments(
      [{ name: "Annual", amount: "50000", nextPaymentDate: at(200), status: "ACTIVE" }],
      NOW,
    );
    expect(out).toEqual([]);
  });
});

describe("a daily rate is measured, or it is not reported", () => {
  it("refuses to compute one from a few days of history", () => {
    expect(MIN_RUN_RATE_DAYS).toBe(14);
    const rate = dailyRunRate([debit(3, 80_000, "SHOP")], NOW);
    expect(rate.perDay).toBeNull();
    expect(rate.unavailableReason).toBe("insufficient-history");
  });

  it("says so when there is no spending at all, rather than reporting zero", () => {
    const rate = dailyRunRate([], NOW);
    expect(rate.perDay).toBeNull();
    expect(rate.unavailableReason).toBe("no-spending");
  });

  it("counts EVERYTHING in the rate used for projections", () => {
    const ordinary = Array.from({ length: 20 }, (_, i) => debit(i + 1, 1_000, "SHOP", "airtime"));
    const withRent = [...ordinary, debit(10, 200_000, "LANDLORD")];

    const a = dailyRunRate(ordinary, NOW).perDay!;
    const b = dailyRunRate(withRent, NOW).perDay!;
    expect(b).toBeGreaterThan(a * 5);
    expect(dailyRunRate(withRent, NOW).oneOffTotal).toBe(200_000);
  });

  it("reports what an ordinary day costs as a SEPARATE figure", () => {
    const spends = [
      ...Array.from({ length: 20 }, (_, i) => debit(i + 1, 4_000, "SHOP", "airtime")),
      debit(10, 40_000, "LANDLORD"),
    ];
    const rate = dailyRunRate(spends, NOW);
    expect(rate.everydayPerDay).not.toBeNull();
    expect(rate.everydayPerDay!).toBeLessThan(rate.perDay!);
  });

  it("suppresses the ordinary-day figure when trimming removed most of the spending", () => {
    const spends = [
      ...Array.from({ length: 20 }, (_, i) => debit(i + 1, 1_000, "SHOP", "airtime")),
      debit(10, 200_000, "LANDLORD"),
    ];
    expect(dailyRunRate(spends, NOW).everydayPerDay).toBeNull();
  });
});

describe("can I afford this", () => {
  const commitments = upcomingCommitments(
    [{ name: "Rent", amount: "100000", nextPaymentDate: new Date(NOW.getTime() + 5 * DAY), status: "ACTIVE" }],
    NOW,
  );
  const ordinary = Array.from({ length: 25 }, (_, i) => debit(i + 1, 2_000, "SHOP", "airtime"));

  function cash(balance: number) {
    return buildCashFlow({ balance, transactions: ordinary, commitments, now: NOW });
  }

  it("says outright when the money is not there", () => {
    const a = assessAffordability({ amount: 500_000, cashFlow: cash(100_000) });
    expect(a.verdict).toBe("insufficient-balance");
  });

  it("does not call a purchase affordable just because the balance covers it", () => {
    const a = assessAffordability({ amount: 100_000, cashFlow: cash(150_000) });
    expect(a.verdict).toBe("not-without-going-short");
    expect(a.committedBeforeMonthEnd).toBe(100_000);
    expect(a.remainingAfter!).toBeLessThan(0);
  });

  it("distinguishes comfortable from tight using the customer's own spending", () => {
    const tight = assessAffordability({ amount: 100_000, cashFlow: cash(230_000) });
    const comfortable = assessAffordability({ amount: 100_000, cashFlow: cash(600_000) });
    expect(tight.verdict).toBe("tight");
    expect(comfortable.verdict).toBe("comfortable");
    expect(tight.weeklyYardstick).toBeGreaterThan(0);
  });

  it("returns every figure behind the verdict, so the reasoning can be disputed", () => {
    const a = assessAffordability({ amount: 50_000, cashFlow: cash(400_000) });
    expect(a.balance).toBe(400_000);
    expect(a.expectedOrdinarySpend).toBeGreaterThan(0);
    expect(a.remainingAfter).not.toBeNull();
  });

  it("answers unknown, not comfortable, when the rate cannot be measured", () => {
    const thin = buildCashFlow({
      balance: 400_000,
      transactions: [debit(2, 1_000, "SHOP", "airtime")],
      commitments: [],
      now: NOW,
    });
    const a = assessAffordability({ amount: 50_000, cashFlow: thin });
    expect(a.verdict).toBe("unknown");
    expect(a.expectedOrdinarySpend).toBeNull();
  });

  it("gives no month-end projection without a rate to project from", () => {
    const thin = buildCashFlow({
      balance: 400_000,
      transactions: [debit(2, 1_000, "SHOP", "airtime")],
      commitments: [],
      now: NOW,
    });
    expect(thin.projectedMonthEnd).toBeNull();
  });

  it("counts only the commitments that fall inside the rest of the month", () => {
    const nextMonth = upcomingCommitments(
      [{ name: "Later", amount: "90000", nextPaymentDate: new Date(NOW.getTime() + 30 * DAY), status: "ACTIVE" }],
      NOW,
    );
    const cf = buildCashFlow({ balance: 200_000, transactions: ordinary, commitments: nextMonth, now: NOW });
    expect(cf.committed).toBe(90_000);
    const a = assessAffordability({ amount: 10_000, cashFlow: cf });
    expect(a.committedBeforeMonthEnd).toBe(0);
  });

  it("knows how many days are left in the month", () => {
    expect(daysLeftInMonth(new Date("2026-08-20T12:00:00Z"))).toBe(11);
    expect(daysLeftInMonth(new Date("2026-08-31T12:00:00Z"))).toBe(0);
    expect(daysLeftInMonth(new Date("2026-02-10T12:00:00Z"))).toBe(18);
  });
});

describe("a savings target, costed", () => {
  it("breaks a goal into monthly, weekly and daily amounts", () => {
    const plan = planSavings({ target: 1_000_000, months: 6 });
    expect(Math.round(plan.perMonth)).toBe(166_667);
    expect(Math.round(plan.perWeek)).toBe(38_462);
    expect(Math.round(plan.perDay)).toBe(5_479);
  });

  it("counts what is already saved", () => {
    const plan = planSavings({ target: 1_000_000, months: 6, alreadySaved: 400_000 });
    expect(plan.remaining).toBe(600_000);
    expect(Math.round(plan.perMonth)).toBe(100_000);
  });

  it("says nothing about achievability when no surplus has been measured", () => {
    const plan = planSavings({ target: 1_000_000, months: 6 });
    expect(plan.fitsCurrentSurplus).toBeNull();
    expect(plan.shortfallPerMonth).toBeNull();
  });

  it("quantifies the shortfall when a surplus has been measured", () => {
    const plan = planSavings({ target: 1_000_000, months: 6, monthlySurplus: 140_000 });
    expect(plan.fitsCurrentSurplus).toBe(false);
    expect(Math.round(plan.shortfallPerMonth!)).toBe(26_667);
  });

  it("reports no shortfall when the surplus covers it", () => {
    const plan = planSavings({ target: 600_000, months: 6, monthlySurplus: 140_000 });
    expect(plan.fitsCurrentSurplus).toBe(true);
    expect(plan.shortfallPerMonth).toBe(0);
  });
});

describe("the health indicator shows its workings and is not a credit score", () => {
  const ordinary = Array.from({ length: 25 }, (_, i) => debit(i + 1, 2_000, "SHOP", "airtime"));
  const cashFlow = buildCashFlow({
    balance: 300_000,
    transactions: ordinary,
    commitments: [],
    now: NOW,
  });

  it("says what it is not, in the text that travels with the figure", () => {
    const h = buildHealthIndicator({
      cashFlow,
      monthlyIncome: 500_000,
      monthlySpend: 300_000,
      monthlySpendHistory: [280_000, 300_000],
      recurring: [],
    });
    expect(h.disclosure).toBe(INDICATOR_DISCLOSURE);
    expect(h.disclosure).toMatch(/not a credit score/i);
  });

  it("explains every dimension with the figures it came from", () => {
    const h = buildHealthIndicator({
      cashFlow,
      monthlyIncome: 500_000,
      monthlySpend: 300_000,
      monthlySpendHistory: [280_000, 300_000],
      recurring: [],
    });
    expect(h.dimensions.length).toBeGreaterThanOrEqual(4);
    for (const d of h.dimensions) {
      expect(d.explanation.length).toBeGreaterThan(20);
      expect(d.score).toBeGreaterThanOrEqual(0);
      expect(d.score).toBeLessThanOrEqual(100);
    }
  });

  it("skips what it cannot measure instead of scoring it zero", () => {
    const thin = buildCashFlow({
      balance: 5_000,
      transactions: [debit(2, 500, "SHOP", "airtime")],
      commitments: [],
      now: NOW,
    });
    const h = buildHealthIndicator({
      cashFlow: thin,
      monthlyIncome: 0,
      monthlySpend: 0,
      monthlySpendHistory: [],
      recurring: [],
    });
    expect(h.overall).toBeNull();
    expect(h.band).toBe("unknown");
    expect(h.dimensionsMeasured).toBe(0);
    expect(h.notMeasured.length).toBeGreaterThan(0);
    for (const n of h.notMeasured) expect(n.reason.length).toBeGreaterThan(10);
  });

  it("averages only over what was measured, and says how many that was", () => {
    const h = buildHealthIndicator({
      cashFlow,
      monthlyIncome: 500_000,
      monthlySpend: 300_000,
      monthlySpendHistory: [],
      recurring: [],
    });
    expect(h.dimensionsMeasured).toBe(h.dimensions.length);
    expect(h.notMeasured.map((n) => n.key)).toContain("spending-consistency");
    const mean =
      h.dimensions.reduce((s, d) => s + d.score, 0) / h.dimensions.length;
    expect(h.overall).toBe(Math.round(mean));
  });

  it("scores spending more than you receive worse than spending less", () => {
    const frugal = buildHealthIndicator({
      cashFlow, monthlyIncome: 500_000, monthlySpend: 200_000,
      monthlySpendHistory: [200_000, 210_000], recurring: [],
    });
    const overspending = buildHealthIndicator({
      cashFlow, monthlyIncome: 500_000, monthlySpend: 520_000,
      monthlySpendHistory: [500_000, 520_000], recurring: [],
    });
    expect(frugal.overall!).toBeGreaterThan(overspending.overall!);
  });

  it("names the weakest dimension, which is the part worth talking about", () => {
    const h = buildHealthIndicator({
      cashFlow, monthlyIncome: 500_000, monthlySpend: 495_000,
      monthlySpendHistory: [480_000, 495_000], recurring: [],
    });
    const weakest = weakestDimension(h)!;
    expect(weakest).not.toBeNull();
    for (const d of h.dimensions) expect(weakest.score).toBeLessThanOrEqual(d.score);
  });

  it("returns no weakest dimension when nothing could be measured", () => {
    const thin = buildCashFlow({ balance: 0, transactions: [], commitments: [], now: NOW });
    const h = buildHealthIndicator({
      cashFlow: thin, monthlyIncome: 0, monthlySpend: 0, monthlySpendHistory: [], recurring: [],
    });
    expect(weakestDimension(h)).toBeNull();
  });
});
