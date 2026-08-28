/**
 * Savings goals, and the difference between a plan and money.
 *
 * ## The one decision that shapes this whole module
 *
 * `fin_goals` never stores a saved amount.
 *
 * The obvious design is a goal row with `target_amount` and `saved_amount`, incremented as
 * the customer puts money aside. That produces two records of the same money — the goal's
 * copy and `vault_savings.saved_amount` — and the moment anything writes to one and not the
 * other they disagree. One of them is then shown to the customer, and there is no way for
 * them to tell which.
 *
 * So a goal LINKS to a vault, and progress is read from the vault. `vault_savings` is where
 * the money actually is; this table holds the intention.
 *
 * ## Unlinked goals are real, and must be described honestly
 *
 * A goal with no vault is a plan: "I want ₦1,000,000 by June". That is genuinely useful for
 * Fin to know — it can cost it out per month and tell the customer whether their measured
 * surplus covers it. But no money has been set aside, so `saved` is `null`, not `0`.
 *
 * The distinction matters because `0` and `null` render differently and mean different
 * things. `0` says "you have saved nothing towards this", which is a statement about the
 * customer's behaviour. `null` says "nothing is tracking this", which is a statement about
 * the setup. Reporting the first when the second is true tells somebody they have failed at
 * something they never started.
 *
 * ## Why there is no foreign key to vault_savings
 *
 * A cascade would delete the goal when a customer breaks a vault, silently discarding the
 * intention along with the pot. A restrict would stop them breaking their own vault because
 * of a note attached to it. Neither is acceptable, so the link is a plain integer and a
 * missing vault row is detected and reported as unlinked.
 */

import { sql } from "drizzle-orm";
import { db } from "../db.js";
import { ensureFinPlanningSchema } from "./schema.js";
import { planSavings, type SavingsPlan } from "./cashflow.js";

export interface Goal {
  id: number;
  name: string;
  target: number;
  /** ISO date, or null for a goal with no deadline. */
  targetDate: string | null;
  /** The vault this goal tracks, if any. */
  vaultId: number | null;
  achievedAt: string | null;
}

export interface GoalProgress extends Goal {
  /**
   * Money actually set aside, from the linked vault.
   *
   * `null` means nothing is tracking this goal — NOT that the customer has saved nothing.
   * See the module docblock; the two are different statements and only one of them is about
   * the customer.
   */
  saved: number | null;
  /** `null` whenever `saved` is null: there is no remainder without a starting point. */
  remaining: number | null;
  /** 0 to 1, or null when untracked. Can exceed 1 when the vault is over target. */
  share: number | null;
  /** True when a vault was linked but no longer exists, e.g. it was broken. */
  linkBroken: boolean;
  /** Whole months until the target date. `null` when there is no date. */
  monthsRemaining: number | null;
  /** The costing, when there is a date to cost it against. */
  plan: SavingsPlan | null;
}

export class GoalInputError extends Error {}

const MAX_GOALS_PER_USER = 12;
const MAX_NAME_LENGTH = 60;

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function isoDate(value: unknown): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/* -------------------------------------------------------------------------- */
/* Storage                                                                    */
/* -------------------------------------------------------------------------- */

export async function listGoals(userId: string): Promise<Goal[]> {
  await ensureFinPlanningSchema();
  const result = await db.execute(sql`
    SELECT id, name, target_amount, target_date, vault_id, achieved_at
      FROM fin_goals
      WHERE user_id = ${userId}
      ORDER BY achieved_at IS NOT NULL, created_at DESC
  `);
  return (result.rows as any[]).map((r) => ({
    id: Number(r.id),
    name: String(r.name),
    target: toNumber(r.target_amount),
    targetDate: isoDate(r.target_date),
    vaultId: r.vault_id === null || r.vault_id === undefined ? null : Number(r.vault_id),
    achievedAt: r.achieved_at ? new Date(r.achieved_at).toISOString() : null,
  }));
}

