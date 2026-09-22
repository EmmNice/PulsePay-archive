/**
 * Turning a provider verdict into money and state — the only place that decides to refund.
 *
 * Shared by the purchase request and the reconciliation sweep, deliberately. When bills had two
 * copies of this decision they drifted: the reconciler refunded with a bare status write and left no
 * reason, so a customer refunded ten minutes later by a sweep had an unexplainable row while one
 * refunded during the request had a full note. One function, called from both, cannot drift.
 *
 * ## The rule the whole file exists to enforce
 *
 * A gift-card code is a bearer instrument. Once minted it is spendable whether or not we saw the
 * response, so the refund decision is not symmetric:
 *
 *   · Refunding a voucher that exists loses the money AND the voucher — unrecoverable.
 *   · Failing to refund a voucher that does not exist leaves the customer short until a human looks —
 *     recoverable, and visible in a queue.
 *
 * So refunds happen ONLY on `FAILED` and `NO_ATTEMPT`, the two verdicts where the provider has said
 * that nothing was minted. `PENDING` and `INDETERMINATE` never refund here, no matter how old.
 */
import { and, eq } from "drizzle-orm";
import { transactions } from "@workspace/db";

import { db } from "../db";
import { storage } from "../storage";
import { claimBillRefund } from "../bills/outcomeRecord";
import { isDuplicateRefund } from "../refundGuard";
import { logSecurityEvent } from "../securityTelemetry";
import type { SuregiftsClassification } from "../suregifts";
import { PULSEGIFTS_NAME } from "./brand";
import {
  bumpVoucherRequery,
  markVoucherFailed,
  markVoucherIssued,
  markVoucherRefunded,
} from "./store";

/**
 * Move the debit to `processing` — "we have taken the money and do not yet know the outcome".
 *
 * Called BEFORE the provider request, not after it. `debitWallet` writes `completed`, which is
 * truthful about the debit and wrong about the purchase, and if the process died between the debit and
 * the provider's answer a `completed` row would be swept by nothing: the customer would be charged,
 * hold no voucher, and appear in no queue. `processing` is the state every reconciler looks for.
 *
 * `billProvider` is left alone on purpose. It is the bill reconcilers' ownership predicate, and these
 * rows are not theirs — `type = 'voucher'` is outside `BILL_TYPES`, so claiming a bill provider here
 * would invite a bill sweep to adopt a row it cannot requery.
 */
export async function markVoucherTxProcessing(transactionId: number): Promise<void> {
  await db
    .update(transactions)
    .set({ status: "processing", reconciliationStatus: "REQUIRED" })
    .where(eq(transactions.id, transactionId));
}

/** The debit is final and the voucher is in hand. */
async function markVoucherTxCompleted(
  transactionId: number,
  providerStatus: string | null,
): Promise<void> {
  await db
    .update(transactions)
    .set({
      status: "completed",
      reconciliationStatus: "RESOLVED",
      ...(providerStatus ? { providerStatus } : {}),
    })
    .where(eq(transactions.id, transactionId));
}

/**
 * Return the money, exactly once, no matter how many paths decide to.
 *
 * Three independent guards, because the request, the sweep and a webhook can all reach this for the
 * same row at the same moment:
 *
 *  1. **`claimBillRefund({ fromStatus: "processing" })`** — `UPDATE … WHERE status = 'processing'
 *     RETURNING id`. Only one caller wins; the losers get `false` and must not credit. An
 *     unconditional status write here would silently delete the whole guarantee.
 *  2. **`gatewayReference: REFUND-<txId>`** — the partial unique index `uniq_bill_refund_ref` rejects a
 *     second credit at the database, which is what covers the case where a process dies after the claim
 *     but before the credit and a later pass re-claims it.
 *  3. **`isDuplicateRefund(err)`** — a unique violation means the money is already back, which is
 *     SUCCESS. Detected structurally rather than by message text: Drizzle wraps the driver error, so
 *     `err.message` is only "Failed query: insert into …" and the Postgres `23505` lives on `err.cause`.
 *
 * Returns whether the customer's money is back. A `false` is the one voucher outcome that leaves
 * somebody genuinely short, which is why the caller escalates it.
 */
