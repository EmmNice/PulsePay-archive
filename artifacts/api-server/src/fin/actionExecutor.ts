// The only code that turns a confirmed Fin action into a real change.
//
// The client confirms an action id; this module decides what it means, runs it through the
// product's own service for that record type, and returns a structured result that the caller
// writes back into the conversation.
//
// This module cannot move money. `assertSafeFinAction` runs before any payload is read, and every
// executor writes only configuration or a planning record. `finActionMoneyMovement.test.ts` checks
// this file's source against every money-movement identifier.
//
// Nothing here needs a credential, so `PIN_REQUIRED_ACTIONS` is empty. Vault auto-funding and
// recurring bill payments stay on their own screens, behind the PIN and the KYC, compliance and
// fraud guards. See fin/actionSafety.ts.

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
 * The outcome of an action: it either changed something or it did not.
 *
 * `ok: false` carries a message written for the customer. There is no "unknown" state.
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

async function execCreateBudget(
  ctx: ExecuteContext,
  payload: Record<string, unknown>,
): Promise<ActionOutcome> {
  const category = String(payload.category ?? "").trim();
  const limit = num(payload.limit);
  if (!category) return fail("That budget has no category.");

  // setBudget owns validation and ownership, so Fin and the Budgets screen agree.
  const budget = await setBudget(ctx.userId, category, limit);
  return {
    ok: true,
    message: `Your ${budget.label} budget is set to ${money(budget.limit)} a month.`,
    record: { id: budget.id, category: budget.category, limit: budget.limit },
  };
}

/**
 * Remove one savings goal that is not linked to a Vault.
 *
 * Fin's only destructive action: a planning row, scoped to its owner by `deleteGoal`. It lets
 * customers clear goals that nothing else in the app can display or delete.
 */
async function execDeleteGoal(
  ctx: ExecuteContext,
  payload: Record<string, unknown>,
): Promise<ActionOutcome> {
  const goalId = Number(payload.goalId);
  if (!Number.isInteger(goalId) || goalId <= 0) return fail("That goal could not be identified.");

  /*
   * A goal linked to a Vault drives that Vault's progress and "fully funded" alert, so Fin may
   * only remove unlinked goals. Checked here as well as in the proposer, because stale clients
   * and retried requests reach this function.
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

  // False for a missing goal and for someone else's, so ids cannot be probed.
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
 * Create an empty Vault with a name and a target.
 *
 * `createVaultSaving` writes `savedAmount: "0.00"` and deposits are a separate route this module
 * does not call, so no PIN is needed, matching the product's own create route. Auto-funding is set
 * up on the Vault screen; the confirm route uses `record.id` to offer that screen.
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
   * Link an existing goal to the new Vault if one was named, so the goal starts tracking progress
   * from the Vault's balance. Best-effort: a failure here must not fail the Vault creation.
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
   * Create a goal attached to this Vault when a target date was given. A goal adds the date and
   * the "fully funded" alert, both of which need the Vault link. Best-effort, after the Vault.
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

  // The confirm route uses `id` to offer this Vault's automatic-saving screen.
  return {
    ok: true,
    message:
      `Your Vault ${vault.name} is open, with a ${money(target)} target. It starts empty — ` +
      `nothing has been moved into it${goalNote}.`,
    record: { id: vault.id, name: vault.name, target, linkedGoal, createdGoal, locked: Boolean(vault.isLocked) },
  };
}

/**
 * Kind to executor. The single place an action id becomes behaviour.
 *
 * A total map over `SafeFinAction`, so a kind without an executor fails to compile.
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
 * All debts are validated before any write. Success is reported only for debts found again when
 * the list is re-read.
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
 * Kinds that may not proceed without the product's PIN/biometric gate.
 *
 * Empty, because no Fin action needs a credential. The confirm route still checks it, and
 * `finActionMoneyMovement.test.ts` asserts it stays empty.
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
 * The allowlist gate runs before the payload is touched, so a rejected kind leaves no trace beyond the refusal.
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
    // Service validation errors are shown to the customer. Anything else gets a plain refusal,
    // and is always reported as a failure, never a success.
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
 * Every table a Fin action may write, checked for completeness by a test.
 *
 * No money-movement table appears here, including the Vault auto-fund schedule tables.
 */
export const FIN_WRITABLE_TABLES = Object.freeze([
  "fin_budgets",
  "fin_goals",
  "fin_memory",
  "vault_savings",
  "mm_bills",
  "fin_debts",
] as const);
