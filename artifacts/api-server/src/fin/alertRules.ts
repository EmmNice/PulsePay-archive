import type { BudgetProgress } from "./budgets.js";
import type { GoalProgress } from "./goals.js";
import type { Commitment } from "./recurring.js";
import type { AlertCandidate } from "./alertPolicy.js";
import { categoryLabel } from "./categorise.js";

export const COMMITMENT_HORIZON_DAYS = 3;

export const SPIKE_MULTIPLE = 1.5;

export const SPIKE_MINIMUM_INCREASE = 15_000;

function money(amount: number): string {
  return `₦${amount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function monthKey(now: Date): string {
  const lagos = new Date(now.getTime() + 3_600_000);
  return `${lagos.getUTCFullYear()}-${String(lagos.getUTCMonth() + 1).padStart(2, "0")}`;
}

export interface AlertState {
  balance: number;
  budgets: readonly BudgetProgress[];
  goals: readonly GoalProgress[];
  commitments: readonly Commitment[];
  thisMonthByCategory: ReadonlyMap<string, number>;
  lastMonthByCategory: ReadonlyMap<string, number>;
}

export interface CategoryShift {
  category: string;
  label: string;
  thisMonth: number;
  lastMonth: number;
  increase: number;
  percent: number;
}

export function categorySpikes(
  thisMonthByCategory: ReadonlyMap<string, number>,
  lastMonthByCategory: ReadonlyMap<string, number>,
): CategoryShift[] {
  const out: CategoryShift[] = [];

  for (const [category, thisMonth] of thisMonthByCategory) {
    const lastMonth = lastMonthByCategory.get(category) ?? 0;
    if (lastMonth <= 0) continue;
    const increase = thisMonth - lastMonth;
    if (increase < SPIKE_MINIMUM_INCREASE) continue;
    if (thisMonth / lastMonth < SPIKE_MULTIPLE) continue;

    out.push({
      category,
      label: categoryLabel(category),
      thisMonth,
      lastMonth,
      increase,
      percent: Math.round((increase / lastMonth) * 100),
    });
  }

  return out.sort((a, b) => b.increase - a.increase);
}

export function evaluateAlerts(state: AlertState, now: Date = new Date()): AlertCandidate[] {
  const out: AlertCandidate[] = [];
  const month = monthKey(now);

  for (const c of state.commitments) {
    if (c.daysAway > COMMITMENT_HORIZON_DAYS) continue;
    if (state.balance >= c.amount) continue;
    const shortfall = c.amount - state.balance;
    const when =
      c.daysAway < 0
        ? `was due ${Math.abs(c.daysAway)} day${Math.abs(c.daysAway) === 1 ? "" : "s"} ago`
        : c.daysAway === 0
          ? "is due today"
          : `is due in ${c.daysAway} day${c.daysAway === 1 ? "" : "s"}`;
    out.push({
      rule: "commitment_unaffordable",
      dedupeKey: `${c.name}:${c.dueOn}`,
      title: `${c.name} may not go through`,
      body:
        `${c.name} ${when} at ${money(c.amount)}, and your balance is ${money(state.balance)}. ` +
        `You are ${money(shortfall)} short.`,
      route: "/subscriptions",
    });
  }

  for (const b of state.budgets) {
    if (b.state !== "over") continue;
    const over = b.spent - b.limit;
    out.push({
      rule: "budget_over",
      dedupeKey: `${b.category}:${month}`,
      title: `${b.label} is over budget`,
      body:
        `You have spent ${money(b.spent)} on ${b.label} against your ${money(b.limit)} budget, ` +
        `${money(over)} over, with ${b.daysLeftInMonth} day${b.daysLeftInMonth === 1 ? "" : "s"} ` +
        `left in the month.`,
      route: "/fin",
    });
  }

  for (const g of state.goals) {
    if (g.achievedAt) continue;
    if (g.saved === null || g.saved < g.target) continue;
    out.push({
      rule: "goal_reached",
      dedupeKey: `goal:${g.id}`,
      title: `${g.name} reached`,
      body: `Your ${g.name} goal is fully funded at ${money(g.saved)}.`,
      route: "/fin",
    });
  }

  for (const b of state.budgets) {
    if (b.state !== "approaching") continue;
    if (b.daysLeftInMonth <= 3) continue;
    out.push({
      rule: "budget_approaching",
      dedupeKey: `${b.category}:${month}`,
      title: `${b.label} budget is nearly used`,
      body:
        `${money(b.remaining)} left of your ${money(b.limit)} ${b.label} budget, and ` +
        `${b.daysLeftInMonth} days still to go.`,
      route: "/fin",
    });
  }

  for (const shift of categorySpikes(state.thisMonthByCategory, state.lastMonthByCategory)) {
    out.push({
      rule: "category_spike",
      dedupeKey: `${shift.category}:${month}`,
      title: `${shift.label} is up this month`,
      body:
        `${money(shift.thisMonth)} on ${shift.label} so far this month, ` +
        `${shift.percent}% more than the ${money(shift.lastMonth)} you spent last month.`,
      route: "/fin",
    });
  }

  return out;
}
