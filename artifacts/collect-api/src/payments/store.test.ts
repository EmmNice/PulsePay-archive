/**
 * `PaymentStore` repository tests, against real Postgres.
 *
 * The engine tests in `engine.test.ts` use a recording double and prove the ORDER of
 * the gates. These prove the SQL underneath actually satisfies what migration 0005
 * demands — which is a different question, and the one that fails in production if it
 * is wrong.
 *
 * The headline requirement: every status change must declare its evidence INSIDE the
 * same transaction as the `UPDATE`. `app.transition_evidence` is transaction-local, so
 * setting it anywhere else is not merely untidy — it does not work.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  type TestDatabase,
  captureError,
  createTestDatabase,
  seedBusiness,
} from "../__tests__/support/database.js";
import { createPaymentStore, expirePayments, transitionWith } from "./store.js";
import type { AttributedPayment } from "./engine.js";
import type { VerifiedCollection } from "../providers/types.js";
import { fromDecimalString } from "../money/index.js";
import * as schema from "../db/schema/index.js";

const ngn = (value: string) => fromDecimalString(value, "NGN");

let database: TestDatabase;
let businessId: number;
let store: ReturnType<typeof createPaymentStore>;
let sequence = 0;

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database);
  store = createPaymentStore(database.collect);
}, 60_000);

afterAll(async () => {
  await database?.close();
});

beforeEach(() => {
  sequence += 1;
});

/** A payment plus the transaction row that must exist alongside it. */
async function seedPayment(
  overrides: {
    status?: string;
    amountMinor?: number;
    reference?: string;
    environment?: "sandbox" | "production";
    expiresAt?: string | null;
    virtualAccountExpectedMinor?: number | null;
  } = {},
): Promise<AttributedPayment> {
  const tag = `s${sequence}_${Math.random().toString(36).slice(2, 8)}`;
  const environment = overrides.environment ?? "sandbox";
  const amountMinor = overrides.amountMinor ?? 500_000;

  let virtualAccountId: number | null = null;
  if (overrides.virtualAccountExpectedMinor !== undefined) {
    const accounts = await database.query<{ id: number }>(
      `INSERT INTO collect.virtual_accounts
         (public_id, business_id, environment, provider, kind, account_number, currency,
          expected_amount_minor, status, expires_at)
       VALUES ($1, $2, $3, 'flutterwave', 'dynamic', $4, 'NGN', $5, 'active', $6)
       RETURNING id`,
      [
        `vac_${tag}`,
        businessId,
        environment,
        `78250${tag.slice(0, 5)}`,
        overrides.virtualAccountExpectedMinor,
        // `dynamic_account_expires` requires one: a dynamic account the provider
        // never expires would keep accepting transfers against a closed payment.
        "2030-01-01T00:00:00Z",
      ],
    );
    virtualAccountId = accounts[0]!.id;
  }

  const payments = await database.query<{ id: number; public_id: string }>(
    `INSERT INTO collect.payments
       (public_id, business_id, environment, reference, amount_minor, currency, status,
        virtual_account_id, expires_at)
     VALUES ($1, $2, $3, $4, $5, 'NGN', $6, $7, $8)
     RETURNING id, public_id`,
    [
      `pay_${tag}`,
      businessId,
      environment,
      overrides.reference ?? `REF-${tag}`,
      amountMinor,
      overrides.status ?? "pending",
      virtualAccountId,
      overrides.expiresAt ?? null,
    ],
  );

  const transactions = await database.query<{ id: number }>(
    `INSERT INTO collect.transactions
       (public_id, business_id, environment, payment_id, pulsepay_reference, status,
        currency, gross_amount_minor, provider, meta)
     VALUES ($1, $2, $3, $4, $5, 'pending', 'NGN', $6, 'flutterwave', '{}'::jsonb)
     RETURNING id`,
    [`txn_${tag}`, businessId, environment, payments[0]!.id, `PPC-${tag}`, amountMinor],
  );

  return {
    paymentId: payments[0]!.id,
    paymentPublicId: payments[0]!.public_id,
    transactionId: transactions[0]!.id,
    businessId,
    environment,
    expectedAmount: ngn("5000.00"),
    amountSource: "payment_amount",
    transactionStatus: "pending",
  };
}

