import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";

import {
  subscriptionBillingAttempts,
  subscriptions,
  transactions,
  users,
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
  DUNNING_WINDOW_HOURS,
  MAX_ATTEMPTS_PER_CYCLE,
  PAUSABLE_STATUSES,
  RESUMABLE_STATUSES,
  SUBSCRIPTION_STATUS,
  advanceDueDate,
  cycleKeyFor,
  nextRetryAfter,
  type BillingOutcome,
} from "./policy.js";
import { notifyUser } from "../notifications/notifyUser.js";
import { queueEmail } from "../email/outbox.js";
import { formatNaira, subscriptionPausedEmailHtml } from "../email.js";
import { priceRecurringCharge } from "./pricing.js";
import { securityRestrictionTx } from "../security/restriction.js";

const DEFAULT_BATCH_SIZE = 50;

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

function dueCondition(now: Date) {
  return and(
    eq(subscriptions.isActive, true),
    or(eq(subscriptions.status, SUBSCRIPTION_STATUS.ACTIVE), eq(subscriptions.status, SUBSCRIPTION_STATUS.PAST_DUE)),
    lte(subscriptions.nextPaymentDate, now),
    or(isNull(subscriptions.nextRetryAt), lte(subscriptions.nextRetryAt, now)),
  );
}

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
    deliveryStatus?: string | null;
    deliveryDetail?: string | null;
  },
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

