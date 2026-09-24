import type { Express, Request, Response } from "express";
import { and, eq, isNull, sql } from "drizzle-orm";
import { voucherWebhookEvents } from "@workspace/db";

import { db } from "../db";
import { isUniqueViolation } from "../idempotency";
import { logSecurityEvent } from "../securityTelemetry";
import { getOrder, redactOrder } from "../suregifts";
import { paymentConfig } from "../payment/config/PaymentConfig";
import {
  SUREGIFTS_SIGNATURE_HEADER,
  parseSuregiftsWebhook,
  suregiftsWebhookIdempotencyKey,
  verifySuregiftsWebhookSignature,
} from "../suregiftsWebhook";
import { applyVoucherVerdict } from "./settle";
import { findVoucherOrderByReference, recordVoucherBalance, walletIdForTransaction } from "./store";

export function registerVoucherWebhookRoute(app: Express): void {
  app.post("/api/webhooks/suregifts", async (req: Request, res: Response) => {
    const rawBody = (req as any).rawBody as Buffer | undefined;

    const verdict = verifySuregiftsWebhookSignature(
      rawBody,
      req.headers[SUREGIFTS_SIGNATURE_HEADER] as string | string[] | undefined,
    );

    if (!verdict.valid) {
      void logSecurityEvent("voucher_webhook_rejected", {
        severity: "high",
        endpoint: "/api/webhooks/suregifts",
        ipAddress: req.ip ?? null,
        details: `Unverified gift-card webhook refused: ${verdict.reason}`,
      }).catch(() => {});
      res.status(401).json({ error: "Invalid signature" });
      return;
    }

    const event = parseSuregiftsWebhook(rawBody!);
    if (!event) {
      res.status(200).json({ message: "Ignored" });
      return;
    }

    const key = suregiftsWebhookIdempotencyKey(event);

    const payload =
      event.type === "ORDER_UPDATED"
        ? redactOrder({
            orderNumber: event.orderNumber,
            reference: event.reference,
            status: event.status,
            vouchers: event.vouchers,
          })
        : {
            orderNumber: event.orderNumber,
            serialNumber: event.serialNumber,
            balance: event.balance,
            hasVoucherCode: !!event.voucherCode,
          };

    let eventRowId: number;
    try {
      const [row] = await db
        .insert(voucherWebhookEvents)
        .values({
          idempotencyKey: key,
          eventType: event.type,
          providerReference: event.type === "ORDER_UPDATED" ? event.reference : null,
          providerOrderNumber: event.orderNumber,
          orderStatus: event.type === "ORDER_UPDATED" ? event.status : null,
          payload: payload as Record<string, unknown>,
        })
        .returning({ id: voucherWebhookEvents.id });
      eventRowId = row.id;
    } catch (err: any) {
      if (isUniqueViolation(err)) {
        res.status(200).json({ message: "Already processed" });
        return;
      }
      console.error(`[VoucherWebhook] could not record event: ${String(err?.message ?? err)}`);
      res.status(500).json({ error: "Could not record event" });
      return;
    }

    res.status(200).json({ message: "Received" });

    void settle(eventRowId, event).catch((err: any) =>
      console.error(`[VoucherWebhook] settlement failed for event ${eventRowId}: ${String(err?.message ?? err)}`),
    );
  });
}

async function settle(
  eventRowId: number,
  event: NonNullable<ReturnType<typeof parseSuregiftsWebhook>>,
): Promise<void> {
  const finish = (outcome: string, voucherOrderId?: number) =>
    db
      .update(voucherWebhookEvents)
      .set({ outcome, processedAt: new Date(), ...(voucherOrderId ? { voucherOrderId } : {}) })
      .where(eq(voucherWebhookEvents.id, eventRowId))
      .catch(() => {});

  if (event.type === "VOUCHER_UPDATED") {
    await finish("recorded_balance_change");
    return;
  }

  if (!event.reference) {
    await finish("no_reference");
    return;
  }

  const order = await findVoucherOrderByReference(event.reference);
  if (!order) {
    console.warn(`[VoucherWebhook] event names an unknown reference; ignoring`);
    await finish("unknown_reference");
    return;
  }

  if (order.status !== "pending") {
    await finish("already_resolved", order.id);
    return;
  }

  if (!paymentConfig.suregifts.enabled) {
    await finish("provider_unconfigured", order.id);
    return;
  }

  const classification = await getOrder(order.providerReference);

  const settlement = await applyVoucherVerdict({
    classification,
    orderId: order.id,
    transactionId: order.transactionId,
    userId: order.userId,
    walletId: await walletIdForTransaction(order.transactionId),
    amountPaid: Number.parseFloat(order.amountPaid),
    source: "webhook",
  });

  console.log(`[VoucherWebhook] order ${order.id} → ${settlement.outcome}`);
  await finish(`settled_${settlement.outcome}`, order.id);
}

export async function refreshVoucherBalancesFromEvents(limit = 20): Promise<void> {
  if (!paymentConfig.suregifts.enabled) return;

  const pending = await db
    .select({
      id: voucherWebhookEvents.id,
      serialNumber: sql<string>`${voucherWebhookEvents.payload} ->> 'serialNumber'`,
      balance: sql<string>`${voucherWebhookEvents.payload} ->> 'balance'`,
    })
    .from(voucherWebhookEvents)
    .where(
      and(
        eq(voucherWebhookEvents.eventType, "VOUCHER_UPDATED"),
        eq(voucherWebhookEvents.outcome, "recorded_balance_change"),
        isNull(voucherWebhookEvents.voucherOrderId),
      ),
    )
    .limit(limit);

  for (const row of pending) {
    const serial = row.serialNumber?.trim();
    const balance = Number.parseFloat(row.balance ?? "");
    if (!serial || !Number.isFinite(balance) || balance < 0) {
      await db
        .update(voucherWebhookEvents)
        .set({ outcome: "balance_unusable", processedAt: new Date() })
        .where(eq(voucherWebhookEvents.id, row.id))
        .catch(() => {});
      continue;
    }

    const applied = await recordVoucherBalance({ serial, balance });
    await db
      .update(voucherWebhookEvents)
      .set({
        outcome: applied ? "balance_applied" : "balance_serial_unknown",
        processedAt: new Date(),
      })
      .where(eq(voucherWebhookEvents.id, row.id))
      .catch(() => {});
  }
}
