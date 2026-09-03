/**
 * Subscription billing engine.
 *
 * ## What was here before
 *
 * An hourly `setInterval` calling a loop that selected every due subscription
 * with a plain SELECT and charged each one. It was not badly written — the wallet
 * lock and the `FOR UPDATE` re-read of the subscription row were both correct, and
 * a concurrent pass genuinely could not double-charge. Three things were missing,
 * and all three showed up as the same symptom: a subscription that quietly stopped
 * working with nothing to point at.
 *
 *   1. **No claim.** Every pass on every instance walked the same due set. With
 *      one instance that is wasted work; with two it is two transactions queuing
 *      on the same wallet lock for every subscription, every hour.
 *
 *   2. **No dunning.** Insufficient funds was `return` — no state written, no
 *      record, no notification, no limit. The subscription was retried on every
 *      pass for ever, and neither the customer nor support could see that it had
 *      been tried at all.
 *
 *   3. **No audit.** Only a successful charge left a trace, in `transactions`. A
 *      cycle with no ledger row was indistinguishable from a biller that never
 *      ran, so "why was I not charged" had no answer.
 *
 * ## The design now
 *
 * **A claim-based queue over the subscriptions table.** `FOR UPDATE SKIP LOCKED`
 * is the standard Postgres work-queue primitive: each worker takes rows nobody
 * else holds and skips the rest instead of blocking on them. That makes the biller
 * safe to run on any number of instances with no coordinator, no lock table and no
 * second system to keep alive. A separate queue table was considered and rejected
 * — it would need its own enqueue path, its own reconciliation against the
 * subscription it describes, and its own failure mode when the two disagree. The
 * due set is already a query; a queue is what that query becomes when you add
 * claiming.
 *
 * **Idempotency enforced by the database, not by control flow.** Every attempt
 * writes a `subscription_billing_attempts` row keyed by `(subscription, cycle)`,
 * and a partial unique index permits at most one CHARGED row per cycle. The
 * charge and that row are written in the same transaction, so a second charge for
 * the same cycle cannot commit even if the process dies after debiting and before
 * advancing the date — the index rejects it. Control-flow guards protect against
 * the races you thought of; this protects against the ones you did not.
 *
 * **Dunning with a bounded ladder.** A failure for want of funds records the
 * attempt, moves the subscription to PAST_DUE and schedules the next try from
 * `DUNNING_SCHEDULE_HOURS`. When the ladder is spent the cycle is ABANDONED and
 * the subscription SUSPENDED — a terminal, visible, resumable state, not silent
 * infinite retry.
 *
 * **Every attempt is auditable.** Success, failure, abandonment and error all
 * write an attempt row carrying the amount, the balance observed under lock, and
 * the ledger id when money moved.
 */
import { and, asc, eq, isNull, lte, or, sql } from "drizzle-orm";

import {
  subscriptionBillingAttempts,
  subscriptions,
  transactions,
  wallets,
  type Subscription,
} from "@workspace/db";

import { db } from "../db.js";
import { runningBalance } from "../money.js";
import * as bills from "../bills.js";
import {
  describeTarget,
  resolveBillerTarget,
  type ResolvedBillerTarget,
} from "./billerTarget.js";
import {
  BILLING_OUTCOME,
  MAX_ATTEMPTS_PER_CYCLE,
  SUBSCRIPTION_STATUS,
  advanceDueDate,
  cycleKeyFor,
  nextRetryAfter,
  type BillingOutcome,
} from "./policy.js";

/** Subscriptions claimed per pass. Bounded so one pass cannot hold the DB all day. */
const DEFAULT_BATCH_SIZE = 50;

/** Passes per run, so a large backlog drains without waiting an hour per batch. */
const MAX_BATCHES_PER_RUN = 20;

type Database = typeof db;

export interface BillingResult {
  subscriptionId: number;
  outcome: BillingOutcome;
  amount: number;
  cycleKey: string;
  attemptNumber: number;
  detail?: string;
}

export interface QueueRunSummary {
  claimed: number;
  charged: number;
  insufficientFunds: number;
  abandoned: number;
  errors: number;
  chargedAmount: number;
}

/**
 * A subscription is due when it is billing, its next payment date has passed, and
 * either it is not in dunning or its scheduled retry time has arrived.
 *
 * `isActive` is still required so that anything which flips it — the cancel route,
 * an admin action — takes effect immediately regardless of `status`.
 */
