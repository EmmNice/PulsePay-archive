/**
 * The database's own enforcement of the payment lifecycle.
 *
 * WHY THESE RULES EXIST TWICE
 *
 *   `stateMachine.ts` is where the rules are authored and read. Migration 0005
 *   repeats them as a table and a trigger. Two definitions of one thing is a real
 *   cost, and it is paid deliberately.
 *
 *   The application check protects the application path. The paths it does not
 *   protect are the ones that matter at 3am: a support engineer running an UPDATE to
 *   "unstick" a payment, a one-off backfill, an endpoint written by somebody who has
 *   not read the module. Every one of those can set a payment to `succeeded` with no
 *   provider evidence, and `stateMachine.ts` will never be consulted.
 *
 *   The cost of two definitions is drift, and the first test in this file is what
 *   makes that cost bearable: it reads the SQL table out of a real database and
 *   compares it to the TypeScript table edge for edge, in both directions.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, captureError, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import { paymentRules, transactionRules } from "./stateMachine.js";

let database: TestDatabase;
let businessId: number;

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database);
}, 60_000);

afterAll(async () => {
  await database?.close();
});

let sequence = 0;

/**
 * A fresh provider transaction id per call.
 *
 * `transactions` carries a UNIQUE constraint on the provider transaction id, which
 * is a money-safety guarantee rather than hygiene: two transactions cannot both
 * claim the same provider payment, so one inflow cannot be credited twice even if
 * every application-layer dedupe is bypassed. Reusing a literal id here made two
 * tests collide on it, which is the constraint working.
 */
const providerTxn = () => `flw_txn_${(sequence += 1)}`;

/** A payment in a known state, bypassing the trigger via a direct INSERT. */
async function seedPayment(status = "initialized"): Promise<number> {
  sequence += 1;
  const rows = await database.query<{ id: number }>(
    `INSERT INTO collect.payments
       (public_id, business_id, environment, reference, amount_minor, currency, status)
     VALUES ($1, $2, 'sandbox', $3, 500000, 'NGN', $4)
     RETURNING id`,
    [`pay_t${sequence}`, businessId, `REF-${sequence}`, status],
  );
  return rows[0]!.id;
}

async function seedTransaction(paymentId: number, status = "created"): Promise<number> {
  sequence += 1;
  const rows = await database.query<{ id: number }>(
    `INSERT INTO collect.transactions
       (public_id, business_id, environment, payment_id, pulsepay_reference, status,
        currency, gross_amount_minor, provider, meta)
     VALUES ($1, $2, 'sandbox', $3, $4, $5, 'NGN', 500000, 'flutterwave', '{}'::jsonb)
     RETURNING id`,
    [`txn_t${sequence}`, businessId, paymentId, `PPC-${sequence}`, status],
  );
  return rows[0]!.id;
}

/** Update a status the way the application does: evidence declared, in a transaction. */
async function transition(
  table: "payments" | "transactions",
  id: number,
  status: string,
  evidence: string | null,
  extraSet = "",
): Promise<void> {
  await database.exec("BEGIN");
  try {
    if (evidence !== null) {
      await database.exec(`SET LOCAL app.transition_evidence = '${evidence}'`);
    }
    await database.query(
      `UPDATE collect.${table} SET status = $1${extraSet ? `, ${extraSet}` : ""} WHERE id = $2`,
      [status, id],
    );
    await database.exec("COMMIT");
  } catch (error) {
    await database.exec("ROLLBACK");
    throw error;
  }
}

