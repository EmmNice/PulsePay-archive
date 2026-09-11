/**
 * A case that has already been refunded must never be paid a second time.
 *
 * ## The incident this exists to prevent, which happened
 *
 * Reported: *"a refund was made on a same ticket yesterday and today I did reconciliation and the
 * person was funded again — that should never happen. A same ticket that's reversed or refunded
 * should never receive another money on that same id ticket."*
 *
 * The money left twice by two different doors:
 *
 *   1. Yesterday, the transfer-refund path minted a reversal credit. That path is idempotent and
 *      always has been: the credit carries `XFER-REFUND-<transferId>` against a UNIQUE INDEX, so one
 *      transfer can mint exactly one reversal, however many times it is asked.
 *   2. Today, an operator opened the transaction trace and used *Force Reconcile / Refund*, which is
 *      a **manual balance adjustment** — `PATCH /api/admin/users/:userId/balance`, taking nothing but
 *      `{ amount, note }`.
 *
 * The second door bypasses the first door's lock completely, because it does not reference the
 * transaction, the transfer, or the case. It creates money from a free-text amount. There was no
 * mechanism anywhere that could notice the same complaint had already been settled — not a race, not
 * a missing transaction: simply nothing to compare against.
 *
 * ## What this module does
 *
 * Given the transaction an operator is acting on, it answers one question: **has a refund already
 * been issued for this?** It is deliberately a read-only advisory returning a reason, so the route
 * can refuse with something an operator can act on rather than a bare 409.
 *
 * Three independent signals, because the money can have gone back by any of three routes and an
 * operator looking at a trace cannot see all of them at once:
 *
 *   • **The transaction IS the refund.** The most common shape, and exactly the reported one: the
 *     operator was looking at the reversal itself. `XFER-REFUND-`/`REFUND-`/`VAULT-AF-` references
 *     are internal reconciliation keys minted only by refund paths, and a `reversal` type says the
 *     same thing. Crediting "the transaction on screen" here means paying the refund twice.
 *   • **A refund credit already exists for the same transfer.** `XFER-REFUND-<id>` is derivable, so
 *     an already-minted reversal is findable even when the operator is looking at the ORIGINAL debit
 *     rather than at the credit.
 *   • **A support case recorded a refund.** `support_tickets.refund_issued` is set when a case is
 *     resolved with a refunding outcome. That is the operator-facing record of "we gave this back",
 *     and it is the one a second operator on a second day would never think to check.
 *
 * ## What it deliberately does NOT do
 *
 * It does not move money, reverse anything, or write. It also does not attempt to be the only
 * control: the `XFER-REFUND-<id>` unique index stays exactly as it is. A uniqueness constraint in the
 * database is a stronger guarantee than any check-then-act, and this is the check that covers the
 * path that constraint cannot see.
 */
import { and, eq } from "drizzle-orm";
import { transactions, supportTickets } from "@workspace/db";

import { db } from "../db";

/** Why a further credit is refused, in terms an operator can check. */
export interface ExistingRefund {
  /** Which signal fired, for the audit line and the test. */
  kind: "transaction_is_refund" | "refund_credit_exists" | "case_refund_recorded";
  /** One sentence naming what was already paid, and when. */
  message: string;
}

/**
 * Internal reconciliation keys are minted ONLY by refund paths.
 *
 * Mirrors `transactions/customerFacing.ts` `isInternalReference`, which strips these from customer
 * view for the same underlying reason: they identify a credit that returned money rather than a
 * genuine provider reference.
 */
const REFUND_REFERENCE = /^(XFER-REFUND-|REFUND-|VAULT-AF-)/;

const when = (d: Date | null | undefined): string =>
  d ? new Date(d).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" }) : "an earlier date";