export async function refundVoucherDebit(opts: {
  transactionId: number;
  walletId: number;
  amount: number;
  userId: string;
  reason: string;
  providerStatus: string | null;
}): Promise<boolean> {
  try {
    const claimed = await claimBillRefund({
      transactionId: opts.transactionId,
      provider: null,
      evidence: opts.providerStatus ?? undefined,
      note: opts.reason,
      fromStatus: "processing",
    });

    /*
     * Lost the race. Somebody else has already moved this row out of `processing` and is responsible
     * for the credit. Reporting success is correct — the question "is the customer's money back" is
     * answered yes by the winner.
     */
    if (!claimed) return true;

    await storage.creditWallet(
      opts.walletId,
      opts.amount,
      `Refund: ${PULSEGIFTS_NAME} purchase could not be completed`,
      "voucher_refund",
      { gatewayReference: `REFUND-${opts.transactionId}` },
    );
    return true;
  } catch (err: any) {
    if (isDuplicateRefund(err)) return true;
    console.error(
      `[Vouchers] REFUND FAILED for tx ${opts.transactionId} (wallet ${opts.walletId}, ` +
        `₦${opts.amount}) — MANUAL ACTION REQUIRED: ${String(err?.message ?? err)}`,
    );
    return false;
  }
}

/**
 * Flag a transaction as needing a person, without touching the money.
 *
 * `reconciliationStatus` is deliberately separate from `status`: the debit really is still
 * `processing`, and overwriting that to record "a human should look" would lose the fact that the
 * outcome is genuinely undecided. It also acts as the "already escalated" marker so the sweep alerts
 * once per row rather than on every pass, while still continuing to requery it.
 */
export async function markVoucherTxException(
  transactionId: number,
  note: string,
): Promise<void> {
  await db
    .update(transactions)
    .set({ reconciliationStatus: "EXCEPTION", reconciliationNote: note.slice(0, 500) })
    .where(and(eq(transactions.id, transactionId), eq(transactions.status, "processing")));
}

/** What the caller should tell the customer, and what it should do next. */
export type VoucherSettlement =
  /** A code is stored. Show it. */
  | { outcome: "issued"; providerStatus: string | null }
  /** Accepted and unfinished. Leave the money alone and let the sweep finish it. */
  | { outcome: "pending"; providerStatus: string | null; reason: string }
  /** Nothing was minted and the money has been dealt with. `refunded` says whether that succeeded. */
  | { outcome: "refunded"; refunded: boolean; reason: string }
  /** We cannot tell. Money stays put, a human is told. */
  | { outcome: "held"; reason: string };

/**
 * Apply a classification to a voucher order.
 *
 * `walletId` and `amountPaid` are required even on paths that will not refund, because the decision to
 * refund is made HERE — a caller that supplied them conditionally would be deciding the outcome before
 * this function saw the verdict.
 */