function dueCondition(now: Date) {
  return and(
    eq(subscriptions.isActive, true),
    or(eq(subscriptions.status, SUBSCRIPTION_STATUS.ACTIVE), eq(subscriptions.status, SUBSCRIPTION_STATUS.PAST_DUE)),
    lte(subscriptions.nextPaymentDate, now),
    or(isNull(subscriptions.nextRetryAt), lte(subscriptions.nextRetryAt, now)),
  );
}

/**
 * Record an attempt. Always called inside the caller's transaction so that the
 * audit row and whatever it describes commit or roll back together.
 *
 * A CHARGED row can collide with the partial unique index if another worker has
 * already billed this cycle. That is not an error to be swallowed — it means this
 * transaction must not commit, so the error is allowed to propagate and roll the
 * debit back with it.
 */
async function recordAttempt(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  row: {
    subscriptionId: number;
    walletId: number;
    cycleKey: string;
    attemptNumber: number;
    outcome: BillingOutcome;
    amount: string;
    balanceAtAttempt?: string | null;
    transactionId?: number | null;
    detail?: string | null;
    /**
     * The fate of what the money bought. Null when there is nothing to deliver, which is
     * the normal state for a standing commitment with no biller target.
     */
    deliveryStatus?: string | null;
    deliveryDetail?: string | null;
  },
  /**
   * Returns the attempt id so the caller can settle `deliveryStatus` after the transaction
   * commits. Delivery cannot happen inside this transaction: it is an external HTTP call,
   * and holding the wallet lock across a network round-trip would serialise every other
   * charge behind a provider's latency — and `deliverBill`'s own refund path writes to the
   * same rows, so it would deadlock against us.
   */
): Promise<number> {
  const [inserted] = await tx.insert(subscriptionBillingAttempts).values({
    subscriptionId: row.subscriptionId,
    walletId: row.walletId,
    cycleKey: row.cycleKey,
    attemptNumber: row.attemptNumber,
    outcome: row.outcome,
    amount: row.amount,
    balanceAtAttempt: row.balanceAtAttempt ?? null,
    transactionId: row.transactionId ?? null,
    detail: row.detail ?? null,
    deliveryStatus: row.deliveryStatus ?? null,
    deliveryDetail: row.deliveryDetail ?? null,
  }).returning({ id: subscriptionBillingAttempts.id });
  return inserted.id;
}

/**
 * Bill one subscription, in a single transaction.
 *
 * The transaction covers the claim, the audit row, the debit, the ledger entry and
 * the state advance. Anything that throws rolls the whole thing back, which leaves
 * the subscription exactly as it was and therefore still due — the safe direction.
 *
 * Returns null when the row could not be claimed (another worker holds it, or it
 * stopped being due between the scan and the claim).
 */
