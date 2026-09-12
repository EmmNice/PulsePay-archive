/**
 * Release an idempotency key once the money it was bound to has a known outcome.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The defect this exists to close
 *
 * `bindMoneyInFlight` pins a key to money already in flight so that a socket close parks
 * it as `indeterminate` instead of deleting it — because deleting it lets a retry debit a
 * second time. That trade is right. The comments around it then described the block as
 * temporary: "we are checking on this payment", "refused until reconciliation settles it",
 * "`countIndeterminateKeys` already surfaces the backlog for reconciliation".
 *
 * Nothing settled it. `claimKey` checks `indeterminate` BEFORE the derived-key age-out, so
 * the 120-second TTL never applied. `purgeExpiredIdempotencyKeys` deletes `completed` rows
 * only, and had no caller anywhere — it was a function, not a sweeper. No reconciler, no
 * admin route and no job touched `idempotency_keys`.
 *
 * Bill routes deliberately use SERVER-DERIVED keys, so `request_key` is
 * `auto:<hash of network, phoneNumber, amount>`. The result:
 *
 *     buy ₦500 airtime → debit commits → bind → phone drops → key parked FOREVER
 *     → the bill reconciler correctly completes or refunds the vend (money is fine)
 *     → the customer can never buy ₦500 airtime for that number again
 *
 * The money was never stranded. The CUSTOMER was, on the most common transaction the
 * platform has, and clearing it needed hand-written SQL.
 *
 * ## Why the outcome is what makes release safe
 *
 * The key exists to stop a retry duplicating a payment whose outcome is UNKNOWN. Once the
 * bound transaction reaches a terminal state that reason is gone:
 *
 *   completed — the customer got what they paid for. A retry is a NEW purchase.
 *   refunded  — they got their money back. A retry is a new purchase.
 *   failed    — settled as not delivered. A retry is a new purchase.
 *
 * In every case the ambiguity the key was protecting has been resolved by the reconciler
 * that owns that transaction. Releasing then is not a weakening of the guard; it is the
 * guard doing what it was described as doing.
 *
 * A transaction still `processing` or `pending` keeps the key parked, which is the whole
 * point — that is the state in which a retry really could pay twice.
 *
 * ## And the crash case
 *
 * A process death leaves the row `in_progress`, which `claimKey` deliberately never ages
 * out ("a handler that is still running is the one case where starting a second payment is
 * most likely to succeed at paying twice"). `countIndeterminateKeys` does not match it, so
 * the ops surface reported zero while a customer was blocked. Promoting a STALE bound
 * `in_progress` row to `indeterminate` is what makes it both visible and eligible for the
 * release above — and it is the reader `money_ref` never had, which is why three separate
 * comments claimed a durability the code did not provide.
 */
