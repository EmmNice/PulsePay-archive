import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";

import { cardFundingReconciliation, virtualCards } from "@workspace/db";

import * as cardAdapter from "../card_provider_adapter";
import { db } from "../db";
import { formatMoney } from "../moneyFormat";
import { notifyUser } from "../notifications/notifyUser";
import { matchesExactProviderTransactionId } from "../payment/providerTransactionId";
import { logSecurityEvent } from "../securityTelemetry";
import {
  classifyProviderFundingRecord,
  decideFundingAction,
  type ProviderFundingVerdict,
} from "./fundingVerdict";

export const FUNDING_SLA_MINUTES = 60;
export const NOT_FOUND_GRACE_MINUTES = 15;
const BACKOFF_MINUTES = [1, 5, 15, 30, 60];

function nextAttemptDelay(attempts: number): number {
  return BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length - 1)]!;
}

function autoRefundEnabled(): boolean {
  return (process.env.CARD_FUNDING_AUTO_REFUND ?? "true").trim().toLowerCase() !== "false";
}

async function executeAutoRefund(
  row: {
    id: number;
    userId: string;
    cardId: string;
    amountNgn: string | number | null;
    amount: string | number;
    currency: string;
  },
  evidence: string,
  summary: FundingReconcileSummary,
): Promise<void> {
  const amountNgn = Number(row.amountNgn);
  if (!Number.isFinite(amountNgn) || amountNgn <= 0) {
    console.error(`[CardFundRecon] ${row.id} auto-refund skipped: unusable naira amount ${row.amountNgn}`);
    return;
  }

  const [claimed] = await db
    .update(cardFundingReconciliation)
    .set({ status: "REFUNDING", updatedAt: new Date() })
    .where(
      and(
        eq(cardFundingReconciliation.id, row.id),
        eq(cardFundingReconciliation.status, "REFUND_REQUIRED"),
      ),
    )
    .returning({ id: cardFundingReconciliation.id });
  if (!claimed) return;

  let creditedTransactionId: number | null = null;

  try {
    const { storage } = await import("../storage");
    const wallet = await storage.getWallet(row.userId);
    if (!wallet) throw new Error(`no wallet for user ${row.userId}`);

    const credited = await storage.creditWallet(
      wallet.id,
      amountNgn,
      `Refund — card funding failed at issuer (${row.currency} ${row.amount}, card ···${String(row.cardId).slice(-4)})`,
      "reversal",
    );
    creditedTransactionId = Number(credited.transaction.id);

    await db
      .update(cardFundingReconciliation)
      .set({
        status: "REFUNDED",
        resolvedAt: new Date(),
        resolvedBy: "SYSTEM_AUTO_REFUND",
        resolutionNote:
          `${evidence}. Wallet credited back ₦${amountNgn.toFixed(2)} automatically ` +
          `via transaction ${credited.transaction.id}.`,
        updatedAt: new Date(),
      })
      .where(eq(cardFundingReconciliation.id, row.id));

    summary.autoRefunded += 1;
    console.log(
      `[CardFundRecon] ${row.id} AUTO-REFUNDED ₦${amountNgn.toFixed(2)} to wallet ${wallet.id} ` +
        `(tx ${credited.transaction.id}) — ${evidence}`,
    );

    void notifyUser({
      userId: row.userId,
      title: "Card funding refunded",
      body:
        `${formatMoney(amountNgn, "NGN")} has been credited back to your wallet because the ` +
        `funding could not be completed.`,
      type: "info",
      category: "MONEY",
      iconType: "wallet",
      channelId: "transactions",
      data: { url: "/wallet" },
      dedupeKey: `card-funding-auto-refunded:${row.id}`,
    });

    logSecurityEvent("card_funding_auto_refunded", {
      userId: row.userId,
      severity: "high",
      endpoint: "cards/fundingReconciler",
      details:
        `Card ${row.cardId}: ₦${amountNgn.toFixed(2)} returned to the customer's wallet ` +
        `automatically. ${evidence}. Reconciliation row ${row.id}, wallet transaction ` +
        `${credited.transaction.id}. No approval was required because the issuer positively ` +
        `identified the transaction and stated it FAILED.`,
    }).catch(() => {});
  } catch (err: any) {
    const detail = String(err?.message ?? err).slice(0, 300);
    summary.errors += 1;

    if (creditedTransactionId !== null) {
      await db
        .update(cardFundingReconciliation)
        .set({
          status: "REFUNDED",
          resolvedAt: new Date(),
          resolvedBy: "SYSTEM_AUTO_REFUND",
          resolutionNote:
            `${evidence}. Wallet credited back ₦${amountNgn.toFixed(2)} via transaction ` +
            `${creditedTransactionId}. NOTE: the bookkeeping update failed on the first attempt ` +
            `(${detail}) and was retried — the money was returned exactly once.`,
          lastError: detail,
          updatedAt: new Date(),
        })
        .where(eq(cardFundingReconciliation.id, row.id))
        .catch(() => {});

      console.error(
        `[CardFundRecon] ${row.id} AUTO-REFUND credited (tx ${creditedTransactionId}) but bookkeeping failed: ${detail}`,
      );
      logSecurityEvent("card_funding_auto_refund_bookkeeping_failed", {
        userId: row.userId,
        severity: "critical",
        endpoint: "cards/fundingReconciler",
        details:
          `Card ${row.cardId}: ₦${amountNgn.toFixed(2)} HAS BEEN RETURNED to the customer via wallet ` +
          `transaction ${creditedTransactionId}, but recording that on reconciliation row ${row.id} ` +
          `failed (${detail}). DO NOT REFUND THIS AGAIN — verify the wallet transaction and correct ` +
          `the row's status by hand if it is not already REFUNDED.`,
      }).catch(() => {});
      return;
    }

    await db
      .update(cardFundingReconciliation)
      .set({
        status: "REFUND_REQUIRED",
        lastError: detail,
        updatedAt: new Date(),
      })
      .where(eq(cardFundingReconciliation.id, row.id))
      .catch(() => {});
    console.error(
      `[CardFundRecon] ${row.id} AUTO-REFUND FAILED, released back to REFUND_REQUIRED: ${detail}`,
    );
    logSecurityEvent("card_funding_auto_refund_failed", {
      userId: row.userId,
      severity: "critical",
      endpoint: "cards/fundingReconciler",
      details:
        `Card ${row.cardId}: the automatic refund of ₦${amountNgn.toFixed(2)} FAILED ` +
        `(${detail}) and NO money moved. The row is back at REFUND_REQUIRED and ` +
        `the customer is still out of pocket — this needs a person.`,
    }).catch(() => {});
  }
}