export async function billSubscription(
  subscriptionId: number,
  opts: { now?: Date; database?: Database } = {},
): Promise<BillingResult | null> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();

  /*
   * Set by the CHARGED path inside the transaction, acted on after it commits.
   *
   * A captured variable rather than a changed return type, so every other outcome path keeps
   * returning a plain `BillingResult` and this change cannot alter what a caller sees for a
   * subscription that does not deliver anything.
   */
  let pendingDelivery: PendingDelivery | null = null;

  const result = await database.transaction(async (tx) => {
    // Claim: lock this subscription and re-assert that it is still due from inside
    // the lock. SKIP LOCKED means a row another worker is billing is left alone
    // rather than queued behind it.
    const [sub] = await tx
      .select()
      .from(subscriptions)
      .where(and(eq(subscriptions.id, subscriptionId), dueCondition(now)))
      .for("update", { skipLocked: true })
      .limit(1);

    if (!sub) return null;

    const cycleKey = cycleKeyFor(sub.nextPaymentDate);
    /*
     * Reset the retry counter when the cycle key moves on. `retryCount` counts
     * failures against the CURRENT cycle, so carrying it across cycles would let
     * one bad month suspend a subscription that is now being paid on time.
     */
    const sameCycle = sub.currentCycleKey === cycleKey;
    const attemptNumber = (sameCycle ? sub.retryCount : 0) + 1;
    const amount = Number.parseFloat(sub.amount);

    /*
     * Resolve the delivery target BEFORE any money moves.
     *
     * A subscription with no `billerKind` delivers nothing — the historic behaviour, and
     * still correct for a standing commitment like rent. One WITH a target must be able to
     * produce a valid delivery from it, and the only safe moment to discover that it cannot
     * is before the debit. Validating afterwards would mean taking the money and then
     * finding there is nowhere to send it, which is the failure this whole change exists to
     * remove.
     */
    const target = sub.billerKind
      ? resolveBillerTarget(sub.billerKind, sub.billerParams)
      : null;

    if (target && !target.ok) {
      /*
       * Terminal, and NOT charged. Same treatment as an unchargeable amount just below: a
       * malformed target will not repair itself, so retrying every fifteen minutes for ever
       * would be noise, and charging on the hope that delivery works anyway would be theft.
       *
       * SUSPENDED rather than CANCELLED because it is recoverable — the customer fixes the
       * details and resumes. `deliveryStatus: "unresolved"` records that nothing was even
       * attempted, which is what distinguishes this from a delivery that failed at the
       * provider.
       */
      await recordAttempt(tx, {
        subscriptionId: sub.id,
        walletId: sub.walletId,
        cycleKey,
        attemptNumber,
        outcome: BILLING_OUTCOME.ERROR,
        amount: "0.00",
        detail: `Unusable biller target: ${target.reason}`,
        deliveryStatus: "unresolved",
        deliveryDetail: target.reason,
      });
      await tx
        .update(subscriptions)
        .set({
          isActive: false,
          status: SUBSCRIPTION_STATUS.SUSPENDED,
          lastAttemptAt: now,
          lastFailureReason: BILLING_OUTCOME.ERROR,
          currentCycleKey: cycleKey,
          nextRetryAt: null,
          updatedAt: now,
        })
        .where(eq(subscriptions.id, sub.id));
      return {
        subscriptionId: sub.id,
        outcome: BILLING_OUTCOME.ERROR,
        amount: 0,
        cycleKey,
        attemptNumber,
        detail: target.reason,
      };
    }

    /*
     * Refuse an amount that is not a positive number rather than charging it. The
     * column now has a CHECK constraint and the create route validates, but this
     * is the code that would repeat the damage on every cycle, so it verifies
     * what it reads. Terminal: a corrupt amount will not fix itself.
     */
    if (!Number.isFinite(amount) || amount <= 0) {
      await recordAttempt(tx, {
        subscriptionId: sub.id,
        walletId: sub.walletId,
        cycleKey,
        attemptNumber,
        outcome: BILLING_OUTCOME.INVALID_AMOUNT,
        amount: "0.00",
        detail: `Stored amount ${sub.amount} is not chargeable`,
      });
      await tx
        .update(subscriptions)
        .set({
          isActive: false,
          status: SUBSCRIPTION_STATUS.SUSPENDED,
          lastAttemptAt: now,
          lastFailureReason: BILLING_OUTCOME.INVALID_AMOUNT,
          currentCycleKey: cycleKey,
          nextRetryAt: null,
          updatedAt: now,
        })
        .where(eq(subscriptions.id, sub.id));
      return {
        subscriptionId: sub.id,
        outcome: BILLING_OUTCOME.INVALID_AMOUNT,
        amount: 0,
        cycleKey,
        attemptNumber,
        detail: `Stored amount ${sub.amount} is not chargeable`,
      };
    }

    // Lock the wallet, then read the balance we are about to act on.
    await tx.execute(sql`SELECT id FROM wallets WHERE id = ${sub.walletId} FOR UPDATE`);
    const [wallet] = await tx.select().from(wallets).where(eq(wallets.id, sub.walletId)).limit(1);
    if (!wallet) {
      // A subscription pointing at a wallet that no longer exists can never be
      // billed. Suspend it rather than retrying for ever.
      await recordAttempt(tx, {
        subscriptionId: sub.id,
        walletId: sub.walletId,
        cycleKey,
        attemptNumber,
        outcome: BILLING_OUTCOME.ERROR,
        amount: amount.toFixed(2),
        detail: `Wallet ${sub.walletId} not found`,
      });
      await tx
        .update(subscriptions)
        .set({
          isActive: false,
          status: SUBSCRIPTION_STATUS.SUSPENDED,
          lastAttemptAt: now,
          lastFailureReason: "WALLET_MISSING",
          currentCycleKey: cycleKey,
          nextRetryAt: null,
          updatedAt: now,
        })
        .where(eq(subscriptions.id, sub.id));
      return {
        subscriptionId: sub.id,
        outcome: BILLING_OUTCOME.ERROR,
        amount,
        cycleKey,
        attemptNumber,
        detail: "Wallet missing",
      };
    }

    // ── The debit. Sufficiency is asserted in the WHERE clause, as everywhere
    // else in this codebase: zero rows returned IS the insufficient-funds answer,
    // and no JS comparison can disagree with it.
    const [debited] = await tx
      .update(wallets)
      .set({ balance: sql`${wallets.balance} - ${amount.toFixed(2)}::numeric` })
      .where(and(eq(wallets.id, sub.walletId), sql`${wallets.balance} >= ${amount.toFixed(2)}::numeric`))
      .returning();

    if (!debited) {
      // ── Dunning ────────────────────────────────────────────────────────────
      const retryCount = attemptNumber;
      const retryAt = retryCount >= MAX_ATTEMPTS_PER_CYCLE ? null : nextRetryAfter(retryCount, now);
      const givingUp = retryAt === null;

      await recordAttempt(tx, {
        subscriptionId: sub.id,
        walletId: sub.walletId,
        cycleKey,
        attemptNumber,
        outcome: givingUp ? BILLING_OUTCOME.ABANDONED : BILLING_OUTCOME.INSUFFICIENT_FUNDS,
        amount: amount.toFixed(2),
        balanceAtAttempt: wallet.balance,
        detail: givingUp
          ? `Abandoned after ${attemptNumber} attempts across the dunning ladder`
          : `Balance ${wallet.balance} short of ${amount.toFixed(2)}`,
      });

      await tx
        .update(subscriptions)
        .set(
          givingUp
            ? {
                isActive: false,
                status: SUBSCRIPTION_STATUS.SUSPENDED,
                retryCount,
                nextRetryAt: null,
                lastAttemptAt: now,
                lastFailureReason: BILLING_OUTCOME.ABANDONED,
                currentCycleKey: cycleKey,
                updatedAt: now,
              }
            : {
                status: SUBSCRIPTION_STATUS.PAST_DUE,
                retryCount,
                nextRetryAt: retryAt,
                lastAttemptAt: now,
                lastFailureReason: BILLING_OUTCOME.INSUFFICIENT_FUNDS,
                currentCycleKey: cycleKey,
                updatedAt: now,
              },
        )
        .where(eq(subscriptions.id, sub.id));

      return {
        subscriptionId: sub.id,
        outcome: givingUp ? BILLING_OUTCOME.ABANDONED : BILLING_OUTCOME.INSUFFICIENT_FUNDS,
        amount,
        cycleKey,
        attemptNumber,
        detail: givingUp ? "Dunning exhausted — subscription suspended" : "Insufficient funds",
      };
    }

    // ── Money moved. Ledger entry, then the audit row that makes this cycle
    // unrepeatable, then advance the cycle.
    const [ledger] = await tx
      .insert(transactions)
      .values({
        fromWalletId: sub.walletId,
        toWalletId: null,
        amount: amount.toFixed(2),
        type: "subscription",
        status: "completed",
        note: `Paid ${sub.name} subscription`,
        ...runningBalance(debited.balance, amount.toFixed(2), "DEBIT"),
      })
      .returning();

    // If another worker already charged this cycle, the partial unique index
    // rejects this insert and the whole transaction — including the debit above —
    // rolls back. That is the point: the guarantee does not depend on the claim.
    const attemptId = await recordAttempt(tx, {
      subscriptionId: sub.id,
      walletId: sub.walletId,
      cycleKey,
      attemptNumber,
      outcome: BILLING_OUTCOME.CHARGED,
      amount: amount.toFixed(2),
      balanceAtAttempt: wallet.balance,
      transactionId: ledger.id,
      /*
       * `pending` the moment the charge commits, for subscriptions that deliver something.
       *
       * Written INSIDE this transaction on purpose. Between the commit and the provider
       * answering there is a window where the customer has paid and we do not yet know what
       * they received, and if the process dies in that window this row is the only evidence
       * that a delivery was owed. Setting it after the fact would leave nothing to
       * reconcile from — a charge with no trace of an unfulfilled obligation.
       */
      deliveryStatus: target?.ok ? "pending" : null,
    });

    /*
     * Hand the delivery to the code after the transaction.
     *
     * It cannot happen here: `deliverBill` makes an external HTTP call, and holding the
     * wallet's row lock across a provider round-trip would queue every other charge behind
     * that latency. Worse, its refund path writes to this same wallet and this same ledger
     * row, so it would deadlock against the transaction that is still open around it.
     */
    if (target?.ok) {
      pendingDelivery = {
        attemptId,
        target: target.target,
        ledgerId: ledger.id,
        walletId: sub.walletId,
        amount,
        subscriptionName: sub.name,
      };
    }

    const nextDue = advanceDueDate(new Date(sub.nextPaymentDate), sub.frequency);
    await tx
      .update(subscriptions)
      .set({
        nextPaymentDate: nextDue,
        status: SUBSCRIPTION_STATUS.ACTIVE,
        retryCount: 0,
        nextRetryAt: null,
        lastAttemptAt: now,
        lastChargedAt: now,
        lastFailureReason: null,
        currentCycleKey: cycleKeyFor(nextDue),
        updatedAt: now,
      })
      .where(eq(subscriptions.id, sub.id));

    return {
      subscriptionId: sub.id,
      outcome: BILLING_OUTCOME.CHARGED,
      amount,
      cycleKey,
      attemptNumber,
    };
  });

  /*
   * The charge is committed. Now buy the thing.
   *
   * Deliberately after the commit and deliberately not able to undo it: `deliverBill` owns
   * the compensation. On a confirmed provider failure it refunds the wallet and marks the
   * ledger row `refunded`, idempotently, guarded by the same `uniq_bill_refund_ref` index the
   * interactive bill routes rely on. On an UNCERTAIN outcome it refunds nothing and marks the
   * row `processing`, which the existing bill reconciler owns — a subscription renewal must
   * not invent a second, different answer to "we do not know whether the customer got it".
   */
  if (result && pendingDelivery) {
    await settleDelivery(pendingDelivery, database);
  }

  return result;
}

