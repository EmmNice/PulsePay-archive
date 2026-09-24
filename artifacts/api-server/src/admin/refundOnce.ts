import { and, eq } from "drizzle-orm";
import { transactions, supportTickets } from "@workspace/db";

import { db } from "../db";

export interface ExistingRefund {
  kind: "transaction_is_refund" | "refund_credit_exists" | "case_refund_recorded";
  message: string;
}

const REFUND_REFERENCE = /^(XFER-REFUND-|REFUND-|VAULT-AF-)/;

const when = (d: Date | null | undefined): string =>
  d ? new Date(d).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" }) : "an earlier date";

const naira = (v: unknown): string => `₦${Number(v ?? 0).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;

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

  if (!tx) return null;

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

export function parseTransferIdFromReference(reference: string | null | undefined): number | null {
  const m = /^PP-XFER-(\d+)$/.exec(String(reference ?? ""));
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isFinite(id) ? id : null;
}