const naira = (v: unknown): string => `₦${Number(v ?? 0).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;

/**
 * Has money already been given back in respect of this transaction?
 *
 * `null` means no refund was found and the caller may proceed. Any non-null result is a refusal
 * reason. Errors are NOT swallowed: a check that silently returns "no refund found" when the database
 * is unreachable would be worse than no check, because it would read as a clean bill of health.
 */
export async function findExistingRefund(sourceTransactionId: number): Promise<ExistingRefund | null> {
  const [tx] = await db
    .select({
      id: transactions.id,
      type: transactions.type,
      amount: transactions.amount,
      createdAt: transactions.createdAt,
      walletRef: transactions.walletTransactionReference,
      gatewayRef: transactions.gatewayTransactionReference,
    })
    .from(transactions)
    .where(eq(transactions.id, sourceTransactionId));

  // Nothing to compare against. The caller decides whether an unknown id is itself a reason to stop.
  if (!tx) return null;

  // ── 1. The transaction on screen is itself the refund ──────────────────────
  const looksLikeRefund =
    REFUND_REFERENCE.test(String(tx.gatewayRef ?? "")) ||
    /reversal|refund/i.test(String(tx.type ?? ""));
  if (looksLikeRefund) {
    return {
      kind: "transaction_is_refund",
      message:
        `Transaction #${tx.id} IS the refund — ${naira(tx.amount)} was already returned on ` +
        `${when(tx.createdAt)}${tx.gatewayRef ? ` (${tx.gatewayRef})` : ""}. ` +
        `Crediting it again would pay the same money twice.`,
    };
  }

  // ── 2. A reversal credit already exists for the same transfer ──────────────
  /*
   * Reached when the operator is looking at the ORIGINAL debit rather than at the credit. The
   * reference is derivable from the transfer id, so the already-minted reversal is findable — which
   * is the whole reason that key is deterministic rather than random.
   */
  const transferId = parseTransferIdFromReference(tx.gatewayRef);
  if (transferId != null) {
    const [existing] = await db
      .select({ id: transactions.id, amount: transactions.amount, createdAt: transactions.createdAt })
      .from(transactions)
      .where(eq(transactions.gatewayTransactionReference, `XFER-REFUND-${transferId}`));
    if (existing) {
      return {
        kind: "refund_credit_exists",
        message:
          `A refund of ${naira(existing.amount)} was already credited for this transfer on ` +
          `${when(existing.createdAt)} (XFER-REFUND-${transferId}, transaction #${existing.id}).`,
      };
    }
  }

  // ── 3. A support case already recorded a refund for this transaction ───────
  const cases = await db
    .select({
      reference: supportTickets.reference,
      refundAmount: supportTickets.refundAmount,
      resolvedAt: supportTickets.resolvedAt,
    })
    .from(supportTickets)
    .where(and(eq(supportTickets.transactionId, sourceTransactionId), eq(supportTickets.refundIssued, true)));
  if (cases.length > 0) {
    const c = cases[0]!;
    return {
      kind: "case_refund_recorded",
      message:
        `Case ${c.reference} was already resolved with a refund` +
        `${c.refundAmount ? ` of ${naira(c.refundAmount)}` : ""} on ${when(c.resolvedAt)}. ` +
        `Paying again would settle the same complaint twice.`,
    };
  }

  return null;
}

/**
 * `PP-XFER-7` → 7. Null for anything that is not a bank transfer's own ledger reference.
 *
 * The exact prefix `transferLedgerReference` mints, anchored at both ends. Kept narrow on purpose: a
 * loose parse that pulled digits out of any reference would start matching unrelated keys and refuse
 * legitimate adjustments, which is its own kind of outage. Note `XFER-REFUND-7` deliberately does NOT
 * match — that is the refund credit, and it is caught by signal 1 above rather than here.
 */
export function parseTransferIdFromReference(reference: string | null | undefined): number | null {
  const m = /^PP-XFER-(\d+)$/.exec(String(reference ?? ""));
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isFinite(id) ? id : null;
}
