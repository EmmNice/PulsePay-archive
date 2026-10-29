/**
 * Closing a bill the provider never gave a verdict on.
 *
 * The 9PSB reconciler deliberately never refunds an unresolved vend: the airtime may have landed.
 * After its SLA it flags the row `reconciliation_status = REQUIRED` and leaves `status = processing`.
 * Until now nothing could move such a row on, so the customer saw "processing" indefinitely.
 *
 * This is the human step. An admin who has confirmed the outcome with the provider records it:
 *   delivered  the service landed. Status becomes `completed`; no money moves.
 *   refund     it did not land. Status becomes `refunded` and the wallet is credited once
 *              (`REFUND-<id>` is unique, so a repeat cannot pay twice).
 *
 * The provider is asked one more time first. A definitive answer that contradicts the admin's
 * choice is refused, so a stale decision cannot refund a delivered vend or close a failed one.
 */
import { and, eq } from "drizzle-orm";
import { transactions } from "@workspace/db";
import { db } from "../db";
import { storage } from "../storage";
import { isDuplicateRefund } from "../refundGuard";
import { claimBillRefund } from "./outcomeRecord.js";
import { RECONCILIATION_RESOLVED } from "../migrate_reconciliation.js";

export const BILL_KINDS = ["airtime", "data", "electricity", "cable"] as const;
export type StuckBillOutcome = "delivered" | "refund";

export type ProviderVerdict = "SUCCESS" | "FAILED" | "UNRESOLVED";

export interface StuckBillDeps {
  requery(tx: { type: string; billProvider: string | null; reference: string }): Promise<{
    verdict: ProviderVerdict;
    raw: string;
  }>;
}

export type ResolveResult =
  | { ok: true; outcome: "completed" | "refunded"; providerSaid: string; refundCredited?: boolean }
  | { ok: false; status: number; code: string; message: string; providerSaid?: string };

/** Pure: may this admin decision stand against what the provider just said? */
export function decisionConflicts(outcome: StuckBillOutcome, verdict: ProviderVerdict): string | null {
  if (outcome === "refund" && verdict === "SUCCESS") {
    return "The provider now confirms this was delivered, so it cannot be refunded. Mark it delivered instead.";
  }
  if (outcome === "delivered" && verdict === "FAILED") {
    return "The provider now confirms this failed, so it cannot be marked delivered. Refund it instead.";
  }
  return null;
}

export async function resolveStuckBill(
  input: { transactionId: number; outcome: StuckBillOutcome; reason: string; adminEmail: string },
  deps: StuckBillDeps,
): Promise<ResolveResult> {
  const [tx] = await db.select().from(transactions).where(eq(transactions.id, input.transactionId));
  if (!tx || !(BILL_KINDS as readonly string[]).includes(String(tx.type))) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Bill payment not found." };
  }
  if (tx.status !== "processing") {
    return {
      ok: false,
      status: 409,
      code: "ALREADY_RESOLVED",
      message: `This payment is already ${tx.status}. Nothing was changed.`,
    };
  }

  const reference = String(tx.gatewayTransactionReference ?? "").trim();
  let providerSaid = "not asked (no provider reference)";
  if (reference) {
    try {
      const r = await deps.requery({ type: String(tx.type), billProvider: tx.billProvider ?? null, reference });
      providerSaid = r.raw || r.verdict;
      const conflict = decisionConflicts(input.outcome, r.verdict);
      if (conflict) {
        return { ok: false, status: 409, code: "PROVIDER_DISAGREES", message: conflict, providerSaid };
      }
    } catch (err: any) {
      providerSaid = `requery failed: ${String(err?.message ?? err).slice(0, 120)}`;
    }
  }

  const note =
    `Resolved by ${input.adminEmail} as ${input.outcome === "delivered" ? "DELIVERED" : "REFUNDED"}. ` +
    `Provider said: ${providerSaid}. Reason: ${input.reason}`.slice(0, 480);

  if (input.outcome === "delivered") {
    const done = await db
      .update(transactions)
      .set({ status: "completed", reconciliationStatus: RECONCILIATION_RESOLVED, reconciliationNote: note })
      .where(and(eq(transactions.id, tx.id), eq(transactions.status, "processing")))
      .returning({ id: transactions.id });
    if (!done.length) {
      return { ok: false, status: 409, code: "ALREADY_RESOLVED", message: "Another pass resolved this first." };
    }
    if (tx.type === "airtime" || tx.type === "data") {
      const { awardBillCashbackSafely } = await import("../cashback/engine.js");
      awardBillCashbackSafely(tx.id);
    }
    return { ok: true, outcome: "completed", providerSaid };
  }

  const claimed = await claimBillRefund({
    transactionId: tx.id,
    provider: tx.billProvider ?? null,
    evidence: `admin resolution; provider said ${providerSaid}`,
    note,
  });
  if (!claimed) {
    return { ok: false, status: 409, code: "ALREADY_RESOLVED", message: "Another pass resolved this first." };
  }
  // claimBillRefund keeps an existing note (COALESCE); record the decision explicitly.
  await db
    .update(transactions)
    .set({ reconciliationStatus: RECONCILIATION_RESOLVED, reconciliationNote: note })
    .where(eq(transactions.id, tx.id));

  let refundCredited = false;
  if (tx.fromWalletId) {
    try {
      await storage.creditWallet(
        Number(tx.fromWalletId),
        Number(tx.amount),
        `Refund: ${tx.type} #${tx.id} was not delivered`,
        "bill_refund",
        { gatewayReference: `REFUND-${tx.id}` },
      );
      refundCredited = true;
    } catch (err) {
      if (!isDuplicateRefund(err)) throw err;
    }
  }
  return { ok: true, outcome: "refunded", providerSaid, refundCredited };
}
