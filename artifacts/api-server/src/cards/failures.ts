import { and, desc, eq, gte, isNotNull, isNull, or, sql } from "drizzle-orm";
import { cardFailures, virtualCards, wallets, transactions } from "@workspace/db";
import { db } from "../db";
import { runningBalance } from "../money";
import {
  actionFor,
  classifyFailureReason,
  customerMessageFor,
  describeFailure,
  determineBillability,
  REPEATED_FAILURE_FREEZE_REASON,
  type Billability,
  type FailureCategory,
} from "./declineReasons";
import { cardFailurePolicy } from "./failurePolicy";
import { getFxConfig } from "./fx";
import * as lifecycle from "./lifecycle";
import { logSecurityEvent } from "../securityTelemetry";
import { notifyUser } from "../notifications/notifyUser";
import { emailCardDeclineFee, emailCardFrozen } from "./emails";

export interface RecordFailureInput {
  cardId: string;
  provider: string;
  providerEventKey: string;
  providerReference?: string | null;
  providerReason?: string | null;
  amount?: number | null;
  currency?: string | null;
  merchantName?: string | null;
  providerCharges?: number | null;
  chargeType?: string | null;
}

export interface RecordFailureResult {
  recorded: boolean;
  category: FailureCategory;
  billability: Billability;
  counted: boolean;
  feeChargedUsd: number | null;
  outstandingNgn: number | null;
  frozen: boolean;
  securityReview: boolean;
  customerMessage: string;
}

export async function recordCardFailure(
  input: RecordFailureInput,
): Promise<RecordFailureResult | null> {
  const [card] = await db
    .select({
      cardId: virtualCards.cardId,
      userId: virtualCards.userId,
      currency: virtualCards.currency,
      status: virtualCards.status,
      freezeReason: virtualCards.freezeReason,
    })
    .from(virtualCards)
    .where(eq(virtualCards.cardId, input.cardId));

  if (!card) return null;

  const policy = await cardFailurePolicy(db);
  const category = classifyFailureReason(input.providerReason);
  const billability = determineBillability(category, {
    providerCharges: input.providerCharges,
    chargeType: input.chargeType,
  });
  const action = actionFor(category, billability, policy.eligibleCategories);
  const counted = action === "COUNT_TOWARDS_FREEZE";

  const claim = await db
    .insert(cardFailures)
    .values({
      cardId: card.cardId,
      userId: card.userId,
      provider: input.provider,
      providerEventKey: input.providerEventKey,
      providerReference: input.providerReference ?? null,
      providerReason: input.providerReason ?? null,
      category,
      billability,
      countsTowardsProtection: counted,
      amount: input.amount === null || input.amount === undefined ? null : String(input.amount),
      currency: input.currency ?? card.currency ?? null,
      merchantName: input.merchantName ?? null,
      providerChargeAmount:
        input.providerCharges === null || input.providerCharges === undefined
          ? null
          : String(input.providerCharges),
    })
    .onConflictDoNothing({ target: [cardFailures.provider, cardFailures.providerEventKey] })
    .returning({ id: cardFailures.id });

  if (claim.length === 0) {
    return {
      recorded: false,
      category,
      billability,
      counted: false,
      feeChargedUsd: null,
      outstandingNgn: null,
      frozen: false,
      securityReview: false,
      customerMessage: customerMessageFor(category),
    };
  }

  const failureId = claim[0].id;

  let feeChargedUsd: number | null = null;
  let outstandingNgn: number | null = null;

  if (billability === "BILLABLE" && policy.failedTxnFeeUsd > 0) {
    const charged = await chargeFailedTransactionFee({
      failureId,
      userId: card.userId,
      cardId: card.cardId,
      feeUsd: policy.failedTxnFeeUsd,
    });
    feeChargedUsd = charged.chargedUsd;
    outstandingNgn = charged.outstandingNgn;

    if (charged.feeNgn > 0) {
      await emailCardDeclineFee({
        userId: card.userId,
        cardId: card.cardId,
        providerEventKey: input.providerEventKey,
        merchant: input.merchantName ?? null,
        attemptedAmount:
          input.amount === null || input.amount === undefined ? null : Number(input.amount),
        attemptedCurrency: input.currency ?? card.currency ?? null,
        feeUsd: policy.failedTxnFeeUsd,
        feeNgn: charged.feeNgn,
        charged: charged.chargedUsd !== null,
      }).catch(() => {});
    }
  }

  let securityReview = false;
  let frozen = false;

  if (action === "SECURITY_REVIEW") {
    securityReview = true;
    frozen = await freezeForSecurity(card.cardId, card.userId, input.providerReason ?? "");
  } else if (counted) {
    frozen = await applyProtectionThreshold({
      cardId: card.cardId,
      userId: card.userId,
      failureId,
      policy,
    });
  }

  console.log(
    `[CardFailure] ${card.cardId} ${describeFailure(category, billability, action)} ` +
      `fee=${feeChargedUsd ?? 0} outstanding=${outstandingNgn ?? 0} frozen=${frozen}`,
  );

  return {
    recorded: true,
    category,
    billability,
    counted,
    feeChargedUsd,
    outstandingNgn,
    frozen,
    securityReview,
    customerMessage: customerMessageFor(category),
  };
}

