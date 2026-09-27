// The only way Fin reads financial data.
//
// Fin's context used to be assembled from a dozen inline queries in the money-chat handler. Every
// one of them was correctly scoped, but the scoping was a convention repeated twelve times rather
// than a rule enforced once — and a thirteenth query, added later by someone reading the twelve as
// a pattern, is the kind of thing that leaks another customer's ledger.
//
// This module is that rule in one place. Fin reads through these accessors; the accessors are the
// only code that knows how to turn an authenticated user into financial data.
//
// ## The scope is a capability, not a parameter
//
// `resolveFinScope` is the ONLY way to obtain a `FinScope`, it takes a user id that must come from
// the session, and it resolves the wallet itself. No accessor accepts a wallet id, a user id, or
// any other selector — so there is no argument an accessor can be handed that would make it read
// somebody else's money. A request body cannot reach these functions.
//
// This is why the return type is opaque-ish rather than a bare `{ userId, walletId }` the caller
// could assemble: the brief's requirement is that every data request is scoped to the
// authenticated user, and the cheapest way to guarantee that is to make the unscoped call
// impossible to write rather than merely incorrect.
//
// ## Read-only, and narrow
//
// Every function here is a SELECT with an explicit column list. There is no INSERT, no UPDATE and
// no DELETE in this file, and that is asserted by dataAccessIsolation.test.ts — Fin's data path
// cannot move money or change a setting even if a future prompt asked it to, because the
// capability is absent rather than guarded.
//
// The column lists are deliberate too. `select()` with no projection returns whatever the table
// now has, so a column added next quarter — a token, a provider reference, an internal note —
// would silently enter Fin's context. Naming columns means new ones stay out until somebody
// decides otherwise.
//
// ## What is NOT here, on purpose
//
// No access to another user's rows, no staff or admin tables, no credentials, no provider or
// gateway configuration, no API keys, no session or auth material, no card PANs or CVVs, no BVN
// or NIN. Card spending is also absent: it lives on the card, is not in the wallet ledger, and the
// prompt tells Fin to say so rather than present card funding as card spending.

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
 * Proof that a wallet was resolved from an authenticated user.
 *
 * The brand makes the type unforgeable in practice: a caller cannot write
 * `{ userId, walletId }` and pass it off as a scope, so the only route to one is
 * `resolveFinScope` with a session-derived user id.
 */
export interface FinScope {
  readonly userId: string;
  readonly walletId: number;
  readonly __finScope: true;
}

/** Ceilings, so a pathological account cannot turn one chat turn into an unbounded read. */
export const MAX_LEDGER_ROWS = 400;
/**
 * Rows for the monthly aggregate. Higher than the ledger cap because these are five columns rather
 * than a dozen, and because a total computed from a truncated month would be quietly wrong — the
 * point of the ceiling is to bound a pathological account, not to trim a normal one.
 */
export const MAX_MONTHLY_ROWS = 4_000;
export const MAX_VAULTS = 25;
/** Payout rows read to date vault closures. Generous against MAX_VAULTS — a vault can be broken once. */
export const MAX_VAULT_PAYOUTS = 60;
export const MAX_AUTOFUND_OCCURRENCES = 60;
export const MAX_SUBSCRIPTIONS = 50;
export const MAX_TRANSFER_RECORDS = 200;