function verifiedCollection(overrides: Partial<VerifiedCollection> = {}): VerifiedCollection {
  return {
    providerTransactionId: `flw_${sequence}_${Math.random().toString(36).slice(2, 8)}`,
    reference: "PPC-abc",
    providerSessionRef: "SESSION-1",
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
    ...overrides,
  };
}

describe("crediting a verified collection", () => {
  it("moves the transaction and the payment together", async () => {
    /*
     * One transaction, both rows. The financial record and the merchant's intent must
     * not be able to disagree, so they move together or not at all.
     */
    const attributed = await seedPayment();
    await store.creditCollection({
      attributed,
      verified: verifiedCollection(),
      evidence: "provider_verified",
      discrepancies: [],
    });

    const rows = await database.query<{ tstatus: string; pstatus: string }>(
      `SELECT t.status AS tstatus, p.status AS pstatus
         FROM collect.transactions t JOIN collect.payments p ON p.id = t.payment_id
        WHERE t.id = $1`,
      [attributed.transactionId],
    );
    expect(rows[0]).toEqual({ tstatus: "successful", pstatus: "succeeded" });
  });

  it("records the provider evidence the constraint demands", async () => {
    // `transactions_successful_needs_provider_id`. There is no way to record a success
    // without recording what proves it, so this asserts the store supplies both.
    const attributed = await seedPayment();
    const verified = verifiedCollection();
    await store.creditCollection({
      attributed,
      verified,
      evidence: "provider_verified",
      discrepancies: [],
    });

    const rows = await database.query<{
      provider_transaction_id: string;
      completed_at: string | null;
      provider_session_ref: string;
      provider_fee_minor: string;
    }>(
      `SELECT provider_transaction_id, completed_at, provider_session_ref, provider_fee_minor
         FROM collect.transactions WHERE id = $1`,
      [attributed.transactionId],
    );
    expect(rows[0]!.provider_transaction_id).toBe(verified.providerTransactionId);
    expect(rows[0]!.completed_at).not.toBeNull();
    expect(rows[0]!.provider_session_ref).toBe("SESSION-1");
    // Provider-reported, stored as reported and never recomputed.
    expect(Number(rows[0]!.provider_fee_minor)).toBe(7_000);
  });

  it("writes the audit trail without being asked to", async () => {
    /*
     * The store issues an UPDATE; the trigger writes the transition rows. That is why
     * there is no `insert into payment_state_transitions` anywhere in `store.ts` — and
     * why the log cannot have gaps.
     */
    const attributed = await seedPayment();
    await store.creditCollection({
      attributed,
      verified: verifiedCollection(),
      evidence: "provider_verified",
      discrepancies: [],
    });

    const rows = await database.query<{ to_status: string; source: string; actor_type: string }>(
      `SELECT to_status, source, actor_type FROM collect.payment_state_transitions
        WHERE payment_id = $1 ORDER BY id`,
      [attributed.paymentId],
    );
    expect(rows.map((r) => r.to_status).sort()).toEqual(["succeeded", "successful"]);
    for (const row of rows) {
      expect(row.source).toBe("provider_verified");
      expect(row.actor_type).toBe("system");
    }
  });

  it("moves the transaction to awaiting_settlement, not to settled", async () => {
    // Settlement is a separate dimension the provider owns. Marking it settled at credit
    // time would claim money had reached our bank when it has not left theirs.
    const attributed = await seedPayment();
    await store.creditCollection({
      attributed,
      verified: verifiedCollection(),
      evidence: "provider_verified",
      discrepancies: [],
    });
    const rows = await database.query<{ settlement_status: string }>(
      `SELECT settlement_status FROM collect.transactions WHERE id = $1`,
      [attributed.transactionId],
    );
    expect(rows[0]!.settlement_status).toBe("awaiting_settlement");
  });

  it("credits under reconciliation evidence too", async () => {
    // The sweep is the only detection that does not require the provider to have
    // successfully called us, so it must be able to complete a credit.
    const attributed = await seedPayment();
    await store.creditCollection({
      attributed,
      verified: verifiedCollection(),
      evidence: "reconciliation",
      discrepancies: [],
    });
    const rows = await database.query<{ status: string }>(
      `SELECT status FROM collect.transactions WHERE id = $1`,
      [attributed.transactionId],
    );
    expect(rows[0]!.status).toBe("successful");
  });
});