/** What the post-commit delivery step needs. Assembled inside the charge transaction. */
interface PendingDelivery {
  attemptId: number;
  target: ResolvedBillerTarget;
  ledgerId: number;
  walletId: number;
  amount: number;
  subscriptionName: string;
}

/**
 * Deliver a renewal and record what happened, after the charge has committed.
 *
 * Never throws. A subscription whose delivery step blew up must not take down the batch of
 * unrelated subscriptions being billed alongside it, and the charge is already committed —
 * there is nothing useful for an exception to unwind. A failure here leaves
 * `deliveryStatus = "pending"`, which is exactly the state the operator index
 * (`subscription_attempts_delivery_open_idx`) exists to surface.
 */
async function settleDelivery(pending: PendingDelivery, database: Database): Promise<void> {
  const { target } = pending;
  let status = "pending";
  let ref: string | null = null;
  let detail: string | null = null;

  try {
    const delivery = await bills.deliverBill({
      kind: target.kind,
      transactionId: pending.ledgerId,
      productKey: target.productKey,
      customerId: target.customerId,
      amount: pending.amount,
      walletId: pending.walletId,
      // The full amount goes back. A renewal carries no discount margin to keep.
      refundAmount: pending.amount,
      refundNote: `Refund: ${pending.subscriptionName} auto-renew (${describeTarget(target)}) failed`,
      needsValidation: target.needsValidation,
      ...(target.itemId ? { itemId: target.itemId } : {}),
      ...(target.phoneNumber ? { phoneNumber: target.phoneNumber } : {}),
    });

    status = delivery.status === "unconfigured" ? "refunded" : delivery.status;
    ref = delivery.providerRef ?? null;
    detail = delivery.message ?? null;
  } catch (err) {
    /*
     * The provider call itself failed in a way `deliverBill` did not classify. The money is
     * gone and we do not know what the customer received, so this must NOT be refunded here
     * — a blind refund on an unknown outcome is how a customer gets both the airtime and
     * their money back. It stays `pending` for the reconciler.
     */
    detail = err instanceof Error ? err.message : "Delivery failed for an unknown reason";
    console.error(
      `[Subscriptions] delivery unresolved for attempt ${pending.attemptId} ` +
        `(tx ${pending.ledgerId}): ${detail}`,
    );
  }

  try {
    await database
      .update(subscriptionBillingAttempts)
      .set({ deliveryStatus: status, deliveryRef: ref, deliveryDetail: detail })
      .where(eq(subscriptionBillingAttempts.id, pending.attemptId));
  } catch (err) {
    // The delivery already happened; losing the note about it must not raise.
    console.error(
      `[Subscriptions] could not record delivery outcome for attempt ${pending.attemptId}:`,
      err instanceof Error ? err.message : "unknown error",
    );
  }
}

