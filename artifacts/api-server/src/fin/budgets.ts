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
  remaining: number;
  share: number;
  state: BudgetState;
  daysLeftInMonth: number;
}

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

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

export async function deleteBudget(userId: string, category: string): Promise<boolean> {
  await ensureFinPlanningSchema();
  const result = await db.execute<{ id: number }>(sql`
    DELETE FROM fin_budgets
      WHERE user_id = ${userId} AND category = ${category}
      RETURNING id
  `);
  return (result.rows as any[]).length > 0;
}

export class BudgetInputError extends Error {}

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
    .sort((a, b) => b.share - a.share);
}

function daysRemainingInMonth(now: Date): number {
  const { thisMonth } = namedPeriods(now);
  const msLeft = thisMonth.to.getTime() - now.getTime();
  return Math.max(0, Math.ceil(msLeft / 86_400_000));
}

export interface BudgetSuggestion {
  category: string;
  label: string
  suggested: number;
  observedMonthlyAverage: number;
  monthsObserved: number;
}

export function suggestBudgets(params: {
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

function roundToSensible(amount: number): number {
  const step = amount >= 100_000 ? 10_000 : amount >= 10_000 ? 1_000 : amount >= 1_000 ? 500 : 100;
  return Math.max(step, Math.round(amount / step) * step);
}