describe("the evidence requirement", () => {
  it("is satisfied inside the same transaction, not before it", async () => {
    /*
     * THE TEST THIS FILE EXISTS FOR.
     *
     * `app.transition_evidence` is transaction-local. `withTenant` opens the
     * transaction, so evidence set outside it is invisible to the trigger and the write
     * fails. That this credit succeeds at all is the proof that `declareEvidence` runs
     * inside the right transaction — a plausible-looking implementation that set the
     * evidence on a separate connection would fail here every time.
     */
    const attributed = await seedPayment();
    await expect(
      store.creditCollection({
        attributed,
        verified: verifiedCollection(),
        evidence: "provider_verified",
        discrepancies: [],
      }),
    ).resolves.toBeUndefined();
  });

  it("is refused when a caller updates a status without it", async () => {
    /*
     * The counter-example, so the guarantee above is not an accident of ordering.
     *
     * `withTenant` alone is not enough: it establishes the tenant, not the
     * justification. A repository method that skipped `declareEvidence` would look
     * correct and fail loudly, which is the intended outcome.
     */
    const attributed = await seedPayment();
    const error = await captureError(() =>
      database.collect.withTenant(
        { businessId, environment: "sandbox" },
        async ({ tx }) => {
          await tx
            .update(schema.transactions)
            .set({
              status: "successful",
              providerTransactionId: `flw_noev_${sequence}`,
              completedAt: new Date(),
            })
            .where(eq(schema.transactions.id, attributed.transactionId));
        },
      ),
    );
    expect(error.message).toMatch(/app\.transition_evidence/);
  });

  it("does not let the sweep's evidence decide an outcome", async () => {
    /*
     * `expiry_sweep` may write only `expired`. The sweep knows that time passed and
     * nothing else, so a clock must never become a source of financial truth — and a
     * future edit to `expirePayments` that tried to conclude something is refused by the
     * database rather than by review.
     */
    const attributed = await seedPayment();
    const error = await captureError(() =>
      transitionWith(
        database.collect,
        { businessId, environment: "sandbox" },
        "expiry_sweep",
        async ({ tx }) => {
          await tx
            .update(schema.payments)
            .set({ status: "succeeded" })
            .where(eq(schema.payments.id, attributed.paymentId));
        },
      ),
    );
    expect(error.code).toBe("23514");
  });

  it("does not let an api-key actor manufacture a success", async () => {
    // `merchant_intent` is what an API key's action amounts to. It cannot reach a
    // success, so an endpoint that tried would fail at the database.
    const attributed = await seedPayment();
    const error = await captureError(() =>
      transitionWith(
        database.collect,
        { businessId, environment: "sandbox" },
        "merchant_intent",
        async ({ tx }) => {
          await tx
            .update(schema.payments)
            .set({ status: "succeeded" })
            .where(eq(schema.payments.id, attributed.paymentId));
        },
        { actor: { actorType: "api_key", actorId: "key_1" } },
      ),
    );
    expect(error.code).toBe("23514");
  });

  it("records the actor that caused a permitted transition", async () => {
    // So an audit answers "who", not only "what". A cancellation by support and one by
    // the merchant are the same edge and different facts.
    const attributed = await seedPayment();
    await transitionWith(
      database.collect,
      { businessId, environment: "sandbox" },
      "admin_action",
      async ({ tx }) => {
        await tx
          .update(schema.payments)
          .set({ status: "cancelled" })
          .where(eq(schema.payments.id, attributed.paymentId));
      },
      { actor: { actorType: "platform_staff", actorId: "staff_7" }, reason: "Duplicate order." },
    );

    const rows = await database.query<{ actor_type: string; actor_id: string; reason: string }>(
      `SELECT actor_type, actor_id, reason FROM collect.payment_state_transitions
        WHERE payment_id = $1`,
      [attributed.paymentId],
    );
    expect(rows[0]).toMatchObject({
      actor_type: "platform_staff",
      actor_id: "staff_7",
      reason: "Duplicate order.",
    });
  });
});

