/**
 * What is worth interrupting somebody about. Pure functions, no database.
 *
 * ## The bar every rule has to clear
 *
 * A customer can act on it, or it is not worth sending.
 *
 * That single test removes most of what a system like this could say. "Your spending is up
 * 4%" is true, arrives with nothing to do about it, and teaches the customer that Fin's
 * notifications are noise — after which the useful one is ignored too. So each rule below has
 * a threshold chosen to be past the point of coincidence, and each message names the thing to
 * do.
 *
 * ## Why the thresholds are what they are
 *
 * They are set to fire rarely. The weekly cap in `alertPolicy.ts` already guarantees a
 * customer cannot be told more than three things, but a cap that is constantly saturated is
 * not a policy, it is a queue — and the wrong alert would win the slot from the right one.
 * The rules are tuned so that a typical month produces none of them.
 */

import type { BudgetProgress } from "./budgets.js";
import type { GoalProgress } from "./goals.js";
import type { Commitment } from "./recurring.js";
import type { AlertCandidate } from "./alertPolicy.js";
import { categoryLabel } from "./categorise.js";

/** How far ahead a scheduled payment is worth warning about. */
export const COMMITMENT_HORIZON_DAYS = 3;

/** How much a category has to rise before it is a spike rather than a fluctuation. */
export const SPIKE_MULTIPLE = 1.5;

/**
 * The smallest rise worth mentioning, in naira.
 *
 * A multiple alone is not enough: airtime going from ₦400 to ₦900 is a 2.25x rise and is not
 * news. This is the floor that stops a large proportional change in a small number becoming
 * an interruption.
 */
export const SPIKE_MINIMUM_INCREASE = 15_000;

function money(amount: number): string {
  return `₦${amount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** `YYYY-MM` in Lagos time, used in dedupe keys so a situation is monthly. */
function monthKey(now: Date): string {
  const lagos = new Date(now.getTime() + 3_600_000);
  return `${lagos.getUTCFullYear()}-${String(lagos.getUTCMonth() + 1).padStart(2, "0")}`;
}

export interface AlertState {
  balance: number;
  budgets: readonly BudgetProgress[];
  goals: readonly GoalProgress[];
  commitments: readonly Commitment[];
  /** This month's spend per category key. */
  thisMonthByCategory: ReadonlyMap<string, number>;
  /** Last month's spend per category key, for the spike comparison. */
  lastMonthByCategory: ReadonlyMap<string, number>;
}

/**
 * Every situation currently true for this customer.
 *
 * Returns all of them; `decideAlert` picks at most one. Keeping evaluation and selection apart
 * is what makes the cap testable — a rule cannot accidentally send anything, because rules do
 * not send.
 */
export function evaluateAlerts(state: AlertState, now: Date = new Date()): AlertCandidate[] {
  const out: AlertCandidate[] = [];
  const month = monthKey(now);

  /* ── A scheduled payment that will not go through ────────────────────────── */
  for (const c of state.commitments) {
    if (c.daysAway > COMMITMENT_HORIZON_DAYS) continue;
    /*
     * Only when the balance does not cover it.
     *
     * "Netflix is due on Friday" is a diary entry the customer already agreed to and can do
     * nothing useful with. "Netflix is due on Friday and you are ₦2,000 short" has a deadline
     * and an action, and if it is missed there is a real consequence — the subscriptions engine
     * marks it PAST_DUE and retries.
     */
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

  /* ── A budget passed ────────────────────────────────────────────────────── */
  for (const b of state.budgets) {
    if (b.state !== "over") continue;
    const over = b.spent - b.limit;
    out.push({
      rule: "budget_over",
      // Per category per month: it stays over for the rest of the month, and the customer
      // needs to hear that once.
      dedupeKey: `${b.category}:${month}`,
      title: `${b.label} is over budget`,
      body:
        `You have spent ${money(b.spent)} on ${b.label} against your ${money(b.limit)} budget, ` +
        `${money(over)} over, with ${b.daysLeftInMonth} day${b.daysLeftInMonth === 1 ? "" : "s"} ` +
        `left in the month.`,
      route: "/fin",
    });
  }

  /* ── A goal reached ─────────────────────────────────────────────────────── */
  for (const g of state.goals) {
    if (g.achievedAt) continue;
    if (g.saved === null || g.saved < g.target) continue;
    out.push({
      rule: "goal_reached",
      // Per goal, forever. It can only be reached once.
      dedupeKey: `goal:${g.id}`,
      title: `${g.name} reached`,
      body: `Your ${g.name} goal is fully funded at ${money(g.saved)}.`,
      route: "/fin",
    });
  }

  /* ── Approaching a budget ───────────────────────────────────────────────── */
  for (const b of state.budgets) {
    if (b.state !== "approaching") continue;
    /*
     * Suppressed in the last three days of the month.
     *
     * At 85% of a budget on the 29th there is nothing left to change, and the alert becomes an
     * announcement about a month that is already over. The point of warning early is that early
     * is when it is useful.
     */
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

  /* ── A category well up on last month ───────────────────────────────────── */
  for (const [category, thisMonth] of state.thisMonthByCategory) {
    const lastMonth = state.lastMonthByCategory.get(category) ?? 0;
    /*
     * A comparison needs something to compare against. With no spend last month any figure is
     * an infinite rise, which is not information — it is a first purchase.
     */
    if (lastMonth <= 0) continue;
    const increase = thisMonth - lastMonth;
    if (increase < SPIKE_MINIMUM_INCREASE) continue;
    if (thisMonth / lastMonth < SPIKE_MULTIPLE) continue;

    const percent = Math.round((increase / lastMonth) * 100);
    out.push({
      rule: "category_spike",
      dedupeKey: `${category}:${month}`,
      title: `${categoryLabel(category)} is up this month`,
      body:
        `${money(thisMonth)} on ${categoryLabel(category)} so far this month, ` +
        `${percent}% more than the ${money(lastMonth)} you spent last month.`,
      route: "/fin",
    });
  }

  return out;
}