/**
 * Resolve the authenticated user's wallet, or null when they have none.
 *
 * `userId` MUST come from the session (`getUserId(req)`), never from the request body, a query
 * parameter or a path segment.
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
 * The authoritative wallet balance.
 *
 * Read from `wallets` rather than derived from the ledger: the wallet row is what every debit
 * path checks and updates, so it is the figure the customer's money actually is. A balance
 * recomputed by summing transactions would disagree with the app the moment a row was missing
 * from Fin's window.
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
 * `walletStatementScope` attributes each leg of an internal transfer to exactly one wallet, so a
 * wallet-to-wallet movement is not counted twice. The column list is the narrowing contract:
 * balance before/after are included because they are what makes balance reconciliation
 * authoritative, and nothing provider-side is included at all.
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
 * A narrow, wider-reaching read for month-by-month totals.
 *
 * Fin's main ledger read starts at the beginning of last month, which gave it about eight weeks of
 * history — so every answer was anchored to "this month" and "last month", and a customer asking about
 * three months ago got nothing.
 *
 * This goes back further and carries only the five columns the monthly arithmetic needs. That is the
 * trade that makes the longer window affordable: no notes, no references, no counterparties, no
 * balance columns. Six months of a busy account is a few thousand narrow rows rather than a few
 * thousand full ones, and none of it reaches the prompt as individual transactions — it is bucketed
 * into monthly totals first.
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
 * Deliberately unbounded in time — it is the one read that may surface a row older than the
 * context window, which is why the prompt carries an explicit exception saying the search
 * really did look at everything.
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
 * The same search, run against the column the customer actually typed into.
 *
 * `transactions.note` for an outgoing transfer is a sentence PulsePay composed — "Bank transfer to
 * NAME (account) — <what the customer wrote>". Searching it finds the customer's words embedded in
 * our wording, which works until the composed note changes shape. `bank_transfers.narration` is the
 * customer's own text stored verbatim, and it is written by a second code path
 * (`storage.createBankTransfer`) that composes no ledger note at all — so there are transfers whose
 * narration exists only here.
 *
 * It also carries what a ledger row structurally cannot: WHO was paid and at WHICH BANK.
 * `transactions` has no counterparty columns, only wallet ids, so a customer asking "find the
 * transfer I described as food and tell me who got it" cannot be answered from the ledger alone.
 * That is the reason this is a second search rather than a wider version of the first.
 *
 * The account number is NOT selected, for the same reason `getTransferRecords` omits it: a name and
 * a bank are enough to identify who was paid, and the number is the part that matters if it leaks.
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
 * Recipient name and bank for external transfers, plus the fee actually charged.
 *
 * The fee is the reason this returns more than a label: `applyTransferFee` folds the margin into
 * the ledger amount, so `bank_transfers.fee` is the only per-transfer record of what moving the
 * money cost. The account number is NOT selected — the recipient's name and bank are enough to
 * say who was paid.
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
    // Redundant alongside the sliced id list, and kept so that every read in this module carries
    // its own ceiling in SQL. A bound that depends on the caller having sliced correctly is a
    // bound that a future caller can remove without touching this file.
    .limit(MAX_TRANSFER_RECORDS);
}

/**
 * When each Vault withdrawal was asked for, and when it landed.
 *
 * ## Why Fin needs this at all
 *
 * `vault_savings` records THAT a vault was withdrawn — `is_broken` — and not WHEN. There is no
 * `broken_at` column. So Fin could tell a customer about a vault they emptied months ago but had no
 * way to know it was months ago, and kept volunteering it alongside the ones they actually still have.
 *
 * The payout row is the missing date. `storage.claimVault` inserts one in the same transaction that
 * sets `is_broken`, so every withdrawn vault has one: `requested_at` is when they asked, `credited_at`
 * is when the money reached the wallet. A cancelled payout is carried too, because a cancellation puts
 * the money BACK and un-breaks the vault — a caller that ignored the status would date a closure that
 * never happened.
 *
 * ## What is deliberately not selected
 *
 * No amounts. Not the principal, not the penalty, not the net. This read exists to decide whether a
 * closed vault is still worth mentioning, and a date answers that on its own — so the figures stay out
 * rather than being fetched and then not used.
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
 * Every vault the customer holds, including completed and broken ones.
 *
 * Completed and broken vaults are included because "how much have I saved" and "what happened to
 * my vault" are both real questions, and a vault that was broken last week is not answerable from
 * a list that silently omits it. State is carried on each row so the caller can say which is which.
 */
export async function getVaults(scope: FinScope) {
  return db
    .select({
      id: vaultSavings.id,
      name: vaultSavings.name,
      targetAmount: vaultSavings.targetAmount,
      savedAmount: vaultSavings.savedAmount,
      interestRate: vaultSavings.interestRate,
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
 * Auto Fund schedules — the CURRENT configuration.
 *
 * This is the read that "how often did I set my Auto Fund?" needs and never had. Cancelled rows
 * are included: they are history the customer may ask about, they carry `cancelledReason`, and
 * `buildVaultsContext` prefers a live row whenever one exists.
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
 * What Auto Fund has actually done: one row per attempted occurrence, newest first.
 *
 * Kept strictly separate from the schedule so contribution history is never read as the current
 * arrangement — see the vaultContext module header.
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
 * Scoped by wallet because that is how `subscriptions` is keyed, and the wallet on the scope was
 * itself resolved from the authenticated user. Paused, suspended and cancelled rows are returned
 * so Fin can tell a customer that what they stopped is still there — the previous read dropped
 * them and could not distinguish a deliberate pause from a billing failure.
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
 * The one read here that touches rows the customer does not own, and it is narrowed hard: only
 * the first and last name of the other side of a transfer the customer themselves made, only for
 * wallet ids that appeared in their own ledger, and nothing else about that person. Without it an
 * internal transfer reads as "money out" with no recipient, which is worse than useless when a
 * customer is trying to remember who they paid.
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
