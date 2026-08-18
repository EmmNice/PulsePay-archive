/**
 * Constraint and trigger behaviour.
 *
 * These assert the rules the database enforces on its own, independent of any
 * application code — the ones that still hold when someone writes SQL by hand at
 * three in the morning during an incident. That is exactly when a financial
 * schema earns its keep.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type TestDatabase,
  captureError,
  createTestDatabase,
  seedBusiness,
} from "./support/database.js";

let database: TestDatabase;
let alice: number;
let bob: number;

beforeAll(async () => {
  database = await createTestDatabase();
  alice = await seedBusiness(database, { legalName: "Alice Retail Ltd" });
  bob = await seedBusiness(database, { legalName: "Bob Logistics Ltd" });
}, 60_000);

afterAll(async () => {
  await database?.close();
});

describe("merchant reference uniqueness", () => {
  it("lets two merchants use the same reference independently", async () => {
    // Every uniqueness rule is composite on business_id, so one merchant's
    // reference can neither collide with nor reveal another's.
    for (const businessId of [alice, bob]) {
      await database.query(
        `INSERT INTO collect.payments
           (public_id, business_id, environment, reference, amount_minor, currency, status)
         VALUES ($1, $2, 'sandbox', 'INV-001', 1000, 'NGN', 'initialized')`,
        [`pay_ref_${businessId}`, businessId],
      );
    }
    const rows = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM collect.payments WHERE reference = 'INV-001'`,
    );
    expect(rows[0]!.count).toBe(2);
  });

  it("rejects the same reference twice within one merchant", async () => {
    const result = await captureError(() =>
      database.query(
        `INSERT INTO collect.payments
           (public_id, business_id, environment, reference, amount_minor, currency, status)
         VALUES ('pay_dupe', $1, 'sandbox', 'INV-001', 1000, 'NGN', 'initialized')`,
        [alice],
      ),
    );
    expect(result.code).toBe("23505");
  });

  it("treats sandbox and production references as separate namespaces", async () => {
    // Test and live data share the table, so the same reference must be usable
    // in both without collision.
    await database.query(
      `INSERT INTO collect.payments
         (public_id, business_id, environment, reference, amount_minor, currency, status)
       VALUES ('pay_live_ref', $1, 'production', 'INV-001', 1000, 'NGN', 'initialized')`,
      [alice],
    );
    const rows = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM collect.payments
        WHERE business_id = $1 AND reference = 'INV-001'`,
      [alice],
    );
    expect(rows[0]!.count).toBe(2);
  });
});

describe("virtual account attribution key", () => {
  const insertAccount = (businessId: number, accountNumber: string, publicId: string) =>
    database.query(
      `INSERT INTO collect.virtual_accounts
         (public_id, business_id, environment, provider, kind, account_number,
          currency, status, expires_at)
       VALUES ($1, $2, 'sandbox', 'flutterwave', 'dynamic', $3, 'NGN', 'active', now() + interval '1 hour')`,
      [publicId, businessId, accountNumber],
    );

  it("refuses a duplicate account number within a provider and environment", async () => {
    // This is the column read on every single inbound transfer to decide whose
    // money it is. A duplicate would make attribution ambiguous, and the
    // consumer platform's equivalent table has neither a unique constraint nor
    // an index on it. Not repeated here.
    await insertAccount(alice, "9519802749", "va_alice_1");
    const result = await captureError(() => insertAccount(bob, "9519802749", "va_bob_1"));
    expect(result.code).toBe("23505");
  });

  it("indexes the attribution key", async () => {
    const rows = await database.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'collect' AND tablename = 'virtual_accounts'
          AND indexdef LIKE '%account_number%'`,
    );
    expect(rows.length).toBeGreaterThan(0);
  });

  it("requires an expiry on a dynamic account", async () => {
    // A dynamic account that never expires is a static account with none of the
    // identity checks a static account requires.
    const result = await captureError(() =>
      database.query(
        `INSERT INTO collect.virtual_accounts
           (public_id, business_id, environment, provider, kind, account_number,
            currency, status)
         VALUES ('va_no_expiry', $1, 'sandbox', 'flutterwave', 'dynamic', '1111111111', 'NGN', 'active')`,
        [alice],
      ),
    );
    expect(result.code).toBe("23514");
  });

  it("allows a static account with no expiry, and only one live one per currency", async () => {
    await database.query(
      `INSERT INTO collect.virtual_accounts
         (public_id, business_id, environment, provider, kind, account_number, currency, status)
       VALUES ('va_alice_static', $1, 'sandbox', 'flutterwave', 'static', '9587478607', 'NGN', 'active')`,
      [alice],
    );
    const result = await captureError(() =>
      database.query(
        `INSERT INTO collect.virtual_accounts
           (public_id, business_id, environment, provider, kind, account_number, currency, status)
         VALUES ('va_alice_static2', $1, 'sandbox', 'flutterwave', 'static', '9587478608', 'NGN', 'active')`,
        [alice],
      ),
    );
    expect(result.code).toBe("23505");
  });
});

describe("double-entry ledger", () => {
  let accounts: Record<string, number>;

  beforeAll(async () => {
    const created: Record<string, number> = {};
    const definitions = [
      ["clearing", null, "asset", "FLW_COLLECTION_CLEARING"],
      ["revenue", null, "revenue", "PLATFORM_FEE_REVENUE"],
      ["payable", alice, "liability", "MERCHANT_PAYABLE"],
    ] as const;

    for (const [key, businessId, kind, code] of definitions) {
      const rows = await database.query<{ id: number }>(
        `INSERT INTO collect.ledger_accounts
           (public_id, business_id, environment, code, kind, currency, display_name)
         VALUES ($1, $2, 'sandbox', $3, $4, 'NGN', $3)
         RETURNING id`,
        [`lac_${key}`, businessId, code, kind],
      );
      created[key] = rows[0]!.id;
    }
    accounts = created;
  });

  const newGroup = async (publicId: string): Promise<number> => {
    const rows = await database.query<{ id: number }>(
      `INSERT INTO collect.ledger_transactions
         (public_id, business_id, environment, entry_type, currency, description)
       VALUES ($1, $2, 'sandbox', 'collection', 'NGN', 'test group')
       RETURNING id`,
      [publicId, alice],
    );
    return rows[0]!.id;
  };

  it("accepts a balanced group", async () => {
    // ₦2,500.00 collected: ₦50.00 platform fee, ₦2,450.00 owed to the merchant.
    const group = await newGroup("ltx_balanced");
    await database.exec("BEGIN");
    await database.query(
      `INSERT INTO collect.ledger_entries
         (ledger_transaction_id, business_id, environment, ledger_account_id,
          direction, amount_minor, currency, entry_type)
       VALUES
         ($1, $2, 'sandbox', $3, 'debit',  250000, 'NGN', 'collection'),
         ($1, $2, 'sandbox', $4, 'credit',   5000, 'NGN', 'platform_fee'),
         ($1, $2, 'sandbox', $5, 'credit', 245000, 'NGN', 'collection')`,
      [group, alice, accounts.clearing, accounts.revenue, accounts.payable],
    );
    await database.exec("COMMIT");

    const rows = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM collect.ledger_entries
        WHERE ledger_transaction_id = $1`,
      [group],
    );
    expect(rows[0]!.count).toBe(3);
  });

  it("rejects an unbalanced group at commit time", async () => {
    // The check is a DEFERRED constraint trigger, so a multi-line group can be
    // inserted line by line and is validated once, at COMMIT. Checking per row
    // would make any multi-line entry impossible.
    const group = await newGroup("ltx_unbalanced");
    await database.exec("BEGIN");
    await database.query(
      `INSERT INTO collect.ledger_entries
         (ledger_transaction_id, business_id, environment, ledger_account_id,
          direction, amount_minor, currency, entry_type)
       VALUES ($1, $2, 'sandbox', $3, 'debit', 250000, 'NGN', 'collection'),
              ($1, $2, 'sandbox', $4, 'credit', 240000, 'NGN', 'collection')`,
      [group, alice, accounts.clearing, accounts.payable],
    );
    const result = await captureError(() => database.exec("COMMIT"));
    expect(result.message).toMatch(/does not balance/);
    await database.exec("ROLLBACK");
  });

  it("rejects a single-sided entry", async () => {
    const group = await newGroup("ltx_one_sided");
    await database.exec("BEGIN");
    await database.query(
      `INSERT INTO collect.ledger_entries
         (ledger_transaction_id, business_id, environment, ledger_account_id,
          direction, amount_minor, currency, entry_type)
       VALUES ($1, $2, 'sandbox', $3, 'debit', 100, 'NGN', 'adjustment')`,
      [group, alice, accounts.clearing],
    );
    const result = await captureError(() => database.exec("COMMIT"));
    expect(result.message).toMatch(/does not balance/);
    await database.exec("ROLLBACK");
  });

  it("rejects a group that mixes currencies", async () => {
    // A "balanced" group of 100 NGN debit and 100 USD credit balances
    // numerically and is meaningless.
    const group = await newGroup("ltx_mixed_currency");
    await database.exec("BEGIN");
    await database.query(
      `INSERT INTO collect.ledger_entries
         (ledger_transaction_id, business_id, environment, ledger_account_id,
          direction, amount_minor, currency, entry_type)
       VALUES ($1, $2, 'sandbox', $3, 'debit',  100, 'NGN', 'adjustment'),
              ($1, $2, 'sandbox', $4, 'credit', 100, 'USD', 'adjustment')`,
      [group, alice, accounts.clearing, accounts.payable],
    );
    const result = await captureError(() => database.exec("COMMIT"));
    expect(result.message).toMatch(/mixes currencies/);
    await database.exec("ROLLBACK");
  });

  it("rejects a zero or negative entry amount", async () => {
    const group = await newGroup("ltx_zero");
    const result = await captureError(() =>
      database.query(
        `INSERT INTO collect.ledger_entries
           (ledger_transaction_id, business_id, environment, ledger_account_id,
            direction, amount_minor, currency, entry_type)
         VALUES ($1, $2, 'sandbox', $3, 'debit', 0, 'NGN', 'adjustment')`,
        [group, alice, accounts.clearing],
      ),
    );
    // Direction carries the sign; the amount is always a positive magnitude.
    expect(result.code).toBe("23514");
  });
});

describe("append-only financial history", () => {
  it("refuses to update a ledger entry", async () => {
    const entry = await database.query<{ id: string }>(
      `SELECT id FROM collect.ledger_entries LIMIT 1`,
    );
    const result = await captureError(() =>
      database.query(`UPDATE collect.ledger_entries SET amount_minor = 1 WHERE id = $1`, [
        entry[0]!.id,
      ]),
    );
    expect(result.message).toMatch(/append-only/);
  });

  it("refuses to delete a ledger entry", async () => {
    const entry = await database.query<{ id: string }>(
      `SELECT id FROM collect.ledger_entries LIMIT 1`,
    );
    const result = await captureError(() =>
      database.query(`DELETE FROM collect.ledger_entries WHERE id = $1`, [entry[0]!.id]),
    );
    expect(result.message).toMatch(/append-only/);
  });

  it("refuses to rewrite a payment attempt", async () => {
    const payment = await database.query<{ id: string }>(
      `SELECT id FROM collect.payments WHERE business_id = $1 LIMIT 1`,
      [alice],
    );
    await database.query(
      `INSERT INTO collect.payment_attempts
         (public_id, business_id, environment, payment_id, attempt_no, provider)
       VALUES ('pat_1', $1, 'sandbox', $2, 1, 'flutterwave')`,
      [alice, payment[0]!.id],
    );
    const result = await captureError(() =>
      database.query(`UPDATE collect.payment_attempts SET provider = 'other' WHERE public_id = 'pat_1'`),
    );
    expect(result.message).toMatch(/append-only/);
  });

  it("still allows transactions to progress, since status legitimately changes", async () => {
    /*
     * Append-only applies to history, not to the current-state rows that are meant to
     * move through a lifecycle.
     *
     * TIGHTENED IN PHASE 5. This test used to be a bare `UPDATE ... SET status =
     * 'successful'`, and migration 0005 now refuses that: a status change must declare
     * its evidence, and a success must carry the provider transaction id and completion
     * timestamp that prove it. The test failing was the guard working — the shape of
     * the old statement is exactly the 3am manual fix the guard exists to stop.
     */
    const payment = await database.query<{ id: string }>(
      `SELECT id FROM collect.payments WHERE business_id = $1 LIMIT 1`,
      [alice],
    );
    await database.query(
      `INSERT INTO collect.transactions
         (public_id, business_id, environment, payment_id, pulsepay_reference,
          currency, gross_amount_minor, provider)
       VALUES ('txn_progress', $1, 'sandbox', $2, 'PPC-TXN-1', 'NGN', 250000, 'flutterwave')`,
      [alice, payment[0]!.id],
    );

    await database.exec("BEGIN");
    await database.exec("SET LOCAL app.transition_evidence = 'provider_verified'");
    await database.query(
      `UPDATE collect.transactions
          SET status = 'successful',
              provider_transaction_id = 'flw_progress_1',
              completed_at = now()
        WHERE public_id = 'txn_progress'`,
    );
    await database.exec("COMMIT");

    const rows = await database.query<{ status: string }>(
      `SELECT status FROM collect.transactions WHERE public_id = 'txn_progress'`,
    );
    expect(rows[0]!.status).toBe("successful");
  });

  it("refuses the same progression without declared evidence", async () => {
    // The complement of the test above, so the tightening is pinned rather than
    // implied. A bare status UPDATE is the shape of an ad-hoc fix in psql.
    const payment = await database.query<{ id: string }>(
      `SELECT id FROM collect.payments WHERE business_id = $1 LIMIT 1`,
      [alice],
    );
    await database.query(
      `INSERT INTO collect.transactions
         (public_id, business_id, environment, payment_id, pulsepay_reference,
          currency, gross_amount_minor, provider)
       VALUES ('txn_noevidence', $1, 'sandbox', $2, 'PPC-TXN-2', 'NGN', 250000, 'flutterwave')`,
      [alice, payment[0]!.id],
    );
    const result = await captureError(() =>
      database.query(
        `UPDATE collect.transactions
            SET status = 'successful',
                provider_transaction_id = 'flw_noevidence_1',
                completed_at = now()
          WHERE public_id = 'txn_noevidence'`,
      ),
    );
    expect(result.message).toMatch(/app\.transition_evidence/);
  });
});