/** Ids of subscriptions that currently look due. Ordering makes passes deterministic. */
async function scanDue(database: Database, now: Date, limit: number): Promise<number[]> {
  const rows = await database
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .where(dueCondition(now))
    .orderBy(asc(subscriptions.nextPaymentDate))
    .limit(limit);
  return rows.map((r) => r.id);
}

/**
 * Drain the due queue.
 *
 * Batches rather than one giant pass so that a backlog is worked through without
 * a single long-running transaction or an unbounded result set. Stops when a scan
 * comes back empty or the batch budget is spent, whichever is first.
 */
export async function processSubscriptionQueue(
  opts: { now?: Date; batchSize?: number; maxBatches?: number; database?: Database } = {},
): Promise<QueueRunSummary> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
  const maxBatches = opts.maxBatches ?? MAX_BATCHES_PER_RUN;

  const summary: QueueRunSummary = {
    claimed: 0,
    charged: 0,
    insufficientFunds: 0,
    abandoned: 0,
    errors: 0,
    chargedAmount: 0,
  };

  const seen = new Set<number>();

  for (let batch = 0; batch < maxBatches; batch += 1) {
    const ids = await scanDue(database, now, batchSize);
    // Every id already attempted this run means the remaining rows are ones this
    // pass cannot progress (locked elsewhere, or scheduled into the future by the
    // attempt we just made). Stop rather than spin.
    const fresh = ids.filter((id) => !seen.has(id));
    if (fresh.length === 0) break;

    for (const id of fresh) {
      seen.add(id);
      try {
        const result = await billSubscription(id, { now, database });
        if (!result) continue;
        summary.claimed += 1;
        switch (result.outcome) {
          case BILLING_OUTCOME.CHARGED:
            summary.charged += 1;
            summary.chargedAmount += result.amount;
            break;
          case BILLING_OUTCOME.INSUFFICIENT_FUNDS:
            summary.insufficientFunds += 1;
            break;
          case BILLING_OUTCOME.ABANDONED:
            summary.abandoned += 1;
            break;
          default:
            summary.errors += 1;
        }
      } catch (err: any) {
        /*
         * The transaction rolled back, so nothing moved and the subscription is
         * untouched and still due. Recording the error here would need its own
         * transaction; the next pass will retry, and a persistent failure shows up
         * as a repeated log line rather than a silent stall.
         */
        summary.errors += 1;
        console.error(`[Subscriptions] Billing failed for ${id} — rolled back, will retry:`, err?.message ?? err);
      }
    }
  }

  return summary;
}

