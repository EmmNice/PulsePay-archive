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

export async function markVoucherTxProcessing(transactionId: number): Promise<void> {
  await db
    .update(transactions)
    .set({ status: "processing", reconciliationStatus: "REQUIRED" })
    .where(eq(transactions.id, transactionId));
}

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

export async function markVoucherTxException(
  transactionId: number,
  note: string,
): Promise<void> {
  await db
    .update(transactions)
    .set({ reconciliationStatus: "EXCEPTION", reconciliationNote: note.slice(0, 500) })
    .where(and(eq(transactions.id, transactionId), eq(transactions.status, "processing")));
}

export type VoucherSettlement =
  | { outcome: "issued"; providerStatus: string | null }
  | { outcome: "pending"; providerStatus: string | null; reason: string }
  | { outcome: "refunded"; refunded: boolean; reason: string }
  | { outcome: "held"; reason: string };

export async function applyVoucherVerdict(input: {
  classification: SuregiftsClassification;
  orderId: number;
  transactionId: number;
  userId: string;
  walletId: number | null;
  amountPaid: number;
  source: "purchase" | "sweep" | "webhook";
}): Promise<VoucherSettlement> {
  const { classification: c } = input;
  const providerStatus = c.order?.status ?? c.statusCode ?? null;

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
    await markVoucherFailed({
      orderId: input.orderId,
      providerStatus,
      failureReason: c.reason,
    });

    if (input.walletId === null) {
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
      severity: refunded ? undefined : "high",
      userId: input.userId,
      details:
        `${PULSEGIFTS_NAME} purchase on transaction ${input.transactionId} was not fulfilled ` +
        `(${input.source}). Refund ${refunded ? "succeeded" : "FAILED — MANUAL ACTION REQUIRED"}. ` +
        `${c.reason}`,
    }).catch(() => {});

    return { outcome: "refunded", refunded, reason: c.reason };
  }

  await bumpVoucherRequery({ orderId: input.orderId, providerStatus });
  return { outcome: "held", reason: c.reason };
}

function parseExpiry(raw: string | null | undefined): Date | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}
