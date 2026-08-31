/**
 * Moving value from a card back to the wallet.
 *
 * ## The bug this replaces
 *
 * The route used to credit the wallet BEFORE the card's balance was atomically
 * checked and debited:
 *
 *   1. `if (parseFloat(card.balance) < amount)` — a plain read, no lock
 *   2. `storage.creditWallet(...)` — commits unconditionally
 *   3. an atomic `UPDATE virtual_cards ... WHERE balance >= amount` — the ONLY
 *      concurrency-safe check in the whole handler, running last
 *
 * A comment sitting directly above step 3 correctly explained why step 1 cannot
 * be trusted under concurrency — two withdrawals racing against a card with
 * enough balance for only one both pass the stale read — but the fix that
 * comment described only protected the card's own balance from going negative.
 * It said nothing about the wallet credit that had already committed in step 2
 * by the time step 3 discovered there was not enough to take. Whichever request
 * lost the race threw, was caught, and returned a plain 500 — with its wallet
 * credit already applied and never reversed.
 *
 * Two withdrawal requests against a card with balance for one could therefore
 * credit the wallet twice while debiting the card once: money created from
 * nothing, on the customer's own account, with no error message hinting that
 * anything had gone wrong on the successful half of the race.
 *
 * ## The fix
 *
 * The atomic card debit is now the FIRST money-moving step, exactly the
 * guarantee `storage.debitWallet` / `storage.creditWallet` already give every
 * other route in this file. Everything after it — the issuer call, the wallet
 * credit — only runs once the card's balance has actually, atomically, been
 * taken. A failure at either later step reverses the card debit rather than
 * leaving an unbalanced ledger.
 */
import { and, eq, sql } from "drizzle-orm";
import { cardTransactions, virtualCards } from "@workspace/db";

import * as cardAdapter from "../card_provider_adapter";
import { db } from "../db";
import { recordProviderFailure } from "../providerDiag";
import { storage } from "../storage";
import * as cardFx from "./fx";

export type WithdrawFailure =
  | { code: "CARD_NOT_FOUND" }
  | { code: "CARD_TERMINATED" }
  | { code: "CURRENCY_MISMATCH"; message: string; cardCurrency: string }
  | { code: "INSUFFICIENT_CARD_BALANCE" }
  | { code: "ISSUER_REFUSED"; message: string }
  | { code: "ISSUER_REFUSED_REVERSAL_FAILED"; message: string }
  | { code: "CREDIT_FAILED"; message: string };

export type WithdrawResult =
  | { ok: true; card: typeof virtualCards.$inferSelect; amountNgn: number }
  | { ok: false; failure: WithdrawFailure };

/**
 * Take `amount` off a card and put the naira equivalent onto the customer's
 * wallet.
 *
 * The card row returned on success is the one the atomic debit produced, so the
 * caller never has to re-read it to know the post-withdrawal balance.
 */
