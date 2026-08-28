/**
 * Budgets: a limit per category, and honest progress against it.
 *
 * ## Why progress is computed from the categoriser and not from its own query
 *
 * The failure this avoids is a customer seeing two different numbers for the same thing.
 * If a budget counted spending with its own SQL, and the Money screen counted it with
 * `spendByCategory`, the two would drift the first time either changed — and the customer
 * would be told "Airtime ₦9,000" in one place and "your ₦8,000 airtime budget is not
 * exceeded" in another. So a budget is measured by passing the same transactions through
 * the same function. There is exactly one definition of what "airtime spending" means.
 *
 * ## Monthly, in Lagos time
 *
 * The window comes from `finPeriods.namedPeriods().thisMonth`, which is the same window
 * every other monthly figure Fin quotes uses. Computing it here with `new Date(y, m, 1)`
 * would use the server's timezone, which is the bug `finPeriods` exists to have fixed —
 * a customer in Lagos would see their budget reset at 1am on the 1st.
 *
 * ## What this module will not do
 *
 * It does not decide what a budget SHOULD be. Fin can suggest one, from measured spending,
 * and the customer confirms it; a suggestion is a recommendation and is labelled as one.
 * Nothing here writes a budget the customer did not ask for.
 */

import { sql } from "drizzle-orm";
import { db } from "../db.js";
import { ensureFinPlanningSchema } from "./schema.js";
import {
  categoryLabel,
  isBudgetableCategory,
  spendByCategory,
  type CategorisableTransaction,
} from "./categorise.js";
import { namedPeriods } from "../ai/finPeriods.js";

/**
 * The share of a budget at which the customer is told they are close.
 *
 * 80% rather than 90%: at 90% of a monthly budget there is usually not enough month left to
 * do anything about it, which makes the warning an announcement rather than a prompt.
 */
export const APPROACHING_SHARE = 0.8;

export interface Budget {
  id: number;
  category: string;
  label: string;
  limit: number;
}

export type BudgetState = "under" | "approaching" | "over";

export interface BudgetProgress extends Budget {
  spent: number;
  /** Negative when the budget has been exceeded. */
  remaining: number;
  /** Spent divided by the limit. Can exceed 1. */
  share: number;
  state: BudgetState;
  /** Days left in the month, so a warning can say how long the remainder has to last. */
  daysLeftInMonth: number;
}

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/* -------------------------------------------------------------------------- */
/* Storage                                                                    */
/* -------------------------------------------------------------------------- */

export async function listBudgets(userId: string): Promise<Budget[]> {
  await ensureFinPlanningSchema();
  const result = await db.execute<{ id: number; category: string; limit_amount: string }>(sql`
    SELECT id, category, limit_amount FROM fin_budgets
      WHERE user_id = ${userId}
      ORDER BY limit_amount DESC
  `);
  return (result.rows as any[]).map((r) => ({
    id: Number(r.id),
    category: String(r.category),
    label: categoryLabel(String(r.category)),
    limit: toNumber(r.limit_amount),
  }));
}

/**
 * Set or replace the budget for one category.
 *
 * An upsert rather than an insert. "Set my airtime budget to ₦8,000" said twice is an edit,
 * and the unique index on (user_id, category) means the second insert would otherwise fail
 * with a constraint error the customer would see as "something went wrong".
 */
export async function setBudget(
  userId: string,
  category: string,
  limit: number,
): Promise<Budget> {
  if (!isBudgetableCategory(category)) {
    throw new BudgetInputError(`${category} is not a category a budget can be set on`);
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new BudgetInputError("A budget has to be a positive amount");
  }
  /*
   * An upper bound, because this is a free-text numeric field on a customer-facing form and
   * NUMERIC(14,2) overflows at a hundred billion. A budget of ₦999,999,999,999 is a typo or
   * a probe, and a database error in response to either is worse than a clear refusal.
   */
  if (limit > 1_000_000_000) {
    throw new BudgetInputError("That budget is larger than this account supports");
  }

  await ensureFinPlanningSchema();
  const amount = limit.toFixed(2);
  const result = await db.execute<{ id: number }>(sql`
    INSERT INTO fin_budgets (user_id, category, limit_amount)
    VALUES (${userId}, ${category}, ${amount})
    ON CONFLICT (user_id, category)
      DO UPDATE SET limit_amount = ${amount}, updated_at = now()
    RETURNING id
  `);
  const row = (result.rows as any[])[0];
  return {
    id: Number(row?.id ?? 0),
    category,
    label: categoryLabel(category),
    limit,
  };
}

/** Remove a budget. Reports whether there was one, so the route can answer 404 honestly. */
export async function deleteBudget(userId: string, category: string): Promise<boolean> {
  await ensureFinPlanningSchema();
  // The user predicate is not optional. Without it, a category name is enough to delete
  // every customer's budget for that category.
  const result = await db.execute<{ id: number }>(sql`
    DELETE FROM fin_budgets
      WHERE user_id = ${userId} AND category = ${category}
      RETURNING id
  `);
  return (result.rows as any[]).length > 0;
}