export async function createGoal(
  userId: string,
  input: { name: string; target: number; targetDate?: string | null; vaultId?: number | null },
): Promise<Goal> {
  const name = String(input.name ?? "").trim();
  if (!name) throw new GoalInputError("A goal needs a name");
  if (name.length > MAX_NAME_LENGTH) {
    throw new GoalInputError(`A goal name has to be ${MAX_NAME_LENGTH} characters or fewer`);
  }
  if (!Number.isFinite(input.target) || input.target <= 0) {
    throw new GoalInputError("A goal needs a positive target amount");
  }
  if (input.target > 1_000_000_000) {
    throw new GoalInputError("That target is larger than this account supports");
  }

  let targetDate: string | null = null;
  if (input.targetDate) {
    const d = new Date(input.targetDate);
    if (Number.isNaN(d.getTime())) throw new GoalInputError("That target date is not a date");
    /*
     * A date in the past is refused rather than accepted and reported as overdue. It is
     * almost always a typo — a year mistyped — and the cost of refusing is that the customer
     * retypes it, while the cost of accepting is a goal that is permanently failing.
     */
    if (d.getTime() < Date.now()) throw new GoalInputError("That target date has already passed");
    targetDate = d.toISOString().slice(0, 10);
  }

  await ensureFinPlanningSchema();

  /*
   * A cap per customer, because this table is written from a customer-facing endpoint and
   * every goal is read back on every Fin turn. Without one, a script could make the prompt
   * unboundedly large and the cost of a single conversation unbounded with it.
   */
  const count = await db.execute<{ n: string }>(sql`
    SELECT COUNT(*)::text AS n FROM fin_goals WHERE user_id = ${userId} AND achieved_at IS NULL
  `);
  if (Number((count.rows as any[])[0]?.n ?? 0) >= MAX_GOALS_PER_USER) {
    throw new GoalInputError(
      `You already have ${MAX_GOALS_PER_USER} goals open. Complete or remove one first.`,
    );
  }

  const vaultId = await resolveVaultLink(userId, input.vaultId ?? null);

  const result = await db.execute<{ id: number }>(sql`
    INSERT INTO fin_goals (user_id, name, target_amount, target_date, vault_id)
    VALUES (${userId}, ${name}, ${input.target.toFixed(2)}, ${targetDate}, ${vaultId})
    RETURNING id
  `);
  return {
    id: Number((result.rows as any[])[0]?.id ?? 0),
    name,
    target: input.target,
    targetDate,
    vaultId,
    achievedAt: null,
  };
}

/**
 * Confirm a vault belongs to this customer before linking it.
 *
 * The vault id arrives from the client, so without this check a customer could attach their
 * goal to somebody else's vault and then read that vault's balance back through their own
 * goal progress. That is a data leak dressed as a feature, and it is the reason this is a
 * database round trip rather than a cast.
 */
async function resolveVaultLink(userId: string, vaultId: number | null): Promise<number | null> {
  if (vaultId === null || vaultId === undefined) return null;
  if (!Number.isInteger(vaultId) || vaultId <= 0) {
    throw new GoalInputError("That is not a valid savings pot");
  }
  const result = await db.execute<{ id: number }>(sql`
    SELECT id FROM vault_savings
      WHERE id = ${vaultId} AND user_id = ${userId} AND is_broken = false
      LIMIT 1
  `);
  if (!(result.rows as any[]).length) {
    // Deliberately the same message whether the vault belongs to somebody else or does not
    // exist. Distinguishing them confirms the existence of another customer's vault.
    throw new GoalInputError("That savings pot could not be found on your account");
  }
  return vaultId;
}

export async function updateGoal(
  userId: string,
  goalId: number,
  input: { name?: string; target?: number; targetDate?: string | null; vaultId?: number | null },
): Promise<Goal | null> {
  await ensureFinPlanningSchema();

  const existing = await db.execute(sql`
    SELECT id FROM fin_goals WHERE id = ${goalId} AND user_id = ${userId} LIMIT 1
  `);
  if (!(existing.rows as any[]).length) return null;

  const current = (await listGoals(userId)).find((g) => g.id === goalId);
  if (!current) return null;

  const next = {
    name: input.name === undefined ? current.name : String(input.name).trim(),
    target: input.target === undefined ? current.target : input.target,
    targetDate: input.targetDate === undefined ? current.targetDate : input.targetDate,
    vaultId: input.vaultId === undefined ? current.vaultId : input.vaultId,
  };

  if (!next.name) throw new GoalInputError("A goal needs a name");
  if (next.name.length > MAX_NAME_LENGTH) {
    throw new GoalInputError(`A goal name has to be ${MAX_NAME_LENGTH} characters or fewer`);
  }
  if (!Number.isFinite(next.target) || next.target <= 0) {
    throw new GoalInputError("A goal needs a positive target amount");
  }

  let targetDate: string | null = null;
  if (next.targetDate) {
    const d = new Date(next.targetDate);
    if (Number.isNaN(d.getTime())) throw new GoalInputError("That target date is not a date");
    targetDate = d.toISOString().slice(0, 10);
  }
  const vaultId = await resolveVaultLink(userId, next.vaultId ?? null);

  await db.execute(sql`
    UPDATE fin_goals SET
      name = ${next.name},
      target_amount = ${next.target.toFixed(2)},
      target_date = ${targetDate},
      vault_id = ${vaultId},
      updated_at = now()
    WHERE id = ${goalId} AND user_id = ${userId}
  `);

  return { id: goalId, name: next.name, target: next.target, targetDate, vaultId, achievedAt: current.achievedAt };
}

