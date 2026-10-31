/*
 * Fin's financial calculators.
 *
 * The language model never does arithmetic that a customer will act on. Every figure in a plan comes
 * from one of these functions, which are deterministic, run in whole kobo, and say exactly which of
 * their inputs were assumed. The model's job is to explain the result, not to produce it.
 *
 * Each calculator returns plain numbers in naira. `planner.ts` turns them into labelled results
 * with their provenance, and `truth.ts` checks that every figure in Fin's reply is one of them.
 */

import { fromKobo, splitByWeights, toKobo, type Kobo } from "./money.js";

const MAX_MONTHS = 600;

// ── Debt ────────────────────────────────────────────────────────────────────

export interface DebtInput {
  name: string;
  balance: number;
  /** Interest per month as a percentage of the outstanding balance (e.g. 2.5 for 2.5% a month). */
  monthlyRatePct: number;
  minimumPayment: number;
}

export type PayoffStrategy = "avalanche" | "snowball";

export interface PayoffResult {
  strategy: PayoffStrategy;
  feasible: boolean;
  /** Why the plan cannot finish, when it cannot. */
  infeasibleReason: string | null;
  months: number | null;
  totalInterest: number | null;
  totalPaid: number | null;
  order: string[];
  payoffMonthByDebt: Record<string, number | null>;
  minimumsTotal: number;
}

/** The order extra money goes to: highest rate first (avalanche) or smallest balance first (snowball). */
export function payoffOrder(debts: readonly DebtInput[], strategy: PayoffStrategy): string[] {
  const sorted = [...debts].sort((a, b) =>
    strategy === "avalanche"
      ? b.monthlyRatePct - a.monthlyRatePct || a.balance - b.balance
      : a.balance - b.balance || b.monthlyRatePct - a.monthlyRatePct,
  );
  return sorted.map((d) => d.name);
}

/**
 * Month-by-month repayment: interest is added, every debt gets its minimum, and whatever is left of
 * the monthly budget goes to the first debt in the strategy's order. A debt that is cleared releases
 * its minimum to the next one.
 */
export function debtPayoff(debts: readonly DebtInput[], monthlyBudget: number, strategy: PayoffStrategy): PayoffResult {
  const order = payoffOrder(debts, strategy);
  const minimumsTotal = debts.reduce((s, d) => s + d.minimumPayment, 0);
  const base = { strategy, order, minimumsTotal };
  if (!debts.length) {
    return { ...base, feasible: true, infeasibleReason: null, months: 0, totalInterest: 0, totalPaid: 0, payoffMonthByDebt: {} };
  }
  if (monthlyBudget + 0.001 < minimumsTotal) {
    return {
      ...base,
      feasible: false,
      infeasibleReason: "The monthly amount is less than the minimum payments added together.",
      months: null,
      totalInterest: null,
      totalPaid: null,
      payoffMonthByDebt: Object.fromEntries(debts.map((d) => [d.name, null])),
    };
  }

  const state = new Map<string, { bal: Kobo; rate: number; min: Kobo }>();
  for (const d of debts) state.set(d.name, { bal: toKobo(d.balance), rate: d.monthlyRatePct / 100, min: toKobo(d.minimumPayment) });
  const budget = toKobo(monthlyBudget);
  const payoffMonth: Record<string, number | null> = Object.fromEntries(debts.map((d) => [d.name, null]));
  let interestTotal: Kobo = 0;
  let paidTotal: Kobo = 0;

  for (let month = 1; month <= MAX_MONTHS; month++) {
    let interestThisMonth: Kobo = 0;
    for (const s of state.values()) {
      if (s.bal <= 0) continue;
      const interest = Math.round(s.bal * s.rate);
      s.bal += interest;
      interestThisMonth += interest;
    }
    interestTotal += interestThisMonth;

    let left = budget;
    // Minimums first, never more than the balance.
    for (const name of order) {
      const s = state.get(name)!;
      if (s.bal <= 0) continue;
      const pay = Math.min(s.min, s.bal, left);
      s.bal -= pay;
      left -= pay;
      paidTotal += pay;
    }
    // Then the extra, in strategy order.
    for (const name of order) {
      if (left <= 0) break;
      const s = state.get(name)!;
      if (s.bal <= 0) continue;
      const pay = Math.min(s.bal, left);
      s.bal -= pay;
      left -= pay;
      paidTotal += pay;
    }
    for (const name of order) {
      if (payoffMonth[name] === null && state.get(name)!.bal <= 0) payoffMonth[name] = month;
    }
    if ([...state.values()].every((s) => s.bal <= 0)) {
      return {
        ...base,
        feasible: true,
        infeasibleReason: null,
        months: month,
        totalInterest: fromKobo(interestTotal),
        totalPaid: fromKobo(paidTotal),
        payoffMonthByDebt: payoffMonth,
      };
    }
    // Interest is outgrowing the payments: this never ends.
    if (month >= 12 && interestThisMonth >= budget) break;
  }
  return {
    ...base,
    feasible: false,
    infeasibleReason: "At this monthly amount the interest grows faster than the payments, so the debt never clears.",
    months: null,
    totalInterest: null,
    totalPaid: null,
    payoffMonthByDebt: payoffMonth,
  };
}

