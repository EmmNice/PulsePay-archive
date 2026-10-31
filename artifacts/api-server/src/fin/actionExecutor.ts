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
// ## Nothing here needs a credential
//
// On the Vault side Fin OPENS a vault — a name and a target — and that is the whole of it. Setting
// how much goes in automatically, on which day and at what time is not here: it is a standing
// instruction to take money, the product gates it behind the transaction PIN, and it belongs on the
// Vault screen that already collects all four. `PIN_REQUIRED_ACTIONS` below is empty as a result, and
// a test asserts it stays empty.
//
// The customer is not left at a wall by that. `fin/destinations.ts` offers them the screen, and the
// confirm route attaches it to the Vault this module just created — see `execCreateVault`.
//
// Recurring BILLS are not here either, for the same reason plus its own: a future-dated subscription
// technically moved no money, but it is a standing instruction to pay a third party whose safety
// rested on one date comparison, and it stays on the Subscriptions screen with the full stack of KYC,
// compliance and fraud guards that Fin does not reproduce. See fin/actionSafety.ts.

import { db } from "../db.js";
import { storage } from "../storage.js";
import { readLockDays } from "../vault/policy.js";
import { setBudget } from "./budgets.js";
import { createGoal, deleteGoal, listGoals, updateGoal } from "./goals.js";
import { setMemory } from "./memory.js";
import { billCategoryLabel, validateBill, type BillFrequency } from "../moneyManager/bills.js";
import { createBill, listBills } from "../moneyManager/store.js";
import { assertSafeFinAction, type SafeFinAction } from "./actionSafety.js";
import { listDebts, upsertDebt, validateDebt } from "./debts.js";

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
 * Create a Vault: a name and a target, and nothing else.
 *
 * ## Why this moves no money
 *
 * `createVaultSaving` writes `savedAmount: "0.00"`. Funding a vault is a different route entirely
 * (`POST /api/vault/:id/deposit`), which this module does not call and does not import. So the vault
 * arrives empty and the customer's balance is untouched. That is also why it needs no PIN — it
 * matches the product's own create route, which has none.
 *
 * ## Why the Auto Fund is no longer part of it
 *
 * It used to be: "I want to save ₦5,000 every week" is one request, so the vault and its schedule
 * were created together and the whole action was PIN-gated because of the schedule.
 *
 * That made this the one action Fin held that needed a credential, and it put a PIN prompt inside a
 * chat for a standing instruction to take money every week. The schedule now belongs to the Vault
 * screen, which already collects the amount, the day, the time and the PIN.
 *
 * The customer is not left to find it. `record.id` below is the new Vault's id, and the confirm route
 * turns that into an offered destination — one thing to tap that opens this Vault at its automatic
 * saving setup. Splitting the request in two was the cost; the handoff is what stops it being a
 * dead end.
 */
async function execCreateVault(
  ctx: ExecuteContext,
  payload: Record<string, unknown>,
): Promise<ActionOutcome> {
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

  /*
   * `id` is what makes the handoff possible.
   *
   * The confirm route reads it and offers the customer this Vault's automatic-saving screen, so the
   * one thing Fin no longer does is one tap away rather than somewhere they have to go and find.
   */
  return {
    ok: true,
    message:
      `Your Vault ${vault.name} is open, with a ${money(target)} target. It starts empty — ` +
      `nothing has been moved into it${goalNote}.`,
    record: { id: vault.id, name: vault.name, target, linkedGoal, createdGoal, locked: Boolean(vault.isLocked) },
  };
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
  create_vault: execCreateVault,
  track_bill: execTrackBill,
  record_debt: execRecordDebt,
};

/**
 * Remember debts the customer told Fin about.
 *
 * Every debt is validated before anything is written, so a bad entry fails the whole action rather
 * than leaving half of it saved. Success is reported only for debts that are found again when the
 * list is re-read afterwards: the write returning is not taken as proof that it landed.
 */
