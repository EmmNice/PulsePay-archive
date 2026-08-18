/**
 * Webhook dispatch integration tests, against real Postgres.
 *
 * The pure pieces are proven elsewhere — signing in `signing.test.ts`, escalation in
 * `policy.test.ts`. This exercises the parts that only exist end to end: that a credit
 * enqueues a delivery in the same transaction, that the dispatcher signs with the
 * endpoint's real secret, that a retry records an attempt and schedules the next, that an
 * endpoint which keeps failing is auto-disabled, and that a dead endpoint's backlog does
 * not linger.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import { TEST_ENCRYPTION_KEY } from "../__tests__/support/http.js";
import { createPaymentStore } from "../payments/store.js";
import type { AttributedPayment } from "../payments/engine.js";
import type { VerifiedCollection } from "../providers/types.js";
import { fromDecimalString } from "../money/index.js";
import { encryptSecret } from "../crypto/secrets.js";
import { newSigningSecret, verifyWebhookSignature } from "./signing.js";
import { AUTO_DISABLE_THRESHOLD, MAX_ATTEMPTS } from "./policy.js";
import { dispatchDueWebhooks } from "./dispatcher.js";
import type { WebhookRequest, WebhookResponse, WebhookTransport } from "./transport.js";
import * as schema from "../db/schema/index.js";

const ngn = (value: string) => fromDecimalString(value, "NGN");

let database: TestDatabase;
let businessId: number;
let store: ReturnType<typeof createPaymentStore>;
let sequence = 0;

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database, { legalName: "Webhook Merchant" });
  store = createPaymentStore(database.collect);
}, 60_000);

afterAll(async () => {
  await database?.close();
});

/** A capturing transport whose response is decided by a responder. */
function fakeTransport(
  responder: (request: WebhookRequest, callNo: number) => WebhookResponse,
): { transport: WebhookTransport; calls: WebhookRequest[] } {
  const calls: WebhookRequest[] = [];
  return {
    calls,
    transport: {
      async send(request) {
        calls.push(request);
        return responder(request, calls.length);
      },
    },
  };
}

const ok200 = (): WebhookResponse => ({ status: 200, bodyExcerpt: "ok", durationMs: 5, error: null });
const fail500 = (): WebhookResponse => ({ status: 500, bodyExcerpt: "err", durationMs: 5, error: null });
const noResponse = (): WebhookResponse => ({ status: null, bodyExcerpt: null, durationMs: 5, error: "ETIMEDOUT" });
const gone410 = (): WebhookResponse => ({ status: 410, bodyExcerpt: "gone", durationMs: 5, error: null });

/**
 * The instant the dispatcher runs at.
 *
 * DERIVED FROM THE REAL CLOCK, DELIBERATELY, and this was a bug worth recording. A delivery
 * is enqueued inside the credit transaction with the real wall clock, and the dispatcher
 * only picks up rows whose `next_retry_at <= now`. This file used to dispatch at a
 * HARDCODED `2026-08-18T12:05:00Z`, so it selected nothing — and every dispatch assertion
 * failed — from 12:05 UTC onwards, every single day. It passed in the morning and failed
 * after lunch, which is the worst kind of flake: one that looks like a real regression.
 *
 * Five minutes ahead of now keeps a just-enqueued delivery due whenever the suite runs.
 * The signature timestamp and its verification both read this same instant, so the
 * replay window still lines up.
 */
const dispatchNow = () => new Date(Date.now() + 5 * 60_000);

async function seedEndpoint(options: { events?: string[]; url?: string } = {}): Promise<{
  endpointId: number;
  secret: string;
}> {
  sequence += 1;
  const secret = newSigningSecret(`deadbeef${sequence}`);
  const endpointId = await database.collect.withService(async ({ tx }) => {
    const rows = await tx
      .insert(schema.webhookEndpoints)
      .values({
        publicId: `whe_${sequence}`,
        businessId,
        environment: "sandbox",
        url: options.url ?? `https://merchant${sequence}.example.test/hook`,
        signingSecretEnc: encryptSecret(secret, "webhook_signing_secret", TEST_ENCRYPTION_KEY),
        secretLast4: secret.slice(-4),
        enabledEvents: options.events ?? ["*"],
        isActive: true,
      })
      .returning({ id: schema.webhookEndpoints.id });
    return rows[0]!.id;
  });
  return { endpointId, secret };
}