describe("the SQL rule table and the TypeScript rule table", () => {
  it("agree edge for edge, in both directions", async () => {
    /*
     * THE TEST THAT JUSTIFIES THE DUPLICATION.
     *
     * Compared as sets of (machine, from, to, evidence) triples, and asserted both
     * ways: a rule in SQL that TypeScript does not know about means the application
     * refuses something the database would permit, which is merely annoying. A rule in
     * TypeScript that SQL does not have means the application permits something the
     * database will reject at runtime — a 500 on the webhook path, which makes the
     * provider retry forever.
     */
    const rows = await database.query<{
      machine: string;
      from_status: string;
      to_status: string;
      evidence: string;
    }>(`SELECT machine, from_status, to_status, evidence FROM collect.status_transition_rules`);

    const inSql = new Set(
      rows.map((r) => `${r.machine}:${r.from_status}→${r.to_status}:${r.evidence}`),
    );

    const inTypeScript = new Set<string>();
    for (const rule of paymentRules()) {
      for (const evidence of rule.evidence) {
        inTypeScript.add(`payment:${rule.from}→${rule.to}:${evidence}`);
      }
    }
    for (const rule of transactionRules()) {
      for (const evidence of rule.evidence) {
        inTypeScript.add(`transaction:${rule.from}→${rule.to}:${evidence}`);
      }
    }

    const onlyInSql = [...inSql].filter((edge) => !inTypeScript.has(edge)).sort();
    const onlyInTypeScript = [...inTypeScript].filter((edge) => !inSql.has(edge)).sort();

    expect(onlyInSql, "in migration 0005 but not in stateMachine.ts").toEqual([]);
    expect(onlyInTypeScript, "in stateMachine.ts but not in migration 0005").toEqual([]);
  });

  it("is readable by a tenant connection, because the trigger runs as one", async () => {
    // The trigger consults this table on every status change. If `collect_app` could
    // not read it, every merchant-initiated transition would fail — and it would fail
    // only in production, where the app is not a superuser.
    const rows = await database.asTenant(businessId, (tx) =>
      tx.query(`SELECT count(*)::int AS n FROM collect.status_transition_rules`),
    );
    expect((rows[0] as { n: number }).n).toBeGreaterThan(0);
  });

  it("is not writable by a tenant connection", async () => {
    /*
     * A tenant able to INSERT here could add its own edge — `pending → succeeded` on
     * `merchant_intent`, say — and then legally credit itself. That is privilege
     * escalation dressed as a configuration change, so the privilege is revoked rather
     * than merely unused.
     */
    const error = await captureError(() =>
      database.asTenant(businessId, (tx) =>
        tx.query(
          `INSERT INTO collect.status_transition_rules
             (machine, from_status, to_status, evidence, note)
           VALUES ('payment', 'pending', 'succeeded', 'merchant_intent', 'self-serve')`,
        ),
      ),
    );
    expect(error.code).toBe("42501");
  });
});

describe("the transition trigger", () => {
  it("permits a declared edge", async () => {
    const paymentId = await seedPayment("initialized");
    await transition("payments", paymentId, "pending", "merchant_intent");
    const rows = await database.query<{ status: string }>(
      `SELECT status FROM collect.payments WHERE id = $1`,
      [paymentId],
    );
    expect(rows[0]!.status).toBe("pending");
  });

  it("refuses a status change that declares no evidence", async () => {
    /*
     * The default is refusal, not a permissive fallback. An UPDATE typed into psql
     * declares nothing, so this is the branch that stops the 3am manual fix — which is
     * the entire reason the rules are in the database as well.
     */
    const paymentId = await seedPayment("initialized");
    const error = await captureError(() =>
      transition("payments", paymentId, "pending", null),
    );
    expect(error.code).toBe("23514");
    expect(error.message).toMatch(/app\.transition_evidence/);
  });

  it("refuses an undeclared edge and says what would have been accepted", async () => {
    // An operator hitting this needs to know the admissible evidence, or they will try
    // values until one works — and one of them will be the one that credits money.
    const paymentId = await seedPayment("pending");
    const error = await captureError(() =>
      transition("payments", paymentId, "succeeded", "merchant_intent"),
    );
    expect(error.code).toBe("23514");
    expect(error.message).toMatch(/Admissible evidence: provider_verified, reconciliation/);
  });

  it("says so plainly when no route exists at all", async () => {
    const paymentId = await seedPayment("succeeded");
    const error = await captureError(() =>
      transition("payments", paymentId, "pending", "provider_verified"),
    );
    expect(error.message).toMatch(/no such transition by any route/);
  });

  it("refuses an admin marking a payment succeeded", async () => {
    // The application refuses this too. Both refusals are needed: the admin panel is
    // precisely the surface most likely to grow a "mark as paid" button.
    const paymentId = await seedPayment("pending");
    const error = await captureError(() =>
      transition("payments", paymentId, "succeeded", "admin_action"),
    );
    expect(error.code).toBe("23514");
  });

  it("permits an admin cancelling one", async () => {
    // Support must be able to do its job. The line is drawn at creating money, not at
    // touching payments.
    const paymentId = await seedPayment("pending");
    await transition("payments", paymentId, "cancelled", "admin_action");
    const rows = await database.query<{ status: string }>(
      `SELECT status FROM collect.payments WHERE id = $1`,
      [paymentId],
    );
    expect(rows[0]!.status).toBe("cancelled");
  });

  it("lets a late transfer rescue an expired payment", async () => {
    // Bank transfers do not respect our expiry window, and the money is genuinely in
    // our account when they land.
    const paymentId = await seedPayment("expired");
    await transition("payments", paymentId, "succeeded", "provider_verified");
    const rows = await database.query<{ status: string }>(
      `SELECT status FROM collect.payments WHERE id = $1`,
      [paymentId],
    );
    expect(rows[0]!.status).toBe("succeeded");
  });

  it("allows a no-op update without evidence", async () => {
    // Writing the same status is not a transition. Requiring evidence for it would
    // make an idempotent upsert fail, and the workaround for that would be to set
    // evidence unconditionally — which is how the guard gets neutered.
    const paymentId = await seedPayment("pending");
    await transition("payments", paymentId, "pending", null);
    const rows = await database.query<{ status: string }>(
      `SELECT status FROM collect.payments WHERE id = $1`,
      [paymentId],
    );
    expect(rows[0]!.status).toBe("pending");
  });

  it("applies to transactions as well as payments", async () => {
    const paymentId = await seedPayment("pending");
    const transactionId = await seedTransaction(paymentId, "pending");
    const error = await captureError(() =>
      transition("transactions", transactionId, "successful", "admin_action"),
    );
    expect(error.code).toBe("23514");
  });
});