describe("recording a decline", () => {
  it("gives the failure a reason, which the constraint requires", async () => {
    const attributed = await seedPayment();
    await store.recordDecline({
      attributed,
      verified: verifiedCollection({ status: "failed", providerStatusRaw: "failed" }),
      reason: "Insufficient funds",
    });

    const rows = await database.query<{
      status: string;
      failure_code: string;
      failure_message: string;
    }>(
      `SELECT status, failure_code, failure_message FROM collect.transactions WHERE id = $1`,
      [attributed.transactionId],
    );
    expect(rows[0]).toMatchObject({
      status: "failed",
      failure_code: "failed",
      failure_message: "Insufficient funds",
    });
  });

  it("falls back to a code when the provider reported no status string", async () => {
    // `transactions_failed_needs_reason` would reject an empty string as a code only if
    // the message were also absent, but relying on that is fragile: the fallback keeps
    // the row self-describing.
    const attributed = await seedPayment();
    await store.recordDecline({
      attributed,
      verified: verifiedCollection({ status: "failed", providerStatusRaw: "" }),
      reason: "Declined without a status.",
    });
    const rows = await database.query<{ failure_code: string }>(
      `SELECT failure_code FROM collect.transactions WHERE id = $1`,
      [attributed.transactionId],
    );
    expect(rows[0]!.failure_code).toBe("provider_declined");
  });
});

describe("deduplicating a delivery", () => {
  it("reports the first delivery as first", async () => {
    const result = await store.recordDelivery({
      provider: "flutterwave",
      environment: "sandbox",
      providerEventId: `evt_${sequence}_a`,
      eventType: "charge.completed",
      signatureVerified: true,
      reportedAmount: ngn("5000.00"),
      payload: { event: "charge.completed" },
    });
    expect(result.firstDelivery).toBe(true);
  });

  it("reports a redelivery as not first", async () => {
    /*
     * The INSERT is the deduplication. `ON CONFLICT DO NOTHING` against the unique index
     * means exactly one of two concurrent redeliveries reports a row — a read-then-write
     * would let both pass and both credit.
     */
    const delivery = {
      provider: "flutterwave" as const,
      environment: "sandbox" as const,
      providerEventId: `evt_${sequence}_b`,
      eventType: "charge.completed",
      signatureVerified: true,
      reportedAmount: ngn("5000.00"),
      payload: { event: "charge.completed" },
    };
    expect((await store.recordDelivery(delivery)).firstDelivery).toBe(true);
    expect((await store.recordDelivery(delivery)).firstDelivery).toBe(false);
  });

  it("does not treat the same event id in the other environment as a duplicate", async () => {
    // Sandbox and production are separate provider accounts with separate id spaces, so
    // collapsing them would drop a real production inflow whose id happened to collide.
    const base = {
      provider: "flutterwave" as const,
      providerEventId: `evt_${sequence}_c`,
      eventType: "charge.completed",
      signatureVerified: true,
      reportedAmount: ngn("5000.00"),
      payload: {},
    };
    expect(
      (await store.recordDelivery({ ...base, environment: "sandbox" })).firstDelivery,
    ).toBe(true);
    expect(
      (await store.recordDelivery({ ...base, environment: "production" })).firstDelivery,
    ).toBe(true);
  });

  it("stores the claimed amount for later comparison", async () => {
    // The consumer platform's webhook log stores no amount, which makes its own
    // reconciliation structurally unable to find an amount discrepancy.
    const providerEventId = `evt_${sequence}_d`;
    await store.recordDelivery({
      provider: "flutterwave",
      environment: "sandbox",
      providerEventId,
      eventType: "charge.completed",
      signatureVerified: true,
      reportedAmount: ngn("5000.00"),
      payload: {},
    });
    const rows = await database.query<{ amount_minor: string; currency: string }>(
      `SELECT amount_minor, currency FROM collect.provider_webhook_events
        WHERE provider_event_id = $1`,
      [providerEventId],
    );
    expect(Number(rows[0]!.amount_minor)).toBe(500_000);
    expect(rows[0]!.currency).toBe("NGN");
  });

  it("closes the delivery out with what happened to it", async () => {
    // A delivery left open looks identical to one mid-processing, which makes the
    // reconciliation sweep unable to tell a crash from a hold.
    const providerEventId = `evt_${sequence}_e`;
    await store.recordDelivery({
      provider: "flutterwave",
      environment: "sandbox",
      providerEventId,
      eventType: "charge.completed",
      signatureVerified: true,
      reportedAmount: null,
      payload: {},
    });
    await store.markDeliveryProcessed({
      provider: "flutterwave",
      environment: "sandbox",
      providerEventId,
      status: "credited",
      failureReason: null,
    });
    const rows = await database.query<{ status: string; processed_at: string; attempts: number }>(
      `SELECT status, processed_at, attempts FROM collect.provider_webhook_events
        WHERE provider_event_id = $1`,
      [providerEventId],
    );
    expect(rows[0]!.status).toBe("credited");
    expect(rows[0]!.processed_at).not.toBeNull();
    expect(Number(rows[0]!.attempts)).toBe(1);
  });

  it("is a platform table the tenant role cannot touch", async () => {
    /*
     * Not merely unused from the tenant path — privileges are revoked, so an attempt
     * fails loudly with 42501 instead of returning misleading zero rows.
     */
    const error = await captureError(() =>
      database.asTenant(businessId, (tx) =>
        tx.query(`SELECT 1 FROM collect.provider_webhook_events`),
      ),
    );
    expect(error.code).toBe("42501");
  });
});