// ── Loans ───────────────────────────────────────────────────────────────────

export interface FlatLoanInput {
  principal: number;
  /** Interest for the whole term as a percentage of the principal, as loan apps quote it. */
  flatRatePct: number;
  termDays: number;
  fees: number;
}

export interface FlatLoanResult {
  interest: number;
  totalRepayable: number;
  costOfBorrowing: number;
  /** The flat rate scaled to a year, simple (not compounded). For comparison only. */
  annualisedRatePct: number;
}

export function flatLoanCost(input: FlatLoanInput): FlatLoanResult {
  const interest = toKobo((input.principal * input.flatRatePct) / 100);
  const fees = toKobo(input.fees);
  const total = toKobo(input.principal) + interest + fees;
  const cost = interest + fees;
  const annualised = input.termDays > 0 && input.principal > 0
    ? Math.round(((fromKobo(cost) / input.principal) * (365 / input.termDays)) * 1000) / 10
    : 0;
  return {
    interest: fromKobo(interest),
    totalRepayable: fromKobo(total),
    costOfBorrowing: fromKobo(cost),
    annualisedRatePct: annualised,
  };
}

/** Monthly instalment on a reducing-balance loan (the standard bank loan formula). */
export function amortisedPayment(principal: number, annualRatePct: number, months: number): number {
  if (months <= 0) return 0;
  const r = annualRatePct / 100 / 12;
  if (r === 0) return fromKobo(Math.ceil(toKobo(principal) / months));
  const pay = (principal * r) / (1 - Math.pow(1 + r, -months));
  return Math.ceil(pay * 100) / 100;
}

// ── Saving ──────────────────────────────────────────────────────────────────

export interface SavingsProjection {
  months: number;
  contributed: number;
  growth: number;
  finalBalance: number;
}

/** Balance after `months` of monthly contributions, compounding monthly at `annualRatePct`. */
export function savingsProjection(start: number, monthly: number, annualRatePct: number, months: number): SavingsProjection {
  const r = annualRatePct / 100 / 12;
  let bal: Kobo = toKobo(start);
  const add = toKobo(monthly);
  for (let m = 0; m < months; m++) {
    bal += Math.round(bal * r);
    bal += add;
  }
  const contributed = toKobo(start) + add * months;
  return {
    months,
    contributed: fromKobo(contributed),
    growth: fromKobo(bal - contributed),
    finalBalance: fromKobo(bal),
  };
}

/** Months until savings reach `target`, or null if they never do within 50 years. */
export function monthsToTarget(target: number, start: number, monthly: number, annualRatePct = 0): number | null {
  const goal = toKobo(target);
  let bal = toKobo(start);
  if (bal >= goal) return 0;
  const r = annualRatePct / 100 / 12;
  const add = toKobo(monthly);
  if (add <= 0 && r <= 0) return null;
  for (let m = 1; m <= MAX_MONTHS; m++) {
    bal += Math.round(bal * r) + add;
    if (bal >= goal) return m;
  }
  return null;
}

/** Monthly amount needed to reach `target` in `months`, rounded up to the naira. */
export function requiredMonthly(target: number, start: number, months: number, annualRatePct = 0): number {
  if (months <= 0) return Math.max(0, target - start);
  const r = annualRatePct / 100 / 12;
  const gap = target - start * Math.pow(1 + r, months);
  if (gap <= 0) return 0;
  const pay = r === 0 ? gap / months : (gap * r) / (Math.pow(1 + r, months) - 1);
  return Math.ceil(pay);
}