describe("the transition audit trail", () => {
  it("is written by the database, not by the application", async () => {
    /*
     * A log the application maintains is one that eventually has gaps — the endpoint
     * written in a hurry, the backfill, the support fix. Writing it in the trigger
     * means there is no way to change a status without recording it.
     */
    const paymentId = await seedPayment("initialized");
    await transition("payments", paymentId, "pending", "provider_accepted");

    const rows = await database.query<{
      from_status: string;
      to_status: string;
      source: string;
    }>(
      `SELECT from_status, to_status, source FROM collect.payment_state_transitions
        WHERE payment_id = $1`,
      [paymentId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      from_status: "initialized",
      to_status: "pending",
      source: "provider_accepted",
    });
  });

  it("records every step of a multi-step lifecycle in order", async () => {
    const paymentId = await seedPayment("initialized");
    await transition("payments", paymentId, "pending", "merchant_intent");
    await transition("payments", paymentId, "processing", "provider_accepted");
    await transition("payments", paymentId, "succeeded", "provider_verified");

    const rows = await database.query<{ from_status: string; to_status: string }>(
      `SELECT from_status, to_status FROM collect.payment_state_transitions
        WHERE payment_id = $1 ORDER BY id`,
      [paymentId],
    );
    // Ordered by insertion, which is the order they happened. A merchant-facing
    // timeline is built directly from this, so the sequence is the assertion.
    expect(rows.map((r) => `${r.from_status}→${r.to_status}`)).toEqual([
      "initialized→pending",
      "pending→processing",
      "processing→succeeded",
    ]);
  });

  it("writes nothing for a no-op", async () => {
    const paymentId = await seedPayment("pending");
    await transition("payments", paymentId, "pending", "merchant_intent");
    const rows = await database.query(
      `SELECT 1 FROM collect.payment_state_transitions WHERE payment_id = $1`,
      [paymentId],
    );
    expect(rows).toHaveLength(0);
  });

  it("writes nothing for a refused transition", async () => {
    // The BEFORE trigger raises, so the statement never reaches the AFTER trigger. An
    // audit row for an attempt that did not happen would be worse than none.
    const paymentId = await seedPayment("pending");
    await captureError(() => transition("payments", paymentId, "succeeded", "admin_action"));
    const rows = await database.query(
      `SELECT 1 FROM collect.payment_state_transitions WHERE payment_id = $1`,
      [paymentId],
    );
    expect(rows).toHaveLength(0);
  });

  it("links a transaction transition to both the transaction and its payment", async () => {
    // So a merchant-facing timeline can be built from one query rather than a union.
    const paymentId = await seedPayment("pending");
    const transactionId = await seedTransaction(paymentId, "pending");
    await transition(
      "transactions",
      transactionId,
      "successful",
      "provider_verified",
      `provider_transaction_id = '${providerTxn()}', completed_at = now()`,
    );

    const rows = await database.query<{ payment_id: number; transaction_id: number }>(
      `SELECT payment_id, transaction_id FROM collect.payment_state_transitions
        WHERE transaction_id = $1`,
      [transactionId],
    );
    expect(rows[0]).toMatchObject({ payment_id: paymentId, transaction_id: transactionId });
  });
});

