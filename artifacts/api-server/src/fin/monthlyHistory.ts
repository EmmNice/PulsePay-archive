// The customer's money month by month, so Fin can reason across more than the last four weeks.
//
// ## Why this exists
//
// The money-chat window started at the beginning of LAST month, so Fin's whole view of a customer was
// about eight weeks. Every answer was therefore anchored to "this month" and "last month", and
// anything a financial adviser would actually say — is this going up, what does a normal month cost
// you, was December unusual — was unanswerable. Asked about three months ago, Fin had nothing.
//
// ## Why aggregates rather than a longer transaction list
//
// Six months of raw rows would be thousands of transactions: too many for the prompt, and mostly
// noise, since nobody needs the individual airtime top-ups from March to know March cost more than
// April. A month's totals are what a trend is made of.
//
// The aggregation still runs through `netMoneyFlow`, the same function that computes the period
// figures. That matters more than it looks: refund netting, the settled-status filter and the
// exclusion of internal movements are all decisions with history behind them, and a second
// implementation in SQL would drift from them. So the rows are fetched narrow and bucketed in JS, and
// every monthly figure is arrived at exactly the way the monthly figure Fin already quotes is.
//
// ## What it deliberately does not do
//
// No forecasting. A month-over-month direction is a description of what happened; extending it into
// next month is a projection, and the prompt keeps that distinction because a customer acting on a
// predicted balance is acting on something PulsePay never promised.

import { netMoneyFlow, type CategorisableTransaction } from "./categorise.js";

/** Completed months carried, plus the current partial one. Six covers half a year of seasonality. */
export const MONTHLY_HISTORY_MONTHS = 6;

const LAGOS_OFFSET_MINUTES = 60;
const MS_PER_MINUTE = 60_000;

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export interface MonthTotals {
  /** "March 2026" — the label a customer would use. */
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
  /** Average spend across COMPLETE months only — a partial month would drag it down. */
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
 * Bucket transactions into Lagos calendar months, newest first.
 *
 * `months` counts back from the current one inclusive, so 6 yields the current partial month plus the
 * five before it. A month with no activity is still listed with zeros — "you spent nothing in April"
 * is an answer, and a gap in the list would read as missing data instead.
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

  // The keys we intend to report, newest first.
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
    // The same arithmetic as every other figure Fin quotes: settled only, refunds netted, internal
    // movements excluded.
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

  // Averages and extremes use COMPLETE months only. Including the current one would report a falling
  // trend every time somebody asks early in the month.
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
    // Only worth naming a highest and lowest when there is more than one month to compare.
    highestSpendMonth:
      complete.length >= 2 ? { label: bySpend[0]!.label, total: bySpend[0]!.expenses } : null,
    lowestSpendMonth:
      complete.length >= 2
        ? { label: bySpend[bySpend.length - 1]!.label, total: bySpend[bySpend.length - 1]!.expenses }
        : null,
    earliestMonthSeen: earliest,
  };
}
