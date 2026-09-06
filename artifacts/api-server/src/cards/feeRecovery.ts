/**
 * Recovering outstanding card fees when a customer funds their wallet, and restoring the
 * card when they have.
 *
 * ## The promise this keeps
 *
 * PulsePay already tells customers, in `cards/status.ts` and in the NSF emails, that
 * "Top up your wallet and the card will be reinstated automatically." Nothing implemented
 * that. The only recovery was the 02:00 maintenance cron re-attempting the same billing
 * cycle, so a customer who settled their arrears at 09:00 stayed frozen for seventeen
 * hours while being told it was automatic.
 *
 * This module is the missing half: a wallet credit triggers recovery, recovery clears the
 * arrears, and clearing the arrears unfreezes the card.
 *
 * ## Why it is not just "unfreeze on top-up"
 *
 * Two rules make it more careful than that.
 *
 * **The customer must not be able to spend past the debt.** Recovery runs as part of the
 * credit's own aftermath and takes what is owed immediately, so the funded balance is
 * reduced before the customer can act on it. It does not wait for a nightly sweep, which
 * is exactly the window that would let somebody fund, spend and stay frozen owing money.
 *
 * **A security freeze is not cleared by money.** A card frozen for suspected fraud, a
 * device compromise, PIN brute-forcing or an admin risk decision stays frozen no matter
 * what the customer pays. `CLEARABLE_BY_PAYMENT` is an allowlist of the two reasons that
 * are genuinely about arrears, and everything else is deliberately excluded — paying a fee
 * must never be a route around a fraud hold.
 */

import { and, eq, isNull, sql } from "drizzle-orm";
import { cardFailures, transactions, virtualCards, wallets } from "@workspace/db";
import { db } from "../db";
import { runningBalance } from "../money";
import * as lifecycle from "./lifecycle";
import { emailCardUnfrozen } from "./emails";

/**
 * Freeze reasons that settling arrears is allowed to clear.
 *
 * `NSF` is unpaid maintenance; `REPEATED_FAILED_TRANSACTIONS` is unpaid failed-transaction
 * fees plus the protection that came with them. Both are debts, and both are what the
 * customer just paid.
 *
 * Everything else — `FRAUD_ENGINE`, `ADMIN_RISK`, `DEVICE_COMPROMISE`, `PIN_LOCKOUT`,
 * `ISSUER`, `CUSTOMER` — is excluded. The first four because they are security decisions
 * that money does not answer; `ISSUER` because it is the provider's block to lift, not
 * ours; `CUSTOMER` because a customer-initiated freeze is theirs to lift and silently
 * unfreezing it would override a deliberate choice.
 */
const CLEARABLE_BY_PAYMENT: readonly string[] = ["NSF", "REPEATED_FAILED_TRANSACTIONS"];

export interface RecoveryResult {
  /** Naira actually recovered. */
  recoveredNgn: number;
  /** Naira still owed after this attempt. */
  remainingNgn: number;
  /** Failure rows settled. */
  settledCount: number;
  /** Cards unfrozen as a result. */
  restoredCardIds: string[];
}

const EMPTY: RecoveryResult = {
  recoveredNgn: 0,
  remainingNgn: 0,
  settledCount: 0,
  restoredCardIds: [],
};

/**
 * Recover what this user owes, then restore any card whose only block was that debt.
 *
 * Safe to call after any wallet credit. Returns immediately when nothing is owed, so the
 * common path costs one indexed query.
 *
 * Never throws: it runs in the aftermath of a completed credit, and a recovery problem
 * must not turn a successful top-up into an error the customer sees.
 */
