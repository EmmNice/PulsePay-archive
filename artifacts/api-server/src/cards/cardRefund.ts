/**
 * Refund a card transaction back onto the CARD, at the issuer (Swerv).
 *
 * ## Why this exists, distinct from `reverseCardTransaction`
 *
 * `cards/reversal.ts` credits the customer's WALLET (converting a USD spend back to naira at
 * the historical rate). That is the right destination for money that never truly reached the
 * card — a failed funding, an unbacked balance.
 *
 * But when a customer actually SPENT on the card and that spend has to be given back — a
 * duplicate charge, a merchant reversal, a wrong amount — the money belongs where it was spent:
 * on the CARD. Restoring it to the wallet instead quietly converts the customer's dollars to
 * naira and moves it somewhere they did not spend it from. This path instructs the issuer to
 * credit the card, so the refund "is actually received and updated by the provider", not merely
 * reflected on our side.
 *
 * ## How it stays safe
 *
 * - **One refund per transaction.** The original DEBIT/FEE is claimed with the same
 *   `reversed_at IS NULL` conditional UPDATE the wallet reversal uses, so two admins (or a
 *   double-click) cannot both refund it, and a wallet reversal and a card refund cannot both
 *   fire for the same charge.
 * - **The issuer is the source of truth.** We call `fundCardAtIssuer` (Swerv `POST /cards/{id}/fund`)
 *   and only record success once the adapter confirms settlement — it throws on a definite
 *   failure or an indeterminate response, and on either we RELEASE the claim so nothing is
 *   recorded as refunded that the issuer did not accept.
 * - **No double credit from the webhook.** The recorded CREDIT carries the issuer's
 *   `providerTransactionId` in `providerRef`, exactly as normal funding does, so the funding
 *   webhook that follows treats it as already recorded rather than adding the money again. The
 *   authoritative balance still arrives from the issuer via that webhook.
 *
 * This module moves money at the issuer; it must only be reached through the finance-gated,
 * idempotent, audited admin endpoint.
 */
import { and, eq, sql } from "drizzle-orm";
import { cardTransactions, virtualCards } from "@workspace/db";

import { db } from "../db";
import * as cardAdapter from "../card_provider_adapter";

export type CardRefundFailure =
  | { code: "NOT_FOUND" }
  | { code: "NOT_REFUNDABLE" }
  | { code: "ALREADY_REVERSED" }
  | { code: "CARD_NOT_FOUND" }
  | { code: "CARD_NOT_ACTIVE" }
  | { code: "PROVIDER_FAILED"; message: string };

export type CardRefundResult =
  | {
      ok: true;
      amount: number;
      currency: string;
      providerTransactionId: string | null;
      userId: string;
      cardId: string;
    }
  | { ok: false; failure: CardRefundFailure };

/** Card statuses that cannot be funded at the issuer — a dead card has nowhere to receive money. */
const UNFUNDABLE_STATUSES = new Set(["terminated", "termination_pending"]);

/**
 * Refund a card DEBIT or FEE back onto the card, via the issuer.
 *
 * Returns a typed failure rather than throwing for the expected cases (not refundable, already
 * refunded, dead card, issuer declined) so the route can map each to a clear message. Only an
 * unexpected bug throws.
 */
export async function refundCardTransactionToCard(params: {
  txId: number;
  adminId: string;
  reason: string;
}): Promise<CardRefundResult> {
  const { txId, adminId, reason } = params;

  const [tx] = await db.select().from(cardTransactions).where(eq(cardTransactions.id, txId));
  if (!tx) return { ok: false, failure: { code: "NOT_FOUND" } };
  // Only real outgoing money is refundable. A CREDIT/REVERSAL is not a charge to give back.
  if (tx.type !== "DEBIT" && tx.type !== "FEE") return { ok: false, failure: { code: "NOT_REFUNDABLE" } };
  if (tx.reversedAt) return { ok: false, failure: { code: "ALREADY_REVERSED" } };

  const [card] = await db
    .select({ cardId: virtualCards.cardId, status: virtualCards.status, provider: virtualCards.provider })
    .from(virtualCards)
    .where(eq(virtualCards.cardId, tx.cardId));
  if (!card) return { ok: false, failure: { code: "CARD_NOT_FOUND" } };
  if (UNFUNDABLE_STATUSES.has(String(card.status))) {
    // A terminated card cannot receive money at the issuer; a wallet reversal is the fallback.
    return { ok: false, failure: { code: "CARD_NOT_ACTIVE" } };
  }

  const amount = parseFloat(tx.amount);
  const currency = tx.currency === "USD" ? "USD" : "NGN";

  /*
   * Claim the original charge FIRST. The conditional `reversed_at IS NULL` UPDATE is the single
   * winner — a concurrent refund or a double-click sees zero rows and stops here, before any
   * money moves. The same claim is shared with the wallet reversal path, so a charge can be given
   * back exactly once, by exactly one route.
   */
  const [claim] = await db
    .update(cardTransactions)
    .set({ reversedAt: new Date(), reversedBy: adminId })
    .where(and(eq(cardTransactions.id, txId), sql`${cardTransactions.reversedAt} IS NULL`))
    .returning({ id: cardTransactions.id });
  if (!claim) return { ok: false, failure: { code: "ALREADY_REVERSED" } };

  /*
   * Instruct the issuer to credit the card. `fundCardAtIssuer` throws unless the issuer confirms
   * settlement (a definite decline or an indeterminate/transport response both throw). On either
   * we RELEASE the claim, so a charge is never left marked refunded when the issuer did not accept
   * it — the admin can retry, or fall back to a wallet reversal.
   */
  let receipt: Awaited<ReturnType<typeof cardAdapter.fundCardAtIssuer>>;
  try {
    receipt = await cardAdapter.fundCardAtIssuer({
      cardId: tx.cardId,
      amount,
      currency,
      issuedBy: card.provider,
    });
  } catch (err: any) {
    await db
      .update(cardTransactions)
      .set({ reversedAt: null, reversedBy: null })
      .where(eq(cardTransactions.id, txId));
    return {
      ok: false,
      failure: { code: "PROVIDER_FAILED", message: err?.message ?? "The card provider did not confirm the refund." },
    };
  }

  /*
   * Record the refund the way normal funding does: bump the stored balance for immediate display
   * AND carry the issuer's transaction id on the CREDIT row, so the funding webhook that Swerv
   * sends next dedupes on it instead of crediting the card a second time. The issuer's own figure
   * remains authoritative and arrives via that webhook.
   */
  await db.transaction(async (dtx) => {
    await dtx
      .update(virtualCards)
      .set({ balance: sql`${virtualCards.balance} + ${amount.toFixed(2)}::numeric` })
      .where(eq(virtualCards.cardId, tx.cardId));

    await dtx.insert(cardTransactions).values({
      cardId: tx.cardId,
      userId: tx.userId,
      amount: tx.amount,
      currency: tx.currency,
      type: "CREDIT",
      status: "SUCCESS",
      description: `Refund of tx #${tx.id} to card: ${reason}`,
      providerRef: receipt.providerTransactionId,
    });
  });

  return {
    ok: true,
    amount,
    currency,
    providerTransactionId: receipt.providerTransactionId,
    userId: tx.userId,
    cardId: tx.cardId,
  };
}
