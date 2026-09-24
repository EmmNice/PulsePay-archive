import {
  categorise,
  isSettled,
  netMoneyFlow,
  type CategorisableTransaction,
} from "./categorise.js";
import { type Commitment, committedTotal } from "./recurring.js";

const DAY_MS = 86_400_000;

export const MIN_RUN_RATE_DAYS = 14;

export interface RunRate {
  perDay: number | null;
  everydayPerDay: number | null;
  daysObserved: number;
  basis: number;
  oneOffTotal: number;
  unavailableReason?: "insufficient-history" | "no-spending";
}

export function dailyRunRate(
  txs: readonly CategorisableTransaction[],
  now: Date = new Date(),
  windowDays = 30,
): RunRate {
  const from = new Date(now.getTime() - windowDays * DAY_MS);
  const spends: Array<{ at: Date; amount: number }> = [];

  let refundsInWindow = 0;
  for (const tx of txs) {
    if (!isSettled(tx)) continue;
    const cat = categorise(tx);
    const raw = tx.createdAt;
    const at = raw instanceof Date ? raw : new Date(String(raw ?? ""));
    if (Number.isNaN(at.getTime())) continue;
    if (at < from || at > now) continue;
    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;

    if (cat.flow === "refund" && cat.offsets) {
      refundsInWindow += amount;
      continue;
    }
    if (cat.flow !== "out") continue;
    spends.push({ at, amount });
  }

  if (!spends.length) {
    return {
      perDay: null,
      everydayPerDay: null,
      daysObserved: 0,
      basis: 0,
      oneOffTotal: 0,
      unavailableReason: "no-spending",
    };
  }

  const earliest = spends.reduce((a, b) => (a.at < b.at ? a : b)).at;
  const daysObserved = Math.max(
    1,
    Math.round((now.getTime() - earliest.getTime()) / DAY_MS),
  );
  const total = Math.max(0, spends.reduce((s, x) => s + x.amount, 0) - refundsInWindow);

  if (daysObserved < MIN_RUN_RATE_DAYS) {
    return {
      perDay: null,
      everydayPerDay: null,
      daysObserved,
      basis: total,
      oneOffTotal: 0,
      unavailableReason: "insufficient-history",
    };
  }

  const amounts = spends.map((s) => s.amount).sort((a, b) => a - b);
  const mid = Math.floor(amounts.length / 2);
  const medianAmount =
    amounts.length % 2 ? amounts[mid]! : (amounts[mid - 1]! + amounts[mid]!) / 2;
  const outlierAbove = medianAmount * 4;

  const everyday = spends.filter((s) => s.amount < outlierAbove);
  const everydayTotal = Math.min(total, everyday.reduce((sum, s) => sum + s.amount, 0));
  const oneOffTotal = Math.max(0, total - everydayTotal);

  if (total === 0) {
    return {
      perDay: null,
      everydayPerDay: null,
      daysObserved,
      basis: 0,
      oneOffTotal: 0,
      unavailableReason: "no-spending",
    };
  }

  return {
    perDay: total / daysObserved,
    everydayPerDay: everydayTotal / total < 0.35 ? null : everydayTotal / daysObserved,
    daysObserved,
    basis: total,
    oneOffTotal,
  };
}

export interface CashFlowPicture {
  balance: number;
  moneyIn: number;
  moneyOut: number;
  net: number;
  commitments: Commitment[];
  committed: number;
  daysLeftInMonth: number;
  runRate: RunRate;
  projectedMonthEnd: number | null;
}

export function daysLeftInMonth(now: Date): number {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Math.max(0, lastDay - now.getUTCDate());
}

