/**
 * Emitting an outbound webhook event.
 *
 * Called INSIDE the transaction that changes a payment's state, so an event is enqueued
 * atomically with the change that warrants it. That is the property that matters: there
 * is no credit without an enqueued event, and no event without a credit. Emitting in a
 * separate transaction afterwards would leave a window where a crash credits a merchant
 * and never tells them — the exact failure a webhook exists to prevent.
 *
 * WHAT IS AND IS NOT PROVIDER-NEUTRAL
 *
 *   The event a merchant receives says `payment.succeeded`, carries a PulsePay payment
 *   id, an amount in minor units, and a currency. It says nothing about Flutterwave —
 *   not the provider name, not `flw_ref`, not a provider transaction id. A merchant
 *   integrates against PulsePay, and a provider swap must not change a single byte of
 *   what they receive. `security-invariants.test.ts` enforces that this file names no
 *   provider.
 */
import { and, eq } from "drizzle-orm";
import type { CollectTx } from "../db/client.js";
import type { DataEnvironment } from "../config/env.js";
import { type CurrencyCode, fromStoredMinor } from "../money/index.js";
import { newPublicId } from "../db/ids.js";
import * as schema from "../db/schema/index.js";

/** The event types a merchant may subscribe to. Provider-neutral, PulsePay's vocabulary. */
export const WEBHOOK_EVENT_TYPES = [
  "payment.succeeded",
  "payment.failed",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

/** A subscription to every event type, so a merchant need not enumerate them. */
export const WILDCARD_EVENT = "*";

export interface EmitParams {
  readonly businessId: number;
  readonly environment: DataEnvironment;
  readonly eventType: WebhookEventType;
  readonly paymentId: number;
  readonly transactionId: number | null;
  /** The event body a merchant receives. Already provider-neutral by construction. */
  readonly payload: Record<string, unknown>;
  readonly now: Date;
}

/**
 * Build the canonical event body for a payment.
 *
 * Amounts are minor units — the same contract as the rest of the API, so a merchant
 * never meets a float. Nothing provider-specific is included.
 */
export function paymentEventPayload(input: {
  readonly eventType: WebhookEventType;
  readonly eventId: string;
  readonly paymentPublicId: string;
  readonly reference: string;
  readonly amountMinor: number;
  readonly currency: CurrencyCode;
  readonly status: string;
  readonly createdAt: Date;
}): Record<string, unknown> {
  return {
    id: input.eventId,
    type: input.eventType,
    createdAt: input.createdAt.toISOString(),
    data: {
      payment: {
        id: input.paymentPublicId,
        reference: input.reference,
        amount: fromStoredMinor(input.amountMinor, input.currency).minor,
        currency: input.currency,
        status: input.status,
      },
    },
  };
}

/**
 * Write the event and fan out one pending delivery per subscribed active endpoint.
 *
 * Runs on the caller's tenant transaction. A `pending` delivery with `nextRetryAt = now`
 * is what the dispatcher picks up; creating it here rather than dispatching inline keeps
 * the payment path free of an outbound HTTP call that a slow merchant endpoint could
 * otherwise stall.
 *
 * Returns the number of deliveries enqueued, which is zero when a merchant has no
 * endpoint subscribed — a normal state, not an error.
 */
export async function emitWebhookEvent(tx: CollectTx, params: EmitParams): Promise<number> {
  const eventPublicId = params.payload.id as string | undefined;

  const inserted = await tx
    .insert(schema.webhookEvents)
    .values({
      publicId: eventPublicId ?? newPublicId("webhookEvent"),
      businessId: params.businessId,
      environment: params.environment,
      eventType: params.eventType,
      payload: params.payload,
      paymentId: params.paymentId,
      transactionId: params.transactionId,
    })
    .returning({ id: schema.webhookEvents.id });

  const eventId = inserted[0]!.id;

  // Active endpoints for this tenant and environment. RLS scopes the read to the
  // business already; the environment predicate keeps a sandbox event off a live
  // endpoint and vice versa.
  const endpoints = await tx
    .select({
      id: schema.webhookEndpoints.id,
      enabledEvents: schema.webhookEndpoints.enabledEvents,
    })
    .from(schema.webhookEndpoints)
    .where(
      and(
        eq(schema.webhookEndpoints.businessId, params.businessId),
        eq(schema.webhookEndpoints.environment, params.environment),
        eq(schema.webhookEndpoints.isActive, true),
      ),
    );

  const subscribed = endpoints.filter(
    (endpoint) =>
      endpoint.enabledEvents.includes(params.eventType) ||
      endpoint.enabledEvents.includes(WILDCARD_EVENT),
  );

  for (const endpoint of subscribed) {
    await tx.insert(schema.webhookDeliveries).values({
      businessId: params.businessId,
      environment: params.environment,
      webhookEventId: eventId,
      webhookEndpointId: endpoint.id,
      attemptNo: 1,
      status: "pending",
      // Due immediately. The dispatcher, running out of band, picks it up on its next pass.
      nextRetryAt: params.now,
    });
  }

  return subscribed.length;
}
