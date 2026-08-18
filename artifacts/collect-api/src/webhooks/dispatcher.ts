/**
 * The webhook dispatcher.
 *
 * A scheduled sweep, out of band from the payment path on purpose: a slow or dead
 * merchant endpoint must never delay a payment, so the payment transaction only ENQUEUES
 * a delivery and this does the sending. It is the outbound mirror of the expiry sweep.
 *
 * ONE ROW PER ATTEMPT
 *
 *   Each attempt is its own `webhook_deliveries` row (`attempt_no` 1, 2, 3, …), so the
 *   full history of what we sent and what the merchant returned is a query, not a guess.
 *   A retry does not mutate the failed attempt; it records the failure and enqueues the
 *   next attempt with a later `next_retry_at`. `succeeded` and `exhausted` are terminal
 *   and enqueue nothing further.
 *
 * WHY THE ENDPOINT'S CONSECUTIVE-FAILURE COUNT IS HERE, NOT ON THE DELIVERY
 *
 *   A single event's delivery exhausting tells us that event failed. An endpoint failing
 *   CONSECUTIVELY across events tells us the endpoint is gone, which is a different fact
 *   and the one that should disable it. So the count lives on the endpoint, is reset by
 *   any success, and disables the endpoint when it crosses the threshold — at which point
 *   its still-pending deliveries are retired rather than attempted, because there is
 *   nothing left to deliver to.
 */
import { and, asc, eq, lte, sql } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";
import type { DataEnvironment } from "../config/env.js";
import { decryptSecret } from "../crypto/secrets.js";
import * as schema from "../db/schema/index.js";
import { classifyDelivery, nextRetryAt, shouldAutoDisable } from "./policy.js";
import { signWebhook } from "./signing.js";
import type { WebhookTransport } from "./transport.js";

export interface DispatcherDeps {
  readonly db: CollectDatabase;
  readonly transport: WebhookTransport;
  readonly encryptionKey: Buffer;
  readonly now: () => Date;
  /** [0,1) for retry jitter. `Math.random` in production, fixed in tests. */
  readonly jitter?: () => number;
  readonly timeoutMs?: number;
}

export interface DispatchSummary {
  readonly attempted: number;
  readonly delivered: number;
  readonly retried: number;
  readonly exhausted: number;
  readonly skippedDisabled: number;
}

interface DueRow {
  deliveryId: number;
  businessId: number;
  environment: DataEnvironment;
  attemptNo: number;
  eventId: number;
  eventPublicId: string;
  eventType: string;
  payload: unknown;
  endpointId: number;
  endpointUrl: string;
  signingSecretEnc: Buffer;
  endpointActive: boolean;
  consecutiveFailures: number;
}

/**
 * Run one pass over due deliveries.
 *
 * Service-scoped: the sweep spans every merchant, and a per-tenant scan would need a
 * merchant list before it could find the work. Each delivery is then handled on its own,
 * so one slow endpoint delays only its own row.
 */
export async function dispatchDueWebhooks(
  deps: DispatcherDeps,
  limit = 100,
): Promise<DispatchSummary> {
  const now = deps.now();
  const jitter = deps.jitter ?? Math.random;
  const timeoutMs = deps.timeoutMs ?? 10_000;

  const due = await deps.db.withService(async ({ tx }) => {
    return (await tx
      .select({
        deliveryId: schema.webhookDeliveries.id,
        businessId: schema.webhookDeliveries.businessId,
        environment: schema.webhookDeliveries.environment,
        attemptNo: schema.webhookDeliveries.attemptNo,
        eventId: schema.webhookEvents.id,
        eventPublicId: schema.webhookEvents.publicId,
        eventType: schema.webhookEvents.eventType,
        payload: schema.webhookEvents.payload,
        endpointId: schema.webhookEndpoints.id,
        endpointUrl: schema.webhookEndpoints.url,
        signingSecretEnc: schema.webhookEndpoints.signingSecretEnc,
        endpointActive: schema.webhookEndpoints.isActive,
        consecutiveFailures: schema.webhookEndpoints.consecutiveFailures,
      })
      .from(schema.webhookDeliveries)
      .innerJoin(
        schema.webhookEvents,
        eq(schema.webhookEvents.id, schema.webhookDeliveries.webhookEventId),
      )
      .innerJoin(
        schema.webhookEndpoints,
        eq(schema.webhookEndpoints.id, schema.webhookDeliveries.webhookEndpointId),
      )
      .where(
        and(
          eq(schema.webhookDeliveries.status, "pending"),
          lte(schema.webhookDeliveries.nextRetryAt, now),
        ),
      )
      .orderBy(asc(schema.webhookDeliveries.nextRetryAt))
      .limit(limit)) as DueRow[];
  });

  let delivered = 0;
  let retried = 0;
  let exhausted = 0;
  let skippedDisabled = 0;

  for (const row of due) {
    if (!row.endpointActive) {
      /*
       * The endpoint was disabled after this delivery was enqueued. There is nothing to
       * deliver to, so the pending row is retired as exhausted rather than attempted —
       * leaving it pending would have the dispatcher pick it up every pass forever.
       */
      await markExhausted(deps, row.deliveryId, "The endpoint was disabled before delivery.");
      skippedDisabled += 1;
      continue;
    }

    const secret = decryptSecret(row.signingSecretEnc, "webhook_signing_secret", deps.encryptionKey);
    const body = JSON.stringify(row.payload);
    const signed = signWebhook({
      secret,
      body,
      eventId: row.eventPublicId,
      eventType: row.eventType,
      timestampSeconds: Math.floor(now.getTime() / 1000),
    });

    const response = await deps.transport.send({
      url: row.endpointUrl,
      headers: signed.headers,
      body: signed.body,
      timeoutMs,
    });

    const classification = classifyDelivery(response.status, row.attemptNo);

    if (classification.kind === "delivered") {
      await recordDelivered(deps, row, response);
      delivered += 1;
      continue;
    }

    if (classification.kind === "exhausted") {
      await recordFailedAttempt(deps, row, response, "exhausted", classification.reason);
      exhausted += 1;
      continue;
    }

    // Retry: record this attempt as failed and enqueue the next one, later.
    await recordFailedAttempt(deps, row, response, "retry", null);
    retried += 1;
  }

  return { attempted: due.length, delivered, retried, exhausted, skippedDisabled };
}

