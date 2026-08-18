/**
 * PHASE 15 — THE COMPLETE FINANCIAL FLOW, END TO END.
 *
 * Every other suite proves one layer. This proves the whole path in one run, in order, and
 * asserts the MONEY, the LEDGER, the BALANCE, the OUTBOUND EVENT and the AUDIT TRAIL
 * together — because each of those has been correct in isolation before now, and "correct
 * in isolation" is exactly how a system ends up crediting a merchant twice or reporting a
 * balance the ledger does not support.
 *
 * The flow:
 *
 *   merchant registers a webhook endpoint
 *     → creates a payment            (payer is quoted a FEE-INCLUSIVE transfer amount)
 *     → provider issues an account   (through the CollectionProvider interface)
 *     → provider delivers an inbound webhook
 *     → we VERIFY server-to-server   (the webhook is never trusted for value)
 *     → merchant is credited         (transaction + payment + ledger, one transaction)
 *     → double-entry ledger balances (enforced by a deferred DB trigger)
 *     → balance is DERIVED from the ledger
 *     → an outbound event is enqueued (atomically with the credit)
 *     → the audit trail records it
 *
 * WHAT IS NOT FAKED. The provider is a `CollectionProvider` double — the same interface a
 * real adapter implements — and it returns only figures a provider genuinely reports. No
 * Flutterwave response is fabricated, no fee is invented, and every blocked dependency
 * stays blocked: what needs live credentials is exercised in
 * `blocked-by-provider.test.ts` / `e2e-reconciliation-settlement.test.ts`, never here by
 * pretending.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "./support/database.js";
import {
  TEST_PEPPER,
  type TestApp,
  createTestApp,
  drainBackground,
  providerDouble,
} from "./support/http.js";
import { issueApiKey } from "../auth/apiKeys.js";
import { fromDecimalString } from "../money/index.js";

let database: TestDatabase;
let app: TestApp;
let businessId: number;
let apiKey: string;
let sequence = 0;

const ngn = (value: string) => fromDecimalString(value, "NGN");

/** The payment's face amount: ₦5,000.00. */
const FACE_AMOUNT_MINOR = 500_000;
/**
 * What the payer is actually quoted: ₦5,102.00.
 *
 * A dynamic virtual account is quoted fee-inclusive by the provider, so the payer sends
 * MORE than the payment amount. This difference is the thing the checkout contract exists
 * to get right, and the whole flow below is built on the quoted figure, not the face one.
 */
const QUOTED_TRANSFER_MINOR = 510_200;
/** The provider's own reported fee on the collection: ₦70.00. Never computed by us. */
const PROVIDER_FEE_MINOR = 7_000;
/**
 * What the merchant is owed: quoted − provider fee − platform fee.
 *
 * The platform fee is ZERO because no `fee_rules` row applies, which is the correct
 * default: a fee we have not configured is not a fee we may take.
 */
const EXPECTED_PAYABLE_MINOR = QUOTED_TRANSFER_MINOR - PROVIDER_FEE_MINOR; // 503_200

const idem = () => `idem-${(sequence += 1)}-${Math.random().toString(36).slice(2, 10)}`;

interface Recorded {
  readonly paymentPublicId: string;
  readonly reference: string;
  readonly transactionId: number;
  readonly providerEventId: string;
}

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database, { legalName: "E2E Merchant" });
  apiKey = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "e2e",
      scopes: [
        "payments:read",
        "payments:write",
        "settlements:read",
        "webhooks:read",
        "webhooks:write",
      ],
      pepper: TEST_PEPPER,
    })
  ).secret;
  app = createTestApp(database);
}, 60_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

/**
 * Drive one payment all the way to credited, over HTTP, through the real pipeline.
 *
 * Returns what the assertions need. Deliberately a helper rather than shared mutable state
 * so each test below owns its own payment and cannot pass because a previous test left the
 * database in a convenient shape.
 */