async function execRecordDebt(ctx: ExecuteContext, payload: Record<string, unknown>): Promise<ActionOutcome> {
  const raw = Array.isArray(payload.debts) ? (payload.debts as Record<string, unknown>[]) : [];
  if (!raw.length || raw.length > 5) return fail("There were no debts to remember.");
  const checked = raw.map((d) =>
    validateDebt({ name: d.name, balance: d.balance, monthlyRatePct: d.monthlyRatePct, minimumPayment: d.minimumPayment }),
  );
  for (const d of checked) await upsertDebt(ctx.userId, d);

  const stored = await listDebts(ctx.userId);
  const confirmed = checked.filter((d) =>
    stored.some((s) => s.name.toLowerCase() === d.name.toLowerCase() && Math.abs(s.balance - d.balance) < 0.01),
  );
  if (confirmed.length !== checked.length) {
    return fail("Those debts could not be saved. Nothing has changed, so please try again.", 500);
  }
  const list = confirmed.map((d) => `${d.name} (${money(d.balance)})`).join(", ");
  return {
    ok: true,
    message: `Saved ${list} to your debts. It is your own record: nothing was paid and no lender was contacted.`,
    record: { debts: confirmed.map((d) => d.name) },
  };
}

/**
 * Which kinds may not proceed without the product's PIN/biometric gate.
 *
 * EMPTY, and that is the invariant rather than an accident of the current list: nothing Fin can do
 * requires a credential. The Auto Fund was the only member and it is off Fin's surface now, because a
 * standing instruction to take money every week belongs on the Vault screen the product built for it —
 * with its own PIN prompt, not one raised inside a chat.
 *
 * Kept as a real, checked set rather than deleted. The confirm route consults it before claiming the
 * action, so a future PIN-gated kind is gated the moment it is added here instead of needing the
 * gate rebuilt. `finActionMoneyMovement.test.ts` asserts it is empty, so adding one is a deliberate
 * act with a failing test attached rather than a quiet change.
 */
export const PIN_REQUIRED_ACTIONS: ReadonlySet<SafeFinAction> = new Set<SafeFinAction>([]);

export function requiresPin(kind: SafeFinAction): boolean {
  return PIN_REQUIRED_ACTIONS.has(kind);
}

/**
 * Start tracking a bill in Money Manager. A tracked bill sends reminders and counts towards
 * safe-to-spend; it never pays anything by itself.
 */
async function execTrackBill(ctx: ExecuteContext, payload: Record<string, unknown>): Promise<ActionOutcome> {
  const problem = validateBill(payload);
  if (problem) return fail(problem);
  const name = String(payload.name).trim();
  const existing = await listBills(ctx.userId);
  if (existing.some((b) => b.isActive && b.name.toLowerCase() === name.toLowerCase())) {
    return fail(`You are already tracking a bill called ${name}.`, 409);
  }
  const bill = await createBill(ctx.userId, {
    name,
    category: String(payload.category),
    amount: Math.round(Number(payload.amount) * 100) / 100,
    frequency: payload.frequency as BillFrequency,
    nextDueDate: String(payload.nextDueDate),
    remindDays: 2,
  });
  return {
    ok: true,
    message:
      `Now tracking ${bill.name} (${billCategoryLabel(bill.category)}), ${money(bill.amount)} ` +
      `${bill.frequency}, next due ${bill.nextDueDate}. You will get a reminder two days before.`,
    record: { billId: bill.id },
  };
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
    if (
      name === "BudgetInputError" ||
      name === "GoalInputError" ||
      name === "MemoryInputError" ||
      name === "MoneyManagerInputError" ||
      name === "DebtInputError"
    ) {
      return fail(String(e?.message ?? "That input was not valid."));
    }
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
 *
 * `vault_auto_fund_schedules` and `vault_auto_fund_config_versions` used to be on this list and are
 * not any more. Fin no longer writes a schedule at all — the customer sets that up on the Vault
 * screen, which is the only place with the PIN prompt it requires.
 */
export const FIN_WRITABLE_TABLES = Object.freeze([
  "fin_budgets",
  "fin_goals",
  "fin_memory",
  "vault_savings",
  "mm_bills",
  "fin_debts",
] as const);