describe("business lifecycle guards", () => {
  it("refuses to enable live access without approval", async () => {
    // Production access is gated on the onboarding state, in the database, so it
    // cannot be granted by an application bug alone.
    const result = await captureError(() =>
      database.query(
        `UPDATE collect.businesses SET live_enabled = true WHERE id = $1`,
        [alice],
      ),
    );
    expect(result.code).toBe("23514");
  });

  it("allows live access once approved", async () => {
    await database.query(
      `UPDATE collect.businesses SET onboarding_state = 'approved' WHERE id = $1`,
      [bob],
    );
    await database.query(`UPDATE collect.businesses SET live_enabled = true WHERE id = $1`, [bob]);
    const rows = await database.query<{ live_enabled: boolean }>(
      `SELECT live_enabled FROM collect.businesses WHERE id = $1`,
      [bob],
    );
    expect(rows[0]!.live_enabled).toBe(true);
  });

  it("refuses to remove a business's last owner", async () => {
    // Otherwise a business can lock itself out of its own account and need
    // manual database surgery to recover.
    const result = await captureError(() =>
      database.query(
        `DELETE FROM collect.business_users WHERE business_id = $1 AND role = 'owner'`,
        [alice],
      ),
    );
    expect(result.message).toMatch(/at least one active owner/);
  });

  it("refuses to demote a business's last owner", async () => {
    const result = await captureError(() =>
      database.query(
        `UPDATE collect.business_users SET role = 'viewer'
          WHERE business_id = $1 AND role = 'owner'`,
        [alice],
      ),
    );
    expect(result.message).toMatch(/at least one active owner/);
  });

  it("allows removing an owner while another remains", async () => {
    await database.query(
      `INSERT INTO collect.business_users (public_id, business_id, email, role, status)
       VALUES ('usr_second_owner', $1, 'second@example.test', 'owner', 'active')`,
      [alice],
    );
    await database.query(
      `DELETE FROM collect.business_users WHERE public_id = 'usr_second_owner'`,
    );
    const rows = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM collect.business_users
        WHERE business_id = $1 AND role = 'owner' AND status <> 'disabled'`,
      [alice],
    );
    expect(rows[0]!.count).toBe(1);
  });

  it("stores director identity as ciphertext paired with a last-four", async () => {
    // BVN and NIN are never returned by any API; only the last four digits and a
    // verified flag are. The constraint keeps the pair consistent so a display
    // value can never exist without the ciphertext it came from.
    const result = await captureError(() =>
      database.query(
        `INSERT INTO collect.business_directors
           (public_id, business_id, first_name, last_name, date_of_birth, bvn_last4)
         VALUES ('dir_bad', $1, 'Ada', 'Obi', '1985-01-01', '1234')`,
        [alice],
      ),
    );
    expect(result.code).toBe("23514");
  });
});

describe("KYB document rules", () => {
  it("requires an issue date on proof of address, so the age rule is checkable", async () => {
    const result = await captureError(() =>
      database.query(
        `INSERT INTO collect.business_documents
           (public_id, business_id, document_type, storage_key, file_sha256, mime_type, byte_size)
         VALUES ('doc_addr', $1, 'proof_of_business_address', 'k', repeat('a',64), 'application/pdf', 100)`,
        [alice],
      ),
    );
    expect(result.code).toBe("23514");
  });

  it("requires a director on a director identity document", async () => {
    const result = await captureError(() =>
      database.query(
        `INSERT INTO collect.business_documents
           (public_id, business_id, document_type, storage_key, file_sha256, mime_type, byte_size)
         VALUES ('doc_dir', $1, 'director_id', 'k', repeat('b',64), 'image/png', 100)`,
        [alice],
      ),
    );
    expect(result.code).toBe("23514");
  });

  it("requires a reason when a document is rejected", async () => {
    const result = await captureError(() =>
      database.query(
        `INSERT INTO collect.business_documents
           (public_id, business_id, document_type, storage_key, file_sha256, mime_type,
            byte_size, review_status)
         VALUES ('doc_rej', $1, 'memart', 'k', repeat('c',64), 'application/pdf', 100, 'rejected')`,
        [alice],
      ),
    );
    expect(result.code).toBe("23514");
  });

  it("seeds the KYB requirement catalogue used by both the merchant and admin views", async () => {
    const rows = await database.query<{ code: string; per_director: boolean }>(
      `SELECT code, per_director FROM collect.kyb_requirements ORDER BY sort_order`,
    );
    expect(rows.map((r) => r.code)).toEqual([
      "cac_certificate", "cac_status_report", "memart", "tin_certificate",
      "proof_of_address", "pep_declaration", "director_id",
      "director_bvn", "director_nin",
    ]);
    // The three per-director requirements drive a repeated check per active
    // director rather than a single global one.
    expect(rows.filter((r) => r.per_director).map((r) => r.code)).toEqual([
      "director_id", "director_bvn", "director_nin",
    ]);
  });

  it("keeps the utility-bill age rule as data, not a hard-coded 90", async () => {
    const rows = await database.query<{ max_age_days: number }>(
      `SELECT max_age_days FROM collect.kyb_requirements WHERE code = 'proof_of_address'`,
    );
    expect(rows[0]!.max_age_days).toBe(90);
  });
});

describe("payout blocking", () => {
  it("requires a named reason when a payout is parked on infrastructure", async () => {
    // A payout that cannot leave the network because egress whitelisting is
    // unresolved must say so. Silently dropping it, or marking it paid, are both
    // unacceptable.
    const result = await captureError(() =>
      database.query(
        `INSERT INTO collect.payouts
           (public_id, business_id, environment, reference, amount_minor, currency,
            status, destination_bank_code, destination_account_number, provider)
         VALUES ('pyt_blocked', $1, 'sandbox', 'PO-1', 100000, 'NGN',
                 'blocked_infrastructure', '044', '0690000031', 'flutterwave')`,
        [alice],
      ),
    );
    expect(result.code).toBe("23514");
  });

  it("accepts a blocked payout that names its blocker", async () => {
    await database.query(
      `INSERT INTO collect.payouts
         (public_id, business_id, environment, reference, amount_minor, currency,
          status, blocked_reason, destination_bank_code, destination_account_number, provider)
       VALUES ('pyt_blocked_ok', $1, 'sandbox', 'PO-2', 100000, 'NGN',
               'blocked_infrastructure', 'FLW-EGRESS-IP: outbound IP not whitelisted',
               '044', '0690000031', 'flutterwave')`,
      [alice],
    );
    const rows = await database.query<{ blocked_reason: string }>(
      `SELECT blocked_reason FROM collect.payouts WHERE public_id = 'pyt_blocked_ok'`,
    );
    expect(rows[0]!.blocked_reason).toContain("FLW-EGRESS-IP");
  });
});

describe("idempotency", () => {
  it("supports the indeterminate state, which must never be released", async () => {
    // Carried forward from the consumer platform deliberately. When a provider
    // call may or may not have moved money, re-running is how you charge twice.
    await database.query(
      `INSERT INTO collect.idempotency_keys
         (business_id, environment, scope, request_key, request_fingerprint,
          state, indeterminate_reason, expires_at)
       VALUES ($1, 'sandbox', 'payments.create', 'key-1', 'fp-1',
               'indeterminate', 'provider timed out after submit', now() + interval '24 hours')`,
      [alice],
    );
    const rows = await database.query<{ state: string; indeterminate_reason: string }>(
      `SELECT state, indeterminate_reason FROM collect.idempotency_keys WHERE request_key = 'key-1'`,
    );
    expect(rows[0]!.state).toBe("indeterminate");
    expect(rows[0]!.indeterminate_reason).toMatch(/timed out/);
  });

  it("scopes keys per business, environment and route", async () => {
    // The same key in a different scope is a different key; the same key in the
    // same scope is a replay.
    await database.query(
      `INSERT INTO collect.idempotency_keys
         (business_id, environment, scope, request_key, request_fingerprint, expires_at)
       VALUES ($1, 'sandbox', 'refunds.create', 'key-1', 'fp-2', now() + interval '24 hours')`,
      [alice],
    );
    const result = await captureError(() =>
      database.query(
        `INSERT INTO collect.idempotency_keys
           (business_id, environment, scope, request_key, request_fingerprint, expires_at)
         VALUES ($1, 'sandbox', 'refunds.create', 'key-1', 'fp-3', now() + interval '24 hours')`,
        [alice],
      ),
    );
    expect(result.code).toBe("23505");
  });
});

describe("inbound webhook deduplication", () => {
  it("uses the provider event id as a mutex", async () => {
    await database.query(
      `INSERT INTO collect.provider_webhook_events
         (environment, provider, provider_event_id, event_type, amount_minor, currency)
       VALUES ('sandbox', 'flutterwave', '2028146660', 'charge.completed', 10000, 'NGN')`,
    );
    const result = await captureError(() =>
      database.query(
        `INSERT INTO collect.provider_webhook_events
           (environment, provider, provider_event_id, event_type)
         VALUES ('sandbox', 'flutterwave', '2028146660', 'charge.completed')`,
      ),
    );
    expect(result.code).toBe("23505");
  });

  it("stores the amount, so amount discrepancies are detectable", async () => {
    // The consumer platform's webhook log stores no amount, which makes its own
    // reconciliation job structurally unable to detect an amount mismatch. That
    // gap is closed here.
    const rows = await database.query<{ amount_minor: string; currency: string }>(
      `SELECT amount_minor, currency FROM collect.provider_webhook_events
        WHERE provider_event_id = '2028146660'`,
    );
    expect(Number(rows[0]!.amount_minor)).toBe(10000);
    expect(rows[0]!.currency).toBe("NGN");
  });
});