export async function applyVoucherVerdict(input: {
  classification: SuregiftsClassification;
  orderId: number;
  transactionId: number;
  userId: string;
  walletId: number | null;
  amountPaid: number;
  /** Where this came from, for the log line. */
  source: "purchase" | "sweep" | "webhook";
}): Promise<VoucherSettlement> {
  const { classification: c } = input;
  const providerStatus = c.order?.status ?? c.statusCode ?? null;

  /*
   * The float alarm fires before anything else, and independently of the refund below.
   *
   * It is not this customer's problem — it is every customer's problem, starting now. Logged rather
   * than thrown so the refund still happens for the person in front of us.
   */
  if (c.floatExhausted) {
    void logSecurityEvent("voucher_float_exhausted", {
      severity: "critical",
      userId: input.userId,
      details:
        `The gift-card float is empty, so no voucher can be issued to anyone until it is topped up. ` +
        `Triggered by ${input.source} on transaction ${input.transactionId}. ${c.reason}`,
    }).catch(() => {});
  }

  if (c.verdict === "ISSUED") {
    /*
     * The classifier guarantees at least one voucher with a code before returning ISSUED, but this
     * re-checks rather than indexing blindly: a `[0]` that turned out to be undefined would throw
     * AFTER the debit, on the one path where everything actually went right.
     */
    const voucher = (c.order?.vouchers ?? []).find((v) => !!v?.code);
    if (!voucher?.code) {
      await bumpVoucherRequery({ orderId: input.orderId, providerStatus });
      return {
        outcome: "held",
        reason: "Provider reported an issued order with no readable voucher code.",
      };
    }

    const stored = await markVoucherIssued({
      orderId: input.orderId,
      code: voucher.code,
      pin: voucher.pin ?? null,
      serial: voucher.serial !== null && voucher.serial !== undefined ? String(voucher.serial) : null,
      providerOrderNumber: c.order?.orderNumber ?? null,
      providerStatus,
      expiresAt: parseExpiry(voucher.expiryDate),
      faceValue: typeof voucher.value === "number" ? voucher.value : null,
    });

    /*
     * `stored === false` means another path already resolved this row. Not an error, and specifically
     * not a reason to write anything: the row is already `issued` with a code in it.
     */
    await markVoucherTxCompleted(input.transactionId, providerStatus);
    if (!stored) {
      console.log(
        `[Vouchers] order ${input.orderId} was already resolved by another path (${input.source}).`,
      );
    }
    return { outcome: "issued", providerStatus };
  }

  if (c.verdict === "PENDING") {
    await bumpVoucherRequery({ orderId: input.orderId, providerStatus });
    return { outcome: "pending", providerStatus, reason: c.reason };
  }

  if (c.verdict === "FAILED" || c.verdict === "NO_ATTEMPT") {
    /*
     * The only refunding branch. Both verdicts mean the provider is clear that nothing was minted —
     * FAILED because it said so about the order, NO_ATTEMPT because the request never became one.
     */
    await markVoucherFailed({
      orderId: input.orderId,
      providerStatus,
      failureReason: c.reason,
    });

    if (input.walletId === null) {
      /*
       * No wallet on the transaction: nothing to credit, and guessing one would be inventing a
       * destination for real money. Escalate instead.
       */
      void logSecurityEvent("voucher_auto_refunded", {
        severity: "high",
        userId: input.userId,
        details:
          `Voucher transaction ${input.transactionId} needs a refund but carries no source wallet, ` +
          `so it could not be returned automatically. MANUAL ACTION REQUIRED. ${c.reason}`,
      }).catch(() => {});
      return { outcome: "refunded", refunded: false, reason: c.reason };
    }

    const refunded = await refundVoucherDebit({
      transactionId: input.transactionId,
      walletId: input.walletId,
      amount: input.amountPaid,
      userId: input.userId,
      reason: c.reason,
      providerStatus,
    });

    if (refunded) await markVoucherRefunded({ orderId: input.orderId, providerStatus });

    void logSecurityEvent("voucher_auto_refunded", {
      /*
       * `low` when the money is back — self-correcting, nothing for a human to do. `high` when the
       * refund failed, which is the only variant that leaves a customer out of pocket.
       */
      severity: refunded ? undefined : "high",
      userId: input.userId,
      details:
        `${PULSEGIFTS_NAME} purchase on transaction ${input.transactionId} was not fulfilled ` +
        `(${input.source}). Refund ${refunded ? "succeeded" : "FAILED — MANUAL ACTION REQUIRED"}. ` +
        `${c.reason}`,
    }).catch(() => {});

    return { outcome: "refunded", refunded, reason: c.reason };
  }

  // INDETERMINATE. Deliberately does nothing to the money.
  await bumpVoucherRequery({ orderId: input.orderId, providerStatus });
  return { outcome: "held", reason: c.reason };
}

/**
 * The provider's expiry date, or null.
 *
 * Their own documentation says vouchers do not really expire — the date is extended by a year
 * automatically — so an unparseable value is stored as null rather than defended against. Guarding it
 * anyway because `new Date("nonsense")` is an Invalid Date, which Postgres rejects at insert time, and
 * that would fail the one write that must not fail: the one storing a voucher we have already paid for.
 */
function parseExpiry(raw: string | null | undefined): Date | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}
