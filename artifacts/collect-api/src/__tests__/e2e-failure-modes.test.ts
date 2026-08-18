/**
 * PHASE 15 — DELIBERATE FAILURE, AND THE CONSISTENCY THAT MUST SURVIVE IT.
 *
 * The happy path is the easy half. This suite provokes the failures that actually cost
 * money and asserts the thing that must never happen: a merchant balance or a ledger left
 * inconsistent by an operation that did not complete.
 *
 * Every test here ends up asking one of two questions:
 *
 *   1. Did the system refuse to credit when it could not prove the money arrived?
 *   2. Did a partial or refused operation leave ANY trace in the ledger or the balance?
 *
 * The answer to (2) must always be "none at all". A held payment, a declined verification,
 * a duplicate delivery and an unauthenticated delivery must each be indistinguishable from
 * "nothing happened" as far as the money is concerned.
 *
 * Nothing here fakes a provider. The double implements `CollectionProvider` and returns
 * outcomes a real provider genuinely produces — success, declined, timeout/indeterminate,
 * a disagreeing amount. The blocked dependencies stay blocked.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type TestDatabase,
  captureError,
  createTestDatabase,
  seedBusiness,
} from "./support/database.js";
import {
  TEST_PEPPER,
  type TestApp,
  createTestApp,
  drainBackground,
  providerDouble,
} from "./support/http.js";
import { and, eq } from "drizzle-orm";
import { issueApiKey } from "../auth/apiKeys.js";
import { fromDecimalString } from "../money/index.js";
import * as schema from "../db/schema/index.js";

let database: TestDatabase;
let app: TestApp;
let businessId: number;
let otherBusinessId: number;
let apiKey: string;
let otherApiKey: string;
let paymentsOnlyKey: string;
let sequence = 0;

const ngn = (value: string) => fromDecimalString(value, "NGN");
const FACE_AMOUNT_MINOR = 500_000;
const QUOTED_TRANSFER_MINOR = 510_200;

const idem = () => `idem-${(sequence += 1)}-${Math.random().toString(36).slice(2, 10)}`;

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database, { legalName: "Failure Merchant" });
  otherBusinessId = await seedBusiness(database, { legalName: "Other Merchant" });

  apiKey = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "full",
      scopes: ["payments:read", "payments:write", "settlements:read"],
      pepper: TEST_PEPPER,
    })
  ).secret;
  otherApiKey = (
    await issueApiKey(database.collect, {
      businessId: otherBusinessId,
      environment: "sandbox",
      keyType: "secret",
      label: "other",
      scopes: ["payments:read", "payments:write"],
      pepper: TEST_PEPPER,
    })
  ).secret;
  paymentsOnlyKey = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "payments-only",
      scopes: ["payments:read", "payments:write"],
      pepper: TEST_PEPPER,
    })
  ).secret;

  app = createTestApp(database);
}, 60_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

/** Create a payment and return its public id, reference and transaction id. */
async function createPayment(): Promise<{
  publicId: string;
  reference: string;
  transactionId: number;
}> {
  sequence += 1;
  const reference = `FAIL-${sequence}-${Math.random().toString(36).slice(2, 8)}`;
  const response = await app.send("POST", "/v1/payments", {
    apiKey,
    idempotencyKey: idem(),
    body: {
      reference,
      amount: FACE_AMOUNT_MINOR,
      currency: "NGN",
      customer: { email: "payer@example.test" },
    },
  });
  expect(response.status).toBe(201);
  const publicId = (app.json(response).payment as Record<string, unknown>).id as string;
  const rows = await database.query<{ id: number }>(
    `SELECT t.id FROM collect.transactions t
       JOIN collect.payments p ON p.id = t.payment_id
      WHERE p.reference = $1 AND p.business_id = $2`,
    [reference, businessId],
  );
  return { publicId, reference, transactionId: rows[0]!.id };
}

/** A verified collection that matches the quoted transfer amount, i.e. a creditable one. */
function goodVerify(reference: string, tag: string) {
  return {
    outcome: "success" as const,
    value: {
      providerTransactionId: `flw_${tag}`,
      reference,
      providerSessionRef: `SESSION-${tag}`,
      status: "successful" as const,
      amount: ngn("5102.00"),
      amountCharged: ngn("5102.00"),
      providerFee: ngn("70.00"),
      method: "bank_transfer" as const,
      paidAt: new Date("2026-08-18T12:00:00Z"),
      customerEmail: "payer@example.test",
      destinationAccountNumber: "7825036221",
      providerStatusRaw: "successful",
      declineReason: null,
    },
  };
}

