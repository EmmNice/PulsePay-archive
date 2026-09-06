/**
 * Recording a failed card authorisation, and deciding what follows from it.
 *
 * ```
 *   Swerv webhook → classify → determine billability → record (idempotently)
 *                 → charge the fee ONLY if confirmed billable
 *                 → count it ONLY if eligible AND billable
 *                 → freeze at the threshold
 * ```
 *
 * ## The three refusals this module is built around
 *
 * **It refuses to charge for a failure Swerv has not confirmed is billable.** Swerv
 * publishes a fee for failed card transactions; that is not the same as Swerv having
 * charged for *this* one. So billability comes from evidence in the event — a reported
 * charge, or a `card.charges` event — and `UNKNOWN` means no fee. An `UNKNOWN` that is
 * never confirmed costs the customer nothing, which is the correct direction to be wrong
 * in when the alternative is billing somebody for our own timeout.
 *
 * **It refuses to count unrelated failures towards a freeze.** A mistyped CVV, an
 * unsupported merchant and a network timeout are three different things, and none of
 * them is fixed by freezing the card. Only categories the operator has configured as
 * eligible *and* which are confirmed billable contribute.
 *
 * **It refuses to act twice on one event.** `UNIQUE (provider, provider_event_key)` on
 * `card_failures` is the mutex: the insert either creates the row or it does not, and
 * everything downstream — the fee, the counter, the freeze — happens only on the branch
 * that created it.
 *
 * ## Fees are charged from the wallet, or recorded as arrears
 *
 * The fee is a naira debit from the customer's main wallet, priced in USD at the
 * configured FX rate like every other card fee. If the wallet cannot cover it the fee
 * becomes `outstanding_fee_ngn` on the failure row rather than being dropped or
 * force-overdrawing the wallet — and `cards/feeRecovery.ts` settles it when the customer
 * next funds. That is also the exit from a threshold freeze.
 */

import { and, desc, eq, gte, isNull, or, sql } from "drizzle-orm";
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

export interface RecordFailureInput {
  cardId: string;
  provider: string;
  /** The provider's unique transaction id — the idempotency key. */
  providerEventKey: string;
  /**
   * The provider's `reference` for the declined transaction, when it differs from the key.
   *
   * Recorded for reconciliation against the provider's own records. It was originally stored
   * so that a `card.charges` event naming a reference could be matched back to this failure —
   * Swerv has since confirmed that no field on that event identifies the declined
   * transaction, so it is no longer a matching path. `confirmFailureBillable` still accepts
   * it, for the day Swerv exposes a genuine originating identifier.
   */
  providerReference?: string | null;
  /** The provider's own reason text. */
  providerReason?: string | null;
  amount?: number | null;
  currency?: string | null;
  merchantName?: string | null;
  /** `charges` from the transaction, when Swerv reported one. */
  providerCharges?: number | null;
  /** `charge_type` from a `card.charges` event, when this arrived via one. */
  chargeType?: string | null;
}

export interface RecordFailureResult {
  /** False when this event had already been recorded — nothing was re-applied. */
  recorded: boolean;
  category: FailureCategory;
  billability: Billability;
  counted: boolean;
  /** The customer fee charged in USD, or null when none was. */
  feeChargedUsd: number | null;
  /** Naira left owing because the wallet could not cover the fee. */
  outstandingNgn: number | null;
  /** True when this failure took the card over the threshold and froze it. */
  frozen: boolean;
  /** True when this was routed to security review rather than the counter. */
  securityReview: boolean;
  /** The message to show the customer. */
  customerMessage: string;
}