describe("a success must carry its evidence", () => {
  it("cannot be recorded without a provider transaction id", async () => {
    /*
     * The verified-signal requirement as a CHECK constraint. A row asserting a
     * merchant was paid, with nothing identifying the payment at the provider, is
     * unreconcilable — and it is exactly what a well-meaning manual fix produces.
     */
    const paymentId = await seedPayment("pending");
    const transactionId = await seedTransaction(paymentId, "pending");
    const error = await captureError(() =>
      transition("transactions", transactionId, "successful", "provider_verified"),
    );
    expect(error.code).toBe("23514");
    expect(error.message).toMatch(/transactions_successful_needs_provider_id/);
  });

  it("cannot be recorded without a completion timestamp", async () => {
    const paymentId = await seedPayment("pending");
    const transactionId = await seedTransaction(paymentId, "pending");
    const error = await captureError(() =>
      transition(
        "transactions",
        transactionId,
        "successful",
        "provider_verified",
        `provider_transaction_id = '${providerTxn()}'`,
      ),
    );
    expect(error.code).toBe("23514");
  });

  it("succeeds when both are present", async () => {
    const paymentId = await seedPayment("pending");
    const transactionId = await seedTransaction(paymentId, "pending");
    await transition(
      "transactions",
      transactionId,
      "successful",
      "provider_verified",
      `provider_transaction_id = '${providerTxn()}', completed_at = now()`,
    );
    const rows = await database.query<{ status: string }>(
      `SELECT status FROM collect.transactions WHERE id = $1`,
      [transactionId],
    );
    expect(rows[0]!.status).toBe("successful");
  });

  it("requires a reason on a failure", async () => {
    // An unexplained failed transaction cannot be answered when the merchant's
    // customer asks what happened.
    const paymentId = await seedPayment("pending");
    const transactionId = await seedTransaction(paymentId, "pending");
    const error = await captureError(() =>
      transition("transactions", transactionId, "failed", "provider_verified"),
    );
    expect(error.code).toBe("23514");
    expect(error.message).toMatch(/transactions_failed_needs_reason/);
  });

  it("requires a timestamp on a reversal", async () => {
    const paymentId = await seedPayment("pending");
    const transactionId = await seedTransaction(paymentId, "pending");
    await transition(
      "transactions",
      transactionId,
      "successful",
      "provider_verified",
      `provider_transaction_id = '${providerTxn()}', completed_at = now()`,
    );
    const error = await captureError(() =>
      transition("transactions", transactionId, "reversed", "provider_verified"),
    );
    expect(error.code).toBe("23514");
    expect(error.message).toMatch(/transactions_reversed_needs_timestamp/);
  });
});

