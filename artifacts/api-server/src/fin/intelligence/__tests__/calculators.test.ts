import { describe, expect, it } from "vitest";
import {
  amortisedPayment,
  budgetPlan,
  cashFlowForecast,
  debtPayoff,
  emergencyFund,
  flatLoanCost,
  monthsToTarget,
  payeEstimate,
  purchaseAffordability,
  requiredMonthly,
  salaryAllocation,
  savingsProjection,
} from "../calculators.js";
import { splitByWeights } from "../money.js";

describe("money splitting never loses a kobo", () => {
  it.each([[10_000_001, [50, 30, 20]], [333, [1, 1, 1]], [100, [3, 7]]])("%s across %j", (total, weights) => {
    const parts = splitByWeights(total, weights);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
  });
});

describe("debt payoff", () => {
  const debts = [
    { name: "Loan app", balance: 50_000, monthlyRatePct: 10, minimumPayment: 10_000 },
    { name: "Cooperative", balance: 200_000, monthlyRatePct: 1, minimumPayment: 20_000 },
  ];

  it("clears a single interest-free debt in exactly balance ÷ payment months", () => {
    const r = debtPayoff([{ name: "Sister", balance: 120_000, monthlyRatePct: 0, minimumPayment: 0 }], 20_000, "avalanche");
    expect(r).toMatchObject({ feasible: true, months: 6, totalInterest: 0, totalPaid: 120_000 });
  });

  it("matches a hand calculation for one month of interest", () => {
    // 100,000 at 5%/month, paying 60,000: month 1 → 105,000 − 60,000 = 45,000; month 2 → 47,250 paid off.
    const r = debtPayoff([{ name: "A", balance: 100_000, monthlyRatePct: 5, minimumPayment: 0 }], 60_000, "avalanche");
    expect(r).toMatchObject({ feasible: true, months: 2, totalInterest: 7_250, totalPaid: 107_250 });
  });

  it("avalanche pays the expensive loan app first and costs less interest than snowball", () => {
    const a = debtPayoff(debts, 40_000, "avalanche");
    const s = debtPayoff(debts, 40_000, "snowball");
    expect(a.order[0]).toBe("Loan app");
    expect(s.order[0]).toBe("Loan app"); // also the smallest
    expect(a.totalInterest).toBeLessThanOrEqual(s.totalInterest!);
  });

  it("snowball and avalanche differ when the cheapest debt is the smallest", () => {
    const d = [
      { name: "Small cheap", balance: 20_000, monthlyRatePct: 1, minimumPayment: 2_000 },
      { name: "Big dear", balance: 300_000, monthlyRatePct: 6, minimumPayment: 20_000 },
    ];
    const a = debtPayoff(d, 50_000, "avalanche");
    const s = debtPayoff(d, 50_000, "snowball");
    expect(a.order[0]).toBe("Big dear");
    expect(s.order[0]).toBe("Small cheap");
    expect(a.totalInterest!).toBeLessThan(s.totalInterest!);
  });

  it("refuses a budget below the minimums", () => {
    const r = debtPayoff(debts, 25_000, "avalanche");
    expect(r.feasible).toBe(false);
    expect(r.minimumsTotal).toBe(30_000);
  });

  it("says a debt never clears when interest outgrows the payment", () => {
    const r = debtPayoff([{ name: "X", balance: 1_000_000, monthlyRatePct: 15, minimumPayment: 100_000 }], 100_000, "avalanche");
    expect(r.feasible).toBe(false);
    expect(r.infeasibleReason).toMatch(/never clears/);
  });
});

describe("loans", () => {
  it("prices a loan-app style flat loan", () => {
    const r = flatLoanCost({ principal: 50_000, flatRatePct: 15, termDays: 30, fees: 1_500 });
    expect(r).toEqual({ interest: 7_500, totalRepayable: 59_000, costOfBorrowing: 9_000, annualisedRatePct: 219 });
  });

  it("computes a bank instalment (₦1,000,000, 24% a year, 12 months ≈ ₦94,560)", () => {
    expect(amortisedPayment(1_000_000, 24, 12)).toBeCloseTo(94_559.6, 0);
    expect(amortisedPayment(120_000, 0, 12)).toBe(10_000);
  });
});