/**
 * Record one failure and apply its consequences.
 *
 * Idempotent on `(provider, providerEventKey)`. A duplicate returns
 * `recorded: false` with the original classification and applies nothing.
 */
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

  // A failure for a card PulsePay has never seen. Nothing to charge and nobody to tell.
  if (!card) return null;

  const policy = await cardFailurePolicy(db);
  const category = classifyFailureReason(input.providerReason);
  const billability = determineBillability(category, {
    providerCharges: input.providerCharges,
    chargeType: input.chargeType,
  });
  const action = actionFor(category, billability, policy.eligibleCategories);
  const counted = action === "COUNT_TOWARDS_FREEZE";

  /*
   * Claim the event before doing anything with consequences.
   *
   * `ON CONFLICT DO NOTHING ... RETURNING id` distinguishes "inserted" from "already
   * there" in one statement, so two concurrent deliveries of the same decline cannot
   * both go on to charge a fee.
   */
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
    // Already recorded. Report the classification without re-applying anything.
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

  // ── The fee, only when confirmed billable ────────────────────────────────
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
  }

  // ── Fraud goes straight to security review, not the counter ──────────────
  let securityReview = false;
  let frozen = false;

  if (action === "SECURITY_REVIEW") {
    securityReview = true;
    frozen = await freezeForSecurity(card.cardId, card.userId, input.providerReason ?? "");
  } else if (counted) {
    frozen = await applyProtectionThreshold({
      cardId: card.cardId,
      userId: card.userId,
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

/**
 * Promote a previously-unknown failure to billable, given an identifier for it.
 *
 * A decline arrives with no charge information and is recorded `UNKNOWN` — no fee. If the
 * provider later reports a decline fee **and names the transaction it belongs to**, this
 * applies the fee. Nothing is charged until that confirmation exists.
 *
 * ## Why this is currently unreachable for Swerv, and kept anyway
 *
 * Swerv confirmed on 2026-08-31 that `card.charges` carries no identifier for the declined
 * transaction — its `reference` and `id` describe the separate fee transaction taken from
 * PulsePay's business wallet. The webhook therefore only calls this when an explicitly
 * source-named field is present, which Swerv does not send yet but has said it intends to.
 *
 * Kept rather than deleted because the logic is correct and the payload is what is missing.
 * Deleting it would mean rebuilding the claim-and-charge semantics — the conditional UPDATE
 * that makes two charge events apply one fee — from scratch later. `providerEventKey` here
 * means "an identifier that genuinely names the declined transaction"; passing anything
 * weaker is the bug this function was almost the victim of.
 *
 * Idempotent: it only acts on a row whose billability is still `UNKNOWN`, and the
 * conditional UPDATE is the claim, so two charge events for one failure apply one fee.
 */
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
        /*
         * Either identifier, because a genuine originating id could arrive as either.
         *
         * This used to be justified by not knowing which identifier a `card.charges` event
         * would use to name the transaction it charged for. Swerv answered that on 2026-08-31
         * and the answer was **neither**: that event names only the separate fee transaction.
         * The unsafe part of the old design was upstream of here — the webhook passed that
         * fee reference in as `providerEventKey`, so this `or` could match an unrelated
         * failure and bill the wrong customer.
         *
         * The caller now only supplies an explicitly source-named identifier, so matching on
         * either is once again the right thing: whichever field Swerv eventually populates,
         * the promotion resolves without another release. What must never happen again is a
         * caller passing something weaker — see the note on this function.
         */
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
    await chargeFailedTransactionFee({
      failureId: row.id,
      userId: row.userId,
      cardId: row.cardId,
      feeUsd: policy.failedTxnFeeUsd,
    });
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
      policy,
    });
  }

  console.log(
    `[CardFailure] ${row.cardId} failure ${row.providerEventKey} promoted to BILLABLE ` +
      `(frozen=${frozen})`,
  );
  return { promoted: true, frozen };
}

/**
 * Take the fee from the customer's main wallet, or record it as arrears.
 *
 * Priced in USD and converted at the configured wholesale rate — the same
 * `ngnPerUsd`-style treatment `cards/fees.ts` gives the maintenance fee, and deliberately
 * WITHOUT the customer FX markup: the markup is our spread on a customer's own
 * conversion, and applying it to our own fee would be marking up our own price.
 *
 * The debit is a guarded conditional UPDATE, so the balance check and the debit are one
 * statement and cannot race. A wallet that cannot cover it is not overdrawn — the fee
 * becomes `outstanding_fee_ngn` for `cards/feeRecovery.ts`.
 */
async function chargeFailedTransactionFee(args: {
  failureId: number;
  userId: string;
  cardId: string;
  feeUsd: number;
}): Promise<{ chargedUsd: number | null; outstandingNgn: number | null }> {
  const fx = await getFxConfig(db);
  const feeNgn = parseFloat((args.feeUsd * fx.baseRate).toFixed(2));
  if (!(feeNgn > 0)) return { chargedUsd: null, outstandingNgn: null };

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
          // `fromWalletId` for a debit, matching the maintenance-fee cron. The ledger
          // has no `userId`; ownership is expressed through the wallet.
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
      return { chargedUsd: args.feeUsd, outstandingNgn: null };
    }
  } catch (err) {
    console.error(
      `[CardFailure] fee debit failed for ${args.cardId}: ` +
        `${err instanceof Error ? err.message : String(err)} — recording as outstanding`,
    );
  }

  // Could not collect now. Record it as owed rather than dropping it or overdrawing.
  await db
    .update(cardFailures)
    .set({ customerFeeUsd: args.feeUsd.toFixed(2), outstandingFeeNgn: feeNgn.toFixed(2) })
    .where(eq(cardFailures.id, args.failureId));

  return { chargedUsd: null, outstandingNgn: feeNgn };
}

/**
 * Count eligible billable failures inside the window and freeze at the threshold.
 *
 * The count is taken from the stored rows rather than an incrementing column, so it is
 * always consistent with the audit trail and a window change takes effect immediately
 * rather than needing a counter reset.
 */