describe("attributing an inflow", () => {
  it("finds the payment by our reference", async () => {
    const attributed = await seedPayment({ reference: `REF-FIND-${sequence}` });
    const found = await store.findPaymentForCollection({
      environment: "sandbox",
      reference: `REF-FIND-${sequence}`,
      destinationAccountNumber: null,
    });
    expect(found?.paymentId).toBe(attributed.paymentId);
    expect(found?.transactionId).toBe(attributed.transactionId);
  });

  it("finds it by destination account when the reference does not match", async () => {
    /*
     * Not a nicety. On a STATIC virtual account the provider returns the same reference
     * on every inflow, so the reference identifies the account and not the payment — the
     * account number is the only usable key there.
     */
    const attributed = await seedPayment({ virtualAccountExpectedMinor: 510_000 });
    const accounts = await database.query<{ account_number: string }>(
      `SELECT va.account_number FROM collect.virtual_accounts va
         JOIN collect.payments p ON p.virtual_account_id = va.id WHERE p.id = $1`,
      [attributed.paymentId],
    );
    const found = await store.findPaymentForCollection({
      environment: "sandbox",
      reference: "a-reference-that-matches-nothing",
      destinationAccountNumber: accounts[0]!.account_number,
    });
    expect(found?.paymentId).toBe(attributed.paymentId);
  });

  it("expects the provider-quoted amount when the account carries one", async () => {
    /*
     * The subtle one. For a dynamic virtual account the provider quotes the payer a
     * fee-inclusive figure — ₦5,000 collected as ₦5,100. Comparing the inflow against
     * the payment amount instead would report EVERY fee-inclusive collection as an
     * overpayment and hold money that was correct all along.
     */
    const attributed = await seedPayment({ virtualAccountExpectedMinor: 510_000 });
    const found = await store.findPaymentForCollection({
      environment: "sandbox",
      reference: null,
      destinationAccountNumber: (
        await database.query<{ account_number: string }>(
          `SELECT va.account_number FROM collect.virtual_accounts va
             JOIN collect.payments p ON p.virtual_account_id = va.id WHERE p.id = $1`,
          [attributed.paymentId],
        )
      )[0]!.account_number,
    });
    expect(found?.expectedAmount.minor).toBe(510_000);
    expect(found?.amountSource).toBe("provider_quoted_transfer_amount");
  });

  it("falls back to the payment amount when the account quotes none", async () => {
    /*
     * A static account has no per-payment amount, so the payment's own figure is the
     * expectation.
     *
     * The first version of this test asserted `found === null || found.amountSource ===
     * "payment_amount"`, which passes when the lookup returns nothing — so it would have
     * gone green even if attribution were completely broken. Replaced with an assertion
     * that requires the payment to actually be found.
     */
    const reference = `REF-NOQUOTE-${sequence}`;
    const attributed = await seedPayment({
      reference,
      virtualAccountExpectedMinor: null,
      amountMinor: 750_000,
    });

    const found = await store.findPaymentForCollection({
      environment: "sandbox",
      reference,
      destinationAccountNumber: null,
    });

    expect(found).not.toBeNull();
    expect(found!.paymentId).toBe(attributed.paymentId);
    expect(found!.amountSource).toBe("payment_amount");
    expect(found!.expectedAmount.minor).toBe(750_000);
  });

  it("does not cross environments", async () => {
    /*
     * A sandbox delivery must not be able to attribute itself to a production payment.
     * The engine also holds on an environment mismatch, but this closes the door one
     * layer earlier: the lookup never sees the other environment's rows.
     */
    const reference = `REF-ENV-${sequence}`;
    await seedPayment({ reference, environment: "production" });
    const found = await store.findPaymentForCollection({
      environment: "sandbox",
      reference,
      destinationAccountNumber: null,
    });
    expect(found).toBeNull();
  });

  it("returns null rather than guessing when nothing matches", async () => {
    const found = await store.findPaymentForCollection({
      environment: "sandbox",
      reference: "definitely-not-a-reference",
      destinationAccountNumber: "0000000000",
    });
    expect(found).toBeNull();
  });

  it("reports the transaction status so a redelivery is recognised", async () => {
    // The engine checks this to avoid issuing a transition it knows is unnecessary.
    const attributed = await seedPayment({ reference: `REF-STATUS-${sequence}` });
    await store.creditCollection({
      attributed,
      verified: verifiedCollection(),
      evidence: "provider_verified",
      discrepancies: [],
    });
    const found = await store.findPaymentForCollection({
      environment: "sandbox",
      reference: `REF-STATUS-${sequence}`,
      destinationAccountNumber: null,
    });
    expect(found?.transactionStatus).toBe("successful");
  });
});