export async function confirmFailureBillable(args: {
  provider: string;
  providerEventKey: string;
  chargeAmount?: number | null;
}): Promise<{ promoted: boolean; frozen: boolean }> {
  const claimed = await db
    .update(cardFailures)
    .set({
      billability: "BILLABLE",
      providerChargeAmount:
        args.chargeAmount === null || args.chargeAmount === undefined
          ? undefined
          : String(args.chargeAmount),
    })
    .where(
      and(
        eq(cardFailures.provider, args.provider),
        or(
          eq(cardFailures.providerEventKey, args.providerEventKey),
          eq(cardFailures.providerReference, args.providerEventKey),
        ),
        eq(cardFailures.billability, "UNKNOWN"),
      ),
    )
    .returning();

  if (claimed.length === 0) return { promoted: false, frozen: false };
  const row = claimed[0];

  const policy = await cardFailurePolicy(db);
  const category = row.category as FailureCategory;

  if (policy.failedTxnFeeUsd > 0) {
    const charged = await chargeFailedTransactionFee({
      failureId: row.id,
      userId: row.userId,
      cardId: row.cardId,
      feeUsd: policy.failedTxnFeeUsd,
    });

    if (charged.feeNgn > 0) {
      await emailCardDeclineFee({
        userId: row.userId,
        cardId: row.cardId,
        providerEventKey: row.providerEventKey,
        merchant: row.merchantName,
        attemptedAmount: row.amount === null ? null : Number(row.amount),
        attemptedCurrency: row.currency,
        feeUsd: policy.failedTxnFeeUsd,
        feeNgn: charged.feeNgn,
        charged: charged.chargedUsd !== null,
      }).catch(() => {});
    }
  }

  let frozen = false;
  if (policy.eligibleCategories.includes(category)) {
    await db
      .update(cardFailures)
      .set({ countsTowardsProtection: true })
      .where(eq(cardFailures.id, row.id));
    frozen = await applyProtectionThreshold({
      cardId: row.cardId,
      userId: row.userId,
      failureId: row.id,
      policy,
    });
  }

  console.log(
    `[CardFailure] ${row.cardId} failure ${row.providerEventKey} promoted to BILLABLE ` +
      `(frozen=${frozen})`,
  );
  return { promoted: true, frozen };
}