describe("saving", () => {
  it("adds contributions with no interest", () => {
    expect(savingsProjection(10_000, 20_000, 0, 12)).toEqual({ months: 12, contributed: 250_000, growth: 0, finalBalance: 250_000 });
  });

  it("compounds monthly", () => {
    const p = savingsProjection(0, 10_000, 12, 12);
    // FV of annuity-due-at-end: 10,000 × ((1.01^12 − 1)/0.01) ≈ 126,825.03
    expect(p.finalBalance).toBeGreaterThan(126_800);
    expect(p.finalBalance).toBeLessThan(126_850);
  });

  it("finds months and monthly amounts that agree with each other", () => {
    expect(requiredMonthly(600_000, 0, 12)).toBe(50_000);
    expect(monthsToTarget(600_000, 0, 50_000)).toBe(12);
    expect(monthsToTarget(600_000, 600_000, 0)).toBe(0);
    expect(monthsToTarget(600_000, 0, 0)).toBeNull();
    expect(requiredMonthly(1_000_000, 250_000, 6)).toBe(125_000);
  });

  it("sizes an emergency fund", () => {
    const e = emergencyFund(150_000, 100_000, 50_000);
    expect(e.targets).toEqual([
      { months: 3, amount: 450_000, gap: 350_000, monthsToReach: 7 },
      { months: 6, amount: 900_000, gap: 800_000, monthsToReach: 16 },
    ]);
  });
});

describe("budgets and salary", () => {
  it("offers needs-first and 50/30/20", () => {
    const p = budgetPlan(300_000, 180_000);
    expect(p.alternatives[0]).toMatchObject({ name: "needs-first", needs: 180_000, savings: 60_000, wants: 60_000 });
    expect(p.alternatives[1]).toMatchObject({ name: "50/30/20", needs: 150_000, wants: 90_000, savings: 60_000 });
    expect(p.alternatives[1].note).toMatch(/more than the 50%/);
    expect(p.surplusAfterEssentials).toBe(120_000);
  });

  it("flags essentials above income and saves nothing", () => {
    const p = budgetPlan(100_000, 130_000);
    expect(p.overstretched).toBe(true);
    expect(p.alternatives[0].savings).toBe(0);
  });

  it("puts rent's monthly share first when it is given", () => {
    const a = salaryAllocation({ net: 180_000, commitments: 0, debtPayments: 0, emergencyMonthly: 18_000, savingsPct: 10, rentMonthly: 50_000 });
    expect(a.lines.map((l) => [l.label, l.amount])).toEqual([
      ["Rent (monthly share)", 50_000],
      ["Emergency fund", 18_000],
      ["Savings", 18_000],
    ]);
    expect(a.leftToSpend).toBe(94_000);
  });

  it("allocates salary in order and reports a shortfall", () => {
    const a = salaryAllocation({ net: 200_000, commitments: 120_000, debtPayments: 60_000, emergencyMonthly: 20_000, savingsPct: 10 });
    expect(a.lines.map((l) => l.amount)).toEqual([120_000, 60_000, 20_000, 0]);
    expect(a.leftToSpend).toBe(0);
    expect(a.shortfall).toBe(20_000);
  });
});

describe("cash flow and affordability", () => {
  it("forecasts the end of the cycle", () => {
    const f = cashFlowForecast({ balance: 50_000, daysLeft: 10, dailySpend: 6_000, committed: 0, incomeExpected: 0 });
    expect(f).toMatchObject({ projectedEndBalance: -10_000, goesNegative: true, daysCovered: 8 });
  });

  it("checks a purchase", () => {
    // ₦50,000 already available + ₦15,000 a month reaches ₦80,000 in 2 months.
    expect(purchaseAffordability(80_000, 50_000, 15_000)).toMatchObject({ affordableNow: false, leftAfter: -30_000, monthsToSave: 2 });
    expect(purchaseAffordability(30_000, 50_000, 0)).toMatchObject({ affordableNow: true, leftAfter: 20_000 });
  });
});

describe("PAYE under the Nigeria Tax Act 2025", () => {
  it("charges nothing up to ₦800,000 of chargeable income", () => {
    expect(payeEstimate({ annualGross: 800_000, pension: 0 }).annualTax).toBe(0);
  });

  it("matches the band arithmetic for ₦6,000,000 gross", () => {
    // pension 480,000 → chargeable 5,520,000. 0 + 2,200,000×15% + 2,520,000×18% = 330,000 + 453,600.
    const t = payeEstimate({ annualGross: 6_000_000 });
    expect(t.chargeable).toBe(5_520_000);
    expect(t.annualTax).toBe(783_600);
    expect(t.monthlyTax).toBe(65_300);
  });

  it("applies rent relief at 20%, capped at ₦500,000", () => {
    expect(payeEstimate({ annualGross: 6_000_000, annualRent: 1_200_000 }).rentRelief).toBe(240_000);
    expect(payeEstimate({ annualGross: 6_000_000, annualRent: 5_000_000 }).rentRelief).toBe(500_000);
  });

  it("reaches the top band above ₦50,000,000", () => {
    const t = payeEstimate({ annualGross: 60_000_000, pension: 0 });
    // 330,000 + 1,620,000 + 2,730,000 + 5,750,000 + 2,500,000
    expect(t.annualTax).toBe(12_930_000);
  });
});