async function applyProtectionThreshold(args: {
  cardId: string;
  userId: string;
  policy: Awaited<ReturnType<typeof cardFailurePolicy>>;
}): Promise<boolean> {
  const { cardId, policy } = args;
  if (policy.eligibleCategories.length === 0) return false;

  const since = new Date(Date.now() - policy.windowHours * 3600_000);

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
  if (total < policy.threshold) return false;

  /*
   * Freeze through the lifecycle state machine, not by writing the status.
   *
   * `transition` claims the pending state before calling the provider, records the
   * lifecycle event, and leaves the card unusable if the provider cannot be reached —
   * so a freeze we could not deliver never reads as a freeze that happened. Writing
   * `status: 'frozen'` directly is the exact bug that module exists to prevent.
   */
  try {
    const result = await lifecycle.transition({
      cardId,
      action: "FREEZE",
      actorType: "SYSTEM",
      actorId: "CARD_FAILURE_PROTECTION",
      reason: REPEATED_FAILURE_FREEZE_REASON,
    });
    console.warn(
      `[CardFailure] ${cardId} froze after ${total} eligible billable failures in ` +
        `${policy.windowHours}h (threshold ${policy.threshold}) — ${result.status}`,
    );

    /*
     * ── Tell the customer, which nothing did before ────────────────────────────
     *
     * A protective freeze made the card stop working and notified nobody. From the
     * customer's side that is indistinguishable from the card being broken: their
     * subscription fails, the merchant emails them about a payment problem, and PulsePay —
     * which caused it deliberately and for their benefit — said nothing.
     *
     * The message names the remedy rather than the mechanism. "Top up your card" is
     * actionable; "protective freeze triggered by three billable declines in a rolling
     * 24-hour window" is not, and the customer cannot do anything with the threshold.
     *
     * `security` channel rather than `transactions`: it is max-importance on Android, and a
     * card that has stopped working is worth interrupting for. `dedupeKey` is the freeze
     * itself, so the fourth and fifth declines in the same window cannot re-notify — the
     * card is already frozen and there is nothing new to say.
     *
     * Deliberately AFTER the freeze succeeded and inside the try: a notification telling
     * someone their card is paused, sent when the freeze did not actually take, is worse
     * than silence. `notifyUser` swallows its own delivery failures, and a push that cannot
     * be delivered must not make the freeze look like it failed — hence `.catch`.
     */
    await notifyUser({
      userId: args.userId,
      title: "Card paused",
      body:
        "Your card was paused after repeated failed payment attempts. " +
        "Top up your card balance to reactivate it.",
      type: "warning",
      channelId: "security",
      data: { url: "/cards" },
      dedupeKey: `card-protection-freeze:${cardId}:${result.status}:${since.toISOString().slice(0, 10)}`,
    }).catch((err) => {
      console.error(
        `[CardFailure] froze ${cardId} but could not notify ${args.userId}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    });

    return true;
  } catch (err) {
    // Already frozen, or terminated, or the provider refused. Not a reason to throw:
    // the failure itself is recorded, and the reconciler retries an unconfirmed freeze.
    console.error(
      `[CardFailure] could not freeze ${cardId} after reaching the threshold: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/**
 * A fraud-related decline: freeze immediately and raise a security event.
 *
 * Does not wait for a third strike, and is recorded with the fraud reason rather than the
 * repeated-failure one — because the two have different exits. Settling arrears clears a
 * threshold freeze; it must not clear this one.
 */
async function freezeForSecurity(
  cardId: string,
  userId: string,
  providerReason: string,
): Promise<boolean> {
  logSecurityEvent("card_fraud_decline", {
    userId,
    endpoint: `card:${cardId}`,
    severity: "high",
    // The provider's reason text, not the transaction detail — enough to triage without
    // copying merchant or card data into the security log.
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

// ── Reads, for the API and the recovery path ─────────────────────────────────

/** Total naira a user owes in unrecovered card failure fees. */
export async function outstandingFailureFeesNgn(userId: string): Promise<number> {
  const rows = await db
    .select({ total: sql<string>`COALESCE(SUM(${cardFailures.outstandingFeeNgn}), 0)` })
    .from(cardFailures)
    .where(and(eq(cardFailures.userId, userId), isNull(cardFailures.recoveredAt)));
  return parseFloat(rows[0]?.total ?? "0") || 0;
}

/** Unrecovered failure rows for a user, oldest first — the order they are settled in. */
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

/** Recent failures for one card, for the admin view and the customer's card history. */
export async function recentFailures(cardId: string, limit = 20) {
  return db
    .select()
    .from(cardFailures)
    .where(eq(cardFailures.cardId, cardId))
    .orderBy(desc(cardFailures.createdAt))
    .limit(limit);
}