// ── Emergency fund ──────────────────────────────────────────────────────────

export interface EmergencyFundResult {
  monthlyEssentials: number;
  targets: Array<{ months: number; amount: number; gap: number; monthsToReach: number | null }>;
  current: number;
}

export function emergencyFund(monthlyEssentials: number, current: number, monthlySaving: number, coverMonths: readonly number[] = [3, 6]): EmergencyFundResult {
  return {
    monthlyEssentials,
    current,
    targets: coverMonths.map((months) => {
      const amount = fromKobo(toKobo(monthlyEssentials) * months);
      const gap = Math.max(0, fromKobo(toKobo(amount) - toKobo(current)));
      return { months, amount, gap, monthsToReach: gap === 0 ? 0 : monthsToTarget(amount, current, monthlySaving) };
    }),
  };
}

// ── Budget ──────────────────────────────────────────────────────────────────

export interface BudgetSplit {
  name: string;
  needs: number;
  wants: number;
  savings: number;
  note: string | null;
}

export interface BudgetPlanResult {
  netIncome: number;
  essentials: number;
  debtPayments: number;
  surplusAfterEssentials: number;
  essentialsShare: number | null;
  alternatives: BudgetSplit[];
  overstretched: boolean;
}

/**
 * Two ways to split a monthly income, so the customer can compare:
 *  - 50/30/20: needs, wants, savings by fixed share;
 *  - needs-first: what their essentials actually cost, then savings (20%, or what is left), then the rest.
 * Debt repayments count as needs in both.
 */
export function budgetPlan(netIncome: number, essentials: number, debtPayments = 0): BudgetPlanResult {
  const income = toKobo(netIncome);
  const needsActual = toKobo(essentials) + toKobo(debtPayments);
  const [n, w, s] = splitByWeights(income, [50, 30, 20]);
  const fixed: BudgetSplit = {
    name: "50/30/20",
    needs: fromKobo(n),
    wants: fromKobo(w),
    savings: fromKobo(s),
    note: needsActual > n ? "Your essentials cost more than the 50% this rule allows for them." : null,
  };
  const afterNeeds = Math.max(0, income - needsActual);
  const savings = Math.min(afterNeeds, Math.round(income * 0.2));
  const needsFirst: BudgetSplit = {
    name: "needs-first",
    needs: fromKobo(Math.min(needsActual, income)),
    savings: fromKobo(savings),
    wants: fromKobo(afterNeeds - savings),
    note: afterNeeds === 0 ? "Essentials take the whole income; there is nothing left to save yet." : null,
  };
  return {
    netIncome,
    essentials,
    debtPayments,
    surplusAfterEssentials: fromKobo(income - needsActual),
    essentialsShare: income ? Math.round((needsActual / income) * 1000) / 10 : null,
    alternatives: [needsFirst, fixed],
    overstretched: needsActual > income,
  };
}

// ── Cash flow ───────────────────────────────────────────────────────────────

export interface CashFlowForecast {
  projectedEndBalance: number;
  expectedSpend: number;
  committed: number;
  incomeExpected: number;
  goesNegative: boolean;
  daysCovered: number | null;
}

export function cashFlowForecast(input: {
  balance: number;
  daysLeft: number;
  dailySpend: number;
  committed: number;
  incomeExpected: number;
}): CashFlowForecast {
  const spend = toKobo(input.dailySpend) * Math.max(0, input.daysLeft);
  const end = toKobo(input.balance) + toKobo(input.incomeExpected) - toKobo(input.committed) - spend;
  const available = toKobo(input.balance) - toKobo(input.committed);
  return {
    projectedEndBalance: fromKobo(end),
    expectedSpend: fromKobo(spend),
    committed: input.committed,
    incomeExpected: input.incomeExpected,
    goesNegative: end < 0,
    daysCovered: input.dailySpend > 0 ? Math.max(0, Math.floor(available / toKobo(input.dailySpend))) : null,
  };
}

// ── Affordability of a purchase ─────────────────────────────────────────────

export interface PurchaseAffordability {
  price: number;
  availableNow: number;
  affordableNow: boolean;
  leftAfter: number;
  monthsToSave: number | null;
  monthlySurplus: number;
}