describe("recording a discrepancy", () => {
  it("lands in the merchant's own queue", async () => {
    const attributed = await seedPayment();
    await store.recordDiscrepancy({
      businessId,
      environment: "sandbox",
      paymentId: attributed.paymentId,
      transactionId: attributed.transactionId,
      provider: "flutterwave",
      providerTransactionId: "flw_1",
      kind: "overpaid",
      expectedAmount: ngn("5000.00"),
      actualAmount: ngn("5100.00"),
      currency: "NGN",
      detail: "Payer sent 100.00 more than expected.",
      payload: {},
    });

    const rows = await database.asTenant(businessId, (tx) =>
      tx.query<{ kind: string; state: string; expected_amount_minor: string }>(
        `SELECT kind, state, expected_amount_minor FROM collect.payment_discrepancies
          WHERE payment_id = $1`,
        [attributed.paymentId],
      ),
    );
    expect(rows[0]).toMatchObject({ kind: "overpaid", state: "open" });
    expect(Number(rows[0]!.expected_amount_minor)).toBe(500_000);
  });

  it("keeps both amounts, not the difference", async () => {
    // A record holding only the difference cannot be re-derived once the expectation
    // changes, and the difference is the least useful of the three figures.
    const attributed = await seedPayment();
    await store.recordDiscrepancy({
      businessId,
      environment: "sandbox",
      paymentId: attributed.paymentId,
      transactionId: null,
      provider: "flutterwave",
      providerTransactionId: null,
      kind: "underpaid",
      expectedAmount: ngn("5000.00"),
      actualAmount: ngn("4999.99"),
      currency: "NGN",
      detail: "Short by one kobo.",
      payload: {},
    });
    const rows = await database.asTenant(businessId, (tx) =>
      tx.query<{ expected_amount_minor: string; actual_amount_minor: string }>(
        `SELECT expected_amount_minor, actual_amount_minor
           FROM collect.payment_discrepancies WHERE payment_id = $1 AND kind = 'underpaid'`,
        [attributed.paymentId],
      ),
    );
    expect(Number(rows[0]!.expected_amount_minor)).toBe(500_000);
    expect(Number(rows[0]!.actual_amount_minor)).toBe(499_999);
  });
});