export interface FundingReconcileSummary {
  examined: number;
  settled: number;
  refundRequired: number;
  autoRefunded: number;
  retried: number;
  escalated: number;
  errors: number;
}

async function verifyWithIssuer(row: {
  cardId: string;
  currency: string;
  provider: string | null;
  providerTransactionId: string | null;
  providerReference: string | null;
}): Promise<{ verdict: ProviderFundingVerdict; matchedOnProviderIdentifier: boolean; error?: string }> {
  const exactProviderTransactionId = row.providerTransactionId?.trim();
  if (!exactProviderTransactionId) {
    return { verdict: "UNKNOWN", matchedOnProviderIdentifier: false };
  }

  const currency = row.currency.toUpperCase() === "NGN" ? "NGN" : "USD";
  let history: any[];
  try {
    history = await cardAdapter.getCardTransactions(row.cardId, currency, row.provider);
  } catch (e: any) {
    return { verdict: "NETWORK_ERROR", matchedOnProviderIdentifier: false, error: e?.message };
  }

  const match = history.find((transaction) =>
    matchesExactProviderTransactionId(transaction, exactProviderTransactionId),
  );
  return {
    verdict: match ? classifyProviderFundingRecord(match) : "NOT_FOUND",
    matchedOnProviderIdentifier: true,
  };
}