async function chargeFailedTransactionFee(args: {
  failureId: number;
  userId: string;
  cardId: string;
  feeUsd: number;
}): Promise<{ chargedUsd: number | null; outstandingNgn: number | null; feeNgn: number }> {
  const fx = await getFxConfig(db);
  const feeNgn = parseFloat((args.feeUsd * fx.baseRate).toFixed(2));
  if (!(feeNgn > 0)) return { chargedUsd: null, outstandingNgn: null, feeNgn: 0 };

  try {
    const result = await db.transaction(async (tx) => {
      const [wallet] = await tx
        .select({ id: wallets.id })
        .from(wallets)
        .where(eq(wallets.userId, args.userId));
      if (!wallet) return { charged: false as const };

      const [debited] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} - ${feeNgn.toFixed(2)}::numeric` })
        .where(
          sql`${wallets.id} = ${wallet.id} AND ${wallets.balance} >= ${feeNgn.toFixed(2)}::numeric`,
        )
        .returning();

      if (!debited) return { charged: false as const };

      const [txn] = await tx
        .insert(transactions)
        .values({
          fromWalletId: wallet.id,
          toWalletId: null,
          type: "card_failed_txn_fee",
          amount: feeNgn.toFixed(2),
          status: "completed",
          note: `Failed card transaction fee ($${args.feeUsd.toFixed(2)}) — card ···${args.cardId.slice(-4)}`,
          ...runningBalance(debited.balance, feeNgn.toFixed(2), "DEBIT"),
        })
        .returning({ id: transactions.id });

      return { charged: true as const, transactionId: txn?.id ?? null };
    });

    if (result.charged) {
      await db
        .update(cardFailures)
        .set({
          customerFeeUsd: args.feeUsd.toFixed(2),
          feeTransactionId: result.transactionId,
        })
        .where(eq(cardFailures.id, args.failureId));
      return { chargedUsd: args.feeUsd, outstandingNgn: null, feeNgn };
    }
  } catch (err) {
    console.error(
      `[CardFailure] fee debit failed for ${args.cardId}: ` +
        `${err instanceof Error ? err.message : String(err)} — recording as outstanding`,
    );
  }

  await db
    .update(cardFailures)
    .set({ customerFeeUsd: args.feeUsd.toFixed(2), outstandingFeeNgn: feeNgn.toFixed(2) })
    .where(eq(cardFailures.id, args.failureId));

  return { chargedUsd: null, outstandingNgn: feeNgn, feeNgn };
}

async function applyProtectionThreshold(args: {
  cardId: string;
  userId: string;
  failureId: number;
  policy: Awaited<ReturnType<typeof cardFailurePolicy>>;
}): Promise<boolean> {
  const { cardId, policy } = args;
  if (policy.eligibleCategories.length === 0) return false;

  const since = new Date(Date.now() - policy.windowHours * 3600_000);

  const [streakRow] = await db
    .update(virtualCards)
    .set({
      consecutiveDeclines: sql`${virtualCards.consecutiveDeclines} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(virtualCards.cardId, cardId))
    .returning({ streak: virtualCards.consecutiveDeclines });

  const streak = Number(streakRow?.streak ?? 0);

  if (streak >= policy.threshold) {
    await db
      .update(virtualCards)
      .set({ declineReviewRequiredAt: new Date() })
      .where(and(eq(virtualCards.cardId, cardId), isNull(virtualCards.declineReviewRequiredAt)));

    logSecurityEvent("card_repeated_decline_review", {
      userId: args.userId,
      endpoint: `card:${cardId}`,
      severity: "medium",
      details:
        `${streak} consecutive funding declines without a successful top-up ` +
        `(review threshold ${policy.threshold}). Card is frozen; escalated for a human ` +
        `decision rather than terminated.`,
    }).catch(() => {});

    console.warn(
      `[CardFailure] ${cardId} reached ${streak} consecutive declines — flagged for admin review`,
    );
  }

  const counted = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(cardFailures)
    .where(
      and(
        eq(cardFailures.cardId, cardId),
        eq(cardFailures.countsTowardsProtection, true),
        gte(cardFailures.createdAt, since),
      ),
    );

  const total = Number(counted[0]?.n ?? 0);
  if (streak < policy.freezeAfterDeclines && total < policy.threshold) return false;

  try {
    const result = await lifecycle.transition({
      cardId,
      action: "FREEZE",
      actorType: "SYSTEM",
      actorId: "CARD_FAILURE_PROTECTION",
      reason: REPEATED_FAILURE_FREEZE_REASON,
    });
    console.warn(
      `[CardFailure] ${cardId} froze — streak ${streak}/${policy.freezeAfterDeclines}, ` +
        `window ${total}/${policy.threshold} in ${policy.windowHours}h — ${result.status}`,
    );

    const causedThisFreeze = streak === policy.freezeAfterDeclines;

    if (causedThisFreeze) {
      await emailCardFrozen({
        userId: args.userId,
        cardId,
        episodeKey: `failure-${args.failureId}`,
      }).catch(() => {});
    }

    if (causedThisFreeze) await notifyUser({
      userId: args.userId,
      title: "Card suspended",
      body:
        "Your card has been suspended following repeated declined payment attempts. " +
        "Add funds to the card to reactivate it.",
      type: "warning",
      category: "SECURITY",
      iconType: "alert",
      channelId: "security",
      data: { url: "/cards" },
      dedupeKey: `card-protection-freeze:${cardId}:failure-${args.failureId}`,
    }).catch((err) => {
      console.error(
        `[CardFailure] froze ${cardId} but could not notify ${args.userId}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    });

    return true;
  } catch (err) {
    console.error(
      `[CardFailure] could not freeze ${cardId} after reaching the threshold: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

async function freezeForSecurity(
  cardId: string,
  userId: string,
  providerReason: string,
): Promise<boolean> {
  logSecurityEvent("card_fraud_decline", {
    userId,
    endpoint: `card:${cardId}`,
    severity: "high",
    details: `Issuer reported a fraud-related decline: ${providerReason.slice(0, 120)}`,
  }).catch(() => {});

  try {
    await lifecycle.transition({
      cardId,
      action: "FREEZE",
      actorType: "FRAUD_ENGINE",
      actorId: "CARD_FAILURE_PROTECTION",
      reason: "FRAUD_ENGINE",
    });
    return true;
  } catch (err) {
    console.error(
      `[CardFailure] could not freeze ${cardId} after a fraud decline: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

export async function outstandingFailureFeesNgn(userId: string): Promise<number> {
  const rows = await db
    .select({ total: sql<string>`COALESCE(SUM(${cardFailures.outstandingFeeNgn}), 0)` })
    .from(cardFailures)
    .where(and(eq(cardFailures.userId, userId), isNull(cardFailures.recoveredAt)));
  return parseFloat(rows[0]?.total ?? "0") || 0;
}

export async function outstandingFailures(userId: string) {
  return db
    .select()
    .from(cardFailures)
    .where(
      and(
        eq(cardFailures.userId, userId),
        isNull(cardFailures.recoveredAt),
        sql`${cardFailures.outstandingFeeNgn} > 0`,
      ),
    )
    .orderBy(cardFailures.createdAt);
}

export async function recentFailures(cardId: string, limit = 20) {
  return db
    .select()
    .from(cardFailures)
    .where(eq(cardFailures.cardId, cardId))
    .orderBy(desc(cardFailures.createdAt))
    .limit(limit);
}

export async function resetConsecutiveDeclines(cardId: string): Promise<void> {
  try {
    await db
      .update(virtualCards)
      .set({ consecutiveDeclines: 0, declineReviewRequiredAt: null })
      .where(eq(virtualCards.cardId, cardId));
  } catch (err) {
    console.error(
      `[CardFailure] could not reset the decline streak on ${cardId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function cardsNeedingDeclineReview(limit = 100) {
  return db
    .select({
      cardId: virtualCards.cardId,
      userId: virtualCards.userId,
      status: virtualCards.status,
      freezeReason: virtualCards.freezeReason,
      consecutiveDeclines: virtualCards.consecutiveDeclines,
      reviewRequiredAt: virtualCards.declineReviewRequiredAt,
    })
    .from(virtualCards)
    .where(isNotNull(virtualCards.declineReviewRequiredAt))
    .orderBy(virtualCards.declineReviewRequiredAt)
    .limit(limit);
}