/**
 * Resume a suspended subscription: bill it on the next pass, from a fresh cycle.
 *
 * Deliberately does not charge immediately or backdate the missed cycle. Debiting
 * a customer the moment they press "resume", for a period they did not have the
 * service, is the kind of surprise that generates chargebacks.
 */
export async function resumeSubscription(
  subscriptionId: number,
  walletId: number,
  opts: { now?: Date; database?: Database } = {},
): Promise<Subscription | null> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();

  const [resumed] = await database
    .update(subscriptions)
    .set({
      isActive: true,
      status: SUBSCRIPTION_STATUS.ACTIVE,
      retryCount: 0,
      nextRetryAt: null,
      lastFailureReason: null,
      nextPaymentDate: now,
      currentCycleKey: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(subscriptions.id, subscriptionId),
        eq(subscriptions.walletId, walletId),
        eq(subscriptions.status, SUBSCRIPTION_STATUS.SUSPENDED),
      ),
    )
    .returning();

  return resumed ?? null;
}

/** Attempt history for one subscription, newest first. For support and the customer. */
export async function billingHistory(
  subscriptionId: number,
  opts: { limit?: number; database?: Database } = {},
) {
  const database = opts.database ?? db;
  return await database
    .select()
    .from(subscriptionBillingAttempts)
    .where(eq(subscriptionBillingAttempts.subscriptionId, subscriptionId))
    .orderBy(sql`${subscriptionBillingAttempts.createdAt} DESC`)
    .limit(opts.limit ?? 50);
}