export class BudgetInputError extends Error {}

/* -------------------------------------------------------------------------- */
/* Progress                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Where each budget stands this month.
 *
 * Takes the transactions rather than fetching them, so it is pure and so the caller that
 * already loaded them for the rest of the Fin context does not load them twice.
 */
export function budgetProgress(
  budgets: readonly Budget[],
  transactions: readonly CategorisableTransaction[],
  now: Date = new Date(),
): BudgetProgress[] {
  if (!budgets.length) return [];

  const { thisMonth } = namedPeriods(now);
  const inMonth = transactions.filter((tx) => {
    const raw = tx.createdAt;
    const at = raw instanceof Date ? raw : new Date(String(raw ?? ""));
    if (Number.isNaN(at.getTime())) return false;
    return at >= thisMonth.from && at < thisMonth.to;
  });

  // The same function the spending breakdown uses. See the module docblock.
  const spentByCategory = new Map(spendByCategory(inMonth).map((r) => [r.key, r.total]));

  const daysLeft = daysRemainingInMonth(now);

  return budgets
    .map((budget) => {
      const spent = spentByCategory.get(budget.category) ?? 0;
      const share = budget.limit > 0 ? spent / budget.limit : 0;
      const state: BudgetState =
        spent > budget.limit ? "over" : share >= APPROACHING_SHARE ? "approaching" : "under";
      return {
        ...budget,
        spent,
        remaining: budget.limit - spent,
        share,
        state,
        daysLeftInMonth: daysLeft,
      };
    })
    /*
     * Ordered by how close to trouble each one is, not by size. A customer looking at their
     * budgets wants the one they are about to break at the top, and the largest budget is
     * very often the healthiest.
     */
    .sort((a, b) => b.share - a.share);
}

/** Days left in the current month in Lagos time, counting today as still to be lived. */
function daysRemainingInMonth(now: Date): number {
  const { thisMonth } = namedPeriods(now);
  const msLeft = thisMonth.to.getTime() - now.getTime();
  return Math.max(0, Math.ceil(msLeft / 86_400_000));
}

/* -------------------------------------------------------------------------- */
/* Suggestion                                                                 */
/* -------------------------------------------------------------------------- */

export interface BudgetSuggestion {
  category: string;
  label: string
  /** The suggested limit, rounded to something a person would actually choose. */
  suggested: number;
  /** What the customer actually spent per month, which the suggestion is based on. */
  observedMonthlyAverage: number;
  monthsObserved: number;
}

/**
 * A budget suggestion, derived from what the customer already spends.
 *
 * ## Why it is not a percentage of income
 *
 * "Spend 30% of income on housing" is advice from a different economy and a different
 * country, and PulsePay does not reliably know the customer's income — only what arrived in
 * this wallet. Suggesting a figure from that would be dressing a guess as guidance.
 *
 * What this does instead is measurable and explicable: it takes what they actually spent per
 * month on that category and rounds it down to a round number. That is a budget the customer
 * can immediately check against their own memory, which is what makes it credible.
 *
 * ## Why it needs two months
 *
 * One month is not an average, and a budget built on a single unusual month is one the
 * customer will break in week two and stop trusting. Returns nothing rather than guessing.
 */
export function suggestBudgets(params: {
  /** Completed monthly spend per category, oldest first. At least two months to be useful. */
  monthlyByCategory: ReadonlyArray<Map<string, number>>;
}): BudgetSuggestion[] {
  const months = params.monthlyByCategory;
  if (months.length < 2) return [];

  const categories = new Set<string>();
  for (const m of months) for (const key of m.keys()) categories.add(key);

  const out: BudgetSuggestion[] = [];
  for (const category of categories) {
    if (!isBudgetableCategory(category)) continue;
    const values = months.map((m) => m.get(category) ?? 0);
    const average = values.reduce((a, b) => a + b, 0) / values.length;
    if (average <= 0) continue;
    out.push({
      category,
      label: categoryLabel(category),
      suggested: roundToSensible(average),
      observedMonthlyAverage: average,
      monthsObserved: months.length,
    });
  }
  return out.sort((a, b) => b.suggested - a.suggested);
}

/**
 * Round to a figure a person would choose.
 *
 * ₦47,318.44 is an average, not a budget. Nobody sets a budget to the kobo, and a limit that
 * precise reads as machine output rather than as a decision the customer made. The step
 * scales with the amount so that ₦900 does not round to ₦0.
 */
function roundToSensible(amount: number): number {
  const step = amount >= 100_000 ? 10_000 : amount >= 10_000 ? 1_000 : amount >= 1_000 ? 500 : 100;
  return Math.max(step, Math.round(amount / step) * step);
}
