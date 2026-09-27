// The only code that turns a confirmed Fin action into a real change.
//
// ## What this replaces
//
// Fin used to return `{ endpoint, method, body }` and the client called it. The model was told
// "never say you did it", which was right, but it was also the end of the story: nothing ever came
// back, so Fin could never say an action HAD succeeded either. And because the action was whatever
// the client sent, the server had no record of having offered it.
//
// Now the client confirms an ID. This module decides what that id means, executes it through the
// product's own service for that record type, and returns a structured result that the caller
// writes back into the conversation. Fin states success because the backend reported success, or
// states the failure because the backend reported that.
//
// ## This module cannot move money, structurally
//
// `assertSafeFinAction` runs before any payload is read, so an unknown kind never reaches
// validation, a database call, or an audit line that would imply it was attempted. Every executor
// below writes configuration or a planning record. None reads a wallet balance, writes a ledger
// row, or calls a transfer, payout, funding, billing or settlement path.
//
// `finActionMoneyMovement.test.ts` asserts that by reading this file's source and matching every
// money-movement identifier in the codebase against it. The test is what keeps the property true as
// the code changes, because a comment cannot.
//
// ## The surface is deliberately three things
//
// On the Vault side Fin may change the AMOUNT, change the DATE, and CREATE a plan. That is the whole
// of it. An edit is field-restricted by `FIN_EDITABLE_AUTOFUND_FIELDS` and refuses anything else
// rather than filtering it out — a confirmation the customer read and a change that happened must be
// the same thing.
//
// Recurring BILLS are not here. A future-dated subscription technically moved no money, but it is a
// standing instruction to pay a third party whose safety rested on one date comparison, and it stays
// on the Subscriptions screen with the full stack of KYC, compliance and fraud guards that Fin does
// not reproduce. See fin/actionSafety.ts.

import { db } from "../db.js";
import { storage } from "../storage.js";
import { toKobo } from "../money.js";
import { readLockDays } from "../vault/policy.js";
import {
  createAutoFundSchedule,
  updateAutoFundSchedule,
  AutoFundConfigError,
} from "../vault/autoFundConfig.js";
import { setBudget } from "./budgets.js";
import { createGoal, deleteGoal, listGoals, updateGoal } from "./goals.js";
import { setMemory } from "./memory.js";
import {
  assertSafeFinAction,
  FIN_EDITABLE_AUTOFUND_FIELDS,
  type SafeFinAction,
} from "./actionSafety.js";

/**
 * The outcome, in the only two shapes a caller may see.
 *
 * `ok: false` carries a message written for the customer. There is deliberately no third "unknown"
 * state: an executor either changed something or it did not, and an ambiguous result would be
 * reported to a customer as ambiguous progress on their money.
 */
export type ActionOutcome =
  | { ok: true; message: string; record?: Record<string, unknown> }
  | { ok: false; message: string; status: number };

export class ActionInputError extends Error {
  readonly status = 400;
}

function fail(message: string, status = 400): ActionOutcome {
  return { ok: false, message, status };
}