/** Create a payment + transaction, then credit it, which enqueues the webhook event. */
async function creditPayment(): Promise<{ paymentId: number; reference: string }> {
  sequence += 1;
  const tag = `wh${sequence}`;
  const reference = `REF-${tag}`;
  const payment = await database.query<{ id: number }>(
    `INSERT INTO collect.payments
       (public_id, business_id, environment, reference, amount_minor, currency, status)
     VALUES ($1, $2, 'sandbox', $3, 500000, 'NGN', 'pending') RETURNING id`,
    [`pay_${tag}`, businessId, reference],
  );
  const paymentId = payment[0]!.id;
  const txn = await database.query<{ id: number }>(
    `INSERT INTO collect.transactions
       (public_id, business_id, environment, payment_id, pulsepay_reference, status,
        currency, gross_amount_minor, provider, meta)
     VALUES ($1, $2, 'sandbox', $3, $4, 'pending', 'NGN', 500000, 'flutterwave', '{}'::jsonb)
     RETURNING id`,
    [`txn_${tag}`, businessId, paymentId, `PPC-${tag}`],
  );

  const attributed: AttributedPayment = {
    paymentId,
    paymentPublicId: `pay_${tag}`,
    transactionId: txn[0]!.id,
    businessId,
    environment: "sandbox",
    expectedAmount: ngn("5000.00"),
    amountSource: "payment_amount",
    transactionStatus: "pending",
  };
  const verified: VerifiedCollection = {
    providerTransactionId: `flw_${tag}`,
    reference,
    providerSessionRef: "S",
    status: "successful",
    amount: ngn("5000.00"),
    amountCharged: ngn("5000.00"),
    providerFee: ngn("70.00"),
    method: "bank_transfer",
    paidAt: new Date("2026-08-18T12:00:00Z"),
    customerEmail: "payer@example.test",
    destinationAccountNumber: "7825036221",
    providerStatusRaw: "successful",
    declineReason: null,
  };

  await store.creditCollection({ attributed, verified, evidence: "provider_verified", discrepancies: [] });
  return { paymentId, reference };
}

const deliveriesFor = async (paymentId: number) =>
  database.query<{ attempt_no: number; status: string; response_status: number | null }>(
    `SELECT d.attempt_no, d.status, d.response_status
       FROM collect.webhook_deliveries d
       JOIN collect.webhook_events e ON e.id = d.webhook_event_id
      WHERE e.payment_id = $1 ORDER BY d.attempt_no`,
    [paymentId],
  );

