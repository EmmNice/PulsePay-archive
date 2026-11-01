// The customer's money month by month, so Fin can describe trends beyond the last two months.
// Monthly totals rather than raw rows, to keep the prompt small. Totals go through `netMoneyFlow`
// so refund netting, the settled-status filter and internal-movement exclusion match every other
// figure Fin quotes. No forecasting: the prompt describes what happened, not what will.

import { netMoneyFlow, type CategorisableTransaction } from "./categorise.js";

/** Months reported, including the current partial one. */
export const MONTHLY_HISTORY_MONTHS = 6;

const LAGOS_OFFSET_MINUTES = 60;
const MS_PER_MINUTE = 60_000;

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export interface MonthTotals {
  /** For example "March 2026". */
  label: string;
  /** "2026-03", for ordering and for matching a month the customer names. */
  key: string;
  income: number;
  expenses: number;
  net: number;
  transactionCount: number;
  /** True for the month still running: its total is not comparable with a finished one. */
  partial: boolean;
  topCategories: Array<{ label: string; total: number }>;
}

export interface MonthlyHistory {
  months: MonthTotals[];
  /** Average spend across complete months only. */
  averageMonthlySpend: number | null;
  /** Average money in across complete months. */
  averageMonthlyIncome: number | null;
  completeMonthsObserved: number;
  /** The most and least expensive complete months, when there are enough to compare. */
  highestSpendMonth: { label: string; total: number } | null;
  lowestSpendMonth: { label: string; total: number } | null;
  /** The earliest month any data was seen in, so Fin can say where its knowledge stops. */
  earliestMonthSeen: string | null;
}

function toLagos(instant: Date): Date {
  return new Date(instant.getTime() + LAGOS_OFFSET_MINUTES * MS_PER_MINUTE);
}

/** The Lagos calendar month a transaction belongs to, as "YYYY-MM". */
function monthKeyOf(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const at = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(at.getTime())) return null;
  const l = toLagos(at);
  return `${l.getUTCFullYear()}-${String(l.getUTCMonth() + 1).padStart(2, "0")}`;
}

function labelFor(key: string): string {
  const [year, month] = key.split("-");
  const index = Number(month) - 1;
  return `${MONTH_NAMES[index] ?? month} ${year}`;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Bucket transactions into Lagos calendar months, newest first, counting back from the current month
 * inclusive. Empty months are listed with zeros so a gap is not read as missing data.
 */
export function buildMonthlyHistory(params: {
  transactions: readonly CategorisableTransaction[];
  now?: Date;
  months?: number;
}): MonthlyHistory {
  const now = params.now ?? new Date();
  const span = Math.max(1, params.months ?? MONTHLY_HISTORY_MONTHS);

  const l = toLagos(now);
  const currentKey = `${l.getUTCFullYear()}-${String(l.getUTCMonth() + 1).padStart(2, "0")}`;

  const keys: string[] = [];
  for (let back = 0; back < span; back += 1) {
    const d = new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth() - back, 1));
    keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }

  const buckets = new Map<string, CategorisableTransaction[]>();
  let earliest: string | null = null;

  for (const tx of params.transactions) {
    const key = monthKeyOf(tx.createdAt);
    if (!key) continue;
    if (earliest === null || key < earliest) earliest = key;
    if (!keys.includes(key)) continue;
    const list = buckets.get(key) ?? [];
    list.push(tx);
    buckets.set(key, list);
  }

  const months: MonthTotals[] = keys.map((key) => {
    const rows = buckets.get(key) ?? [];
    const totals = netMoneyFlow(rows);
    return {
      label: labelFor(key),
      key,
      income: totals.moneyIn,
      expenses: totals.moneyOut,
      net: round2(totals.moneyIn - totals.moneyOut),
      transactionCount: totals.counted,
      partial: key === currentKey,
      topCategories: totals.categories
        .slice(0, 3)
        .map((c) => ({ label: c.label, total: c.total })),
    };
  });

  // Averages and extremes use complete months only; the partial month would skew them low.
  const complete = months.filter((m) => !m.partial && m.transactionCount > 0);

  const average = (pick: (m: MonthTotals) => number): number | null =>
    complete.length === 0
      ? null
      : round2(complete.reduce((sum, m) => sum + pick(m), 0) / complete.length);

  const bySpend = [...complete].sort((a, b) => b.expenses - a.expenses);

  return {
    months,
    averageMonthlySpend: average((m) => m.expenses),
    averageMonthlyIncome: average((m) => m.income),
    completeMonthsObserved: complete.length,
    highestSpendMonth:
      complete.length >= 2 ? { label: bySpend[0]!.label, total: bySpend[0]!.expenses } : null,
    lowestSpendMonth:
      complete.length >= 2
        ? { label: bySpend[bySpend.length - 1]!.label, total: bySpend[bySpend.length - 1]!.expenses }
        : null,
    earliestMonthSeen: earliest,
  };
}