export async function deleteGoal(userId: string, goalId: number): Promise<boolean> {
  await ensureFinPlanningSchema();
  const result = await db.execute<{ id: number }>(sql`
    DELETE FROM fin_goals WHERE id = ${goalId} AND user_id = ${userId} RETURNING id
  `);
  return (result.rows as any[]).length > 0;
}

/**
 * The balances of this customer's open vaults, keyed by id.
 *
 * Scoped by `user_id` even though the ids come from the customer's own goals, for the same
 * reason the counterparty lookups are: a predicate that is only correct because of what the
 * caller happened to pass is one refactor away from not being correct.
 */
export async function vaultBalancesFor(userId: string): Promise<Map<number, number>> {
  const result = await db.execute(sql`
    SELECT id, saved_amount FROM vault_savings
      WHERE user_id = ${userId} AND is_broken = false
  `);
  const out = new Map<number, number>();
  for (const r of result.rows as any[]) out.set(Number(r.id), toNumber(r.saved_amount));
  return out;
}

/* -------------------------------------------------------------------------- */
/* Progress                                                                   */
/* -------------------------------------------------------------------------- */

/** Whole months between now and a date, at least one when the date is in the future. */
function monthsUntil(targetDate: string, now: Date): number | null {
  const target = new Date(`${targetDate}T00:00:00Z`);
  if (Number.isNaN(target.getTime())) return null;
  const ms = target.getTime() - now.getTime();
  if (ms <= 0) return 0;
  // Rounded rather than floored: a target 45 days away is closer to two months than one, and
  // flooring it would inflate the required monthly amount by half.
  return Math.max(1, Math.round(ms / (30.44 * 86_400_000)));
}

export function goalProgress(params: {
  goals: readonly Goal[];
  vaultBalances: Map<number, number>;
  /** Measured monthly surplus, so achievability can be assessed. Omit when unknown. */
  monthlySurplus?: number | null;
  now?: Date;
}): GoalProgress[] {
  const now = params.now ?? new Date();

  return params.goals.map((goal) => {
    const linked = goal.vaultId !== null;
    const balance = linked ? params.vaultBalances.get(goal.vaultId!) : undefined;
    // A linked vault that is not in the map no longer exists — broken, or removed.
    const linkBroken = linked && balance === undefined;
    const saved = balance === undefined ? null : balance;

    const monthsRemaining = goal.targetDate ? monthsUntil(goal.targetDate, now) : null;

    /*
     * The costing is produced whenever there is a horizon, whether or not a vault is
     * linked. The arithmetic of "₦1,000,000 in six months is ₦166,666.67 a month" is correct
     * and useful regardless; `alreadySaved` is simply 0 for an untracked goal, which is
     * accurate about the plan even while `saved` stays null to avoid implying the customer
     * has failed to save.
     */
    const plan =
      monthsRemaining && monthsRemaining > 0
        ? planSavings({
            target: goal.target,
            months: monthsRemaining,
            alreadySaved: saved ?? 0,
            monthlySurplus: params.monthlySurplus ?? null,
          })
        : null;

    return {
      ...goal,
      saved,
      remaining: saved === null ? null : Math.max(0, goal.target - saved),
      share: saved === null || goal.target <= 0 ? null : saved / goal.target,
      linkBroken,
      monthsRemaining,
      plan,
    };
  });
}

/**
 * Goals whose linked vault has reached the target.
 *
 * Returned rather than written, because marking a goal achieved is a state change and this
 * module is read-only at the point it is called — on every Fin turn. A write there would
 * mean a customer asking a question silently mutates their records, and a failure in that
 * write would break the answer. The caller decides when to persist it.
 */
export function newlyAchieved(progress: readonly GoalProgress[]): GoalProgress[] {
  return progress.filter((g) => !g.achievedAt && g.saved !== null && g.saved >= g.target);
}

export async function markAchieved(userId: string, goalId: number): Promise<void> {
  await ensureFinPlanningSchema();
  await db.execute(sql`
    UPDATE fin_goals SET achieved_at = now(), updated_at = now()
      WHERE id = ${goalId} AND user_id = ${userId} AND achieved_at IS NULL
  `);
}