function money(amount: number): string {
  return `₦${amount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function num(value: unknown): number {
  return Number(value);
}

function parseDate(value: unknown): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

export interface ExecuteContext {
  userId: string;
  now?: Date;
  /** True once the request has passed the product's PIN/biometric gate. */
  pinVerified?: boolean;
}

/* ── Individual executors ───────────────────────────────────────────────────────────────────── */

async function execCreateBudget(
  ctx: ExecuteContext,
  payload: Record<string, unknown>,
): Promise<ActionOutcome> {
  const category = String(payload.category ?? "").trim();
  const limit = num(payload.limit);
  if (!category) return fail("That budget has no category.");

  // setBudget owns the validation and the ownership predicate. Duplicating either here would let
  // Fin's path and the Budgets screen disagree about what is valid.
  const budget = await setBudget(ctx.userId, category, limit);
  return {
    ok: true,
    message: `Your ${budget.label} budget is set to ${money(budget.limit)} a month.`,
    record: { id: budget.id, category: budget.category, limit: budget.limit },
  };
}

/**
 * Remove one savings goal.
 *
 * The only destructive action Fin has, and deliberately the smallest possible one: a planning row,
 * scoped to its owner by `deleteGoal`'s own WHERE clause. No money, no schedule, no Vault.
 *
 * It exists because Fin created goals that nothing in the app can display or delete, so customers
 * have inert rows they cannot clear. Fin is the only part of the product that knows they are there.
 */
async function execDeleteGoal(
  ctx: ExecuteContext,
  payload: Record<string, unknown>,
): Promise<ActionOutcome> {
  const goalId = Number(payload.goalId);
  if (!Number.isInteger(goalId) || goalId <= 0) return fail("That goal could not be identified.");

  /*
   * Fin may only remove a goal that is NOT tied to a Vault.
   *
   * A goal with a Vault behind it is the label on a pot of real money: it drives the progress figure
   * and the "fully funded" notification. Deleting it does not touch the money, but it silently stops
   * the tracking and the alert on savings the customer is actively building — a consequence they
   * would not expect from a button that says "remove goal".
   *
   * An unlinked goal tracks nothing, so removing it loses nothing. That is the only case Fin gets.
   * Checked here as well as in the proposer, because a stale app build and a retried request both
   * reach this function.
   */
  const goals = await listGoals(ctx.userId);
  const goal = goals.find((g) => g.id === goalId);
  if (!goal) return fail("That goal is no longer there.", 404);
  if (goal.vaultId !== null && goal.vaultId !== undefined) {
    return fail(
      "That goal is linked to a Vault, so it is tracking real savings. Removing it is done on the Vault itself.",
      409,
    );
  }

  // Returns false for a goal that does not exist OR is not theirs — the same answer either way, so
  // this cannot be used to probe which ids exist.
  const removed = await deleteGoal(ctx.userId, goalId);
  if (!removed) return fail("That goal is no longer there.", 404);

  return {
    ok: true,
    message: `That savings goal has been removed.`,
    record: { id: goalId },
  };
}

async function execRememberIncome(
  ctx: ExecuteContext,
  payload: Record<string, unknown>,
): Promise<ActionOutcome> {
  const entry = await setMemory(ctx.userId, "monthly_income", payload.value);
  return {
    ok: true,
    message: `Noted — planning will use a monthly income of ${money(num(entry.value))}.`,
    record: { kind: entry.kind, label: entry.label },
  };
}

/**
 * Create an Auto Fund schedule.
 *
 * Moves nothing: one row in `vault_auto_fund_schedules` plus its first history version. The debit
 * happens later, in the cron worker, through a path this module does not reference.
 *
 * PIN-gated all the same, because the row is a mandate authorising future debits and that is
 * exactly what the product already requires a PIN for. Relaxing it for Fin would be a weakening of
 * an existing control rather than a new capability.
 */
async function execCreateAutoFund(
  ctx: ExecuteContext,
  payload: Record<string, unknown>,
): Promise<ActionOutcome> {
  if (!ctx.pinVerified) {
    return fail("Confirm with your transaction PIN to set up automatic saving.", 401);
  }

  const vaultId = Number(payload.vaultId);
  if (!Number.isInteger(vaultId) || vaultId <= 0) return fail("That Vault could not be identified.");

  const amount = num(payload.amount);
  if (!Number.isFinite(amount) || amount <= 0) return fail("Enter an amount greater than zero.");

  const wallet = await storage.getWallet(ctx.userId);
  if (!wallet) return fail("Wallet not found.", 404);

  try {
    const schedule = await createAutoFundSchedule({
      userId: ctx.userId,
      vaultId,
      walletId: wallet.id,
      amountKobo: toKobo(amount),
      cadence: {
        frequency: String(payload.frequency ?? ""),
        // Coerced explicitly rather than passed through: the payload is JSON from the database, so
        // these arrive as `unknown` and a bare `?? 9` would satisfy the type checker while letting
        // a string hour reach the cadence validator.
        executionDay:
          payload.executionDay === null || payload.executionDay === undefined
            ? null
            : Number(payload.executionDay),
        executionHour: payload.executionHour === undefined ? 9 : Number(payload.executionHour),
        executionMinute:
          payload.executionMinute === undefined ? 0 : Number(payload.executionMinute),
      },
      startDate: parseDate(payload.startDate),
      endDate: parseDate(payload.endDate),
      // Recorded as Fin so a disputed schedule can be traced to where it was confirmed.
      changedBy: "customer:fin",
      now: ctx.now,
    });

    return {
      ok: true,
      message:
        `Automatic saving is set up: ${money(amount)} into your Vault, ` +
        `with the first contribution on ${schedule.nextRunAt.toISOString().slice(0, 10)}.`,
      record: {
        id: schedule.id,
        vaultId: schedule.vaultId,
        amountKobo: schedule.amountKobo,
        frequency: schedule.frequency,
        nextRunAt: schedule.nextRunAt.toISOString(),
      },
    };
  } catch (e: any) {
    if (e instanceof AutoFundConfigError) return fail(e.message, e.status);
    if (e?.code === "23505") {
      return fail(
        "This Vault already has automatic saving set up. Change the existing one instead.",
        409,
      );
    }
    throw e;
  }
}

async function execUpdateAutoFund(
  ctx: ExecuteContext,
  payload: Record<string, unknown>,
): Promise<ActionOutcome> {
  if (!ctx.pinVerified) {
    return fail("Confirm with your transaction PIN to change automatic saving.", 401);
  }

  const scheduleId = Number(payload.scheduleId);
  if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
    return fail("That saving schedule could not be identified.");
  }

  /*
   * Allowed-field validation, and it is a REFUSAL rather than a filter.
   *
   * Fin may change the amount and the date, and nothing else. An unexpected field is rejected
   * outright instead of being silently dropped: quietly ignoring part of a payload means the
   * confirmation the customer read and the change that happened were different things, and the
   * difference is invisible to everyone afterwards.
   */
  const offered = Object.keys(payload).filter((k) => k !== "scheduleId");
  const disallowed = offered.filter((k) => !(FIN_EDITABLE_AUTOFUND_FIELDS as readonly string[]).includes(k));
  if (disallowed.length > 0) {
    return fail(
      "Automatic saving can be changed here by amount and by date. Anything else is set on the Vault itself.",
    );
  }

  const amount = payload.amount === undefined ? undefined : num(payload.amount);
  if (amount !== undefined && (!Number.isFinite(amount) || amount <= 0)) {
    return fail("Enter an amount greater than zero.");
  }

  try {
    const schedule = await updateAutoFundSchedule({
      userId: ctx.userId,
      scheduleId,
      amountKobo: amount === undefined ? undefined : toKobo(amount),
      // Only the amount and the date are passed through. The service accepts an end date and an
      // execution time as well, for the Vault screen — Fin never supplies them.
      frequency: payload.frequency === undefined ? undefined : String(payload.frequency),
      executionDay:
        payload.executionDay === undefined
          ? undefined
          : payload.executionDay === null
            ? null
            : Number(payload.executionDay),
      changedBy: "customer:fin",
      now: ctx.now,
    });

    return {
      ok: true,
      message:
        `Automatic saving updated: ${money(schedule.amountKobo / 100)}, ` +
        `next contribution on ${schedule.nextRunAt.toISOString().slice(0, 10)}.`,
      record: {
        id: schedule.id,
        amountKobo: schedule.amountKobo,
        frequency: schedule.frequency,
        nextRunAt: schedule.nextRunAt.toISOString(),
      },
    };
  } catch (e: any) {
    if (e instanceof AutoFundConfigError) return fail(e.message, e.status);
    throw e;
  }
}

/**
 * Create a Vault, optionally with an Auto Fund schedule on it.
 *
 * ## Why this moves no money
 *
 * `createVaultSaving` writes `savedAmount: "0.00"`. Funding a vault is a different route entirely
 * (`POST /api/vault/:id/deposit`), which this module does not call and does not import. So the vault
 * arrives empty and the customer's balance is untouched.
 *
 * ## Why the Auto Fund is part of the same action
 *
 * Because "I want to save ₦5,000 every week" is one request. Splitting it into "confirm a vault" and
 * then "confirm a schedule" would make the customer approve two things to get the one they asked for,
 * and the state between the two confirmations is a vault that does nothing.
 *
 * The schedule is created after the vault in the same call. If the schedule fails the vault survives
 * — which is the right way round: the customer has somewhere to save and is told the automatic part
 * did not attach, rather than losing both.
 */
async function execCreateVault(
  ctx: ExecuteContext,
  payload: Record<string, unknown>,
): Promise<ActionOutcome> {
  const autoFund =
    payload.autoFund && typeof payload.autoFund === "object" && !Array.isArray(payload.autoFund)
      ? (payload.autoFund as Record<string, unknown>)
      : null;

  // A schedule is a debit mandate, so it needs the same gate as any other. A bare vault does not —
  // matching the product's own create route, which has no PIN either.
  if (autoFund && !ctx.pinVerified) {
    return fail("Confirm with your transaction PIN to set up automatic saving.", 401);
  }

  const name = String(payload.name ?? "").trim();
  if (!name || name.length > 60) {
    return fail("Give this Vault a name of up to 60 characters.");
  }

  const target = num(payload.targetAmount);
  if (!Number.isFinite(target) || target <= 0) {
    return fail("A Vault needs a savings target greater than zero.");
  }

  const lock = readLockDays(payload.lockDays ?? null);
  if ("error" in lock) return fail(lock.error);

  const wallet = await storage.getWallet(ctx.userId);
  if (!wallet) return fail("Wallet not found.", 404);

  const vault = await storage.createVaultSaving({
    userId: ctx.userId,
    walletId: wallet.id,
    name,
    targetAmount: target,
    lockUntil: lock.days > 0 ? new Date(Date.now() + lock.days * 86_400_000) : undefined,
    isLocked: lock.days > 0,
  });

  /*
   * Link an existing goal to the new Vault, where the customer has one for the same target.
   *
   * A goal with no Vault is a written-down intention: it records a target and measures nothing. A
   * customer had four ₦500,000 goals recorded, none linked, and nothing showing in their Vault
   * screen — because a goal is a planning row and a Vault is the product.
   *
   * Attaching the goal here is what makes it start tracking: `saved` is read from the linked Vault,
   * so the target they already wrote down finally has progress against it. Best-effort — the Vault is
   * the thing they asked for, and a failure to tidy up a planning row must not fail the request.
   */
  let linkedGoal = false;
  const goalId = Number(payload.linkGoalId);
  if (Number.isInteger(goalId) && goalId > 0) {
    try {
      linkedGoal = (await updateGoal(ctx.userId, goalId, { vaultId: vault.id })) !== null;
    } catch {
      linkedGoal = false;
    }
  }

  /*
   * Create the goal ATTACHED to this Vault, when a deadline was given.
   *
   * This is the only way a goal gets created now, and the link is the whole point. A goal's two
   * functions both read the linked Vault: `goalProgress` takes `saved` from its balance, and
   * `alertRules` skips any goal whose `saved` is null — so an unlinked goal can never report progress
   * and can never fire the "fully funded" notification.
   *
   * What it adds over the Vault alone is a target DATE, which a Vault has no field for, and the
   * completion alert. Without a date there is nothing to add, so no goal is created.
   *
   * Best-effort, and after the Vault: the Vault is what the customer asked for, and a duplicate goal
   * being refused must not fail the request.
   */
  const goalSpec =
    payload.goal && typeof payload.goal === "object" && !Array.isArray(payload.goal)
      ? (payload.goal as Record<string, unknown>)
      : null;
  let createdGoal = false;
  if (goalSpec && goalSpec.targetDate) {
    try {
      await createGoal(ctx.userId, {
        name: vault.name,
        target,
        targetDate: String(goalSpec.targetDate),
        vaultId: vault.id,
      });
      createdGoal = true;
    } catch {
      createdGoal = false;
    }
  }

  const goalNote = createdGoal
    ? `, and you will be told when it is fully funded`
    : linkedGoal
      ? `, and your existing goal now tracks against it`
      : "";

  if (!autoFund) {
    return {
      ok: true,
      message:
        `Your Vault ${vault.name} is open, with a ${money(target)} target. It starts empty — ` +
        `nothing has been moved into it${goalNote}.`,
      record: { id: vault.id, name: vault.name, target, linkedGoal, createdGoal },
    };
  }

  const amount = num(autoFund.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return {
      ok: true,
      message:
        `Your Vault ${vault.name} is open, with a ${money(target)} target. The automatic saving ` +
        `could not be set up because the amount was not valid — you can add it from the Vault.`,
      record: { id: vault.id, name: vault.name, target },
    };
  }

  try {
    const schedule = await createAutoFundSchedule({
      userId: ctx.userId,
      vaultId: vault.id,
      walletId: wallet.id,
      amountKobo: toKobo(amount),
      cadence: {
        frequency: String(autoFund.frequency ?? ""),
        executionDay:
          autoFund.executionDay === null || autoFund.executionDay === undefined
            ? null
            : Number(autoFund.executionDay),
        executionHour: autoFund.executionHour === undefined ? 9 : Number(autoFund.executionHour),
        executionMinute:
          autoFund.executionMinute === undefined ? 0 : Number(autoFund.executionMinute),
      },
      changedBy: "customer:fin",
      now: ctx.now,
    });

    return {
      ok: true,
      message:
        `Your Vault ${vault.name} is open with a ${money(target)} target, and ${money(amount)} will ` +
        `go in automatically, starting ${schedule.nextRunAt.toISOString().slice(0, 10)}. ` +
        `Nothing has been taken today.`,
      record: {
        id: vault.id,
        name: vault.name,
        target,
        linkedGoal,
        createdGoal,
        scheduleId: schedule.id,
        nextRunAt: schedule.nextRunAt.toISOString(),
      },
    };
  } catch (e: any) {
    // The vault exists and is usable; only the schedule failed. Say exactly that rather than
    // reporting a total failure the customer would then try to repeat.
    const reason = e instanceof AutoFundConfigError ? e.message : "it could not be set up";
    return {
      ok: true,
      message:
        `Your Vault ${vault.name} is open, with a ${money(target)} target. The automatic saving was ` +
        `not set up: ${reason} You can add it from the Vault.`,
      record: { id: vault.id, name: vault.name, target },
    };
  }
}

/* ── The registry ───────────────────────────────────────────────────────────────────────────── */

/**
 * Kind to executor. The single place an action id becomes behaviour.
 *
 * Typed as a total map over `SafeFinAction`, so adding a kind to the allowlist without writing its
 * executor fails to compile rather than failing at runtime in front of a customer.
 */
const EXECUTORS: Record<
  SafeFinAction,
  (ctx: ExecuteContext, payload: Record<string, unknown>) => Promise<ActionOutcome>
> = {
  create_budget: execCreateBudget,
  remember_income: execRememberIncome,
  delete_goal: execDeleteGoal,
  create_auto_fund: execCreateAutoFund,
  update_auto_fund: execUpdateAutoFund,
  create_vault: execCreateVault,
};

/** Which kinds may not proceed without the product's PIN/biometric gate. */
export const PIN_REQUIRED_ACTIONS: ReadonlySet<SafeFinAction> = new Set<SafeFinAction>([
  "create_auto_fund",
  "update_auto_fund",
]);

export function requiresPin(kind: SafeFinAction): boolean {
  return PIN_REQUIRED_ACTIONS.has(kind);
}

/**
 * Execute one confirmed action.
 *
 * The allowlist gate is first, before the payload is touched. A rejected kind therefore leaves no
 * trace of an attempt beyond the refusal itself.
 */
export async function executeFinAction(params: {
  kind: unknown;
  payload: Record<string, unknown>;
  ctx: ExecuteContext;
}): Promise<ActionOutcome> {
  const kind = assertSafeFinAction(params.kind);
  const executor = EXECUTORS[kind];

  try {
    return await executor(params.ctx, params.payload);
  } catch (e: any) {
    // A validation error from a service is the customer's to see. Anything else is ours, and the
    // customer gets a plain refusal rather than an internal message — but it is still a FAILURE,
    // never a success, because reporting a success that did not happen is the one unacceptable
    // outcome here.
    const name = String(e?.name ?? "");
    if (name === "BudgetInputError" || name === "GoalInputError" || name === "MemoryInputError") {
      return fail(String(e?.message ?? "That input was not valid."));
    }
    if (e instanceof AutoFundConfigError) return fail(e.message, e.status);
    console.error(`[Fin] action ${kind} failed:`, e?.message ?? e);
    return fail("That could not be completed. Please try again shortly.", 500);
  }
}

/**
 * Every table a Fin action may write, named for the test that asserts the list is complete.
 *
 * Note what is absent: `wallets`, `transactions`, `bank_transfers`, `vault_payouts`,
 * `vault_auto_fund_occurrences`, `platform_revenue`. Those are the tables money moves through, and
 * no executor above writes one.
 */
export const FIN_WRITABLE_TABLES = Object.freeze([
  "fin_budgets",
  "fin_goals",
  "fin_memory",
  "vault_auto_fund_schedules",
  "vault_auto_fund_config_versions",
  "vault_savings",
] as const);