export async function billSubscription(
  subscriptionId: number,
  opts: { now?: Date; database?: Database } = {},
): Promise<BillingResult | null> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();

  let pendingDelivery: PendingDelivery | null = null;

  const result = await database.transaction(async (tx) => {
    const [sub] = await tx
      .select()
      .from(subscriptions)
      .where(and(eq(subscriptions.id, subscriptionId), dueCondition(now)))
      .for("update", { skipLocked: true })
      .limit(1);

    if (!sub) return null;

    const cycleKey = cycleKeyFor(sub.nextPaymentDate);
    const sameCycle = sub.currentCycleKey === cycleKey;
    const attemptNumber = (sameCycle ? sub.retryCount : 0) + 1;
    const amount = Number.parseFloat(sub.amount);

    const target = sub.billerKind
      ? resolveBillerTarget(sub.billerKind, sub.billerParams)
      : {
          ok: false as const,
          reason:
            "This subscription has no biller attached, so there is nothing for us to pay. " +
            "Set it up again from the Airtime, Data, Cable TV or Electricity screen.",
        };

    if (!target.ok) {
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

    const charge = await priceRecurringCharge({
      storedAmount: amount,
      target: target?.ok ? target.target : null,
      authorisedMaxAmount: sub.authorisedMaxAmount,
    });

    if (charge.refusedReason) {
      await recordAttempt(tx, {
        subscriptionId: sub.id,
        walletId: sub.walletId,
        cycleKey,
        attemptNumber,
        outcome: BILLING_OUTCOME.PRICE_EXCEEDS_MANDATE,
        amount: charge.total.toFixed(2),
        detail:
          `Live price ${charge.total.toFixed(2)} exceeds the authorised ceiling ` +
          `${charge.ceiling === null ? "(none recorded)" : charge.ceiling.toFixed(2)}`,
      });
      await tx
        .update(subscriptions)
        .set({
          status: SUBSCRIPTION_STATUS.PAST_DUE,
          lastAttemptAt: now,
          lastFailureReason: BILLING_OUTCOME.PRICE_EXCEEDS_MANDATE,
          currentCycleKey: cycleKey,
          nextRetryAt: null,
          updatedAt: now,
        })
        .where(eq(subscriptions.id, sub.id));
      return {
        subscriptionId: sub.id,
        outcome: BILLING_OUTCOME.PRICE_EXCEEDS_MANDATE,
        amount: charge.total,
        cycleKey,
        attemptNumber,
        detail: charge.refusedReason,
      };
    }

    const chargeTotal = charge.total;

    /*
     * Security restriction (Duress PIN / Emergency Lock, src/security/): no recurring charge while it
     * is set. Skipped quietly: no attempt row, no failure notice (a "payment failed" message could
     * alert someone coercing the customer), no state change, so billing resumes after recovery.
     */
    if (await securityRestrictionTx(tx, { walletId: sub.walletId })) {
      return {
        subscriptionId: sub.id,
        outcome: BILLING_OUTCOME.ERROR,
        amount,
        cycleKey,
        attemptNumber,
        detail: "Account restricted",
      };
    }

    await tx.execute(sql`SELECT id FROM wallets WHERE id = ${sub.walletId} FOR UPDATE`);
    const [wallet] = await tx.select().from(wallets).where(eq(wallets.id, sub.walletId)).limit(1);
    if (!wallet) {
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

    const [debited] = await tx
      .update(wallets)
      .set({ balance: sql`${wallets.balance} - ${chargeTotal.toFixed(2)}::numeric` })
      .where(and(eq(wallets.id, sub.walletId), sql`${wallets.balance} >= ${chargeTotal.toFixed(2)}::numeric`))
      .returning();

    if (!debited) {
      const retryCount = attemptNumber;
      const retryAt = retryCount >= MAX_ATTEMPTS_PER_CYCLE ? null : nextRetryAfter(retryCount, now);
      const givingUp = retryAt === null;

      await recordAttempt(tx, {
        subscriptionId: sub.id,
        walletId: sub.walletId,
        cycleKey,
        attemptNumber,
        outcome: givingUp ? BILLING_OUTCOME.ABANDONED : BILLING_OUTCOME.INSUFFICIENT_FUNDS,
        amount: chargeTotal.toFixed(2),
        balanceAtAttempt: wallet.balance,
        detail: givingUp
          ? `Abandoned after ${attemptNumber} attempts across the dunning ladder`
          : `Balance ${wallet.balance} short of ${chargeTotal.toFixed(2)}`,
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
        amount: chargeTotal,
        cycleKey,
        attemptNumber,
        detail: givingUp ? "Dunning exhausted — subscription suspended" : "Insufficient funds",
      };
    }

    const [ledger] = await tx
      .insert(transactions)
      .values({
        fromWalletId: sub.walletId,
        toWalletId: null,
        type: "subscription",
        status: "completed",
        amount: chargeTotal.toFixed(2),
        note:
          charge.fee > 0
            ? `Paid ${sub.name} subscription (incl. ${formatNaira(charge.fee)} fee)`
            : `Paid ${sub.name} subscription`,
        ...runningBalance(debited.balance, chargeTotal.toFixed(2), "DEBIT"),
      })
      .returning();

    const attemptId = await recordAttempt(tx, {
      subscriptionId: sub.id,
      walletId: sub.walletId,
      cycleKey,
      attemptNumber,
      outcome: BILLING_OUTCOME.CHARGED,
      amount: chargeTotal.toFixed(2),
      balanceAtAttempt: wallet.balance,
      transactionId: ledger.id,
      deliveryStatus: "pending",
    });

    pendingDelivery = {
      attemptId,
      target: target.target,
      ledgerId: ledger.id,
      walletId: sub.walletId,
      amount: charge.base,
      refundAmount: chargeTotal,
      subscriptionName: sub.name,
    };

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

  if (result && pendingDelivery) {
    await settleDelivery(pendingDelivery, database);
  }

  return result;
}

interface PendingDelivery {
  attemptId: number;
  target: ResolvedBillerTarget;
  ledgerId: number;
  walletId: number;
  amount: number;
  refundAmount: number;
  subscriptionName: string;
}

async function settleDelivery(pending: PendingDelivery, database: Database): Promise<void> {
  const { target } = pending;
  let status = "pending";
  let ref: string | null = null;
  let detail: string | null = null;

  let accountPhone: string | undefined;
  if (!target.phoneNumber) {
    try {
      const [owner] = await database
        .select({ phone: users.phone })
        .from(wallets)
        .leftJoin(users, eq(users.id, wallets.userId))
        .where(eq(wallets.id, pending.walletId))
        .limit(1);
      accountPhone = owner?.phone || undefined;
    } catch (err) {
      console.error(
        `[Subscriptions] could not resolve the account phone for wallet ${pending.walletId}:`,
        err instanceof Error ? err.message : "unknown error",
      );
    }
  }

  try {
    const delivery = await bills.deliverBill({
      kind: target.kind,
      transactionId: pending.ledgerId,
      productKey: target.productKey,
      customerId: target.customerId,
      amount: pending.amount,
      walletId: pending.walletId,
      refundAmount: pending.refundAmount,
      refundNote: `Refund: ${pending.subscriptionName} auto-renew (${describeTarget(target)}) failed`,
      needsValidation: target.needsValidation,
      ...(target.itemId ? { itemId: target.itemId } : {}),
      ...(target.phoneNumber || accountPhone ? { phoneNumber: target.phoneNumber || accountPhone } : {}),
    });

    status = delivery.status === "unconfigured" ? "refunded" : delivery.status;
    ref = delivery.providerRef ?? null;
    detail = delivery.message ?? null;
  } catch (err) {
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
    console.error(
      `[Subscriptions] could not record delivery outcome for attempt ${pending.attemptId}:`,
      err instanceof Error ? err.message : "unknown error",
    );
  }
}

async function scanDue(database: Database, now: Date, limit: number): Promise<number[]> {
  const rows = await database
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .where(dueCondition(now))
    .orderBy(asc(subscriptions.nextPaymentDate))
    .limit(limit);
  return rows.map((r) => r.id);
}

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
        if (
          result.outcome === BILLING_OUTCOME.INSUFFICIENT_FUNDS ||
          result.outcome === BILLING_OUTCOME.ABANDONED
        ) {
          await notifyFailure(database, result);
        }
      } catch (err: any) {
        summary.errors += 1;
        console.error(`[Subscriptions] Billing failed for ${id} — rolled back, will retry:`, err?.message ?? err);
      }
    }
  }

  return summary;
}