export function buildCashFlow(params: {
  balance: unknown;
  transactions: readonly CategorisableTransaction[];
  commitments: readonly Commitment[];
  now?: Date;
}): CashFlowPicture {
  const now = params.now ?? new Date();
  const balance = Number(params.balance) || 0;

  const totals = netMoneyFlow(params.transactions);
  const moneyIn = totals.moneyIn;
  const moneyOut = totals.moneyOut;

  const daysLeft = daysLeftInMonth(now);
  const runRate = dailyRunRate(params.transactions, now);

  const dueThisMonth = params.commitments
    .filter((c) => c.daysAway <= daysLeft)
    .reduce((sum, c) => sum + c.amount, 0);

  const projectedMonthEnd =
    runRate.perDay === null ? null : balance - dueThisMonth - runRate.perDay * daysLeft;

  return {
    balance,
    moneyIn,
    moneyOut,
    net: moneyIn - moneyOut,
    commitments: [...params.commitments],
    committed: committedTotal(params.commitments),
    daysLeftInMonth: daysLeft,
    runRate,
    projectedMonthEnd,
  };
}

export type AffordabilityVerdict =
  | "comfortable"
  | "tight"
  | "not-without-going-short"
  | "insufficient-balance"
  | "unknown";

export interface Affordability {
  amount: number;
  verdict: AffordabilityVerdict;
  balance: number;
  committedBeforeMonthEnd: number;
  expectedOrdinarySpend: number | null;
  remainingAfter: number | null;
  weeklyYardstick: number | null;
}

export function assessAffordability(params: {
  amount: number;
  cashFlow: CashFlowPicture;
}): Affordability {
  const { amount, cashFlow } = params;
  const { balance, daysLeftInMonth: daysLeft, runRate } = cashFlow;

  const committedBeforeMonthEnd = cashFlow.commitments
    .filter((c) => c.daysAway <= daysLeft)
    .reduce((sum, c) => sum + c.amount, 0);

  if (amount > balance) {
    return {
      amount,
      verdict: "insufficient-balance",
      balance,
      committedBeforeMonthEnd,
      expectedOrdinarySpend: runRate.perDay === null ? null : runRate.perDay * daysLeft,
      remainingAfter: null,
      weeklyYardstick: runRate.perDay === null ? null : runRate.perDay * 7,
    };
  }

  if (runRate.perDay === null) {
    return {
      amount,
      verdict: "unknown",
      balance,
      committedBeforeMonthEnd,
      expectedOrdinarySpend: null,
      remainingAfter: balance - amount - committedBeforeMonthEnd,
      weeklyYardstick: null,
    };
  }

  const expectedOrdinarySpend = runRate.perDay * daysLeft;
  const remainingAfter = balance - amount - committedBeforeMonthEnd - expectedOrdinarySpend;
  const weeklyYardstick = runRate.perDay * 7;

  let verdict: AffordabilityVerdict;
  if (remainingAfter < 0) verdict = "not-without-going-short";
  else if (remainingAfter < weeklyYardstick) verdict = "tight";
  else verdict = "comfortable";

  return {
    amount,
    verdict,
    balance,
    committedBeforeMonthEnd,
    expectedOrdinarySpend,
    remainingAfter,
    weeklyYardstick,
  };
}

export interface SavingsPlan {
  target: number;
  alreadySaved: number;
  remaining: number
  months: number;
  perMonth: number;
  perWeek: number;
  perDay: number;
  fitsCurrentSurplus: boolean | null;
  monthlySurplus: number | null;
  shortfallPerMonth: number | null;
}

export function planSavings(params: {
  target: number;
  months: number;
  alreadySaved?: number;
  monthlySurplus?: number | null;
}): SavingsPlan {
  const target = Math.max(0, params.target);
  const alreadySaved = Math.max(0, params.alreadySaved ?? 0);
  const months = Math.max(1, params.months);
  const remaining = Math.max(0, target - alreadySaved);

  const perMonth = remaining / months;
  const surplus = params.monthlySurplus ?? null;

  return {
    target,
    alreadySaved,
    remaining,
    months,
    perMonth,
    perWeek: (perMonth * 12) / 52,
    perDay: (perMonth * 12) / 365,
    fitsCurrentSurplus: surplus === null ? null : surplus >= perMonth,
    monthlySurplus: surplus,
    shortfallPerMonth: surplus === null ? null : Math.max(0, perMonth - surplus),
  };
}
