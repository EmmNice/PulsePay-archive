import { currentLagosMonth, lagosMonthWindow, shiftMonth } from "@workspace/statement-period";

import { categorise, isSettled, netMoneyFlow } from "../fin/categorise.js";
import { inRange, type LedgerRow } from "./analytics.js";

/**
 * Observations worth telling the customer, each worked out from their own records.
 *
 * Every insight carries the figures it is based on, so the screen and Fin can quote them exactly.
 * Nothing here is a prediction.
 */

export type InsightKind =
  | "over_budget"
  | "near_budget"
  | "category_up"
  | "unusual_expense"
  | "fees"
  | "save_opportunity";

export interface Insight {
  kind: InsightKind;
  title: string;
  body: string;
  amount: number;
  category?: string;
  transactionId?: number;
}

export interface BudgetStatus {
  key: string;
  label: string;
  limit: number;
  spent: number;
  state: "under" | "approaching" | "over";
}

const naira = (n: number) =>
  `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

const median = (values: number[]): number => {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/** Thresholds, named so they can be tuned in one place. */
export const INSIGHT_RULES = {
  categoryRiseShare: 0.25,
  categoryRiseMinimum: 5_000,
  unusualMultiple: 3,
  unusualMinimum: 10_000,
  unusualHistoryMinimum: 3,
  feesMinimum: 300,
  surplusMinimum: 5_000,
  suggestedSavingShare: 0.2,
} as const;

/**
 * Single payments far above what the customer usually pays in that category: at least 3× the
 * median of the previous 90 days and at least ₦10,000, with three or more earlier payments to
 * compare against. Looks at the last 30 days.
 */
export function unusualExpenses(rows: readonly LedgerRow[], now: Date): Insight[] {
  const DAY = 86_400_000;
  const recentFrom = new Date(now.getTime() - 30 * DAY);
  const outgoing = rows.filter((tx) => isSettled(tx) && categorise(tx).flow === "out");

  const out: Insight[] = [];
  for (const tx of inRange(outgoing, recentFrom, now)) {
    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount < INSIGHT_RULES.unusualMinimum) continue;
    const cat = categorise(tx);
    const txAt = tx.createdAt instanceof Date ? tx.createdAt : new Date(String(tx.createdAt));
    const earlier = inRange(outgoing, new Date(txAt.getTime() - 90 * DAY), txAt)
      .filter((o) => o.id !== tx.id && categorise(o).key === cat.key)
      .map((o) => Math.abs(Number(o.amount) || 0));
    if (earlier.length < INSIGHT_RULES.unusualHistoryMinimum) continue;
    const usual = median(earlier);
    if (usual <= 0 || amount < usual * INSIGHT_RULES.unusualMultiple) continue;
    out.push({
      kind: "unusual_expense",
      title: `Unusually large ${cat.label.toLowerCase()} payment`,
      body: `${naira(amount)}${tx.payee ? ` to ${tx.payee}` : ""} is about ${Math.round(amount / usual)} times your usual ${naira(usual)}.`,
      amount,
      category: cat.key,
      transactionId: tx.id,
    });
  }
  return out.sort((a, b) => b.amount - a.amount).slice(0, 3);
}

/** Categories that cost noticeably more last month than the month before. */
export function categoryRises(rows: readonly LedgerRow[], now: Date): Insight[] {
  const current = currentLagosMonth(now);
  const last = lagosMonthWindow(...ymOf(shiftMonth(current, -1)));
  const before = lagosMonthWindow(...ymOf(shiftMonth(current, -2)));
  const lastTotals = new Map(netMoneyFlow(inRange(rows, last.from, last.until)).categories.map((c) => [c.key, c]));
  const beforeTotals = new Map(netMoneyFlow(inRange(rows, before.from, before.until)).categories.map((c) => [c.key, c.total]));

  const out: Insight[] = [];
  for (const [key, row] of lastTotals) {
    const previous = beforeTotals.get(key) ?? 0;
    if (previous <= 0) continue;
    const rise = row.total - previous;
    if (rise < INSIGHT_RULES.categoryRiseMinimum || rise < previous * INSIGHT_RULES.categoryRiseShare) continue;
    out.push({
      kind: "category_up",
      title: `${row.label} went up in ${last.label.split(" ")[0]}`,
      body: `You spent ${naira(row.total)} on ${row.label.toLowerCase()}, ${naira(rise)} more than the ${naira(previous)} the month before.`,
      amount: rise,
      category: key,
    });
  }
  return out.sort((a, b) => b.amount - a.amount).slice(0, 2);
}

function ymOf(k: { year: number; month: number }): [number, number] {
  return [k.year, k.month];
}

export function buildInsights(params: {
  rows: readonly LedgerRow[];
  budgets: readonly BudgetStatus[];
  hasAutomaticSaving: boolean;
  now: Date;
}): Insight[] {
  const { rows, now } = params;
  const out: Insight[] = [];

  for (const b of params.budgets) {
    if (b.state === "over") {
      out.push({
        kind: "over_budget",
        title: `Over your ${b.label} budget`,
        body: `You have spent ${naira(b.spent)} against ${naira(b.limit)} this month, ${naira(b.spent - b.limit)} over.`,
        amount: b.spent - b.limit,
        category: b.key,
      });
    } else if (b.state === "approaching") {
      out.push({
        kind: "near_budget",
        title: `Close to your ${b.label} budget`,
        body: `${naira(Math.max(0, b.limit - b.spent))} left of ${naira(b.limit)} for the rest of the month.`,
        amount: Math.max(0, b.limit - b.spent),
        category: b.key,
      });
    }
  }

  out.push(...unusualExpenses(rows, now));
  out.push(...categoryRises(rows, now));

  const month = lagosMonthWindow(...ymOf(currentLagosMonth(now)));
  const thisMonth = netMoneyFlow(inRange(rows, month.from, month.until));
  const fees = thisMonth.categories.find((c) => c.key === "fees")?.total ?? 0;
  if (fees >= INSIGHT_RULES.feesMinimum) {
    out.push({
      kind: "fees",
      title: "Fees this month",
      body: `You have paid ${naira(fees)} in fees and charges so far this month. Tap to see each one.`,
      amount: fees,
      category: "fees",
    });
  }

  if (!params.hasAutomaticSaving) {
    const last = lagosMonthWindow(...ymOf(shiftMonth(currentLagosMonth(now), -1)));
    const lastMonth = netMoneyFlow(inRange(rows, last.from, last.until));
    const surplus = lastMonth.moneyIn - lastMonth.moneyOut;
    if (surplus >= INSIGHT_RULES.surplusMinimum) {
      const suggestion = Math.floor((surplus * INSIGHT_RULES.suggestedSavingShare) / 500) * 500;
      if (suggestion > 0) {
        out.push({
          kind: "save_opportunity",
          title: "Room to save",
          body: `${naira(surplus)} more came in than went out in ${last.label.split(" ")[0]}. Saving ${naira(suggestion)} a month would still leave most of that free.`,
          amount: suggestion,
        });
      }
    }
  }

  return out;
}