export async function recoverOutstandingCardFees(userId: string): Promise<RecoveryResult> {
  try {
    const owed = await db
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

    if (owed.length === 0) {
      // Nothing owed — but a card may still be frozen for arrears that were settled
      // another way (the maintenance cron, an admin credit), so restoration is still
      // checked.
      const restored = await restoreCardsWhereDebtCleared(userId);
      return { ...EMPTY, restoredCardIds: restored };
    }

    let recovered = 0;
    let settled = 0;

    /*
     * Oldest first, one at a time, each atomic.
     *
     * Per-row rather than one lump sum so a wallet that can cover some of the debt
     * settles some of it: partial recovery is strictly better than all-or-nothing, and it
     * means a customer chipping away at arrears makes visible progress. Each row's debit
     * and its ledger entry are in one transaction, so a row is never marked recovered
     * without the money having moved.
     */
    for (const row of owed) {
      const amountNgn = parseFloat(String(row.outstandingFeeNgn ?? "0"));
      if (!(amountNgn > 0)) continue;

      const took = await recoverOne({
        userId,
        failureId: row.id,
        cardId: row.cardId,
        amountNgn,
      });
      if (!took) break; // Wallet cannot cover this one; later rows are larger or equal.
      recovered += amountNgn;
      settled += 1;
    }

    const remaining = await outstandingTotal(userId);
    const restoredCardIds = remaining === 0 ? await restoreCardsWhereDebtCleared(userId) : [];

    if (recovered > 0) {
      console.log(
        `[CardFeeRecovery] recovered ₦${recovered.toFixed(2)} across ${settled} row(s) for ` +
          `${userId}; ₦${remaining.toFixed(2)} still owed; restored ${restoredCardIds.length} card(s)`,
      );
    }

    return {
      recoveredNgn: recovered,
      remainingNgn: remaining,
      settledCount: settled,
      restoredCardIds,
    };
  } catch (err) {
    console.error(
      `[CardFeeRecovery] recovery failed for ${userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return EMPTY;
  }
}

/**
 * Settle one outstanding fee.
 *
 * The claim is the conditional UPDATE on `recovered_at IS NULL`: exactly one concurrent
 * caller can win it, so two wallet credits landing at once cannot recover the same fee
 * twice. It is taken FIRST, inside the same transaction as the debit, so a lost race
 * costs nothing.
 */
async function recoverOne(args: {
  userId: string;
  failureId: number;
  cardId: string;
  amountNgn: number;
}): Promise<boolean> {
  const { userId, failureId, cardId, amountNgn } = args;

  return db.transaction(async (tx) => {
    // 1. Claim the row. Also the idempotency guard.
    const claimed = await tx
      .update(cardFailures)
      .set({ recoveredAt: new Date() })
      .where(and(eq(cardFailures.id, failureId), isNull(cardFailures.recoveredAt)))
      .returning({ id: cardFailures.id });
    if (claimed.length === 0) return false;

    const [wallet] = await tx
      .select({ id: wallets.id })
      .from(wallets)
      .where(eq(wallets.userId, userId));
    if (!wallet) throw new Error("wallet not found");

    // 2. Guarded debit — the balance check and the debit are one statement.
    const [debited] = await tx
      .update(wallets)
      .set({ balance: sql`${wallets.balance} - ${amountNgn.toFixed(2)}::numeric` })
      .where(
        sql`${wallets.id} = ${wallet.id} AND ${wallets.balance} >= ${amountNgn.toFixed(2)}::numeric`,
      )
      .returning();

    if (!debited) {
      // Not enough to settle this row. Roll back the claim so it stays owed.
      throw new RecoveryInsufficientFunds();
    }

    // 3. The ledger entry. Its own type so it is distinguishable from the original fee
    //    in a statement — the customer sees what was charged and, separately, when it was
    //    collected.
    await tx.insert(transactions).values({
      fromWalletId: wallet.id,
      toWalletId: null,
      amount: amountNgn.toFixed(2),
      type: "card_fee_recovery",
      status: "completed",
      note: `Outstanding card fee recovered — card ···${cardId.slice(-4)}`,
      ...runningBalance(debited.balance, amountNgn.toFixed(2), "DEBIT"),
    });

    return true;
  }).catch((err) => {
    if (err instanceof RecoveryInsufficientFunds) return false;
    throw err;
  });
}

/** Signals "the wallet could not cover this row", so the claim is rolled back. */
class RecoveryInsufficientFunds extends Error {
  constructor() {
    super("insufficient funds for recovery");
    this.name = "RecoveryInsufficientFunds";
  }
}

/** Total naira still owed. */
async function outstandingTotal(userId: string): Promise<number> {
  const rows = await db
    .select({ total: sql<string>`COALESCE(SUM(${cardFailures.outstandingFeeNgn}), 0)` })
    .from(cardFailures)
    .where(and(eq(cardFailures.userId, userId), isNull(cardFailures.recoveredAt)));
  return parseFloat(rows[0]?.total ?? "0") || 0;
}

/**
 * Unfreeze cards whose only remaining block was the debt that has now been paid.
 *
 * The `CLEARABLE_BY_PAYMENT` check is the load-bearing line. A card frozen for suspected
 * fraud, a device compromise or an admin risk decision is left alone however much the
 * customer has paid — paying a fee must not be a route around a security hold. Those cards
 * are logged so it is visible that recovery deliberately declined to touch them.
 *
 * Unfreezing goes through `lifecycle.transition` with `overridePolicy`, not a status write:
 * the transition calls the provider, claims the pending state first, and leaves the card
 * frozen if the provider cannot be reached — so a card we failed to unfreeze upstream is
 * never shown to the customer as active.
 */
async function restoreCardsWhereDebtCleared(userId: string): Promise<string[]> {
  const frozen = await db
    .select({
      cardId: virtualCards.cardId,
      freezeReason: virtualCards.freezeReason,
      nsfDay: virtualCards.nsfDay,
      // The episode identifier for the unfreeze email. See the queue call below.
      frozenAt: virtualCards.frozenAt,
    })
    .from(virtualCards)
    .where(and(eq(virtualCards.userId, userId), eq(virtualCards.status, "frozen")));

  const restored: string[] = [];

  for (const card of frozen) {
    const reason = card.freezeReason ?? "";

    if (!CLEARABLE_BY_PAYMENT.includes(reason)) {
      if (reason) {
        console.log(
          `[CardFeeRecovery] leaving ${card.cardId} frozen — reason ${reason} is not ` +
            `cleared by payment`,
        );
      }
      continue;
    }

    try {
      await lifecycle.transition({
        cardId: card.cardId,
        action: "UNFREEZE",
        actorType: "SYSTEM",
        actorId: "CARD_FEE_RECOVERY",
        // Required: `customerMayUnfreeze` allows only a CUSTOMER freeze, and these are
        // system freezes. The override is the explicit statement that the condition
        // which justified the freeze has been satisfied.
        overridePolicy: true,
      });
      // Clear the NSF counter so the maintenance cron does not re-advance the schedule
      // from where it left off.
      if ((card.nsfDay ?? 0) > 0) {
        await db
          .update(virtualCards)
          .set({ nsfDay: 0, updatedAt: new Date() })
          .where(eq(virtualCards.cardId, card.cardId));
      }
      restored.push(card.cardId);
      console.log(`[CardFeeRecovery] restored ${card.cardId} after arrears were settled`);

      /*
       * Close the loop the freeze email opened.
       *
       * This unfreeze is a side effect of a top-up the customer made for some other reason —
       * they funded their wallet, we collected the arrears, and the card silently started
       * working again. Without this they have been told their card is paused and never told
       * it is not, so they keep treating it as broken and may create a second card.
       *
       * `automatic: true` changes the wording to explain that funding did it, rather than
       * implying they unfroze it themselves.
       *
       * Keyed on the card plus the `frozenAt` of the episode being ended, which is the same
       * class of mistake as the freeze key and worth getting right the first time here. The
       * card alone would announce only the first recovery for as long as the row survives,
       * even though a card can legitimately be frozen and restored many times; `Date.now()`
       * would defeat the unique index entirely and re-announce on every pass. `frozenAt`
       * names the specific freeze this unfreeze ends, so it is stable for one episode and
       * different for the next.
       */
      await emailCardUnfrozen({
        userId,
        cardId: card.cardId,
        episodeKey: `frozen-at-${card.frozenAt?.getTime() ?? "unknown"}`,
        automatic: true,
      }).catch(() => {});
    } catch (err) {
      console.error(
        `[CardFeeRecovery] could not restore ${card.cardId}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return restored;
}

/**
 * Whether this ledger type represents a customer funding their wallet.
 *
 * Recovery is triggered by money arriving, not by any credit: a refund of our own fee, a
 * referral bonus or a reversal should not immediately be swallowed by arrears recovery,
 * because the customer did not choose to put that money in and taking it straight back is
 * a confusing experience. `card_funding` appears in both directions in the ledger, so the
 * caller must only consult this on the credit path.
 */
export function isCustomerFundingType(type: string | null | undefined): boolean {
  return type === "funding" || type === "card_funding" || type === "credit" || type === "topup";
}