describe("one provider payment cannot be credited twice", () => {
  it("is enforced by a unique constraint, not only by application dedupe", async () => {
    /*
     * Found by two tests in this file colliding on a hard-coded provider transaction
     * id, which is the constraint working.
     *
     * It is the last line of defence behind gate 2. Every application-layer dedupe
     * could be bypassed — a replayed delivery arriving while the first is mid-flight, a
     * reconciliation sweep racing a webhook, a backfill — and the database still
     * refuses to let two transactions claim the same provider payment. Without it, the
     * dedupe would be a check-then-act race under concurrency.
     */
    const paymentA = await seedPayment("pending");
    const paymentB = await seedPayment("pending");
    const transactionA = await seedTransaction(paymentA, "pending");
    const transactionB = await seedTransaction(paymentB, "pending");
    const shared = providerTxn();

    await transition(
      "transactions",
      transactionA,
      "successful",
      "provider_verified",
      `provider_transaction_id = '${shared}', completed_at = now()`,
    );

    const error = await captureError(() =>
      transition(
        "transactions",
        transactionB,
        "successful",
        "provider_verified",
        `provider_transaction_id = '${shared}', completed_at = now()`,
      ),
    );
    expect(error.code).toBe("23505");
  });
});

describe("an indeterminate idempotency record", () => {
  async function seedKey(state: string, extra: Record<string, string> = {}): Promise<void> {
    sequence += 1;
    await database.query(
      `INSERT INTO collect.idempotency_keys
         (business_id, environment, scope, request_key, request_fingerprint, state,
          response_status, indeterminate_reason, expires_at)
       VALUES ($1, 'sandbox', 'payouts.create', $2, 'fp', $3, $4, $5, now() - interval '1 day')`,
      [
        businessId,
        `key-${sequence}`,
        state,
        extra.responseStatus ?? null,
        extra.reason ?? (state === "indeterminate" ? "Provider timed out." : null),
      ],
    );
  }

  it("cannot be deleted by the expiry sweep", async () => {
    /*
     * THE ONE THAT WOULD OTHERWISE BITE SILENTLY.
     *
     * `decideIdempotency` refuses to release an indeterminate key, but the thing that
     * would release it is not the request path — it is the TTL reclamation job, whose
     * whole purpose is deleting expired rows. One `DELETE WHERE expires_at < now()`
     * without an extra predicate and the double-charge guard is gone for every key at
     * once, with nothing logged.
     *
     * Note the fixture: `expires_at` is deliberately in the past, so this is exactly
     * the row that sweep would target.
     */
    await seedKey("indeterminate");
    const error = await captureError(() =>
      database.query(`DELETE FROM collect.idempotency_keys WHERE expires_at < now()`),
    );
    expect(error.code).toBe("23001");
    expect(error.message).toMatch(/may charge twice/);
  });

  it("cannot be returned to in_progress", async () => {
    // `in_progress` is the state that permits execution, so this edge is the release.
    await seedKey("indeterminate");
    const error = await captureError(() =>
      database.query(
        `UPDATE collect.idempotency_keys SET state = 'in_progress' WHERE state = 'indeterminate'`,
      ),
    );
    expect(error.code).toBe("23001");
  });

  it("can be resolved to completed once somebody knows what happened", async () => {
    // The intended exit. Reconciliation or a human with the provider's answer.
    await seedKey("indeterminate");
    await database.query(
      `UPDATE collect.idempotency_keys
          SET state = 'completed', response_status = 201, response_body = '{}'::jsonb
        WHERE state = 'indeterminate'`,
    );
    const rows = await database.query<{ state: string }>(
      `SELECT state FROM collect.idempotency_keys WHERE request_key = $1`,
      [`key-${sequence}`],
    );
    expect(rows[0]!.state).toBe("completed");
  });

  it("must carry a reason", async () => {
    // The reason is what a human needs in order to resolve it, and reconstructing it
    // from logs later is exactly the work that does not get done.
    sequence += 1;
    const error = await captureError(() =>
      database.query(
        `INSERT INTO collect.idempotency_keys
           (business_id, environment, scope, request_key, request_fingerprint, state, expires_at)
         VALUES ($1, 'sandbox', 's', $2, 'fp', 'indeterminate', now())`,
        [businessId, `key-${sequence}`],
      ),
    );
    expect(error.code).toBe("23514");
    expect(error.message).toMatch(/indeterminate_has_reason/);
  });
});

