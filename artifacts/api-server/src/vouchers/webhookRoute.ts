/**
 * `POST /api/webhooks/suregifts` — the provider telling us an order finished.
 *
 * ## The design decision worth reading
 *
 * A verified webhook is treated as a **trigger, not as evidence**. Once the signature checks out and
 * the event is deduplicated, this route does NOT read the voucher code out of the payload. It looks the
 * order up by our own stored reference and **requeries the provider**, then acts on that answer.
 *
 * That costs one extra API call per delivery and buys something specific: the webhook body stops being
 * a channel for injecting state. If the signing secret ever leaks — a copy in a dashboard, a rotated
 * key that was pasted into a chat — an attacker with a valid signature could otherwise mark any order
 * COMPLETED and hand themselves a voucher code of their choosing, or mark a real order FAILED and
 * trigger a refund on a voucher they keep. With a requery, the worst a forged-but-signed event can do
 * is make us ask the provider a question we were going to ask anyway.
 *
 * It also collapses three code paths into one: the sweep, the purchase and this route all end up in
 * `applyVoucherVerdict` with a classification that came from the same place, so there is exactly one
 * definition of what a provider answer means.
 *
 * ## The order of operations is the security
 *
 *   1. Verify HMAC-SHA-512 over the RAW body. Fail → 401, and they do not retry a 401, which is right:
 *      a bad signature will not become good.
 *   2. Parse. Unknown event type → 200 and stop, so a future event we ignore is not retried five times.
 *   3. Claim the event by INSERTing its idempotency key. A unique violation means somebody already has
 *      it → 200. The database is the arbiter, not an in-process set, because two workers both answering
 *      "not seen" is the whole failure mode.
 *   4. Match the reference against a voucher order WE created. No match → 200, logged, and nothing
 *      written. An event naming an unknown reference must never be able to create a row.
 *   5. Requery, classify, settle.
 *
 * Nothing before step 5 can move money, and nothing at all can mark a voucher issued on the strength of
 * the request body.
 */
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
    /*
     * The RAW bytes, captured globally by the body parser in `app.ts`. The signature is computed over
     * exactly what was sent: `JSON.parse` then `JSON.stringify` changes key order, whitespace and
     * number formatting (`500.00` → `500`), so a re-serialised body never matches.
     */
    const rawBody = (req as any).rawBody as Buffer | undefined;

    const verdict = verifySuregiftsWebhookSignature(
      rawBody,
      req.headers[SUREGIFTS_SIGNATURE_HEADER] as string | string[] | undefined,
    );

    if (!verdict.valid) {
      /*
       * Logged as a security event rather than a warning. A stream of these is either a
       * misconfiguration or somebody probing the endpoint, and both are things an operator should be
       * able to see without reading application logs.
       */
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
      // An event type we do not handle, or an unreadable body. 200 so it is not retried five times.
      res.status(200).json({ message: "Ignored" });
      return;
    }

    const key = suregiftsWebhookIdempotencyKey(event);

    /*
     * Redacted BEFORE it is stored. This table is exactly the sort of thing exported wholesale during
     * an investigation, and a voucher code in it is the same leak as one in a log line.
     */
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
            // The provider masks the code in this event; it is dropped anyway rather than trusted.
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
        /*
         * Already claimed. Answer 200: the question "has this been handled" is yes, by whoever won the
         * insert. Returning an error would earn four more retries of an event we have processed.
         */
        res.status(200).json({ message: "Already processed" });
        return;
      }
      /*
       * The ledger write itself failed. 500, so they retry — processing an event we could not record
       * would leave a state change with no audit row, which is the pair this table exists to keep
       * together.
       */
      console.error(`[VoucherWebhook] could not record event: ${String(err?.message ?? err)}`);
      res.status(500).json({ error: "Could not record event" });
      return;
    }

    /*
     * Answer now, work after. Their guidance is a reply inside 2 seconds and a requery is a provider
     * round trip; a slow 200 is counted as a failure and retried, which would multiply the work rather
     * than complete it. The event is already durably claimed, so nothing is lost if this process dies
     * mid-settlement — the reconciliation sweep owns the row regardless.
     */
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
    /*
     * A balance change. It carries a serial and a masked code, neither of which identifies one of OUR
     * rows reliably, so it is recorded for the audit trail and the balance refresh sweep picks the
     * figure up from the provider. Deliberately not used to write a balance directly: a signed-but-
     * forged event could otherwise set any voucher's remaining balance to anything.
     */
    await finish("recorded_balance_change");
    return;
  }

  if (!event.reference) {
    await finish("no_reference");
    return;
  }

  const order = await findVoucherOrderByReference(event.reference);
  if (!order) {
    /*
     * An event naming a reference we never issued. Recorded and dropped — it must not be able to
     * create a voucher order, which is the difference between an audit trail and an injection point.
     */
    console.warn(`[VoucherWebhook] event names an unknown reference; ignoring`);
    await finish("unknown_reference");
    return;
  }

  if (order.status !== "pending") {
    // Already resolved by the purchase or the sweep. Nothing to do, and nothing to undo.
    await finish("already_resolved", order.id);
    return;
  }

  if (!paymentConfig.suregifts.enabled) {
    /*
     * We cannot requery without credentials, and the payload is not trusted as a substitute. Left for
     * the sweep rather than acted on half-informed.
     */
    await finish("provider_unconfigured", order.id);
    return;
  }

  /*
   * ── THE REQUERY IS THE EVIDENCE ───────────────────────────────────────────
   *
   * Not `event.vouchers`. See the file header: this is what stops a valid signature from being able to
   * inject a voucher code or force a refund.
   */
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

/**
 * Refresh the remaining balance on vouchers whose provider says it moved.
 *
 * Separate from the settlement above because it is not urgent and must not hold a webhook open: the
 * figure is only ever displayed, and the sweep can be late without anybody being charged wrongly.
 *
 * Exported for the scheduled pass — see `reconcile.ts`.
 */
export async function refreshVoucherBalancesFromEvents(limit = 20): Promise<void> {
  if (!paymentConfig.suregifts.enabled) return;

  /*
   * Only events we recorded as a balance change and have not yet turned into a stored figure. Joining
   * on the event rather than sweeping every issued voucher keeps this proportional to how much
   * redemption actually happened rather than to how many cards have ever been sold.
   */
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

    /*
     * Matched on the SERIAL, which is stored in plaintext precisely so a voucher can be identified
     * without decrypting its code. The balance figure comes from the event, but note what it can and
     * cannot do: a wrong balance shows a wrong number on a screen, and cannot move money or mark
     * anything issued. That is why this one is allowed to trust the payload where settlement is not.
     */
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