import { and, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { db } from "./db";
import { idempotencyKeys, transactions } from "@workspace/db";

/**
 * A bound transaction in one of these states has a settled outcome, so the key that was
 * protecting its ambiguity can go.
 *
 * Deliberately a closed list rather than "not processing": a status this module has never
 * heard of must not be read as terminal, because the cost of being wrong is a double debit.
 */
export const TERMINAL_TX_STATUSES = ["completed", "refunded", "failed"] as const;

/**
 * How long a bound `in_progress` row must sit before it is presumed crashed.
 *
 * Longer than any legitimate handler — a debit plus a provider call with 9PSB's 30-second
 * request timeout — so a request that is genuinely still running is never promoted out from
 * under itself.
 */
const CRASHED_HANDLER_AFTER_MS = 10 * 60 * 1000;

/** Bound on one pass. */
const MAX_PER_PASS = 200;

export interface IdempotencyReconcileResult {
  /** Stale bound `in_progress` rows promoted to `indeterminate` so they are visible. */
  promoted: number;
  /** Keys released because the bound transaction reached a terminal state. */
  released: number;
  /** Parked keys whose transaction is still in flight — correctly still blocking. */
  stillInFlight: number;
  /** Parked keys whose binding could not be resolved to a transaction. */
  unresolvable: number;
}

/**
 * The transaction id a `money_ref` names.
 *
 * Format is `<scope>:tx=<id>`, written by the route. Parsed strictly and anything else
 * returns null rather than guessing — a wrong id here would release the wrong customer's
 * key, and being unresolvable is reported, which is recoverable.
 */
export function transactionIdFromMoneyRef(moneyRef: string | null | undefined): number | null {
  const m = /(?:^|[:\s])tx=(\d+)(?:$|[:\s])/.exec(String(moneyRef ?? ""));
  if (!m?.[1]) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export async function reconcileBoundIdempotencyKeys(): Promise<IdempotencyReconcileResult> {
  const result: IdempotencyReconcileResult = {
    promoted: 0,
    released: 0,
    stillInFlight: 0,
    unresolvable: 0,
  };

  /*
   * ── 1. Make a crashed handler visible ────────────────────────────────────────
   *
   * Only rows with a `money_ref`. An unbound `in_progress` row is a request that may still
   * be running and was never declared to have moved money; promoting it would invent an
   * unreconciled payment out of an ordinary slow request.
   */
  const promoted = await db
    .update(idempotencyKeys)
    .set({ state: "indeterminate", settledAt: new Date() })
    .where(
      and(
        eq(idempotencyKeys.state, "in_progress"),
        isNotNull(idempotencyKeys.moneyRef),
        lt(idempotencyKeys.createdAt, new Date(Date.now() - CRASHED_HANDLER_AFTER_MS)),
      ),
    )
    .returning({ id: idempotencyKeys.id, moneyRef: idempotencyKeys.moneyRef });

  result.promoted = promoted.length;
  for (const row of promoted) {
    console.warn(
      `[IdempotencyRecon] key #${row.id} was left in_progress by a handler that never ` +
        `finished (${row.moneyRef}). Marked indeterminate so it is counted and can be ` +
        "released once its transaction settles.",
    );
  }

  /*
   * ── 2. Release the keys whose money now has a known outcome ──────────────────
   */
  const parked = await db
    .select({ id: idempotencyKeys.id, moneyRef: idempotencyKeys.moneyRef, scope: idempotencyKeys.scope })
    .from(idempotencyKeys)
    .where(and(eq(idempotencyKeys.state, "indeterminate"), isNotNull(idempotencyKeys.moneyRef)))
    .limit(MAX_PER_PASS);

  for (const row of parked) {
    const txId = transactionIdFromMoneyRef(row.moneyRef);
    if (txId === null) {
      result.unresolvable += 1;
      console.warn(
        `[IdempotencyRecon] key #${row.id} (${row.scope}) is parked with an unparseable ` +
          `binding "${row.moneyRef}" — it cannot be released automatically. Resolve it by hand.`,
      );
      continue;
    }

    const [tx] = await db
      .select({ status: transactions.status })
      .from(transactions)
      .where(eq(transactions.id, txId))
      .limit(1);

    if (!tx) {
      result.unresolvable += 1;
      console.warn(
        `[IdempotencyRecon] key #${row.id} (${row.scope}) names transaction ${txId}, which ` +
          "does not exist. Left parked — releasing on a missing transaction would be guessing.",
      );
      continue;
    }

    if (!(TERMINAL_TX_STATUSES as readonly string[]).includes(tx.status)) {
      result.stillInFlight += 1;
      continue;
    }

    /*
     * Deleted rather than marked `completed`. A `completed` row replays a stored response,
     * and there is no response to replay — the request that created this key never answered.
     * Deleting lets the next attempt run as what it now genuinely is: a new purchase.
     *
     * Conditioned on the state so a concurrent pass, or an admin releasing it by hand at the
     * same moment, cannot double-handle the row.
     */
    const deleted = await db
      .delete(idempotencyKeys)
      .where(and(eq(idempotencyKeys.id, row.id), eq(idempotencyKeys.state, "indeterminate")))
      .returning({ id: idempotencyKeys.id });

    if (deleted.length) {
      result.released += 1;
      console.log(
        `[IdempotencyRecon] released key #${row.id} (${row.scope}) — transaction ${txId} is ` +
          `"${tx.status}", so the outcome is known and the customer can transact again.`,
      );
    }
  }

  return result;
}

/**
 * Release one parked key by hand.
 *
 * The escape hatch for the cases the sweep reports and cannot action: an unparseable
 * binding, or a transaction that no longer exists. Returns false when the row is absent or
 * not actually parked, so a caller cannot use this to clear a key that is protecting a live
 * request.
 */
export async function releaseParkedIdempotencyKey(id: number): Promise<boolean> {
  const deleted = await db
    .delete(idempotencyKeys)
    .where(and(eq(idempotencyKeys.id, id), eq(idempotencyKeys.state, "indeterminate")))
    .returning({ id: idempotencyKeys.id });
  return deleted.length > 0;
}

/**
 * What is parked, and whether the sweep can do anything about it.
 *
 * Split because the two need different responses: `awaitingOutcome` clears itself once the
 * bill or transfer reconciler settles the transaction, while `needsAHuman` will sit there
 * for ever until somebody looks. Reporting one number for both is how the second hides
 * inside the first.
 */
export async function describeParkedIdempotencyKeys(): Promise<{
  awaitingOutcome: number;
  needsAHuman: number;
}> {
  const parked = await db
    .select({ moneyRef: idempotencyKeys.moneyRef })
    .from(idempotencyKeys)
    .where(eq(idempotencyKeys.state, "indeterminate"))
    .limit(500);

  let awaitingOutcome = 0;
  let needsAHuman = 0;
  for (const row of parked) {
    if (transactionIdFromMoneyRef(row.moneyRef) === null) needsAHuman += 1;
    else awaitingOutcome += 1;
  }
  return { awaitingOutcome, needsAHuman };
}