async function notifyFailure(database: Database, result: BillingResult): Promise<void> {
  try {
    const [row] = await database
      .select({
        name: subscriptions.name,
        nextRetryAt: subscriptions.nextRetryAt,
        userId: wallets.userId,
        email: users.email,
        firstName: users.firstName,
      })
      .from(subscriptions)
      .innerJoin(wallets, eq(wallets.id, subscriptions.walletId))
      .leftJoin(users, eq(users.id, wallets.userId))
      .where(eq(subscriptions.id, result.subscriptionId))
      .limit(1);

    if (!row?.userId) return;

    const abandoned = result.outcome === BILLING_OUTCOME.ABANDONED;
    const amount = formatNaira(result.amount);

    const title = abandoned ? `${row.name} has been paused` : `${row.name} payment did not go through`;
    const body = abandoned
      ? `We could not collect ${amount} for ${row.name} after ${result.attemptNumber} tries, so it is paused. ` +
        `Nothing is locked — top up and restart it whenever you are ready.`
      : `Your wallet was short of ${amount} for ${row.name}. We will try again automatically — ` +
        `top up to make sure it goes through.`;

    await notifyUser({
      userId: row.userId,
      title,
      body,
      type: abandoned ? "alert" : "warning",
      channelId: "transactions",
      data: { url: "/subscriptions" },
      dedupeKey: `sub-failed:${result.subscriptionId}:${result.cycleKey}:${result.attemptNumber}`,
    });

    if (abandoned && row.email) {
      await queueEmail({
        dedupeKey: `sub-abandoned:${result.subscriptionId}:${result.cycleKey}`,
        to: row.email,
        userId: row.userId,
        category: "subscription_paused",
        subject: `${row.name} is paused — payment could not be collected`,
        html: subscriptionPausedEmailHtml({
          firstName: row.firstName || "there",
          name: row.name,
          amount: result.amount,
          attempts: result.attemptNumber,
          windowHours: DUNNING_WINDOW_HOURS,
        }),
      });
    }
  } catch (err: any) {
    console.error(`[Subscriptions] could not notify failure for ${result.subscriptionId}: ${err?.message}`);
  }
}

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
      pausedAt: null,
      lastWarnedCycleKey: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(subscriptions.id, subscriptionId),
        eq(subscriptions.walletId, walletId),
        inArray(subscriptions.status, [...RESUMABLE_STATUSES]),
      ),
    )
    .returning();

  return resumed ?? null;
}

export async function pauseSubscription(
  subscriptionId: number,
  walletId: number,
  opts: { now?: Date; database?: Database } = {},
): Promise<Subscription | null> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();

  const [paused] = await database
    .update(subscriptions)
    .set({
      isActive: false,
      status: SUBSCRIPTION_STATUS.PAUSED,
      pausedAt: now,
      retryCount: 0,
      nextRetryAt: null,
      lastFailureReason: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(subscriptions.id, subscriptionId),
        eq(subscriptions.walletId, walletId),
        inArray(subscriptions.status, [...PAUSABLE_STATUSES]),
      ),
    )
    .returning();

  return paused ?? null;
}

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