export async function reconcileIndeterminateFundings(
  options: { force?: boolean; limit?: number } = {},
): Promise<FundingReconcileSummary> {
  const summary: FundingReconcileSummary = {
    examined: 0,
    settled: 0,
    refundRequired: 0,
    autoRefunded: 0,
    retried: 0,
    escalated: 0,
    errors: 0,
  };

  const due = await db
    .select()
    .from(cardFundingReconciliation)
    .where(
      and(
        inArray(cardFundingReconciliation.status, [...SWEEPABLE_STATUSES]),
        eq(cardFundingReconciliation.operationKind, "CUSTOMER_FUNDING"),
        options.force ? sql`true` : lte(cardFundingReconciliation.nextAttemptAt, new Date()),
      ),
    )
    .orderBy(cardFundingReconciliation.nextAttemptAt)
    .limit(options.limit ?? 50);

  for (const row of due) {
    summary.examined += 1;
    try {
      const [claimed] = await db
        .update(cardFundingReconciliation)
        .set({
          attempts: row.attempts + 1,
          lastCheckedAt: new Date(),
          nextAttemptAt: sql`now() + (${nextAttemptDelay(row.attempts + 1)} || ' minutes')::interval`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(cardFundingReconciliation.id, row.id),
            eq(cardFundingReconciliation.attempts, row.attempts),
          ),
        )
        .returning({ id: cardFundingReconciliation.id });
      if (!claimed) continue;

      const { verdict, matchedOnProviderIdentifier, error } = await verifyWithIssuer({
        cardId: row.cardId,
        currency: row.currency,
        provider: row.provider,
        providerTransactionId: row.providerTransactionId,
        providerReference: row.providerReference,
      });

      const ageMinutes = (Date.now() - new Date(row.createdAt).getTime()) / 60000;
      const decision = decideFundingAction({
        verdict,
        ageMinutes,
        slaMinutes: FUNDING_SLA_MINUTES,
        notFoundGraceMinutes: NOT_FOUND_GRACE_MINUTES,
        matchedOnProviderIdentifier,
      });

      const common = {
        providerVerdict: verdict,
        verdictReason: decision.reason,
        lastError: error ?? null,
        updatedAt: new Date(),
      };

      if (decision.action === "SETTLE_SUCCESS") {
        await db
          .update(cardFundingReconciliation)
          .set({ ...common, status: "SETTLED_SUCCESS", resolvedAt: new Date(), resolvedBy: "SYSTEM" })
          .where(eq(cardFundingReconciliation.id, row.id));
        summary.settled += 1;
        console.log(`[CardFundRecon] ${row.id} settled: the issuer confirms the funding applied`);

        void notifyUser({
          userId: row.userId,
          title: "Card funded",
          body:
            `${formatMoney(row.amountNgn, "NGN")} has been credited to your card. ` +
            `Your card balance is now up to date.`,
          type: "success",
          category: "MONEY",
          iconType: "card",
          channelId: "transactions",
          data: { url: "/cards" },
          dedupeKey: `card-funding-settled:${row.id}`,
        });
        continue;
      }

      if (decision.action === "FLAG_FOR_REFUND") {
        await db
          .update(cardFundingReconciliation)
          .set({ ...common, status: "REFUND_REQUIRED" })
          .where(eq(cardFundingReconciliation.id, row.id));
        summary.refundRequired += 1;
        logSecurityEvent("card_funding_refund_required", {
          userId: row.userId,
          severity: "critical",
          endpoint: "cards/fundingReconciler",
          details:
            `Card ${row.cardId}: ₦${row.amountNgn} was debited for ${row.amount} ${row.currency} and ` +
            `${decision.reason}. The wallet has NOT been credited — this needs an approved refund. ` +
            `Reconciliation row ${row.id}; wallet transaction ${row.walletTransactionId ?? "unknown"}.`,
        }).catch(() => {});
        console.error(`[CardFundRecon] ${row.id} REFUND REQUIRED: ${decision.reason}`);

        if (decision.autoRefundable && autoRefundEnabled()) {
          await executeAutoRefund(row, decision.reason, summary);
        }
        continue;
      }

      if (decision.action === "ESCALATE") {
        const alreadyBreached = row.slaBreachedAt !== null;
        await db
          .update(cardFundingReconciliation)
          .set({
            ...common,
            status: "NEEDS_REVIEW",
            slaBreachedAt: row.slaBreachedAt ?? new Date(),
          })
          .where(eq(cardFundingReconciliation.id, row.id));
        summary.escalated += 1;
        if (!alreadyBreached) {
          logSecurityEvent("card_funding_reconciliation_sla_breached", {
            userId: row.userId,
            severity: "high",
            endpoint: "cards/fundingReconciler",
            details:
              `Card ${row.cardId}: ₦${row.amountNgn} for ${row.amount} ${row.currency} has been ` +
              `unresolved for ${Math.floor(ageMinutes)} minutes. Issuer verdict: ${verdict}. ` +
              `${decision.reason}. No money has been moved.`,
          }).catch(() => {});
          console.error(`[CardFundRecon] ${row.id} passed its verdict target: ${decision.reason}`);
        }
        continue;
      }

      await db
        .update(cardFundingReconciliation)
        .set({ ...common, status: "PENDING" })
        .where(eq(cardFundingReconciliation.id, row.id));
      summary.retried += 1;
    } catch (e: any) {
      summary.errors += 1;
      console.error(`[CardFundRecon] error on row ${row.id}:`, e?.message);
    }
  }

  if (summary.examined > 0) {
    console.log(
      `[CardFundRecon] examined ${summary.examined}: settled ${summary.settled}, ` +
        `refund required ${summary.refundRequired} (auto-refunded ${summary.autoRefunded}), retried ${summary.retried}, ` +
        `escalated ${summary.escalated}, errors ${summary.errors}.`,
    );
  }
  return summary;
}