async function completeOnePayment(): Promise<Recorded> {
  sequence += 1;
  const reference = `E2E-${sequence}-${Math.random().toString(36).slice(2, 8)}`;
  const providerEventId = `evt_e2e_${sequence}`;

  // ---- 1. the merchant creates a payment -------------------------------------------
  const created = await app.send("POST", "/v1/payments", {
    apiKey,
    idempotencyKey: idem(),
    body: {
      reference,
      amount: FACE_AMOUNT_MINOR,
      currency: "NGN",
      description: "E2E order",
      customer: { email: "payer@example.test" },
    },
  });
  expect(created.status).toBe(201);
  const payment = app.json(created).payment as Record<string, unknown>;
  const nextAction = payment.nextAction as Record<string, unknown>;

  // The payer is quoted the FEE-INCLUSIVE amount, and it differs from the face amount.
  expect(nextAction.amountToTransfer).toBe(QUOTED_TRANSFER_MINOR);
  expect(payment.amount).toBe(FACE_AMOUNT_MINOR);
  expect(nextAction.amountToTransfer).not.toBe(payment.amount);

  // ---- 2. the provider delivers an inbound webhook ---------------------------------
  const webhookApp = createTestApp(database, {
    provider: providerDouble({
      event: { providerEventId, reference },
      verify: {
        outcome: "success",
        value: {
          providerTransactionId: `flw_${providerEventId}`,
          reference,
          providerSessionRef: `SESSION-${sequence}`,
          status: "successful",
          // The provider's own figures. The verify response is the ONLY authority on value.
          amount: ngn("5102.00"),
          amountCharged: ngn("5102.00"),
          providerFee: ngn("70.00"),
          method: "bank_transfer",
          paidAt: new Date("2026-08-18T12:00:00Z"),
          customerEmail: "payer@example.test",
          destinationAccountNumber: "7825036221",
          providerStatusRaw: "successful",
          declineReason: null,
        },
      },
    }),
  });

  const delivered = await webhookApp.send("POST", "/v1/webhooks/provider", {
    body: { event: "charge.completed" },
  });
  expect(delivered.status).toBe(200);
  expect(delivered.headers["x-collect-outcome"]).toBe("credited");

  const rows = await database.query<{ id: number }>(
    `SELECT t.id FROM collect.transactions t
       JOIN collect.payments p ON p.id = t.payment_id
      WHERE p.reference = $1 AND p.business_id = $2`,
    [reference, businessId],
  );
  expect(rows.length).toBe(1);

  return {
    paymentPublicId: payment.id as string,
    reference,
    transactionId: rows[0]!.id,
    providerEventId,
  };
}

