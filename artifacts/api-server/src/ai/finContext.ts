import {
  lagosDateString,
  lagosHumanTimestamp,
  lagosTimeOfDay,
  namedPeriods,
  type PeriodWindow,
} from "./finPeriods.js";
import type { FinancialContext, PeriodTotals } from "./prompts/fin.js";
import type { FeeContext } from "../fin/fees.js";
import type { VaultsContext } from "../fin/vaultContext.js";
import type { SubscriptionsContext } from "../fin/subscriptionContext.js";
import type { BalanceReconciliation, DailyBalanceChange } from "../fin/balanceChange.js";
import type { MonthlyHistory } from "../fin/monthlyHistory.js";

export interface TransactionLike {
  amount: unknown;
  type?: string | null;
  direction?: string | null;
  note?: string | null;
  transferNote?: string | null;
  status?: string | null;
  createdAt?: Date | string | null;
  counterparty?: string | null;
  /**
   * The other party's name and bank as separate fields, set by `fin/counterparties.ts`.
   *
   * `counterparty` is the combined "NAME · BANK" label the transaction lines render. These two exist
   * because "which bank did it go to?" cannot be answered by splitting that label on a separator
   * that a company name is also allowed to contain.
   *
   * Optional, and absent is meaningful: a row that never went through the counterparty join has no
   * name to report, which is different from a row that went through it and had no counterparty.
   */
  counterpartyName?: string | null;
  counterpartyBank?: string | null;
}

/**
 * The recipient's bank, narrowed the same way a name is.
 *
 * Bank names are short, public and not identifying on their own, so this is lighter than
 * `sanitiseCounterparty` — but it still refuses digit runs and anything email-shaped, because the
 * column is free text populated from a provider's bank list and this is the last point before it
 * reaches the model.
 */
export function sanitiseBank(raw: string | null | undefined): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (value.includes("@")) return "";
  const cleaned = value.replace(/\d{4,}/g, "").replace(/\s{2,}/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > 60 ? `${cleaned.slice(0, 60)}…` : cleaned;
}

export function sanitiseCounterparty(raw: string | null | undefined): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (value.includes("@")) return "";
  const withoutDigitRuns = value.replace(/\d{4,}/g, "").replace(/\s{2,}/g, " ").trim();
  if (!withoutDigitRuns || withoutDigitRuns === "·") return "";
  return withoutDigitRuns.length > 80 ? `${withoutDigitRuns.slice(0, 80)}…` : withoutDigitRuns;
}

import {
  categorise,
  humaniseType,
  moneyDirection,
  netMoneyFlow,
  spendByCategory,
  spendByMerchant,
  extractMerchant,
} from "../fin/categorise.js";
import { detectRecurring, type Commitment } from "../fin/recurring.js";
import { categorySpikes } from "../fin/alertRules.js";
import { assessAffordability, buildCashFlow, MIN_RUN_RATE_DAYS } from "../fin/cashflow.js";
import { buildHealthIndicator, weakestDimension } from "../fin/health.js";
import type { BudgetProgress } from "../fin/budgets.js";
import type { MoneyManagerContext } from "../moneyManager/finContext.js";
import type { GoalProgress } from "../fin/goals.js";
import { statedMonthlyIncome, type MemoryEntry } from "../fin/memoryKinds.js";

function direction(tx: TransactionLike): "in" | "out" {
  return moneyDirection(tx);
}

function isInternalMovement(tx: TransactionLike): boolean {
  return categorise(tx).flow === "internal";
}

function safeNote(tx: TransactionLike): string {
  const raw = (tx.note ?? tx.transferNote ?? "").toString().trim();
  return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw;
}

function formatDate(value: Date | string | null | undefined): string {
  if (!value) return "unknown date";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown date";
  return date.toISOString().slice(0, 10);
}

/** Time of day for a row, or an honest blank when the row has no usable timestamp. */
function formatTimeOfDay(value: Date | string | null | undefined): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return lagosTimeOfDay(date);
}