export type CardReconciliationOperationKind = "CUSTOMER_FUNDING" | "CARD_REFUND";

export const MANUAL_REVIEW_STATUS = "MANUAL_REVIEW";

export const SWEEPABLE_STATUSES = ["PENDING", "NEEDS_REVIEW"] as const;

export function initialReconciliationStatus(
  operationKind: CardReconciliationOperationKind,
): string {
  return operationKind === "CARD_REFUND" ? MANUAL_REVIEW_STATUS : "PENDING";
}

export async function recordIndeterminateFunding(
  input: {
    cardId: string;
    userId: string;
    provider: string | null;
    amount: number;
    currency: string;
    amountNgn: number | null;
    walletTransactionId: number | null;
    providerTransactionId: string | null;
    providerReference: string | null;
    providerStatusAtCall: string | null;
    reasonAtCall: string;
    operationKind?: CardReconciliationOperationKind;
    observationCardTransactionId?: number | null;
    sourceCardTransactionId?: number | null;
    requestedBy?: string | null;
    pendingFxSpreadNgn?: number | null;
  },
  executor?: any,
): Promise<{ id: number } | null> {
  const operationKind = input.operationKind ?? "CUSTOMER_FUNDING";

  const insert = async (exec: any): Promise<{ id: number } | null> => {
    const [row] = await exec
      .insert(cardFundingReconciliation)
      .values({
        cardId: input.cardId,
        userId: input.userId,
        provider: input.provider,
        operationKind,
        status: initialReconciliationStatus(operationKind),
        amount: String(input.amount),
        currency: input.currency,
        amountNgn: input.amountNgn == null ? null : String(input.amountNgn),
        walletTransactionId: input.walletTransactionId,
        observationCardTransactionId: input.observationCardTransactionId ?? null,
        sourceCardTransactionId: input.sourceCardTransactionId ?? null,
        requestedBy: input.requestedBy ?? null,
        pendingFxSpreadNgn:
          input.pendingFxSpreadNgn == null ? null : String(input.pendingFxSpreadNgn),
        providerTransactionId: input.providerTransactionId,
        providerReference: input.providerReference,
        providerStatusAtCall: input.providerStatusAtCall,
        reasonAtCall: input.reasonAtCall,
        nextAttemptAt: new Date(Date.now() + 60_000),
      })
      .onConflictDoNothing()
      .returning({ id: cardFundingReconciliation.id });
    return row ?? null;
  };

  if (executor) return insert(executor);

  try {
    return await insert(db);
  } catch (e: any) {
    console.error(`[CardFundRecon] could not record indeterminate funding for ${input.cardId}:`, e?.message);
    return null;
  }
}