/** Deliver one inbound webhook with a controlled provider behaviour. */
async function deliver(
  reference: string,
  providerEventId: string,
  behaviour: Parameters<typeof providerDouble>[0],
) {
  const webhookApp = createTestApp(database, {
    provider: providerDouble({ event: { providerEventId, reference }, ...behaviour }),
  });
  return webhookApp.send("POST", "/v1/webhooks/provider", { body: { event: "charge.completed" } });
}

/** Ledger + balance snapshot for one business, for before/after comparison. */
async function moneyState(): Promise<{ payable: number; entries: number }> {
  const rows = await database.query<{ payable: string | number; entries: string }>(
    `SELECT coalesce(sum(CASE WHEN e.direction = 'credit' THEN e.amount_minor
                              ELSE -e.amount_minor END), 0) AS payable,
            count(*)::text AS entries
       FROM collect.ledger_entries e
       JOIN collect.ledger_accounts a ON a.id = e.ledger_account_id
      WHERE a.code = 'merchant_payable' AND e.business_id = $1 AND e.environment = 'sandbox'`,
    [businessId],
  );
  return { payable: Number(rows[0]!.payable), entries: Number(rows[0]!.entries) };
}

async function ledgerRowCount(transactionId: number): Promise<number> {
  const rows = await database.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM collect.ledger_entries e
       JOIN collect.ledger_transactions lt ON lt.id = e.ledger_transaction_id
      WHERE lt.transaction_id = $1`,
    [transactionId],
  );
  return Number(rows[0]!.count);
}

async function paymentStatus(transactionId: number): Promise<{ payment: string; txn: string }> {
  const rows = await database.query<{ payment: string; txn: string }>(
    `SELECT p.status AS payment, t.status AS txn
       FROM collect.transactions t JOIN collect.payments p ON p.id = t.payment_id
      WHERE t.id = $1`,
    [transactionId],
  );
  return rows[0]!;
}

// ---------------------------------------------------------------------------
// Duplicate provider events
// ---------------------------------------------------------------------------

describe("duplicate provider events", () => {
  it("credits once and only once when the provider redelivers the same event", async () => {
    const payment = await createPayment();
    const eventId = `evt_dup_${(sequence += 1)}`;
    const behaviour = { verify: goodVerify(payment.reference, `dup_${sequence}`) };

    const before = await moneyState();
    const first = await deliver(payment.reference, eventId, behaviour);
    expect(first.headers["x-collect-outcome"]).toBe("credited");
    const afterFirst = await moneyState();

    // The provider redelivers — the ordinary case, not an attack.
    const second = await deliver(payment.reference, eventId, behaviour);
    // Acknowledged so the provider stops retrying, and reported as a duplicate.
    expect(second.status).toBe(200);
    expect(second.headers["x-collect-outcome"]).toBe("duplicate");

    const afterSecond = await moneyState();
    expect(afterFirst.payable).toBe(before.payable + (QUOTED_TRANSFER_MINOR - 7_000));
    // The redelivery moved NOTHING.
    expect(afterSecond).toEqual(afterFirst);
    expect(await ledgerRowCount(payment.transactionId)).toBe(2);
  });

  it("refuses to credit twice even when a DIFFERENT event id reports the same payment", async () => {
    /*
     * The dedupe constraint keys on the provider event id, so a provider that emits a
     * second, genuinely distinct event for an already-credited payment gets past it. The
     * defence is the payment's own state: an already-successful transaction is not
     * credited again.
     */
    const payment = await createPayment();
    const first = await deliver(payment.reference, `evt_a_${(sequence += 1)}`, {
      verify: goodVerify(payment.reference, `a_${sequence}`),
    });
    expect(first.headers["x-collect-outcome"]).toBe("credited");
    const afterFirst = await moneyState();

    const second = await deliver(payment.reference, `evt_b_${(sequence += 1)}`, {
      verify: goodVerify(payment.reference, `b_${sequence}`),
    });
    expect(second.status).toBe(200);
    expect(second.headers["x-collect-outcome"]).toBe("duplicate");
    expect(await moneyState()).toEqual(afterFirst);
    expect(await ledgerRowCount(payment.transactionId)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Provider verification failures
// ---------------------------------------------------------------------------

describe("provider verification failures", () => {
  it("declines without crediting when the provider reports the collection failed", async () => {
    const payment = await createPayment();
    const before = await moneyState();

    const response = await deliver(payment.reference, `evt_declined_${(sequence += 1)}`, {
      verify: {
        outcome: "success",
        value: {
          ...goodVerify(payment.reference, `dec_${sequence}`).value,
          status: "failed",
          providerStatusRaw: "failed",
          declineReason: "Insufficient funds.",
        },
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers["x-collect-outcome"]).toBe("declined");
    const status = await paymentStatus(payment.transactionId);
    expect(status.txn).toBe("failed");
    expect(status.payment).not.toBe("succeeded");
    // A declined collection posts nothing. There is no money to account for.
    expect(await ledgerRowCount(payment.transactionId)).toBe(0);
    expect(await moneyState()).toEqual(before);
  });

  it("holds an INDETERMINATE verification without touching the payment or the money", async () => {
    /*
     * The most dangerous outcome available. "We could not establish what happened" must
     * never be recorded as either success or failure — a false failure invites the payer to
     * pay again, and a false success credits money that may not exist.
     */
    const payment = await createPayment();
    const before = await moneyState();

    const response = await deliver(payment.reference, `evt_indet_${(sequence += 1)}`, {
      verify: {
        outcome: "indeterminate",
        reason: "The provider did not respond in time.",
        reference: payment.reference,
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers["x-collect-outcome"]).toBe("indeterminate");
    const status = await paymentStatus(payment.transactionId);
    // Still outstanding — neither credited nor failed.
    expect(status.payment).toBe("pending");
    expect(status.txn).toBe("pending");
    expect(await ledgerRowCount(payment.transactionId)).toBe(0);
    expect(await moneyState()).toEqual(before);

    // The delivery is closed out as indeterminate so a sweep can pick it up again.
    const delivery = await database.query<{ status: string }>(
      `SELECT status::text AS status FROM collect.provider_webhook_events
        WHERE provider_event_id = $1`,
      [`evt_indet_${sequence}`],
    );
    expect(delivery[0]!.status).toBe("verification_indeterminate");
  });

  it("does not credit when the verify call itself errors", async () => {
    const payment = await createPayment();
    const before = await moneyState();

    const response = await deliver(payment.reference, `evt_err_${(sequence += 1)}`, {
      verify: { outcome: "error", code: "server_error", message: "Upstream 500.", retryable: true },
    });

    expect(response.status).toBe(200);
    expect(response.headers["x-collect-outcome"]).toBe("rejected");
    expect(await ledgerRowCount(payment.transactionId)).toBe(0);
    expect(await moneyState()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Amount and currency disagreement
// ---------------------------------------------------------------------------

describe("amount and currency disagreement", () => {
  it("HOLDS an underpayment rather than crediting a smaller amount", async () => {
    const payment = await createPayment();
    const before = await moneyState();

    // The payer sent the FACE amount, not the fee-inclusive quoted amount — the classic
    // underpayment, and exactly what happens if a checkout shows the wrong figure.
    const response = await deliver(payment.reference, `evt_under_${(sequence += 1)}`, {
      verify: {
        outcome: "success",
        value: {
          ...goodVerify(payment.reference, `under_${sequence}`).value,
          amount: ngn("5000.00"),
          amountCharged: ngn("5000.00"),
        },
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers["x-collect-outcome"]).toBe("held");
    expect((await paymentStatus(payment.transactionId)).payment).not.toBe("succeeded");
    expect(await ledgerRowCount(payment.transactionId)).toBe(0);
    expect(await moneyState()).toEqual(before);

    // A held inflow becomes an actionable discrepancy rather than vanishing.
    const discrepancies = await database.query<{ kind: string; state: string }>(
      `SELECT kind::text AS kind, state::text AS state FROM collect.payment_discrepancies
        WHERE transaction_id = $1`,
      [payment.transactionId],
    );
    expect(discrepancies.length).toBeGreaterThanOrEqual(1);
    expect(discrepancies[0]!.state).toBe("open");
  });

  it("HOLDS an overpayment too, instead of silently keeping the difference", async () => {
    const payment = await createPayment();
    const before = await moneyState();

    const response = await deliver(payment.reference, `evt_over_${(sequence += 1)}`, {
      verify: {
        outcome: "success",
        value: {
          ...goodVerify(payment.reference, `over_${sequence}`).value,
          amount: ngn("9000.00"),
          amountCharged: ngn("9000.00"),
        },
      },
    });

    expect(response.headers["x-collect-outcome"]).toBe("held");
    expect(await ledgerRowCount(payment.transactionId)).toBe(0);
    expect(await moneyState()).toEqual(before);
  });

  it("HOLDS a currency mismatch, never converting", async () => {
    const payment = await createPayment();
    const before = await moneyState();

    const response = await deliver(payment.reference, `evt_ccy_${(sequence += 1)}`, {
      verify: {
        outcome: "success",
        value: {
          ...goodVerify(payment.reference, `ccy_${sequence}`).value,
          amount: fromDecimalString("5102.00", "USD"),
          amountCharged: fromDecimalString("5102.00", "USD"),
          providerFee: fromDecimalString("70.00", "USD"),
        },
      },
    });

    expect(response.headers["x-collect-outcome"]).toBe("held");
    expect(await ledgerRowCount(payment.transactionId)).toBe(0);
    expect(await moneyState()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Webhook transport failures
// ---------------------------------------------------------------------------

describe("inbound webhook failures", () => {
  it("rejects an unauthenticated delivery and persists absolutely nothing", async () => {
    const payment = await createPayment();
    const before = await moneyState();
    const countBefore = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.provider_webhook_events`,
    );

    const webhookApp = createTestApp(database, {
      provider: providerDouble({ authenticated: false, event: { reference: payment.reference } }),
    });
    const response = await webhookApp.send("POST", "/v1/webhooks/provider", {
      body: { event: "charge.completed" },
    });

    // NOT acknowledged: an unauthenticated delivery must not be told "received".
    expect(response.status).toBe(401);
    const countAfter = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.provider_webhook_events`,
    );
    expect(Number(countAfter[0]!.count)).toBe(Number(countBefore[0]!.count));
    expect(await ledgerRowCount(payment.transactionId)).toBe(0);
    expect(await moneyState()).toEqual(before);
  });

  it("rejects a malformed body before any store is touched", async () => {
    const countBefore = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.provider_webhook_events`,
    );
    const response = await app.send("POST", "/v1/webhooks/provider", { rawBody: "{not json" });
    expect(response.status).toBe(400);
    const countAfter = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.provider_webhook_events`,
    );
    expect(Number(countAfter[0]!.count)).toBe(Number(countBefore[0]!.count));
  });

  it("queues an unattributable inflow instead of guessing an owner", async () => {
    const before = await moneyState();
    const eventId = `evt_orphan_${(sequence += 1)}`;
    const response = await deliver("a-reference-nobody-owns", eventId, {
      event: { destinationAccountNumber: "0000000000" },
      verify: goodVerify("a-reference-nobody-owns", `orphan_${sequence}`),
    });

    expect(response.status).toBe(200);
    expect(response.headers["x-collect-outcome"]).toBe("unattributed");
    // Money we cannot attribute is recorded for a human, never assigned to a merchant.
    const inflows = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.unattributed_inflows WHERE state = 'open'`,
    );
    expect(Number(inflows[0]!.count)).toBeGreaterThanOrEqual(1);
    expect(await moneyState()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------

describe("idempotency on the money-moving route", () => {
  it("replays the stored response instead of creating a second payment", async () => {
    sequence += 1;
    const reference = `IDEM-${sequence}`;
    const body = {
      reference,
      amount: FACE_AMOUNT_MINOR,
      currency: "NGN",
      customer: { email: "payer@example.test" },
    };
    const key = idem();

    const first = await app.send("POST", "/v1/payments", { apiKey, idempotencyKey: key, body });
    expect(first.status).toBe(201);
    expect(first.headers["x-idempotent-replay"]).toBeUndefined();

    const second = await app.send("POST", "/v1/payments", { apiKey, idempotencyKey: key, body });
    expect(second.status).toBe(201);
    expect(second.headers["x-idempotent-replay"]).toBe("true");
    // The same payment, not a second one — and therefore one collection account, not two.
    expect((app.json(second).payment as Record<string, unknown>).id).toBe(
      (app.json(first).payment as Record<string, unknown>).id,
    );

    const payments = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.payments WHERE reference = $1 AND business_id = $2`,
      [reference, businessId],
    );
    expect(Number(payments[0]!.count)).toBe(1);
  });

  it("refuses the same key with a different body", async () => {
    const key = idem();
    const base = { amount: FACE_AMOUNT_MINOR, currency: "NGN" };
    const first = await app.send("POST", "/v1/payments", {
      apiKey,
      idempotencyKey: key,
      body: { ...base, reference: `IDEM-A-${(sequence += 1)}` },
    });
    expect(first.status).toBe(201);

    const conflict = await app.send("POST", "/v1/payments", {
      apiKey,
      idempotencyKey: key,
      body: { ...base, reference: `IDEM-B-${(sequence += 1)}` },
    });
    expect(conflict.status).toBe(409);
  });

  it("holds the key as indeterminate when the provider outcome is unknown, and a retry does not execute", async () => {
    const indeterminateApp = createTestApp(database, {
      provider: providerDouble({
        createAccount: {
          outcome: "indeterminate",
          reason: "The provider did not respond in time.",
          reference: "REF-UNKNOWN",
        },
      }),
    });
    const key = idem();
    const body = {
      reference: `IDEM-IND-${(sequence += 1)}`,
      amount: FACE_AMOUNT_MINOR,
      currency: "NGN",
    };

    const first = await indeterminateApp.send("POST", "/v1/payments", {
      apiKey,
      idempotencyKey: key,
      body,
    });
    // 202, and NOT presented as a failure — a failure would invite a retry that double-charges.
    expect(first.status).toBe(202);
    expect(JSON.stringify(first.body)).not.toMatch(/failed|declined|unsuccessful/i);

    const retry = await indeterminateApp.send("POST", "/v1/payments", {
      apiKey,
      idempotencyKey: key,
      body,
    });
    expect(retry.status).toBe(202);

    const rows = await database.query<{ state: string }>(
      `SELECT state::text AS state FROM collect.idempotency_keys WHERE request_key = $1`,
      [key],
    );
    // Held forever rather than released — the one state a TTL must never free.
    expect(rows[0]!.state).toBe("indeterminate");
  });
});

// ---------------------------------------------------------------------------
// Authorization boundaries
// ---------------------------------------------------------------------------

describe("authorization boundaries", () => {
  it("answers not_found — never forbidden — for another merchant's payment", async () => {
    const payment = await createPayment();
    const response = await app.send("GET", `/v1/payments/${payment.publicId}`, {
      apiKey: otherApiKey,
    });
    // 404, because a 403 would confirm the id exists.
    expect(response.status).toBe(404);
    expect(JSON.stringify(response.body)).not.toMatch(/permission|forbidden|another|belongs/i);
  });

  it("refuses a balance read to a key without the finance scope", async () => {
    const response = await app.send("GET", "/v1/balance", { apiKey: paymentsOnlyKey });
    expect(response.status).toBe(403);
  });

  it("refuses an unauthenticated read of any merchant surface", async () => {
    for (const path of ["/v1/payments", "/v1/balance", "/v1/currencies", "/v1/api_keys"]) {
      expect((await app.send("GET", path)).status).toBe(401);
    }
  });

  it("refuses a revoked key on the very next request", async () => {
    const issued = await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "temp",
      scopes: ["payments:read"],
      pepper: TEST_PEPPER,
    });
    expect((await app.send("GET", "/v1/payments", { apiKey: issued.secret })).status).toBe(200);
    await database.query(
      `UPDATE collect.api_keys SET revoked_at = now(), revoked_reason = 'test' WHERE id = $1`,
      [issued.apiKeyId],
    );
    expect((await app.send("GET", "/v1/payments", { apiKey: issued.secret })).status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Ledger consistency and rollback
// ---------------------------------------------------------------------------

describe("ledger consistency cannot be broken", () => {
  it("refuses an unbalanced posting at COMMIT, even when the application tries", async () => {
    /*
     * The enforcement is a deferred constraint trigger, not an application check, which is
     * the distinction that matters: a future bug in our posting code cannot commit a wrong
     * ledger, because the database refuses the transaction.
     */
    const error = await captureError(() =>
      database.collect.withTenant({ businessId, environment: "sandbox" }, async ({ tx }) => {
        const accounts = await tx
          .select({ id: schema.ledgerAccounts.id })
          .from(schema.ledgerAccounts)
          .where(
            and(
              eq(schema.ledgerAccounts.businessId, businessId),
              eq(schema.ledgerAccounts.environment, "sandbox"),
              eq(schema.ledgerAccounts.code, "merchant_payable"),
              eq(schema.ledgerAccounts.currency, "NGN"),
            ),
          )
          .limit(1);

        const group = await tx
          .insert(schema.ledgerTransactions)
          .values({
            publicId: `ltx_e2e_bad_${(sequence += 1)}`,
            businessId,
            environment: "sandbox",
            entryType: "adjustment",
            currency: "NGN",
            description: "deliberately unbalanced",
          })
          .returning({ id: schema.ledgerTransactions.id });

        // One side only. This is what a half-written posting looks like.
        await tx.insert(schema.ledgerEntries).values({
          ledgerTransactionId: group[0]!.id,
          businessId,
          environment: "sandbox",
          ledgerAccountId: accounts[0]!.id,
          direction: "credit",
          amountMinor: 1_000,
          currency: "NGN",
          entryType: "adjustment",
        });
        // No matching debit. Commit must be refused.
      }),
    );
    // The DATABASE's own words, not an application message.
    expect(error.message).toMatch(/does not balance/);
  });

  it("leaves NO unbalanced ledger group anywhere in the database", async () => {
    /*
     * The sweep. After every success, failure, hold, decline, duplicate and rollback this
     * suite has provoked, not one ledger group in the entire database may be unbalanced.
     * This is the assertion the whole phase exists to make.
     */
    const unbalanced = await database.query<{
      ledger_transaction_id: number;
      debit: string;
      credit: string;
    }>(
      `SELECT lt.id AS ledger_transaction_id,
              coalesce(sum(CASE WHEN e.direction = 'debit'  THEN e.amount_minor END), 0)::text AS debit,
              coalesce(sum(CASE WHEN e.direction = 'credit' THEN e.amount_minor END), 0)::text AS credit
         FROM collect.ledger_transactions lt
         JOIN collect.ledger_entries e ON e.ledger_transaction_id = lt.id
        GROUP BY lt.id
       HAVING coalesce(sum(CASE WHEN e.direction = 'debit'  THEN e.amount_minor END), 0)
           <> coalesce(sum(CASE WHEN e.direction = 'credit' THEN e.amount_minor END), 0)`,
    );
    expect(unbalanced).toEqual([]);

    // And the sweep is not vacuous: this suite really did post ledger entries.
    const total = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.ledger_entries`,
    );
    expect(Number(total[0]!.count)).toBeGreaterThan(0);
  });

  it("leaves no ledger group mixing currencies", async () => {
    const mixed = await database.query<{ ledger_transaction_id: number }>(
      `SELECT lt.id AS ledger_transaction_id
         FROM collect.ledger_transactions lt
         JOIN collect.ledger_entries e ON e.ledger_transaction_id = lt.id
        GROUP BY lt.id
       HAVING count(DISTINCT e.currency) > 1`,
    );
    expect(mixed).toEqual([]);
  });

  it("keeps every merchant payable non-negative", async () => {
    // A negative payable means we believe a merchant owes US money from a collection,
    // which is never a state a collection flow should be able to produce.
    const negative = await database.query<{ business_id: number; payable: string }>(
      `SELECT e.business_id,
              sum(CASE WHEN e.direction = 'credit' THEN e.amount_minor ELSE -e.amount_minor END)::text AS payable
         FROM collect.ledger_entries e
         JOIN collect.ledger_accounts a ON a.id = e.ledger_account_id
        WHERE a.code = 'merchant_payable'
        GROUP BY e.business_id
       HAVING sum(CASE WHEN e.direction = 'credit' THEN e.amount_minor ELSE -e.amount_minor END) < 0`,
    );
    expect(negative).toEqual([]);
  });

  it("never leaves a succeeded payment without a balanced ledger group", async () => {
    /*
     * The other direction of the same invariant: every credited transaction must HAVE a
     * posting. A success with no ledger group would be money owed to a merchant that their
     * balance does not include.
     */
    const orphans = await database.query<{ transaction_id: number }>(
      `SELECT t.id AS transaction_id
         FROM collect.transactions t
        WHERE t.status = 'successful'
          AND NOT EXISTS (
            SELECT 1 FROM collect.ledger_transactions lt
             WHERE lt.transaction_id = t.id AND lt.entry_type = 'collection')`,
    );
    expect(orphans).toEqual([]);
  });
});