export function dailyClosingBalances(
  rows: ReadonlyArray<{ createdAt?: Date | string | null; availableBalanceAfter?: unknown }>,
  now: Date,
  maxDays = 14,
): Array<{ date: string; closing: number }> {
  const today = lagosDateString(now);
  const seen = new Map<string, number>();

  for (const row of rows) {
    if (row.availableBalanceAfter === null || row.availableBalanceAfter === undefined) continue;
    const at = row.createdAt instanceof Date ? row.createdAt : new Date(String(row.createdAt ?? ""));
    if (Number.isNaN(at.getTime())) continue;

    const date = lagosDateString(at);
    if (date === today) continue;
    if (seen.has(date)) continue;

    const closing = Number(row.availableBalanceAfter);
    if (!Number.isFinite(closing)) continue;
    seen.set(date, Math.round(closing * 100) / 100);
  }

  return [...seen.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .slice(0, maxDays)
    .map(([date, closing]) => ({ date, closing }));
}

export function buildFinancialContext(params: {
  balance: unknown;
  currency?: string;
  periodLabel: string;
  transactions: TransactionLike[];
  recentLimit?: number;
  now?: Date;
  commitments?: Commitment[];
  vaultBalance?: number;
  budgets?: BudgetProgress[];
  goals?: GoalProgress[];
  memory?: MemoryEntry[];
  affordabilityAmount?: number | null;
  noteSearch?: { term: string; rows: TransactionLike[]; truncated: boolean };
  dailyBalances?: Array<{ date: string; closing: number }>;
  // Read-only financial context assembled by the services in ../fin and passed through
  // unchanged. They are structural, already-narrowed shapes — buildFinancialContext stays the
  // single decision point for what leaves PulsePay, and widening one of those tables cannot
  // silently widen the prompt.
  fees?: FeeContext;
  vaults?: VaultsContext;
  recurringPayments?: SubscriptionsContext;
  balanceChange?: BalanceReconciliation;
  dailyChanges?: DailyBalanceChange[];
  completedActions?: Array<{ kind: string; message: string; at: string }>;
  priorConversations?: Array<{ title: string; when: string; lastAsked: string; lastAnswered: string }>;
  monthlyHistory?: MonthlyHistory;
  moneyManager?: MoneyManagerContext;
}): FinancialContext {
  const currency = params.currency ?? "NGN";
  const balance = Number(params.balance) || 0;
  const now = params.now ?? new Date();

  const totals = netMoneyFlow(params.transactions);
  const totalIncome = totals.moneyIn;
  const totalExpenses = totals.moneyOut;

  let largest: FinancialContext["largestTransaction"];

  for (const tx of params.transactions) {
    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;
    if (isInternalMovement(tx)) continue;

    if (!largest || amount > largest.amount) {
      largest = {
        amount,
        type: tx.type || "unknown",
        label: humaniseType(tx.type),
        description: safeNote(tx),
        counterparty: sanitiseCounterparty(tx.counterparty) || extractMerchant(tx) || "",
        direction: direction(tx),
      };
    }
  }

  const spendingByCategory = totals.categories.map((row) => ({
    category: row.key,
    label: row.label,
    total: row.total,
    count: row.count,
  }));

  const spendingByMerchant = spendByMerchant(params.transactions)
    .slice(0, 10)
    .map((row) => ({ name: row.label, total: row.total, count: row.count }));

  const recentTransactions = params.transactions
    .slice(0, params.recentLimit ?? 20)
    .map((tx) => ({
      type: tx.type || "unknown",
      label: humaniseType(tx.type),
      amount: Math.abs(Number(tx.amount) || 0),
      direction: direction(tx),
      note: safeNote(tx),
      status: String(tx.status ?? "unknown"),
      date: formatDate(tx.createdAt),
      counterparty: sanitiseCounterparty(tx.counterparty) || extractMerchant(tx) || "",
    }));

  const periods = buildPeriodTotals(params.transactions, now);
  const planning = buildPlanning({
    balance: params.balance,
    transactions: params.transactions,
    periods,
    commitments: params.commitments,
    vaultBalance: params.vaultBalance,
    memory: params.memory,
    affordabilityAmount: params.affordabilityAmount,
    now,
  });

  const noteSearch: Partial<FinancialContext> = params.noteSearch
    ? {
        noteSearch: {
          term: params.noteSearch.term,
          truncated: params.noteSearch.truncated,
          matches: params.noteSearch.rows.map((tx) => ({
            amount: Math.abs(Number(tx.amount) || 0),
            direction: direction(tx),
            label: humaniseType(tx.type),
            status: String(tx.status ?? "unknown").trim().toLowerCase() || "unknown",
            date: formatDate(tx.createdAt),
            timeOfDay: formatTimeOfDay(tx.createdAt),
            note: safeNote(tx),
            /*
             * The name on its own when the counterparty join supplied one, and the combined label
             * only as a fallback.
             *
             * Preferring `counterpartyName` is what stops the bank being printed twice — once inside
             * "ADAEZE OKONKWO · GTBank" and again in the bank field beside it. `extractMerchant` is
             * the last resort and scrapes the name back out of the composed note; it can never
             * recover a bank, which is why the join above exists.
             */
            counterparty:
              sanitiseCounterparty(tx.counterpartyName ?? tx.counterparty) ||
              extractMerchant(tx) ||
              "",
            bank: sanitiseBank(tx.counterpartyBank),
          })),
        },
      }
    : {};

  const planningExtras: Partial<FinancialContext> = {};

  if (params.budgets) {
    planningExtras.budgets = params.budgets.map((b) => ({
      label: b.label,
      limit: b.limit,
      spent: b.spent,
      remaining: b.remaining,
      share: b.share,
      state: b.state,
      daysLeftInMonth: b.daysLeftInMonth,
    }));
  }

  if (params.goals) {
    planningExtras.goals = params.goals.map((g) => ({
      name: g.name,
      target: g.target,
      targetDate: g.targetDate,
      saved: g.saved,
      monthsRemaining: g.monthsRemaining,
      perMonth: g.plan ? g.plan.perMonth : null,
      achievable: g.plan ? g.plan.fitsCurrentSurplus : null,
      shortfallPerMonth: g.plan ? g.plan.shortfallPerMonth : null,
      linkBroken: g.linkBroken,
      achieved: g.achievedAt !== null,
    }));
  }

  if (params.memory) {
    planningExtras.memory = params.memory.map((m) => ({
      label: m.label,
      value:
        typeof m.value === "number"
          ? formatNaira(m.value)
          : String(m.value),
    }));
  }

  return {
    currency,
    balance,
    periodLabel: params.periodLabel,
    transactionCount: params.transactions.length,
    totalIncome,
    totalExpenses,
    spendingByCategory,
    spendingByMerchant,
    largestTransaction: largest,
    recentTransactions,
    ...(params.dailyBalances?.length ? { dailyBalances: params.dailyBalances } : {}),
    asOf: {
      iso: now.toISOString(),
      date: lagosDateString(now),
      human: lagosHumanTimestamp(now),
    },
    periods,
    ...planning,
    ...planningExtras,
    ...noteSearch,
    ...(params.fees ? { fees: params.fees } : {}),
    ...(params.vaults ? { vaults: params.vaults } : {}),
    ...(params.recurringPayments ? { recurringPayments: params.recurringPayments } : {}),
    ...(params.balanceChange ? { balanceChange: params.balanceChange } : {}),
    ...(params.dailyChanges?.length ? { dailyChanges: params.dailyChanges } : {}),
    ...(params.completedActions?.length ? { completedActions: params.completedActions } : {}),
    ...(params.priorConversations?.length
      ? { priorConversations: params.priorConversations }
      : {}),
    ...(params.monthlyHistory ? { monthlyHistory: params.monthlyHistory } : {}),
    ...(params.moneyManager ? { moneyManager: params.moneyManager } : {}),
  };
}

function formatNaira(amount: number): string {
  return `₦${amount.toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function buildPlanning(params: {
  balance: unknown;
  transactions: TransactionLike[];
  periods: PeriodTotals[];
  commitments?: Commitment[];
  vaultBalance?: number;
  memory?: MemoryEntry[];
  affordabilityAmount?: number | null;
  now: Date;
}): Partial<FinancialContext> {
  if (!params.commitments) return {};
  const { commitments, now } = params;

  const cashFlow = buildCashFlow({
    balance: params.balance,
    transactions: params.transactions,
    commitments,
    now,
  });

  const monthWindows = namedPeriods(now);
  const inWindow = (from: Date, to: Date) =>
    params.transactions.filter((tx) => {
      const at = tx.createdAt instanceof Date ? tx.createdAt : new Date(String(tx.createdAt ?? ""));
      return !Number.isNaN(at.getTime()) && at >= from && at < to;
    });
  const unusualSpending = categorySpikes(
    new Map(
      spendByCategory(inWindow(monthWindows.thisMonth.from, monthWindows.thisMonth.to)).map((r) => [
        r.key,
        r.total,
      ]),
    ),
    new Map(
      spendByCategory(inWindow(monthWindows.lastMonth.from, monthWindows.lastMonth.to)).map((r) => [
        r.key,
        r.total,
      ]),
    ),
  )
    .slice(0, 3)
    .map((u) => ({
      label: u.label,
      thisMonth: u.thisMonth,
      lastMonth: u.lastMonth,
      percent: u.percent,
    }));

  const recurring = detectRecurring(params.transactions, now).map((r) => ({
    payee: r.payee,
    categoryLabel: r.categoryLabel,
    typicalAmount: r.typicalAmount,
    occurrences: r.occurrences,
    cadence: r.cadence,
    averageIntervalDays: r.averageIntervalDays,
    expectedNext: r.expectedNext,
  }));

  const lastMonth = params.periods.find((p) => p.complete && p.label.startsWith("last month"));
  const completeMonths = params.periods.filter((p) => p.complete && p.label.startsWith("last month"));

  const stated = params.memory ? statedMonthlyIncome(params.memory) : null;
  const monthlyIncome = stated ?? lastMonth?.income ?? 0;

  const health = buildHealthIndicator({
    cashFlow,
    monthlyIncome,
    monthlySpend: lastMonth?.expenses ?? 0,
    monthlySpendHistory: completeMonths.map((p) => p.expenses),
    recurring: [],
    vaultBalance: params.vaultBalance ?? 0,
  });

  return {
    commitments: commitments.map((c) => ({ ...c })),
    recurring,
    unusualSpending,
    cashFlow: {
      committed: cashFlow.committed,
      daysLeftInMonth: cashFlow.daysLeftInMonth,
      dailyRunRate: cashFlow.runRate.perDay,
      everydayRunRate: cashFlow.runRate.everydayPerDay,
      runRateUnavailableReason:
        cashFlow.runRate.unavailableReason === "insufficient-history"
          ? `only ${cashFlow.runRate.daysObserved} days of spending history, ${MIN_RUN_RATE_DAYS} needed`
          : cashFlow.runRate.unavailableReason === "no-spending"
            ? "no spending recorded in the period"
            : undefined,
      projectedMonthEnd: cashFlow.projectedMonthEnd,
    },
    ...(params.affordabilityAmount
      ? {
          affordability: (() => {
            const a = assessAffordability({
              amount: params.affordabilityAmount,
              cashFlow,
            });
            return {
              amount: a.amount,
              verdict: a.verdict,
              balance: a.balance,
              committedBeforeMonthEnd: a.committedBeforeMonthEnd,
              expectedOrdinarySpend: a.expectedOrdinarySpend,
              remainingAfter: a.remainingAfter,
              weeklyYardstick: a.weeklyYardstick,
            };
          })(),
        }
      : {}),
    health: {
      overall: health.overall,
      band: health.band,
      dimensions: health.dimensions.map((d) => ({
        label: d.label,
        score: d.score,
        explanation: d.explanation,
      })),
      notMeasured: health.notMeasured.map((n) => ({ label: n.label, reason: n.reason })),
      disclosure: health.disclosure,
      weakest: (() => {
        const w = weakestDimension(health);
        return w ? { label: w.label, score: w.score, explanation: w.explanation } : null;
      })(),
    },
  };
}

function buildPeriodTotals(transactions: TransactionLike[], now: Date): PeriodTotals[] {
  const p = namedPeriods(now);
  const windows: Array<{ window: PeriodWindow; complete: boolean }> = [
    { window: p.today, complete: false },
    { window: p.thisWeek, complete: false },
    { window: p.lastWeek, complete: true },
    { window: p.thisMonth, complete: false },
    { window: p.lastMonth, complete: true },
    { window: p.last7Days, complete: true },
    { window: p.last30Days, complete: true },
  ];

  return windows.map(({ window, complete }) => {
    const inWindow: TransactionLike[] = [];

    for (const tx of transactions) {
      const at = tx.createdAt instanceof Date ? tx.createdAt : new Date(String(tx.createdAt ?? ""));
      if (Number.isNaN(at.getTime())) continue;
      if (at < window.from || at >= window.to) continue;
      inWindow.push(tx);
    }

    const totals = netMoneyFlow(inWindow);

    return {
      label: window.label,
      from: lagosDateString(window.from),
      to: lagosDateString(new Date(window.to.getTime() - 1)),
      income: totals.moneyIn,
      expenses: totals.moneyOut,
      transactionCount: totals.counted,
      complete,
      categories: totals.categories
        .map((row) => ({ category: row.key, label: row.label, total: row.total }))
        .slice(0, 5),
      merchants: spendByMerchant(inWindow)
        .map((row) => ({ name: row.label, total: row.total }))
        .slice(0, 5),
    };
  });
}