describe("a completed idempotency record", () => {
  it("must carry the response it will replay", async () => {
    /*
     * Without this, a record can exist that is neither replayable (no stored response)
     * nor re-executable (state is completed), and the request path has to guess. The
     * application treats that state as indeterminate; this stops it being created.
     */
    sequence += 1;
    const error = await captureError(() =>
      database.query(
        `INSERT INTO collect.idempotency_keys
           (business_id, environment, scope, request_key, request_fingerprint, state, expires_at)
         VALUES ($1, 'sandbox', 's', $2, 'fp', 'completed', now())`,
        [businessId, `key-c${sequence}`],
      ),
    );
    expect(error.code).toBe("23514");
    expect(error.message).toMatch(/completed_has_response/);
  });

  it("cannot be reopened", async () => {
    // Its stored response has already been returned to the caller, so changing it
    // would make our record disagree with what the merchant was told.
    sequence += 1;
    await database.query(
      `INSERT INTO collect.idempotency_keys
         (business_id, environment, scope, request_key, request_fingerprint, state,
          response_status, expires_at)
       VALUES ($1, 'sandbox', 's', $2, 'fp', 'completed', 201, now())`,
      [businessId, `key-r${sequence}`],
    );
    const error = await captureError(() =>
      database.query(
        `UPDATE collect.idempotency_keys SET state = 'in_progress' WHERE request_key = $1`,
        [`key-r${sequence}`],
      ),
    );
    expect(error.code).toBe("23001");
  });
});

describe("the discrepancy queue", () => {
  it("refuses a resolution with no explanation", async () => {
    // A resolution without a note is an unexplained decision about somebody's money.
    sequence += 1;
    await database.query(
      `INSERT INTO collect.payment_discrepancies
         (public_id, business_id, environment, provider, kind,
          expected_amount_minor, actual_amount_minor, currency, detail, payload)
       VALUES ($1, $2, 'sandbox', 'flutterwave', 'overpaid', 500000, 510000, 'NGN',
               'Payer sent 100.00 more than expected.', '{}'::jsonb)`,
      [`dsc_${sequence}`, businessId],
    );
    const error = await captureError(() =>
      database.query(
        `UPDATE collect.payment_discrepancies SET state = 'resolved', resolved_at = now()
          WHERE public_id = $1`,
        [`dsc_${sequence}`],
      ),
    );
    expect(error.code).toBe("23514");
    expect(error.message).toMatch(/resolution_explained/);
  });

  it("requires both amounts on an amount discrepancy", async () => {
    /*
     * Both figures, not the difference. A record holding only the difference cannot be
     * re-derived once the expectation changes, and the difference is the least useful
     * of the three numbers when reconstructing what happened.
     */
    sequence += 1;
    const error = await captureError(() =>
      database.query(
        `INSERT INTO collect.payment_discrepancies
           (public_id, business_id, environment, provider, kind, currency, detail, payload)
         VALUES ($1, $2, 'sandbox', 'flutterwave', 'underpaid', 'NGN', 'Short.', '{}'::jsonb)`,
        [`dsc_x${sequence}`, businessId],
      ),
    );
    expect(error.code).toBe("23514");
    expect(error.message).toMatch(/amounts_present/);
  });

  it("is isolated per tenant and per environment", async () => {
    // The same guarantee as every other tenant table; asserted here because a new
    // table is exactly where the policy gets forgotten.
    const other = await seedBusiness(database);
    sequence += 1;
    await database.query(
      `INSERT INTO collect.payment_discrepancies
         (public_id, business_id, environment, provider, kind, currency, detail, payload)
       VALUES ($1, $2, 'sandbox', 'flutterwave', 'currency_mismatch', 'NGN', 'Wrong currency.', '{}'::jsonb)`,
      [`dsc_i${sequence}`, businessId],
    );

    const seenByOther = await database.asTenant(other, (tx) =>
      tx.query(`SELECT 1 FROM collect.payment_discrepancies`),
    );
    expect(seenByOther).toHaveLength(0);

    const seenInProduction = await database.asTenant(
      businessId,
      (tx) => tx.query(`SELECT 1 FROM collect.payment_discrepancies`),
      "production",
    );
    expect(seenInProduction).toHaveLength(0);

    const seenByOwner = await database.asTenant(businessId, (tx) =>
      tx.query(`SELECT 1 FROM collect.payment_discrepancies`),
    );
    expect(seenByOwner.length).toBeGreaterThan(0);
  });
});
