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

/** Card statuses that cannot be funded at the issuer — a dead card has nowhere to receive money. */
const UNFUNDABLE_STATUSES = new Set(["terminated", "termination_pending"]);

/**
 * What this credit IS, recorded on the row for the display layer.
 *
 * `provider_event_type` remains `'FUNDING'` for both observations below, because that column is the
 * webhook-channel and uniqueness discriminator: the partial identity index and the funding
 * webhook's dedupe are keyed by it, and a refund arrives on exactly that channel. But a customer
 * must not be told a refund of a charge was a top-up they funded, so the operation kind is stated
 * separately here and read by `cards/transactionActivity.ts` — see `isCardRefundActivity`.
 */
const REFUND_PROVIDER_CATEGORY = "CARD_REFUND";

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

  const identity = fundingProviderIdentity({
    providerName: card.provider ?? "swerv",
    providerTransactionId: receipt.providerTransactionId,
    providerReference: receipt.providerReference,
  });
  if (!identity.providerTransactionId) {
    /*
     * ── Settled, unidentified: fail closed, but KEEP THE EVIDENCE ──────────────
     *
     * The issuer reported settlement, so releasing the original-charge claim would allow an
     * admin retry to fund the card twice. That claim stays, no relative balance is applied, and
     * the refund is reported as failed — none of that changes.
     *
     * What changes is what survives. This branch used to return here and the only durable fact
     * was `reversed_at`/`reversed_by` on the source charge: a settled credit at the issuer, its
     * reference and its reported status, all discarded, and ops told to "reconcile manually"
     * with nothing to reconcile against. So the evidence is written first, in ONE transaction:
     *
     *   (a) the typed funding observation, which `observeFundingTransaction` persists as PENDING
     *       and claims no balance for, exactly as the funding route's no-id branch does. A later
     *       webhook carrying the real transaction id can then be recognised instead of arriving
     *       as an unexplained credit;
     *   (b) a reconciliation row carrying the receipt, marked CARD_REFUND so the customer-funding
     *       sweep never applies a customer's verdict to it.
     *
     * Neither write is a claim about the money. The identity is still absent, and absent identity
     * still means "a person decides".
     *
     * ── The two writes are DELIBERATELY NOT ATOMIC, in this order ──────────────
     *
     * They used to share one transaction, and that coupled the more valuable record to the more
     * fragile one. The queue row needs columns added by `runCardReconciliationMigrations()`, and
     * `app.ts` deliberately catches a failure of that migration and boots past it — those tables
     * hold findings ABOUT money, so refusing to boot would turn a loss of visibility into an
     * outage. The consequence was that on an instance where the migration had not run, the queue
     * insert threw, the surrounding transaction rolled back, and the LEDGER OBSERVATION — the
     * record of a credit the issuer says it has already made — was discarded with it.
     *
     * So the observation commits first, on its own. It is safe alone: it claims no balance,
     * carries no transaction id, and is persisted PENDING, which is precisely the "we do not know
     * what this was" state. A queue row without it would be a pointer to nothing; the observation
     * without a queue row is still the fact that matters, and the alert below carries everything
     * the queue row would have said.
     */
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
          /*
           * PENDING, stated rather than inferred: without the issuer's transaction id this is a
           * confirmed-looking observation, not a settlement identity, and it must not read as one.
           */
          status: "PENDING",
          description: `Refund of tx #${tx.id} to card: ${reason}`,
          /* Reference only — evidence, never an idempotency key. */
          providerRef: identity.providerReference,
          /*
           * The display-layer discriminator. `provider_event_type` stays 'FUNDING' — it is the
           * webhook-channel and uniqueness discriminator — so without this the statement would
           * call an administrator's refund a top-up the customer had funded.
           */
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

    /*
     * Then the queue row, separately, so its failure cannot reach back and delete the observation.
     *
     * `db` is passed as the executor on purpose: that is the mode in which
     * `recordIndeterminateFunding` PROPAGATES its error instead of swallowing it, and this caller
     * needs the reason for the alert below. A null return is treated exactly like a throw — the
     * insert is `onConflictDoNothing()`, so null means the row silently did not appear, and a
     * silently dropped record of a settled-but-unidentified refund is the one outcome this whole
     * branch exists to prevent.
     */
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
          /* No naira leg: a refund to the card converts nothing and debits no wallet. */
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
      /*
       * Some part of the evidence did not persist. A settlement the issuer has already made must
       * not become invisible because a row could not be written, so the whole receipt goes into a
       * critical event — every field somebody would need to reconcile this by hand, in the alert
       * itself, rather than a pointer to a row that may not exist.
       *
       * The outcome is unchanged: still PROVIDER_ID_MISSING, still no balance, and the claim on
       * the source charge is still NOT released.
       */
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

  /*
   * The typed funding observation and immediate relative balance application are one transaction.
   * If the webhook won the same issuer-transaction claim first, this path records any missing
   * evidence but does not credit again.
   */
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
      /* Refund, not a customer top-up. See REFUND_PROVIDER_CATEGORY. */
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