export function purchaseAffordability(price: number, availableNow: number, monthlySurplus: number): PurchaseAffordability {
  const left = fromKobo(toKobo(availableNow) - toKobo(price));
  return {
    price,
    availableNow,
    affordableNow: left >= 0,
    leftAfter: left,
    monthsToSave: left >= 0 ? 0 : monthsToTarget(price, Math.max(0, availableNow), monthlySurplus),
    monthlySurplus,
  };
}

// ── Salary allocation ───────────────────────────────────────────────────────

export interface SalaryAllocation {
  net: number;
  lines: Array<{ label: string; amount: number }>;
  leftToSpend: number;
  shortfall: number;
}

/**
 * Pay yourself in order: fixed commitments, debt repayments, emergency fund (while it has a gap),
 * then savings, then what is left to spend. Each step takes only what remains.
 */
export function salaryAllocation(input: {
  net: number;
  commitments: number;
  debtPayments: number;
  emergencyMonthly: number;
  savingsPct: number;
}): SalaryAllocation {
  let left = toKobo(input.net);
  const lines: SalaryAllocation["lines"] = [];
  let shortfall: Kobo = 0;
  const take = (label: string, wanted: Kobo) => {
    const got = Math.max(0, Math.min(wanted, left));
    if (wanted > got) shortfall += wanted - got;
    left -= got;
    if (wanted > 0) lines.push({ label, amount: fromKobo(got) });
  };
  take("Bills and commitments", toKobo(input.commitments));
  take("Debt repayments", toKobo(input.debtPayments));
  take("Emergency fund", toKobo(input.emergencyMonthly));
  take("Savings", Math.round(toKobo(input.net) * (input.savingsPct / 100)));
  return { net: input.net, lines, leftToSpend: fromKobo(left), shortfall: fromKobo(shortfall) };
}

// ── Personal income tax (Nigeria Tax Act 2025, effective 1 January 2026) ─────

/** Annual bands: [upper limit of band in naira, rate]. Verified in knowledge entry `tax-nta-2025-bands`. */
export const NTA_2025_BANDS: ReadonlyArray<readonly [number, number]> = [
  [800_000, 0],
  [3_000_000, 0.15],
  [12_000_000, 0.18],
  [25_000_000, 0.21],
  [50_000_000, 0.23],
  [Number.POSITIVE_INFINITY, 0.25],
];

export const RENT_RELIEF_RATE = 0.2;
export const RENT_RELIEF_CAP = 500_000;
export const PENSION_EMPLOYEE_RATE = 0.08;

export interface PayeEstimate {
  annualGross: number;
  pension: number;
  rentRelief: number;
  otherDeductions: number;
  chargeable: number;
  annualTax: number;
  monthlyTax: number;
  effectiveRatePct: number;
  bands: Array<{ from: number; to: number; rate: number; tax: number }>;
}

export function payeEstimate(input: {
  annualGross: number;
  /** Employee pension contribution for the year. Defaults to 8% of gross when not known. */
  pension?: number;
  annualRent?: number;
  otherDeductions?: number;
}): PayeEstimate {
  const pension = input.pension ?? Math.round(input.annualGross * PENSION_EMPLOYEE_RATE);
  const rentRelief = Math.min(Math.round((input.annualRent ?? 0) * RENT_RELIEF_RATE), RENT_RELIEF_CAP);
  const other = input.otherDeductions ?? 0;
  const chargeable = Math.max(0, input.annualGross - pension - rentRelief - other);
  let lower = 0;
  let tax: Kobo = 0;
  const bands: PayeEstimate["bands"] = [];
  for (const [upper, rate] of NTA_2025_BANDS) {
    if (chargeable <= lower) break;
    const slice = Math.min(chargeable, upper) - lower;
    const t = Math.round(toKobo(slice) * rate);
    tax += t;
    bands.push({ from: lower, to: Math.min(chargeable, upper), rate, tax: fromKobo(t) });
    lower = upper;
  }
  const annualTax = fromKobo(tax);
  return {
    annualGross: input.annualGross,
    pension,
    rentRelief,
    otherDeductions: other,
    chargeable,
    annualTax,
    monthlyTax: fromKobo(Math.round(tax / 12)),
    effectiveRatePct: input.annualGross ? Math.round((annualTax / input.annualGross) * 1000) / 10 : 0,
    bands,
  };
}