describe("recording an unattributed inflow", () => {
  it("never drops it", async () => {
    /*
     * The money is real whether or not we can name its owner. This becomes an admin
     * queue item; the consumer platform stops at a log line, which is the gap being
     * closed.
     */
    await store.recordUnattributedInflow({
      environment: "sandbox",
      provider: "flutterwave",
      providerTransactionId: `flw_unattr_${sequence}`,
      destinationAccountNumber: "9999999999",
      reference: "unknown-ref",
      amount: ngn("1200.00"),
      reason: "No payment matches this destination account.",
      payload: { event: "charge.completed" },
    });

    const rows = await database.query<{ state: string; amount_minor: string; reason: string }>(
      `SELECT state, amount_minor, reason FROM collect.unattributed_inflows
        WHERE provider_transaction_id = $1`,
      [`flw_unattr_${sequence}`],
    );
    expect(rows[0]!.state).toBe("open");
    expect(Number(rows[0]!.amount_minor)).toBe(120_000);
  });

  it("records zero rather than inventing an amount it never verified", async () => {
    /*
     * `amount_minor` is NOT NULL and the only figure available is the delivery's own
     * claim — the verify was never reached, because there was no merchant to verify for.
     * Writing the claim as though it were confirmed would put an unverified number in a
     * financial table. Zero records the arrival; the reason and payload carry the truth.
     */
    await store.recordUnattributedInflow({
      environment: "sandbox",
      provider: "flutterwave",
      providerTransactionId: `flw_noamt_${sequence}`,
      destinationAccountNumber: null,
      reference: null,
      amount: null,
      reason: "Delivery carried no parseable amount.",
      payload: {},
    });
    const rows = await database.query<{ amount_minor: string; reason: string }>(
      `SELECT amount_minor, reason FROM collect.unattributed_inflows
        WHERE provider_transaction_id = $1`,
      [`flw_noamt_${sequence}`],
    );
    expect(Number(rows[0]!.amount_minor)).toBe(0);
    expect(rows[0]!.reason).toMatch(/no parseable amount/);
  });
});

describe("the expiry sweep", () => {
  it("expires a payment past its window", async () => {
    const attributed = await seedPayment({ expiresAt: "2020-01-01T00:00:00Z" });
    const expired = await expirePayments(database.collect, "sandbox");
    expect(expired).toContain(attributed.paymentPublicId);

    const rows = await database.query<{ status: string }>(
      `SELECT status FROM collect.payments WHERE id = $1`,
      [attributed.paymentId],
    );
    expect(rows[0]!.status).toBe("expired");
  });

  it("leaves a payment with no window alone", async () => {
    // A payment without an expiry is open-ended by design, not overdue.
    const attributed = await seedPayment({ expiresAt: null });
    await expirePayments(database.collect, "sandbox");
    const rows = await database.query<{ status: string }>(
      `SELECT status FROM collect.payments WHERE id = $1`,
      [attributed.paymentId],
    );
    expect(rows[0]!.status).toBe("pending");
  });

  it("does not touch a payment already credited", async () => {
    /*
     * The race this guards. The scan runs in one transaction and each expiry in another,
     * so a payment can be credited in between. Without the re-check the sweep would
     * attempt `succeeded → expired` — refused by the database, correctly, but as an
     * error rather than as the no-op it actually is, and one such payment would then
     * look like a broken sweep.
     */
    const attributed = await seedPayment({ expiresAt: "2020-01-01T00:00:00Z" });
    await store.creditCollection({
      attributed,
      verified: verifiedCollection(),
      evidence: "provider_verified",
      discrepancies: [],
    });

    await expect(expirePayments(database.collect, "sandbox")).resolves.toBeDefined();
    const rows = await database.query<{ status: string }>(
      `SELECT status FROM collect.payments WHERE id = $1`,
      [attributed.paymentId],
    );
    expect(rows[0]!.status).toBe("succeeded");
  });

  it("writes an audit row naming the sweep", async () => {
    const attributed = await seedPayment({ expiresAt: "2020-01-01T00:00:00Z" });
    await expirePayments(database.collect, "sandbox");
    const rows = await database.query<{ source: string; reason: string }>(
      `SELECT source, reason FROM collect.payment_state_transitions WHERE payment_id = $1`,
      [attributed.paymentId],
    );
    expect(rows[0]!.source).toBe("expiry_sweep");
    expect(rows[0]!.reason).toMatch(/scheduled sweep/);
  });

  it("does not cross environments", async () => {
    const attributed = await seedPayment({
      expiresAt: "2020-01-01T00:00:00Z",
      environment: "production",
    });
    await expirePayments(database.collect, "sandbox");
    const rows = await database.query<{ status: string }>(
      `SELECT status FROM collect.payments WHERE id = $1`,
      [attributed.paymentId],
    );
    expect(rows[0]!.status).toBe("pending");
  });
});

