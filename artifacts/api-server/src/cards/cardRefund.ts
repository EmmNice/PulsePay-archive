import { and, eq, sql } from "drizzle-orm";
import { cardTransactions, virtualCards } from "@workspace/db";

import { db } from "../db";
import * as cardAdapter from "../card_provider_adapter";
import { formatMoney } from "../moneyFormat";
import { logSecurityEvent } from "../securityTelemetry";
import * as cardFundingReconciler from "./fundingReconciler";
import {
  fundingProviderIdentity,
  observeFundingTransaction,
} from "./fundingTransactionIdentity";

export type CardRefundFailure =
  | { code: "NOT_FOUND" }
  | { code: "NOT_REFUNDABLE" }
  | { code: "ALREADY_REVERSED" }
  | { code: "CARD_NOT_FOUND" }
  | { code: "CARD_NOT_ACTIVE" }
  | { code: "PROVIDER_ID_MISSING"; message: string }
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

const UNFUNDABLE_STATUSES = new Set(["terminated", "termination_pending"]);

const REFUND_PROVIDER_CATEGORY = "CARD_REFUND";

export async function refundCardTransactionToCard(params: {
  txId: number;
  adminId: string;
  reason: string;
}): Promise<CardRefundResult> {
  const { txId, adminId, reason } = params;

  const [tx] = await db.select().from(cardTransactions).where(eq(cardTransactions.id, txId));
  if (!tx) return { ok: false, failure: { code: "NOT_FOUND" } };
  if (tx.type !== "DEBIT" && tx.type !== "FEE") return { ok: false, failure: { code: "NOT_REFUNDABLE" } };
  if (tx.reversedAt) return { ok: false, failure: { code: "ALREADY_REVERSED" } };

  const [card] = await db
    .select({ cardId: virtualCards.cardId, status: virtualCards.status, provider: virtualCards.provider })
    .from(virtualCards)
    .where(eq(virtualCards.cardId, tx.cardId));
  if (!card) return { ok: false, failure: { code: "CARD_NOT_FOUND" } };
  if (UNFUNDABLE_STATUSES.has(String(card.status))) {
    return { ok: false, failure: { code: "CARD_NOT_ACTIVE" } };
  }

  const amount = parseFloat(tx.amount);
  const currency = tx.currency === "USD" ? "USD" : "NGN";

  const [claim] = await db
    .update(cardTransactions)
    .set({ reversedAt: new Date(), reversedBy: adminId })
    .where(and(eq(cardTransactions.id, txId), sql`${cardTransactions.reversedAt} IS NULL`))
    .returning({ id: cardTransactions.id });
  if (!claim) return { ok: false, failure: { code: "ALREADY_REVERSED" } };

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

  const identity = fundingProviderIdentity({
    providerName: card.provider ?? "swerv",
    providerTransactionId: receipt.providerTransactionId,
    providerReference: receipt.providerReference,
  });
  if (!identity.providerTransactionId) {
    let observationId: number | null = null;
    let observationError: any = null;
    try {
      const observed = await db.transaction((dtx) =>
        observeFundingTransaction(dtx, identity, {
          cardId: tx.cardId,
          userId: tx.userId,
          amount: tx.amount,
          currency: tx.currency,
          type: "CREDIT",
          status: "PENDING",
          description: `Refund of tx #${tx.id} to card: ${reason}`,
          providerRef: identity.providerReference,
          providerCategory: REFUND_PROVIDER_CATEGORY,
        }),
      );
      observationId = observed.id;
    } catch (err: any) {
      observationError = err;
      console.error(
        `[CardRefund] settled-without-id observation write failed for card ${tx.cardId}, tx #${tx.id}:`,
        err?.message,
      );
    }

    let queueRow: { id: number } | null = null;
    let queueError: any = null;
    try {
      queueRow = await cardFundingReconciler.recordIndeterminateFunding(
        {
          cardId: tx.cardId,
          userId: tx.userId,
          provider: card.provider ?? null,
          operationKind: "CARD_REFUND",
          amount,
          currency,
          amountNgn: null,
          walletTransactionId: null,
          observationCardTransactionId: observationId,
          sourceCardTransactionId: tx.id,
          requestedBy: adminId,
          providerTransactionId: null,
          providerReference: identity.providerReference,
          providerStatusAtCall: receipt.providerStatus ?? "SUCCESS_WITHOUT_TRANSACTION_ID",
          reasonAtCall:
            `Admin refund of card transaction #${tx.id} (${reason}) settled at the issuer ` +
            `without a transaction id. The source charge remains claimed and must NOT be retried.`,
          pendingFxSpreadNgn: null,
        },
        db,
      );
    } catch (err: any) {
      queueError = err;
    }

    if (!observationId || !queueRow) {
      const queueFailure = queueError
        ? `the reconciliation queue row could NOT be written (${queueError?.message ?? "unknown error"})`
        : queueRow
          ? "the reconciliation queue row was written"
          : "the reconciliation queue row was silently NOT recorded (insert conflict or no-op)";
      const observationState = observationId
        ? `The ledger observation IS recorded as card transaction #${observationId} (PENDING, no ` +
          `transaction id, no balance applied)`
        : `The ledger observation could NOT be written either ` +
          `(${observationError?.message ?? "unknown error"})`;

      logSecurityEvent("card_funding_indeterminate", {
        userId: tx.userId,
        severity: "critical",
        endpoint: "cards/cardRefund",
        details:
          `Card ${tx.cardId}: an ADMIN REFUND of ${formatMoney(amount, currency)} was reported ` +
          `SETTLED by the issuer without a transaction id, and ${queueFailure}. ` +
          `${observationState}. ` +
          `Source card transaction #${tx.id}; requested by ${adminId}; reason "${reason}". ` +
          `Provider ${card.provider ?? "unknown"}; provider reference ` +
          `${identity.providerReference ?? "none"}; provider status ` +
          `${receipt.providerStatus ?? "none reported"}. ` +
          `The source charge REMAINS CLAIMED and must not be retried, and the card balance was ` +
          `not changed. Reconcile against issuer evidence by hand.`,
      }).catch(() => {});
      console.error(
        `[CardRefund] settled-without-id evidence incomplete for card ${tx.cardId}, tx #${tx.id}: ` +
          `${queueFailure}; ${observationState}`,
      );
    }

    return {
      ok: false,
      failure: {
        code: "PROVIDER_ID_MISSING",
        message:
          "The card provider reported the refund as settled without a transaction id. " +
          "The charge remains claimed for manual reconciliation and must not be retried.",
      },
    };
  }

  await db.transaction(async (dtx) => {
    const observed = await observeFundingTransaction(dtx, identity, {
      cardId: tx.cardId,
      userId: tx.userId,
      amount: tx.amount,
      currency: tx.currency,
      type: "CREDIT",
      status: "SUCCESS",
      description: `Refund of tx #${tx.id} to card: ${reason}`,
      providerRef: identity.providerTransactionId,
      providerCategory: REFUND_PROVIDER_CATEGORY,
    });

    if (observed.balanceApplicationClaimed) {
      const [applied] = await dtx
        .update(virtualCards)
        .set({ balance: sql`${virtualCards.balance} + ${amount.toFixed(2)}::numeric` })
        .where(eq(virtualCards.cardId, tx.cardId))
        .returning({ id: virtualCards.id });
      if (!applied) throw new Error("Refunded card disappeared while applying its balance");
    }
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
