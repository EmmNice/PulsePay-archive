// The only way Fin reads financial data.
//
// A `FinScope` can only come from `resolveFinScope`, which takes a session user id and resolves the
// wallet itself. No accessor takes a wallet id, user id or other selector, so a request body cannot
// point Fin at another customer's money.
//
// Every function is a SELECT with an explicit column list, so new table columns stay out of Fin's
// context. There is no INSERT, UPDATE or DELETE here (asserted by dataAccessIsolation.test.ts).
// Not exposed: other users' rows, staff tables, credentials, provider config, auth material, card
// PANs/CVVs, BVN or NIN. Card spending is not in the wallet ledger, so it is absent too.

import { and, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";

import {
  bankTransfers,
  subscriptions,
  transactions,
  users,
  vaultAutoFundOccurrences,
  vaultAutoFundSchedules,
  vaultPayouts,
  vaultSavings,
  wallets,
} from "@workspace/db";

import { db } from "../db.js";
import { storage } from "../storage.js";
import { SETTLED_TRANSACTION_STATUS_LIST } from "./categorise.js";

/**
 * Proof that a wallet was resolved from an authenticated user. The brand stops callers building one
 * by hand; use `resolveFinScope`.
 */
export interface FinScope {
  readonly userId: string;
  readonly walletId: number;
  readonly __finScope: true;
}

/** Ceilings, so a pathological account cannot turn one chat turn into an unbounded read. */
export const MAX_LEDGER_ROWS = 400;
/**
 * Rows for the monthly aggregate. Higher than the ledger cap because the rows are narrow and a
 * truncated month gives a wrong total.
 */
export const MAX_MONTHLY_ROWS = 4_000;
export const MAX_VAULTS = 25;
/** Payout rows read to date vault closures. Generous against MAX_VAULTS, as a vault can be broken once. */
export const MAX_VAULT_PAYOUTS = 60;
export const MAX_AUTOFUND_OCCURRENCES = 60;
export const MAX_SUBSCRIPTIONS = 50;
export const MAX_TRANSFER_RECORDS = 200;

/**
 * Resolve the authenticated user's wallet, or null when they have none.
 *
 * `userId` must come from the session (`getUserId(req)`), never from the body, query or path.
 */
export async function resolveFinScope(userId: string): Promise<FinScope | null> {
  const id = String(userId ?? "").trim();
  if (!id) return null;

  const [wallet] = await db
    .select({ id: wallets.id })
    .from(wallets)
    .where(eq(wallets.userId, id))
    .limit(1);

  if (!wallet) return null;
  return { userId: id, walletId: wallet.id, __finScope: true };
}

/**
 * The authoritative wallet balance, read from `wallets` because that is the row every debit path
 * checks. Summing Fin's ledger window would disagree with the app.
 */
export async function getCurrentBalance(
  scope: FinScope,
): Promise<{ balance: number; currency: string } | null> {
  const [row] = await db
    .select({ balance: wallets.balance })
    .from(wallets)
    .where(and(eq(wallets.id, scope.walletId), eq(wallets.userId, scope.userId)))
    .limit(1);

  if (!row) return null;
  return { balance: Number(row.balance) || 0, currency: "NGN" };
}

/**
 * Settled ledger rows from `since`, newest first.
 *
 * `walletStatementScope` attributes each leg of an internal transfer to one wallet, so nothing is
 * counted twice. Balance before/after are included for reconciliation; no provider-side columns are.
 */
export async function getTransactionHistory(
  scope: FinScope,
  params: { since: Date; limit?: number },
) {
  return db
    .select({
      id: transactions.id,
      amount: transactions.amount,
      type: transactions.type,
      direction: transactions.direction,
      status: transactions.status,
      note: transactions.note,
      transferNote: transactions.transferNote,
      createdAt: transactions.createdAt,
      fromWalletId: transactions.fromWalletId,
      toWalletId: transactions.toWalletId,
      gatewayTransactionReference: transactions.gatewayTransactionReference,
      availableBalanceBefore: transactions.availableBalanceBefore,
      availableBalanceAfter: transactions.availableBalanceAfter,
    })
    .from(transactions)
    .where(
      and(
        storage.walletStatementScope(scope.walletId),
        gte(transactions.createdAt, params.since),
        inArray(transactions.status, SETTLED_TRANSACTION_STATUS_LIST),
      ),
    )
    .orderBy(desc(transactions.createdAt))
    .limit(Math.min(params.limit ?? MAX_LEDGER_ROWS, MAX_LEDGER_ROWS));
}

/**
 * A narrow read over a longer window for month-by-month totals.
 *
 * The main ledger read only reaches back to the start of last month. This goes further but carries
 * only the five columns the monthly sums need, and the rows are bucketed into monthly totals before
 * they reach the prompt.
 */
export async function getMonthlyAggregateRows(
  scope: FinScope,
  params: { since: Date; limit?: number },
) {
  return db
    .select({
      amount: transactions.amount,
      type: transactions.type,
      direction: transactions.direction,
      status: transactions.status,
      createdAt: transactions.createdAt,
    })
    .from(transactions)
    .where(
      and(
        storage.walletStatementScope(scope.walletId),
        gte(transactions.createdAt, params.since),
        inArray(transactions.status, SETTLED_TRANSACTION_STATUS_LIST),
      ),
    )
    .orderBy(desc(transactions.createdAt))
    .limit(Math.min(params.limit ?? MAX_MONTHLY_ROWS, MAX_MONTHLY_ROWS));
}

/** End-of-day balance snapshots: the rows that carry a running balance, newest first. */
export async function getBalanceSnapshots(scope: FinScope, params: { since: Date; limit?: number }) {
  return db
    .select({
      createdAt: transactions.createdAt,
      availableBalanceAfter: transactions.availableBalanceAfter,
    })
    .from(transactions)
    .where(
      and(
        storage.walletStatementScope(scope.walletId),
        gte(transactions.createdAt, params.since),
        sql`${transactions.availableBalanceAfter} IS NOT NULL`,
      ),
    )
    .orderBy(desc(transactions.createdAt), desc(transactions.id))
    .limit(params.limit ?? 600);
}

/**
 * Search the narration of every transaction on this account, any date, any status.
 *
 * Unbounded in time, so it can return rows older than the context window; the prompt says so.
 */
export async function searchTransactionNarration(
  scope: FinScope,
  params: { pattern: string; limit: number },
) {
  return db
    .select({
      amount: transactions.amount,
      type: transactions.type,
      direction: transactions.direction,
      status: transactions.status,
      note: transactions.note,
      transferNote: transactions.transferNote,
      createdAt: transactions.createdAt,
      fromWalletId: transactions.fromWalletId,
      toWalletId: transactions.toWalletId,
      gatewayTransactionReference: transactions.gatewayTransactionReference,
    })
    .from(transactions)
    .where(
      and(
        storage.walletStatementScope(scope.walletId),
        or(
          sql`${transactions.note} ILIKE ${params.pattern}`,
          sql`${transactions.transferNote} ILIKE ${params.pattern}`,
        ),
      ),
    )
    .orderBy(desc(transactions.createdAt))
    .limit(params.limit);
}

/**
 * The same search against `bank_transfers.narration`, the customer's own text stored verbatim.
 *
 * `transactions.note` is a sentence PulsePay composes, and `storage.createBankTransfer` writes no
 * ledger note at all, so some narrations exist only here. This also gives the recipient name and
 * bank, which `transactions` does not hold. The account number is not selected.
 */
export async function searchTransferNarration(
  scope: FinScope,
  params: { pattern: string; limit: number },
) {
  return db
    .select({
      id: bankTransfers.id,
      name: bankTransfers.recipientAccountName,
      bank: bankTransfers.recipientBankName,
      narration: bankTransfers.narration,
      amount: bankTransfers.amount,
      status: bankTransfers.status,
      createdAt: bankTransfers.createdAt,
    })
    .from(bankTransfers)
    .where(
      and(
        eq(bankTransfers.userId, scope.userId),
        sql`${bankTransfers.narration} ILIKE ${params.pattern}`,
      ),
    )
    .orderBy(desc(bankTransfers.createdAt))
    .limit(Math.min(params.limit, MAX_TRANSFER_RECORDS));
}

/**
 * Recipient name and bank for external transfers, plus the fee charged.
 *
 * `applyTransferFee` folds the margin into the ledger amount, so `bank_transfers.fee` is the only
 * per-transfer record of the fee. The account number is not selected.
 */
export async function getTransferRecords(scope: FinScope, params: { ids: number[] }) {
  if (params.ids.length === 0) return [];
  return db
    .select({
      id: bankTransfers.id,
      name: bankTransfers.recipientAccountName,
      bank: bankTransfers.recipientBankName,
      amount: bankTransfers.amount,
      fee: bankTransfers.fee,
      status: bankTransfers.status,
      createdAt: bankTransfers.createdAt,
    })
    .from(bankTransfers)
    .where(
      and(
        eq(bankTransfers.userId, scope.userId),
        inArray(bankTransfers.id, params.ids.slice(0, MAX_TRANSFER_RECORDS)),
      ),
    )
    // Redundant with the sliced ids, but every read here keeps its own ceiling in SQL.
    .limit(MAX_TRANSFER_RECORDS);
}

/**
 * When each Vault withdrawal was requested and when it was credited.
 *
 * `vault_savings` has `is_broken` but no `broken_at`; `storage.claimVault` inserts the payout row in
 * the same transaction, so it supplies the date. A cancelled payout un-breaks the vault, so callers
 * must check the status. No amounts are selected; only the dates are needed.
 */
export async function getVaultClosures(scope: FinScope) {
  return db
    .select({
      vaultId: vaultPayouts.vaultId,
      status: vaultPayouts.status,
      requestedAt: vaultPayouts.requestedAt,
      creditedAt: vaultPayouts.creditedAt,
    })
    .from(vaultPayouts)
    .where(eq(vaultPayouts.userId, scope.userId))
    .orderBy(desc(vaultPayouts.requestedAt))
    .limit(MAX_VAULT_PAYOUTS);
}

/** Transfer fees charged in a window, for the fee breakdown. */
export async function getTransferFees(scope: FinScope, params: { from: Date; to: Date }) {
  return db
    .select({
      fee: bankTransfers.fee,
      status: bankTransfers.status,
      createdAt: bankTransfers.createdAt,
    })
    .from(bankTransfers)
    .where(
      and(
        eq(bankTransfers.userId, scope.userId),
        gte(bankTransfers.createdAt, params.from),
        lt(bankTransfers.createdAt, params.to),
      ),
    )
    .limit(MAX_TRANSFER_RECORDS);
}

/**
 * Every vault the customer holds, including completed and broken ones, with the state on each row.
 */
export async function getVaults(scope: FinScope) {
  return db
    .select({
      id: vaultSavings.id,
      name: vaultSavings.name,
      targetAmount: vaultSavings.targetAmount,
      savedAmount: vaultSavings.savedAmount,

      lockUntil: vaultSavings.lockUntil,
      isLocked: vaultSavings.isLocked,
      isBroken: vaultSavings.isBroken,
      isCompleted: vaultSavings.isCompleted,
      createdAt: vaultSavings.createdAt,
    })
    .from(vaultSavings)
    .where(eq(vaultSavings.userId, scope.userId))
    .orderBy(desc(vaultSavings.createdAt))
    .limit(MAX_VAULTS);
}

/**
 * Auto Fund schedules, the current configuration.
 *
 * Cancelled rows are included for history (with `cancelledReason`); `buildVaultsContext` prefers a
 * live row when one exists.
 */
export async function getAutoFundSchedules(scope: FinScope) {
  return db
    .select({
      id: vaultAutoFundSchedules.id,
      vaultId: vaultAutoFundSchedules.vaultId,
      amountKobo: vaultAutoFundSchedules.amountKobo,
      frequency: vaultAutoFundSchedules.frequency,
      executionDay: vaultAutoFundSchedules.executionDay,
      executionHour: vaultAutoFundSchedules.executionHour,
      executionMinute: vaultAutoFundSchedules.executionMinute,
      startDate: vaultAutoFundSchedules.startDate,
      endDate: vaultAutoFundSchedules.endDate,
      status: vaultAutoFundSchedules.status,
      nextRunAt: vaultAutoFundSchedules.nextRunAt,
      lastRunAt: vaultAutoFundSchedules.lastRunAt,
      cancelledReason: vaultAutoFundSchedules.cancelledReason,
    })
    .from(vaultAutoFundSchedules)
    .where(eq(vaultAutoFundSchedules.userId, scope.userId))
    .orderBy(desc(vaultAutoFundSchedules.id))
    .limit(MAX_VAULTS * 2);
}

/**
 * What Auto Fund has done: one row per attempted occurrence, newest first.
 *
 * Kept separate from the schedule so history is not read as the current arrangement (see vaultContext).
 */
export async function getAutoFundOccurrences(scope: FinScope) {
  return db
    .select({
      vaultId: vaultAutoFundOccurrences.vaultId,
      scheduledFor: vaultAutoFundOccurrences.scheduledFor,
      amountKobo: vaultAutoFundOccurrences.amountKobo,
      status: vaultAutoFundOccurrences.status,
      skipReason: vaultAutoFundOccurrences.skipReason,
    })
    .from(vaultAutoFundOccurrences)
    .where(eq(vaultAutoFundOccurrences.userId, scope.userId))
    .orderBy(desc(vaultAutoFundOccurrences.scheduledFor))
    .limit(MAX_AUTOFUND_OCCURRENCES);
}

/**
 * Recurring payments in every lifecycle state.
 *
 * Scoped by wallet because `subscriptions` is keyed that way. Paused, suspended and cancelled rows
 * are returned so Fin can tell a pause from a billing failure.
 */
export async function getRecurringPayments(scope: FinScope) {
  return db
    .select({
      name: subscriptions.name,
      amount: subscriptions.amount,
      frequency: subscriptions.frequency,
      nextPaymentDate: subscriptions.nextPaymentDate,
      isActive: subscriptions.isActive,
      status: subscriptions.status,
      pausedAt: subscriptions.pausedAt,
      createdAt: subscriptions.createdAt,
    })
    .from(subscriptions)
    .where(eq(subscriptions.walletId, scope.walletId))
    .orderBy(desc(subscriptions.nextPaymentDate))
    .limit(MAX_SUBSCRIPTIONS);
}

/**
 * Display names for the counterparty wallets in a set of internal transfers.
 *
 * The only read of rows the customer does not own: first and last name only, for wallet ids taken
 * from the customer's own ledger.
 */
export async function getCounterpartyNames(scope: FinScope, params: { walletIds: number[] }) {
  const ids = [...new Set(params.walletIds)].filter((id) => id !== scope.walletId);
  if (ids.length === 0) return [];

  return db
    .select({
      walletId: wallets.id,
      firstName: users.firstName,
      lastName: users.lastName,
    })
    .from(wallets)
    .innerJoin(users, eq(users.id, wallets.userId))
    .where(inArray(wallets.id, ids.slice(0, MAX_LEDGER_ROWS)))
    .limit(MAX_LEDGER_ROWS);
}