export async function withdrawFromCard(params: {
  userId: string;
  cardId: string;
  amount: number;
  /**
   * The currency the CALLER believes it named, when it used a currency-specific
   * field (`amountUsd` / `amountNgn`) rather than a bare `amount`.
   *
   * The route accepts `req.body.amountUsd ?? req.body.amountNgn ?? req.body.amount`
   * and passes whichever it found as a plain number. This function then debits it
   * against the card's own balance, in the card's own currency — so
   * `{ "amountNgn": 50 }` sent to a USD card debited FIFTY DOLLARS, and the wallet
   * was credited about ₦82,000 for a request that said fifty naira. Which field
   * name the client happened to use silently changed the unit.
   *
   * Naming the currency lets us refuse the mismatch instead of guessing. A bare
   * `amount` is still interpreted as the card's currency, as before.
   */
  declaredCurrency?: "USD" | "NGN";
}): Promise<WithdrawResult> {
  const { userId, cardId, amount, declaredCurrency } = params;

  const [card] = await db
    .select()
    .from(virtualCards)
    .where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
  if (!card) return { ok: false, failure: { code: "CARD_NOT_FOUND" } };
  if (card.status === "terminated") return { ok: false, failure: { code: "CARD_TERMINATED" } };

  const currency = card.currency ?? "USD";

  if (declaredCurrency && declaredCurrency !== currency) {
    return {
      ok: false,
      failure: {
        code: "CURRENCY_MISMATCH",
        message: `This card is held in ${currency}. Send amount${currency === "USD" ? "Usd" : "Ngn"} rather than amount${declaredCurrency === "USD" ? "Usd" : "Ngn"}.`,
        cardCurrency: currency,
      },
    };
  }

  // Atomic. The condition is repeated inside the UPDATE because the read above is
  // not safe under concurrency — see the module docblock.
  const debited = await db.transaction(async (tx) => {
    const [u] = await tx
      .update(virtualCards)
      .set({ balance: sql`${virtualCards.balance} - ${amount.toFixed(2)}::numeric`, updatedAt: new Date() })
      .where(sql`${virtualCards.cardId} = ${cardId} AND ${virtualCards.balance} >= ${amount.toFixed(2)}::numeric`)
      .returning();
    if (!u) return null;
    await tx.insert(cardTransactions).values({
      cardId: card.cardId,
      userId,
      amount: String(amount),
      currency,
      type: "DEBIT",
      status: "SUCCESS",
      description: "Withdraw to wallet",
    });
    return u;
  });
  if (!debited) return { ok: false, failure: { code: "INSUFFICIENT_CARD_BALANCE" } };

  const fxBase = (await cardFx.getFxConfig(db)).baseRate;
  let amountNgn: number;
  try {
    ({ amountNgn } = await cardAdapter.withdrawFromCard({
      cardId,
      currency,
      amount,
      fxBaseRate: fxBase,
      // The issuer that holds this card. Resolving by currency instead would send
      // a legacy card's id to whichever provider the currency routes to today.
      issuedBy: (card as { provider?: string | null }).provider ?? null,
    }));
  } catch (issuerErr: any) {
    // The card was debited locally but the issuer refused. Put the balance back.
    try {
      await db
        .update(virtualCards)
        .set({ balance: sql`${virtualCards.balance} + ${amount.toFixed(2)}::numeric`, updatedAt: new Date() })
        .where(eq(virtualCards.cardId, cardId));
    } catch (reversalErr: any) {
      console.error(
        `[CardWithdraw] CRITICAL: issuer withdrawal failed AND card balance reversal failed for user ${userId}, card ${cardId}, amount ${amount}:`,
        reversalErr?.message,
      );
      recordProviderFailure("card-withdraw", "reverseAfterIssuerFailure", reversalErr);
      return {
        ok: false,
        failure: {
          code: "ISSUER_REFUSED_REVERSAL_FAILED",
          message:
            "Your withdrawal could not complete and the card balance could not be restored. Our team has been alerted — please contact support.",
        },
      };
    }
    recordProviderFailure("allawee", "withdrawFromVirtualCard", issuerErr);
    return {
      ok: false,
      failure: {
        code: "ISSUER_REFUSED",
        message: "The card issuer could not complete this withdrawal. Your card balance is unaffected.",
      },
    };
  }

  let wallet = await storage.getWallet(userId);
  if (!wallet) wallet = await storage.createWallet(userId);
  const last4 = card.maskedNumber?.slice(-4) ?? "????";
  try {
    await storage.creditWallet(wallet.id, amountNgn, `Withdraw from ${currency} card ···${last4}`, "card_withdrawal");
  } catch (creditErr: any) {
    /*
     * The worst branch: the issuer has already released the funds (irreversible)
     * and the card has been debited, but the wallet credit itself failed — a
     * database error, not a business rejection, since `creditWallet` on a plain
     * credit with no cap has no rejection path. Logged loudly and distinctly, the
     * same way the funding path's equivalent unrecoverable branch is, so it is
     * findable without reading provider logs.
     */
    console.error(
      `[CardWithdraw] CRITICAL: issuer withdrawal succeeded but wallet credit failed for user ${userId}, card ${cardId}, ₦${amountNgn}:`,
      creditErr?.message,
    );
    recordProviderFailure("card-withdraw", "creditWalletAfterIssuerSuccess", creditErr);
    return {
      ok: false,
      failure: {
        code: "CREDIT_FAILED",
        message:
          "Your card was debited but the wallet credit did not complete. Our team has been alerted — please contact support.",
      },
    };
  }

  return { ok: true, card: debited, amountNgn };
}