describe("tenant isolation through the store", () => {
  it("cannot write a discrepancy into another merchant's books", async () => {
    /*
     * Row-level security is the enforcement, and this proves it applies through the
     * repository rather than only through hand-written SQL. The `WITH CHECK` half of the
     * policy is what refuses a forged `business_id`.
     */
    const other = await seedBusiness(database);
    const error = await captureError(() =>
      database.collect.withTenant({ businessId: other, environment: "sandbox" }, async ({ tx }) => {
        await tx.insert(schema.paymentDiscrepancies).values({
          publicId: `dsc_forged_${sequence}`,
          businessId, // deliberately not `other`
          environment: "sandbox",
          paymentId: null,
          transactionId: null,
          provider: "flutterwave",
          providerTransactionId: null,
          kind: "overpaid",
          expectedAmountMinor: 1,
          actualAmountMinor: 2,
          currency: "NGN",
          detail: "Forged.",
          payload: {},
        });
      }),
    );
    expect(error.code).toBe("42501");
  });

  it("cannot credit a transaction belonging to another merchant", async () => {
    // The scope is the tenant; the row is not in it, so the UPDATE matches nothing.
    // Silence rather than an error is correct here: RLS genuinely cannot tell "not
    // yours" from "not there".
    const attributed = await seedPayment();
    const other = await seedBusiness(database);
    await transitionWith(
      database.collect,
      { businessId: other, environment: "sandbox" },
      "provider_verified",
      async ({ tx }) => {
        await tx
          .update(schema.transactions)
          .set({
            status: "successful",
            providerTransactionId: `flw_cross_${sequence}`,
            completedAt: new Date(),
          })
          .where(eq(schema.transactions.id, attributed.transactionId));
      },
    );

    const rows = await database.query<{ status: string }>(
      `SELECT status FROM collect.transactions WHERE id = $1`,
      [attributed.transactionId],
    );
    expect(rows[0]!.status).toBe("pending");
  });

  it("reads a discrepancy back only for its owner", async () => {
    const attributed = await seedPayment();
    await store.recordDiscrepancy({
      businessId,
      environment: "sandbox",
      paymentId: attributed.paymentId,
      transactionId: null,
      provider: "flutterwave",
      providerTransactionId: null,
      kind: "currency_mismatch",
      expectedAmount: null,
      actualAmount: null,
      currency: "NGN",
      detail: "Wrong currency.",
      payload: {},
    });

    const other = await seedBusiness(database);
    const seenByOther = await database.asTenant(other, (tx) =>
      tx.query(`SELECT 1 FROM collect.payment_discrepancies WHERE payment_id = $1`, [
        attributed.paymentId,
      ]),
    );
    expect(seenByOther).toHaveLength(0);
  });
});

describe("the store never writes a transition row itself", () => {
  it("has no insert into payment_state_transitions anywhere in it", async () => {
    /*
     * A source-level check, because this is a property that would be easy to break with
     * good intentions: somebody adds "explicit" audit logging in the repository, and now
     * every transition is recorded twice — once by the trigger and once by hand, with the
     * hand-written one drifting.
     *
     * The trigger is the single writer. The repository issues UPDATEs and nothing else.
     */
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(fileURLToPath(new URL("./store.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/payment_state_transitions/);
    expect(source).not.toMatch(/paymentStateTransitions/);
  });
});