async function recordDelivered(
  deps: DispatcherDeps,
  row: DueRow,
  response: { status: number | null; bodyExcerpt: string | null; durationMs: number },
): Promise<void> {
  await deps.db.withService(async ({ tx }) => {
    await tx
      .update(schema.webhookDeliveries)
      .set({
        status: "succeeded",
        responseStatus: response.status,
        responseBodyExcerpt: response.bodyExcerpt,
        durationMs: response.durationMs,
        deliveredAt: deps.now(),
      })
      .where(eq(schema.webhookDeliveries.id, row.deliveryId));

    // Any success resets the run of consecutive failures — that is what makes the
    // auto-disable count "consecutive" rather than "total".
    await tx
      .update(schema.webhookEndpoints)
      .set({ consecutiveFailures: 0, updatedAt: deps.now() })
      .where(eq(schema.webhookEndpoints.id, row.endpointId));
  });
}

async function recordFailedAttempt(
  deps: DispatcherDeps,
  row: DueRow,
  response: { status: number | null; bodyExcerpt: string | null; durationMs: number; error: string | null },
  outcome: "retry" | "exhausted",
  exhaustReason: string | null,
): Promise<void> {
  const jitter = (deps.jitter ?? Math.random)();
  await deps.db.withService(async ({ tx }) => {
    // This attempt becomes terminal: `failed` if another attempt will follow, `exhausted`
    // if this was the last. The distinction lets a merchant tell "we kept trying" from
    // "we gave up".
    await tx
      .update(schema.webhookDeliveries)
      .set({
        status: outcome === "exhausted" ? "exhausted" : "failed",
        responseStatus: response.status,
        responseBodyExcerpt: response.bodyExcerpt,
        durationMs: response.durationMs,
        error: exhaustReason ?? response.error,
      })
      .where(eq(schema.webhookDeliveries.id, row.deliveryId));

    if (outcome === "retry") {
      await tx.insert(schema.webhookDeliveries).values({
        businessId: row.businessId,
        environment: row.environment,
        webhookEventId: row.eventId,
        webhookEndpointId: row.endpointId,
        attemptNo: row.attemptNo + 1,
        status: "pending",
        nextRetryAt: nextRetryAt(row.attemptNo, deps.now(), jitter),
      });
    }

    // Increment the endpoint's consecutive-failure run and disable it if it has crossed
    // the threshold. Done with `greatest`-free arithmetic under the row so a concurrent
    // success cannot be clobbered — the success sets 0, and if it committed first this
    // increment simply starts a new run.
    const updated = await tx
      .update(schema.webhookEndpoints)
      .set({
        consecutiveFailures: sql`${schema.webhookEndpoints.consecutiveFailures} + 1`,
        updatedAt: deps.now(),
      })
      .where(eq(schema.webhookEndpoints.id, row.endpointId))
      .returning({ failures: schema.webhookEndpoints.consecutiveFailures });

    const failures = updated[0]?.failures ?? 0;
    if (shouldAutoDisable(failures)) {
      await tx
        .update(schema.webhookEndpoints)
        .set({
          isActive: false,
          disabledAt: deps.now(),
          disabledReason: `Auto-disabled after ${failures} consecutive delivery failures.`,
          updatedAt: deps.now(),
        })
        .where(eq(schema.webhookEndpoints.id, row.endpointId));
    }
  });
}

async function markExhausted(
  deps: DispatcherDeps,
  deliveryId: number,
  reason: string,
): Promise<void> {
  await deps.db.withService(async ({ tx }) => {
    await tx
      .update(schema.webhookDeliveries)
      .set({ status: "exhausted", error: reason })
      .where(eq(schema.webhookDeliveries.id, deliveryId));
  });
}

/**
 * Run the dispatcher on a loop.
 *
 * Chained `setTimeout`, not `setInterval`, so a slow pass cannot overlap itself — two
 * passes would attempt the same due rows, since a row stays `pending` until its attempt
 * commits. A failed pass is logged and the loop continues, because the work is idempotent
 * per pass and the correct response to a transient database error is the next pass.
 */
export function startWebhookDispatcher(
  deps: DispatcherDeps,
  options: {
    readonly intervalMs?: number;
    readonly onResult?: (summary: DispatchSummary) => void;
    readonly onError?: (error: unknown) => void;
  } = {},
): () => void {
  const intervalMs = options.intervalMs ?? 15_000;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      options.onResult?.(await dispatchDueWebhooks(deps));
    } catch (error) {
      options.onError?.(error);
    } finally {
      if (!stopped) timer = setTimeout(() => void tick(), intervalMs);
    }
  };

  timer = setTimeout(() => void tick(), intervalMs);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