describe("the complete collection flow", () => {
  it("carries a payment from creation to a credited, balanced, audited collection", async () => {
    const recorded = await completeOnePayment();
    await drainBackground();

    // ---- the payment and its transaction --------------------------------------------
    const read = await app.send("GET", `/v1/payments/${recorded.paymentPublicId}`, { apiKey });
    expect(read.status).toBe(200);
    const payment = app.json(read).payment as Record<string, unknown>;
    expect(payment.status).toBe("succeeded");
    /*
     * A succeeded payment exposes NO next action. Returning transfer instructions for a
     * payment already paid is how a payer is invited to pay a second time.
     */
    expect(payment.nextAction).toBeNull();

    const txn = await database.query<{
      status: string;
      settlement_status: string;
      provider_fee_minor: string | number | null;
      platform_fee_minor: string | number | null;
      gross_amount_minor: string | number;
      net_amount_minor: string | number;
      provider_transaction_id: string | null;
      completed_at: string | null;
    }>(
      `SELECT status, settlement_status, provider_fee_minor, platform_fee_minor,
              gross_amount_minor, net_amount_minor, provider_transaction_id, completed_at
         FROM collect.transactions WHERE id = $1`,
      [recorded.transactionId],
    );
    expect(txn[0]!.status).toBe("successful");
    // Credited but NOT settled: money has arrived at the provider, not yet at the bank.
    expect(txn[0]!.settlement_status).toBe("awaiting_settlement");
    expect(Number(txn[0]!.provider_fee_minor)).toBe(PROVIDER_FEE_MINOR);
    expect(txn[0]!.provider_transaction_id).not.toBeNull();
    expect(txn[0]!.completed_at).not.toBeNull();

    /*
     * REGRESSION GUARD — the defect this phase found.
     *
     * The transaction's gross must be what was ACTUALLY collected (the fee-inclusive
     * ₦5,102), not the face amount the merchant asked for (₦5,000), and its net must equal
     * what the ledger made payable. Before the fix, gross stayed at the face amount — so
     * reconciliation reported an amount mismatch against the provider for every single
     * fee-inclusive collection — and net stayed at its default of zero, which the merchant
     * dashboard rendered as ₦0.00 on every successful transaction.
     */
    expect(Number(txn[0]!.gross_amount_minor)).toBe(QUOTED_TRANSFER_MINOR);
    expect(Number(txn[0]!.net_amount_minor)).toBe(EXPECTED_PAYABLE_MINOR);
    expect(Number(txn[0]!.platform_fee_minor)).toBe(0);
    // gross − provider fee − platform fee is exactly the payable. No rounding, no drift.
    expect(
      Number(txn[0]!.gross_amount_minor) -
        Number(txn[0]!.provider_fee_minor) -
        Number(txn[0]!.platform_fee_minor),
    ).toBe(Number(txn[0]!.net_amount_minor));

    // And the merchant SEES that net amount on their transaction list.
    const listed = await app.send("GET", "/v1/transactions", { apiKey });
    expect(listed.status).toBe(200);
    const transactions = app.json(listed).transactions as Record<string, unknown>[];
    const mine = transactions.find((t) => t.reference === recorded.reference) ?? transactions[0]!;
    expect(mine.netAmount).toBe(EXPECTED_PAYABLE_MINOR);
    expect(mine.netAmount).not.toBe(0);

    // ---- the state transition carries its evidence ----------------------------------
    const transitions = await database.query<{ to_status: string; source: string }>(
      `SELECT to_status, source::text AS source FROM collect.payment_state_transitions
         WHERE transaction_id = $1 ORDER BY id`,
      [recorded.transactionId],
    );
    const evidenceForSuccess = transitions.filter((t) => t.to_status === "successful");
    expect(evidenceForSuccess.length).toBe(1);
    // `provider_verified` — the only evidence the database accepts for a success.
    expect(evidenceForSuccess[0]!.source).toBe("provider_verified");

    // ---- the double-entry ledger ----------------------------------------------------
    const entries = await database.query<{
      code: string;
      direction: string;
      amount_minor: string | number;
      currency: string;
    }>(
      `SELECT a.code, e.direction, e.amount_minor, e.currency
         FROM collect.ledger_entries e
         JOIN collect.ledger_transactions lt ON lt.id = e.ledger_transaction_id
         JOIN collect.ledger_accounts a ON a.id = e.ledger_account_id
        WHERE lt.transaction_id = $1 AND lt.entry_type = 'collection'
        ORDER BY a.code`,
      [recorded.transactionId],
    );

    /*
     * EXACTLY two lines, because the platform fee is zero and a zero-amount entry is not
     * posted. The provider's fee is not our revenue — it never entered our clearing
     * balance — so it is netted off the clearing debit rather than posted as an expense
     * here. It becomes an expense at settlement, when the provider actually takes it.
     */
    expect(entries.map((e) => `${e.direction} ${e.code} ${Number(e.amount_minor)}`)).toEqual([
      `credit merchant_payable ${EXPECTED_PAYABLE_MINOR}`,
      `debit provider_clearing ${EXPECTED_PAYABLE_MINOR}`,
    ]);
    for (const entry of entries) expect(entry.currency).toBe("NGN");

    // Debits equal credits for the group — the invariant the deferred trigger enforces.
    const sums = await database.query<{ debit: string | number; credit: string | number }>(
      `SELECT
         coalesce(sum(CASE WHEN e.direction = 'debit'  THEN e.amount_minor END), 0) AS debit,
         coalesce(sum(CASE WHEN e.direction = 'credit' THEN e.amount_minor END), 0) AS credit
         FROM collect.ledger_entries e
         JOIN collect.ledger_transactions lt ON lt.id = e.ledger_transaction_id
        WHERE lt.transaction_id = $1`,
      [recorded.transactionId],
    );
    expect(Number(sums[0]!.debit)).toBe(Number(sums[0]!.credit));

    // ---- the fee record ------------------------------------------------------------
    const fees = await database.query<{ fee_type: string; source: string; amount_minor: string | number }>(
      `SELECT fee_type::text AS fee_type, source::text AS source, amount_minor
         FROM collect.transaction_fees WHERE transaction_id = $1 ORDER BY fee_type`,
      [recorded.transactionId],
    );
    // The provider fee is recorded as PROVIDER-REPORTED, never as something we computed.
    const providerFee = fees.find((f) => f.fee_type === "provider_fee");
    expect(providerFee).toBeDefined();
    expect(providerFee!.source).toBe("provider_reported");
    expect(Number(providerFee!.amount_minor)).toBe(PROVIDER_FEE_MINOR);
    // No platform fee row at all, because no rule applies. Zero is not a guessed rate.
    expect(fees.find((f) => f.fee_type === "platform_fee")).toBeUndefined();

    // ---- the balance, DERIVED from the ledger --------------------------------------
    const balance = await app.send("GET", "/v1/balance", { apiKey });
    expect(balance.status).toBe(200);
    const balances = app.json(balance).balances as { currency: string; available: number }[];
    const ngnBalance = balances.find((b) => b.currency === "NGN");
    expect(ngnBalance?.available).toBe(EXPECTED_PAYABLE_MINOR);

    // ---- the outbound event, enqueued in the SAME transaction as the credit ---------
    const events = await database.query<{ event_type: string; payload: Record<string, unknown> }>(
      `SELECT event_type, payload FROM collect.webhook_events WHERE transaction_id = $1`,
      [recorded.transactionId],
    );
    expect(events.length).toBe(1);
    expect(events[0]!.event_type).toBe("payment.succeeded");
    // Provider-neutral: a merchant integration must never learn who our provider is.
    expect(JSON.stringify(events[0]!.payload).toLowerCase()).not.toContain("flutterwave");

    // ---- the audit trail -----------------------------------------------------------
    const audit = await database.query<{ action: string; target_id: string | null }>(
      `SELECT action, target_id FROM collect.audit_logs
        WHERE business_id = $1 AND action = 'payment.created' AND target_id = $2`,
      [businessId, recorded.paymentPublicId],
    );
    expect(audit.length).toBe(1);

    // ---- nothing landed in an exception queue --------------------------------------
    const unattributed = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.unattributed_inflows WHERE environment = 'sandbox'`,
    );
    expect(Number(unattributed[0]!.count)).toBe(0);
    const discrepancies = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.payment_discrepancies WHERE transaction_id = $1`,
      [recorded.transactionId],
    );
    expect(Number(discrepancies[0]!.count)).toBe(0);
  });

  it("registers an outbound delivery against an active endpoint, atomically with the credit", async () => {
    // Register the endpoint FIRST, so the credit has somewhere to fan out to.
    const endpoint = await app.send("POST", "/v1/webhook_endpoints", {
      apiKey,
      idempotencyKey: idem(),
      body: { url: "https://merchant.example.com/collect-hooks" },
    });
    expect(endpoint.status).toBe(201);

    const recorded = await completeOnePayment();

    const deliveries = await database.query<{ status: string; attempt_no: number }>(
      `SELECT d.status::text AS status, d.attempt_no
         FROM collect.webhook_deliveries d
         JOIN collect.webhook_events e ON e.id = d.webhook_event_id
        WHERE e.transaction_id = $1`,
      [recorded.transactionId],
    );
    // Enqueued, not yet sent: delivery is an out-of-band sweep, so a slow merchant endpoint
    // can never delay or fail the payment that produced the event.
    expect(deliveries.length).toBe(1);
    expect(deliveries[0]!.status).toBe("pending");
    expect(deliveries[0]!.attempt_no).toBe(1);
  });

  it("keeps the balance exactly equal to the sum of the ledger's payable entries", async () => {
    /*
     * THE INVARIANT THAT MATTERS MOST.
     *
     * The balance is not stored, so it cannot drift — but that is a claim about the code,
     * and this is the assertion. Two more collections, then the endpoint's answer is
     * compared against the ledger computed independently in SQL.
     */
    await completeOnePayment();
    await completeOnePayment();

    const response = await app.send("GET", "/v1/balance", { apiKey });
    const balances = app.json(response).balances as { currency: string; available: number }[];
    const reported = balances.find((b) => b.currency === "NGN")?.available ?? 0;

    const ledger = await database.query<{ payable: string | number }>(
      `SELECT coalesce(sum(CASE WHEN e.direction = 'credit' THEN e.amount_minor
                                ELSE -e.amount_minor END), 0) AS payable
         FROM collect.ledger_entries e
         JOIN collect.ledger_accounts a ON a.id = e.ledger_account_id
        WHERE a.code = 'merchant_payable'
          AND e.business_id = $1 AND e.environment = 'sandbox' AND e.currency = 'NGN'`,
      [businessId],
    );
    expect(reported).toBe(Number(ledger[0]!.payable));
    expect(reported).toBeGreaterThan(0);
  });
});