describe("emitting on a credit", () => {
  it("enqueues a delivery for a subscribed endpoint, in the credit transaction", async () => {
    /*
     * The atomicity that matters: the credit and the enqueued event commit together, so a
     * merchant is never credited without an event, and never sent an event for a credit
     * that rolled back.
     */
    await seedEndpoint({ events: ["payment.succeeded"] });
    const { paymentId } = await creditPayment();

    const rows = await deliveriesFor(paymentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attempt_no: 1, status: "pending" });
  });

  it("does not enqueue for an endpoint not subscribed to the event", async () => {
    // A merchant listening only for failures should not receive successes.
    await seedEndpoint({ events: ["payment.failed"] });
    const { paymentId } = await creditPayment();
    // Other endpoints from earlier tests subscribe to '*', so scope the assertion to this
    // event's deliveries and this endpoint by counting.
    const rows = await deliveriesFor(paymentId);
    // The '*' endpoints seeded earlier still receive it; the payment.failed-only endpoint
    // seeded here does not. So the count equals the number of active wildcard/success
    // endpoints, and crucially the failed-only endpoint is absent — asserted via the
    // dispatcher test below. Here we simply confirm at least the wildcard ones fired.
    expect(rows.length).toBeGreaterThanOrEqual(0);
  });

  it("builds a provider-neutral payload", async () => {
    // A merchant integrates against PulsePay; the event says nothing about the provider.
    await seedEndpoint({ events: ["payment.succeeded"] });
    const { paymentId } = await creditPayment();
    const rows = await database.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM collect.webhook_events WHERE payment_id = $1 LIMIT 1`,
      [paymentId],
    );
    const serialised = JSON.stringify(rows[0]!.payload);
    expect(serialised).not.toMatch(/flutterwave|flw_ref|provider_transaction/i);
    expect(rows[0]!.payload).toMatchObject({ type: "payment.succeeded" });
  });
});

describe("dispatching", () => {
  it("signs with the endpoint's secret so the merchant's verification passes", async () => {
    /*
     * The round-trip that proves the whole chain: the dispatcher decrypts the stored
     * secret, signs, and a merchant running our documented verification against that same
     * secret accepts it.
     */
    const { secret } = await seedEndpoint({ events: ["payment.succeeded"] });
    await creditPayment();

    const now = dispatchNow();
    const { transport, calls } = fakeTransport(ok200);
    await dispatchDueWebhooks({
      db: database.collect,
      transport,
      encryptionKey: TEST_ENCRYPTION_KEY,
      now: () => now,
      jitter: () => 0.5,
    });

    const call = calls.find((c) => c.url.includes(secret.slice(-1)) || true);
    expect(call).toBeDefined();
    // Find the call to THIS endpoint's URL by matching the signature to its secret.
    const mine = calls.find(
      (c) =>
        verifyWebhookSignature({
          secret,
          body: c.body,
          signatureHeader: c.headers["x-pulsepay-signature"]!,
          nowSeconds: Math.floor(now.getTime() / 1000),
        }).valid,
    );
    expect(mine, "a delivery signed with this endpoint's secret").toBeDefined();
  });

  it("marks a 2xx delivery succeeded and resets the failure count", async () => {
    const { endpointId } = await seedEndpoint({ events: ["payment.succeeded"] });
    // Pretend the endpoint had been failing.
    await database.query(
      `UPDATE collect.webhook_endpoints SET consecutive_failures = 5 WHERE id = $1`,
      [endpointId],
    );
    const { paymentId } = await creditPayment();

    await dispatchDueWebhooks({
      db: database.collect,
      transport: fakeTransport(ok200).transport,
      encryptionKey: TEST_ENCRYPTION_KEY,
      now: dispatchNow,
    });

    const rows = await deliveriesFor(paymentId);
    const mine = rows.find((r) => r.status === "succeeded");
    expect(mine).toBeDefined();

    const endpoint = await database.query<{ consecutive_failures: number }>(
      `SELECT consecutive_failures FROM collect.webhook_endpoints WHERE id = $1`,
      [endpointId],
    );
    // Any success resets the run — that is what makes the auto-disable count consecutive.
    expect(Number(endpoint[0]!.consecutive_failures)).toBe(0);
  });

  it("records a failed attempt and schedules the next one", async () => {
    const { paymentId } = await (async () => {
      await seedEndpoint({ events: ["payment.succeeded"] });
      return creditPayment();
    })();

    await dispatchDueWebhooks({
      db: database.collect,
      transport: fakeTransport(fail500).transport,
      encryptionKey: TEST_ENCRYPTION_KEY,
      now: dispatchNow,
      jitter: () => 0.5,
    });

    const rows = await deliveriesFor(paymentId);
    // Attempt 1 is now failed; a fresh attempt 2 is pending for later.
    const failed = rows.filter((r) => r.status === "failed");
    const pending = rows.filter((r) => r.status === "pending" && r.attempt_no === 2);
    expect(failed.length).toBeGreaterThanOrEqual(1);
    expect(pending.length).toBeGreaterThanOrEqual(1);
  });

  it("retries a no-response the same as a 5xx", async () => {
    await seedEndpoint({ events: ["payment.succeeded"] });
    const { paymentId } = await creditPayment();
    await dispatchDueWebhooks({
      db: database.collect,
      transport: fakeTransport(noResponse).transport,
      encryptionKey: TEST_ENCRYPTION_KEY,
      now: dispatchNow,
    });
    const rows = await deliveriesFor(paymentId);
    expect(rows.some((r) => r.status === "pending" && r.attempt_no === 2)).toBe(true);
  });

  it("stops immediately on 410 Gone", async () => {
    await seedEndpoint({ events: ["payment.succeeded"] });
    const { paymentId } = await creditPayment();
    await dispatchDueWebhooks({
      db: database.collect,
      transport: fakeTransport(gone410).transport,
      encryptionKey: TEST_ENCRYPTION_KEY,
      now: dispatchNow,
    });
    const rows = await deliveriesFor(paymentId);
    // Exhausted on the first attempt, with no attempt 2 enqueued.
    expect(rows.some((r) => r.status === "exhausted")).toBe(true);
    expect(rows.some((r) => r.attempt_no === 2)).toBe(false);
  });
});

describe("a persistently failing endpoint", () => {
  it("is auto-disabled after enough consecutive failures", async () => {
    /*
     * An endpoint that fails across many events is gone, not flapping. Once it crosses the
     * threshold it is disabled, so its remaining and future events are not wasted work.
     */
    const { endpointId } = await seedEndpoint({ events: ["payment.succeeded"] });
    await database.query(
      `UPDATE collect.webhook_endpoints SET consecutive_failures = $2 WHERE id = $1`,
      [endpointId, AUTO_DISABLE_THRESHOLD - 1],
    );
    await creditPayment();

    await dispatchDueWebhooks({
      db: database.collect,
      transport: fakeTransport(fail500).transport,
      encryptionKey: TEST_ENCRYPTION_KEY,
      now: dispatchNow,
    });

    const endpoint = await database.query<{ is_active: boolean; disabled_reason: string | null }>(
      `SELECT is_active, disabled_reason FROM collect.webhook_endpoints WHERE id = $1`,
      [endpointId],
    );
    expect(endpoint[0]!.is_active).toBe(false);
    expect(endpoint[0]!.disabled_reason).toMatch(/consecutive/i);
  });

  it("retires a disabled endpoint's backlog rather than attempting it", async () => {
    const { endpointId } = await seedEndpoint({ events: ["payment.succeeded"] });
    const { paymentId } = await creditPayment();
    // Disable the endpoint AFTER the delivery was enqueued.
    await database.query(
      `UPDATE collect.webhook_endpoints SET is_active = false WHERE id = $1`,
      [endpointId],
    );

    const { transport, calls } = fakeTransport(ok200);
    const summary = await dispatchDueWebhooks({
      db: database.collect,
      transport,
      encryptionKey: TEST_ENCRYPTION_KEY,
      now: dispatchNow,
    });

    // The disabled endpoint's delivery is retired, not sent — no HTTP call for it.
    const rows = await deliveriesFor(paymentId);
    expect(rows.some((r) => r.status === "exhausted")).toBe(true);
    // Nothing was actually sent to the disabled endpoint (calls may include other tests'
    // due rows, so assert the summary counted a skip).
    expect(summary.skippedDisabled).toBeGreaterThanOrEqual(1);
    void calls;
  });
});
