import { sql } from "drizzle-orm";
import { db } from "../db.js";
import { ensureFinPlanningSchema } from "./schema.js";
import { planSavings, type SavingsPlan } from "./cashflow.js";

export interface Goal {
  id: number;
  name: string;
  target: number;
  targetDate: string | null;
  vaultId: number | null;
  achievedAt: string | null;
}

export interface GoalProgress extends Goal {
  saved: number | null;
  remaining: number | null;
  share: number | null;
  linkBroken: boolean;
  monthsRemaining: number | null;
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
    if (d.getTime() < Date.now()) throw new GoalInputError("That target date has already passed");
    targetDate = d.toISOString().slice(0, 10);
  }

  await ensureFinPlanningSchema();

  const count = await db.execute<{ n: string }>(sql`
    SELECT COUNT(*)::text AS n FROM fin_goals WHERE user_id = ${userId} AND achieved_at IS NULL
  `);
  if (Number((count.rows as any[])[0]?.n ?? 0) >= MAX_GOALS_PER_USER) {
    throw new GoalInputError(
      `You already have ${MAX_GOALS_PER_USER} goals open. Complete or remove one first.`,
    );
  }

  /*
   * Refuse an exact duplicate.
   *
   * A customer asked Fin to help them save ₦500,000 on four separate occasions and ended up with
   * four identical ₦500,000 goals, none of them linked to anything. Each "create" was a different
   * action id, so the once-only guarantee on a pending action did not apply — that stops the same
   * button being tapped twice, not the same goal being requested again next week.
   *
   * The guard belongs here rather than in the proposer, because the proposer is advice and this is
   * the record. A stale app build, a retried request or a future caller all reach this function, and
   * none of them should be able to add a second goal identical to one already open.
   *
   * Same target and same date is the test. A different date is a different plan, and a goal that has
   * been achieved is history rather than a duplicate — both are allowed through.
   */
  const duplicate = await db.execute<{ id: number }>(sql`
    SELECT id FROM fin_goals
    WHERE user_id = ${userId}
      AND achieved_at IS NULL
      AND target_amount = ${input.target.toFixed(2)}
      AND target_date IS NOT DISTINCT FROM ${targetDate}
    LIMIT 1
  `);
  if ((duplicate.rows as any[]).length > 0) {
    throw new GoalInputError(
      targetDate
        ? `You already have a goal for ₦${input.target.toLocaleString("en-NG")} by ${targetDate}.`
        : `You already have a goal for ₦${input.target.toLocaleString("en-NG")} with no date set.`,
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

export async function vaultBalancesFor(userId: string): Promise<Map<number, number>> {
  const result = await db.execute(sql`
    SELECT id, saved_amount FROM vault_savings
      WHERE user_id = ${userId} AND is_broken = false
  `);
  const out = new Map<number, number>();
  for (const r of result.rows as any[]) out.set(Number(r.id), toNumber(r.saved_amount));
  return out;
}

function monthsUntil(targetDate: string, now: Date): number | null {
  const target = new Date(`${targetDate}T00:00:00Z`);
  if (Number.isNaN(target.getTime())) return null;
  const ms = target.getTime() - now.getTime();
  if (ms <= 0) return 0;
  return Math.max(1, Math.round(ms / (30.44 * 86_400_000)));
}

export function goalProgress(params: {
  goals: readonly Goal[];
  vaultBalances: Map<number, number>;
  monthlySurplus?: number | null;
  now?: Date;
}): GoalProgress[] {
  const now = params.now ?? new Date();

  return params.goals.map((goal) => {
    const linked = goal.vaultId !== null;
    const balance = linked ? params.vaultBalances.get(goal.vaultId!) : undefined;
    const linkBroken = linked && balance === undefined;
    const saved = balance === undefined ? null : balance;

    const monthsRemaining = goal.targetDate ? monthsUntil(goal.targetDate, now) : null;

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
