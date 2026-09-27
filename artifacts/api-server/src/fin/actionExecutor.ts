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
// The one case that needs care is `create_subscription`, because the product's subscription create
// path DOES bill immediately when the first payment is dated now or in the past. It is handled by
// refusing any date inside `MIN_FUTURE_DEBIT_MS` — checked against the clock at EXECUTION time, not
// proposal time — and by never importing the biller. Both halves are asserted.

import { subscriptions } from "@workspace/db";

import { db } from "../db.js";
import { storage } from "../storage.js";
import { toKobo } from "../money.js";
import {
  isCreatableSubscriptionKind,
  resolveBillerTarget,
  SUBSCRIPTION_CREATABLE_KINDS,
} from "../subscriptions/billerTarget.js";
import { isSupportedFrequency, SUPPORTED_FREQUENCIES } from "../subscriptions/policy.js";
import { readLockDays } from "../vault/policy.js";
import {
  createAutoFundSchedule,
  updateAutoFundSchedule,
  AutoFundConfigError,
} from "../vault/autoFundConfig.js";
import { setBudget } from "./budgets.js";
import { createGoal } from "./goals.js";
import { setMemory } from "./memory.js";
import {
  assertSafeFinAction,
  MIN_FUTURE_DEBIT_MS,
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

async function execCreateGoal(
  ctx: ExecuteContext,
  payload: Record<string, unknown>,
): Promise<ActionOutcome> {
  const goal = await createGoal(ctx.userId, {
    name: String(payload.name ?? "").trim() || "Savings goal",
    target: num(payload.target),
    targetDate: payload.targetDate === undefined ? null : (payload.targetDate as string | null),
    vaultId:
      payload.vaultId === undefined || payload.vaultId === null ? null : Number(payload.vaultId),
  });
  return {
    ok: true,
    message: `Your goal ${goal.name} is set for ${money(goal.target)}${
      goal.targetDate ? ` by ${goal.targetDate}` : ""
    }.`,
    record: { id: goal.id, name: goal.name, target: goal.target, targetDate: goal.targetDate },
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

  const amount = payload.amount === undefined ? undefined : num(payload.amount);
  if (amount !== undefined && (!Number.isFinite(amount) || amount <= 0)) {
    return fail("Enter an amount greater than zero.");
  }

  try {
    const schedule = await updateAutoFundSchedule({
      userId: ctx.userId,
      scheduleId,
      amountKobo: amount === undefined ? undefined : toKobo(amount),
      frequency: payload.frequency === undefined ? undefined : String(payload.frequency),
      executionDay:
        payload.executionDay === undefined
          ? undefined
          : payload.executionDay === null
            ? null
            : Number(payload.executionDay),
      executionHour:
        payload.executionHour === undefined ? undefined : Number(payload.executionHour),
      executionMinute:
        payload.executionMinute === undefined ? undefined : Number(payload.executionMinute),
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
 * Create a FUTURE-DATED recurring bill: DStv, or electricity.
 *
 * ## Why this is configuration and not a payment
 *
 * The product's own create path bills the first cycle only when `nextPaymentDate <= now`. Dated in
 * the future, it inserts the mandate and stops — no balance read, no charge. The biller worker
 * collects it later through the secured path.
 *
 * ## Why the date is re-checked here
 *
 * An offer can sit in `fin_pending_actions` for up to half an hour, so a date that was safely in
 * the future when proposed is not necessarily in the future when confirmed. The check therefore
 * runs against `ctx.now`, and the margin is `MIN_FUTURE_DEBIT_MS` rather than "greater than now" so
 * that clock skew between instances and the biller's own sweep interval cannot close the gap.
 *
 * A date inside the margin is REFUSED. It is never silently moved forward, because a customer who
 * asked for the 1st and got the 2nd has been given something they did not agree to.
 */
async function execCreateSubscription(
  ctx: ExecuteContext,
  payload: Record<string, unknown>,
): Promise<ActionOutcome> {
  if (!ctx.pinVerified) {
    return fail("Confirm with your transaction PIN to schedule this payment.", 401);
  }

  const now = ctx.now ?? new Date();

  const billerKind = String(payload.billerKind ?? "").trim();
  if (!isCreatableSubscriptionKind(billerKind)) {
    return fail(
      `Only ${SUBSCRIPTION_CREATABLE_KINDS.join(" and ")} can be set up as a recurring payment. ` +
        `Airtime and data are pay-as-you-go.`,
    );
  }

  const amount = num(payload.amount);
  if (!Number.isFinite(amount) || amount <= 0) return fail("Enter an amount greater than zero.");
  if (amount > 1_000_000) return fail("The most a recurring payment can be is ₦1,000,000.00.");

  const frequency = String(payload.frequency ?? "monthly");
  if (!isSupportedFrequency(frequency)) {
    return fail(`Choose one of: ${SUPPORTED_FREQUENCIES.join(", ")}.`);
  }

  const firstPayment = parseDate(payload.nextPaymentDate);
  if (!firstPayment) return fail("That first payment date is not a valid date.");

  // THE GUARANTEE. Inside this margin the product would bill immediately, which Fin may not do.
  if (firstPayment.getTime() - now.getTime() < MIN_FUTURE_DEBIT_MS) {
    return fail(
      "A recurring payment set up here has to start at a future date, so nothing is taken now. " +
        "Pick a later date, or make this payment from the Services screen instead.",
    );
  }

  const target = resolveBillerTarget(billerKind, payload.billerParams);
  if (!target.ok) return fail(target.reason);

  const wallet = await storage.getWallet(ctx.userId);
  if (!wallet) return fail("Wallet not found.", 404);

  const name = String(payload.name ?? "").trim() || `${billerKind} payment`;

  // Only the mandate is written. There is no branch here that charges it.
  const [created] = await db
    .insert(subscriptions)
    .values({
      walletId: wallet.id,
      name,
      amount: amount.toFixed(2),
      frequency,
      nextPaymentDate: firstPayment,
      isActive: true,
      status: "ACTIVE",
      billerKind,
      billerParams: (payload.billerParams ?? {}) as Record<string, unknown>,
      authorisedAt: now,
      authorisationMethod: "fin_pin",
      authorisedMaxAmount: amount.toFixed(2),
    } as any)
    .returning();

  if (!created) return fail("Could not schedule that payment.", 500);

  return {
    ok: true,
    message:
      `${name} is scheduled: ${money(amount)} ${frequency.replace(/_/g, " ")}, ` +
      `starting ${firstPayment.toISOString().slice(0, 10)}. Nothing has been taken today.`,
    record: {
      id: created.id,
      name: created.name,
      amount: created.amount,
      frequency: created.frequency,
      nextPaymentDate: firstPayment.toISOString(),
    },
  };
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

  if (!autoFund) {
    return {
      ok: true,
      message: `Your Vault ${vault.name} is open, with a ${money(target)} target. It starts empty — nothing has been moved into it.`,
      record: { id: vault.id, name: vault.name, target },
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
  create_goal: execCreateGoal,
  remember_income: execRememberIncome,
  create_auto_fund: execCreateAutoFund,
  update_auto_fund: execUpdateAutoFund,
  create_subscription: execCreateSubscription,
  create_vault: execCreateVault,
};

/** Which kinds may not proceed without the product's PIN/biometric gate. */
export const PIN_REQUIRED_ACTIONS: ReadonlySet<SafeFinAction> = new Set<SafeFinAction>([
  "create_auto_fund",
  "update_auto_fund",
  "create_subscription",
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
  "subscriptions",
] as const);
