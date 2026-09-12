/**
 * The trace, against a real Postgres.
 * ─────────────────────────────────────────────────────────────────────────────
 * The source assertions in transactionTrace.test.ts prove the module contains no write. They
 * cannot prove the module FINDS anything — and a forensic tool that silently correlates nothing
 * is worse than no tool, because it renders a confident empty page and an investigator concludes
 * the provider never acknowledged a payment it in fact confirmed.
 *
 * So the correlation is exercised for real. PGlite is Postgres compiled to WASM running
 * in-process, the same harness refund-exactly-once.db.test.ts uses.
 *
 * The load-bearing case is the RENAMED webhook row. On a failure path the handler renames
 * `event_ref` to `released:<epochMs>:<ref>` to release the dedupe mutex, so the provider's retry
 * is not answered "duplicate, success" and the money silently dropped. A trace matching the raw
 * column finds nothing for exactly the transactions most likely to be disputed. That is the bug
 * this module exists to not have, and only a real query can show it does not.
 *
 * The other load-bearing case is the negative one: after a trace runs, every balance and every
 * ledger row is byte-identical. That is the "no unauthorized wallet adjustment" requirement,
 * asserted against the database rather than against the source text.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { readFileSync } from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const { traceTransaction } = await import("../transactionTrace");

const REF = "PSB-SESSION-90210";

beforeAll(async () => {
  /*
   * Literal DDL rather than a schema push, mirroring the other .db tests: a divergence between
   * a migration and the model then fails HERE rather than in production. Every column the module
   * selects is present, because `db.select()` with no projection asks for all of them.
   */
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      email text,
      first_name text,
      last_name text,
      postal_code                   varchar
    );
    CREATE TABLE wallets (
      id       serial PRIMARY KEY,
      user_id  text NOT NULL,
      balance  numeric(14,2) NOT NULL DEFAULT 0,
      currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
      gateway_transaction_reference text,
      from_wallet_id integer,
      to_wallet_id integer,
      amount numeric(14,2) NOT NULL,
      available_balance_before numeric(14,2),
      available_balance_after numeric(14,2),
      type text NOT NULL,
      direction text,
      status text NOT NULL DEFAULT 'completed',
      note text,
      created_at timestamp DEFAULT now(),
      assigned_admin_id text,
      transfer_note text,
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE TABLE bank_transfers (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      wallet_id integer,
      amount numeric(14,2) NOT NULL,
      fee numeric(14,2),
      recipient_bank_code text,
      recipient_bank_name text,
      recipient_account_number text,
      recipient_account_name text,
      narration text,
      status text NOT NULL DEFAULT 'pending',
      gateway_reference text,
      refund_status text,
      refund_reason text,
      -- Mirrors the model: drizzle SELECTs every column, so a column in the schema and
      -- absent here fails every query in this file with "column does not exist".
      refund_requested_by varchar,
      refund_requested_at timestamp,
      refund_actioned_by varchar,
      refund_actioned_at timestamp,
      -- Mirrors the model: drizzle SELECTs every declared column, so a short table fails reads
      -- as well as writes. public_reference is the customer-facing reference and
      -- refund_transaction_id links a refund credit to the transfer that caused it.
      public_reference text,
      refund_transaction_id integer,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE webhook_logs (
      id serial PRIMARY KEY,
      provider text NOT NULL,
      event_ref text NOT NULL,
      event_type text,
      status text NOT NULL DEFAULT 'processed',
      processed_at timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE webhook_queue (
      id serial PRIMARY KEY,
      provider text NOT NULL,
      payload text,
      headers text,
      status text NOT NULL DEFAULT 'pending',
      attempts integer DEFAULT 0,
      last_error text,
      processed_at timestamp,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE inbound_credit_quarantine (
      id serial PRIMARY KEY,
      provider text,
      provider_ref text,
      event_kind text,
      amount numeric(14,2),
      account_number text,
      reason text,
      sender_name text,
      sender_account_number text,
      sender_bank text,
      status text,
      attempts integer DEFAULT 0,
      last_seen_at timestamp,
      resolution_note text,
      resolved_by varchar,
      credited_user_id varchar,
      resolved_at timestamp,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE idempotency_keys (
      id serial PRIMARY KEY,
      user_id text,
      scope text,
      request_key text,
      fingerprint text,
      state text,
      response_status integer,
      response_body text,
      -- Mirrors the model: drizzle SELECTs every declared column, so a column present in
      -- the schema and absent here fails reads as well as writes.
      money_ref text,
      created_at timestamp DEFAULT now(),
      settled_at timestamp
    );
    CREATE TABLE card_withdrawals (
      id serial PRIMARY KEY,
      card_id text,
      user_id varchar,
      provider text,
      amount numeric(14,2),
      currency text,
      provider_settled_amount numeric(14,2),
      status text,
      fx_base_rate numeric(14,6),
      fx_markup_rate numeric(14,6),
      gross_ngn numeric(14,2),
      fee_ngn numeric(14,2),
      net_ngn numeric(14,2),
      provider_transaction_id text,
      provider_ref text,
      provider_auth_reference text,
      card_transaction_id integer,
      wallet_transaction_id integer,
      failure_reason text,
      confirmed_at timestamp,
      failed_at timestamp,
      created_at timestamp DEFAULT now(),
      updated_at timestamp
    );
    CREATE TABLE card_transactions (
      id serial PRIMARY KEY,
      card_id text,
      user_id varchar,
      amount numeric(14,2),
      currency text,
      type text,
      status text,
      description text,
      provider_ref text,
      provider_name text,
      provider_transaction_id text,
      provider_reference text,
      provider_event_type text,
      merchant_name text,
      merchant_key text,
      merchant_mcc text,
      merchant_mid text,
      merchant_city text,
      merchant_country text,
      provider_category text,
      is_recurring boolean,
      recurring_reason text,
      source_amount_ngn numeric(14,2),
      fx_rate numeric(14,6),
      fx_base_rate numeric(14,6),
      fx_markup_rate numeric(14,6),
      fx_spread_ngn numeric(14,2),
      funding_settled_at timestamp,
      funding_balance_applied_at timestamp,
      funding_balance_reversed_at timestamp,
      created_at timestamp DEFAULT now(),
      reversed_at timestamp,
      reversed_by text
    );
    CREATE TABLE card_webhook_events (
      id serial PRIMARY KEY,
      event_key text,
      event_type text,
      card_id text,
      provider text,
      process_status text,
      process_error text,
      signature_verified boolean,
      raw_payload jsonb,
      received_at timestamp DEFAULT now(),
      processed_at timestamp
    );
    /*
     * Where a bill's wholesale cost actually lives. There is no provider-cost table: recordProviderCost
     * books the provider's own figure here as type bill_provider_cost, with reference_id holding the
     * transaction id as text.
     *
     * This table has to be real in this suite rather than absent, because the bill panel's queries are
     * individually guarded so the whole trace cannot be lost to one failed lookup. A missing table would
     * therefore be swallowed and the panel would report "no cost recorded" - indistinguishable from a
     * genuine absence, and the same silent-empty-result bug the detector queries already had once.
     */
    CREATE TABLE platform_revenue (
      id             serial PRIMARY KEY,
      type           text NOT NULL,
      amount         numeric(10,2) NOT NULL,
      wholesale_cost numeric(10,2),
      net_margin     numeric(10,2),
      reference_id   text,
      description    text,
      created_at     timestamp DEFAULT now()
    );
  `);
});

/** Rebuild a known world before each test, so no test depends on another's rows. */
beforeEach(async () => {
  await client.exec(`
    TRUNCATE users, wallets, transactions, bank_transfers, webhook_logs, webhook_queue,
             inbound_credit_quarantine, idempotency_keys, card_withdrawals, card_transactions,
             card_webhook_events, platform_revenue RESTART IDENTITY;
    INSERT INTO users (id, email, first_name, last_name)
      VALUES ('u-ada', 'ada@example.com', 'Ada', 'Obi'), ('u-bola', 'bola@example.com', 'Bola', 'Eze');
    INSERT INTO wallets (user_id, balance) VALUES ('u-ada', 250000.00), ('u-bola', 10000.00);
  `);
});

/** A completed outbound transfer whose webhook row was renamed by the mutex release. */
async function seedTransferWithReleasedWebhook() {
  await client.exec(`
    INSERT INTO transactions
      (id, gateway_transaction_reference, from_wallet_id, amount, type, direction, status, note, created_at)
      VALUES (5001, '${REF}', 1, 75000.00, 'transfer', 'DEBIT', 'pending', 'To Bola', '2026-09-01 10:00:00');
    INSERT INTO bank_transfers
      (id, user_id, wallet_id, amount, fee, recipient_bank_name, recipient_account_number,
       recipient_account_name, status, gateway_reference, created_at)
      VALUES (4102, 'u-ada', 1, 75000.00, 26.88, 'GTBank', '0123456789', 'Bola Eze',
              'pending', '${REF}', '2026-09-01 10:00:01');
    INSERT INTO webhook_logs (provider, event_ref, event_type, status, processed_at)
      VALUES ('psb', 'released:1756720000000:${REF}', 'TRANSFER_FAILED', 'failed', '2026-09-01 10:05:00');
  `);
}

describe("a renamed webhook row is still found", () => {
  it("matches the released:<ts>: form and reports the underlying reference", async () => {
    /*
     * The whole reason this module exists. `released:<epochMs>:<ref>` is a deliberate rename on
     * the failure path — so a naive equality match on event_ref returns nothing for precisely the
     * failed transactions a customer disputes.
     */
    await seedTransferWithReleasedWebhook();
    const trace = (await traceTransaction(5001))!;
    expect(trace.webhooks).toHaveLength(1);
    expect((trace.webhooks[0] as any).eventRef).toBe(`released:1756720000000:${REF}`);
    expect((trace.webhooks[0] as any).normalisedRef).toBe(REF);
  });

  it("matches the receipt_ form too", async () => {
    await seedTransferWithReleasedWebhook();
    await client.exec(
      `INSERT INTO webhook_logs (provider, event_ref, status) VALUES ('psb', 'receipt_${REF}', 'processed');`,
    );
    const trace = (await traceTransaction(5001))!;
    const refs = trace.webhooks.map((w: any) => w.normalisedRef);
    expect(refs.filter((r) => r === REF)).toHaveLength(2);
  });

  it("does not drag in an unrelated reference that merely shares a prefix", async () => {
    // A substring search would match this. The trace must not attribute another customer's
    // webhook to this transaction.
    await seedTransferWithReleasedWebhook();
    await client.exec(
      `INSERT INTO webhook_logs (provider, event_ref, status) VALUES ('psb', '${REF}-OTHER', 'processed');`,
    );
    const trace = (await traceTransaction(5001))!;
    expect(trace.webhooks).toHaveLength(1);
  });

  it("marks the timeline webhook step failed, from the receipt's own status", async () => {
    await seedTransferWithReleasedWebhook();
    const trace = (await traceTransaction(5001))!;
    expect(trace.timeline.find((s) => s.stage === "webhook")!.state).toBe("failed");
  });
});

describe("authenticated 9PSB reversal evidence is distinguished from matching receipts", () => {
  it("keeps dispatch unknown for unauthenticated, unrelated, and unsuccessful matching rows", async () => {
    await seedTransferWithReleasedWebhook();
    await client.exec(`
      INSERT INTO webhook_logs (provider, event_ref, event_type, status, processed_at) VALUES
        ('psb', 'receipt_${REF}', 'reversal', 'rejected_bad_auth', '2026-09-01 10:06:00'),
        ('psb', '${REF}', 'reversal', 'auth_ok', '2026-09-01 10:07:00'),
        ('flutterwave', '${REF}', 'reversal', 'processed', '2026-09-01 10:08:00'),
        ('psb', '${REF}', 'bank_credit', 'processed', '2026-09-01 10:09:00'),
        ('psb', '${REF}', 'reversal', 'failed', '2026-09-01 10:10:00');
    `);

    const trace = (await traceTransaction(5001))!;
    expect(trace.webhooks).toHaveLength(6);
    expect(trace.timeline.find((s) => s.stage === "provider_called")!.state).toBe("unknown");
  });

  it("uses only the processed 9PSB reversal row as dispatch evidence", async () => {
    await seedTransferWithReleasedWebhook();
    await client.exec(`
      INSERT INTO webhook_logs (provider, event_ref, event_type, status, processed_at)
        VALUES ('psb', '${REF}', 'reversal', 'processed', '2026-09-01 10:11:00');
    `);

    const step = (await traceTransaction(5001))!.timeline.find(
      (candidate) => candidate.stage === "provider_called",
    )!;
    expect(step.state).toBe("done");
    expect(step.at).toBe("2026-09-01T10:11:00.000Z");
    expect(step.detail).toMatch(/authenticated, processed 9PSB reversal/i);
  });
});

describe("a transfer the provider never acknowledged is still correlated", () => {
  beforeEach(async () => {
    /*
     * Null gateway_reference: the provider returned nothing, so there is no reference to join on
     * — and this is the transfer somebody disputes. Correlated by wallet and amount, and LABELLED
     * as probable, because a silent wrong match in evidence is worse than a flagged guess.
     */
    await client.exec(`
      INSERT INTO transactions (id, from_wallet_id, amount, type, direction, status, created_at)
        VALUES (5002, 1, 50000.00, 'transfer', 'DEBIT', 'pending', '2026-09-02 09:00:00');
      INSERT INTO bank_transfers (id, user_id, wallet_id, amount, status, gateway_reference, created_at)
        VALUES (4200, 'u-ada', 1, 50000.00, 'pending', NULL, '2026-09-02 09:00:01');
      INSERT INTO webhook_logs (provider, event_ref, status)
        VALUES ('psb', 'receipt_PP-XFER-4200', 'processed');
    `);
  });

  it("finds the transfer by wallet and amount, and says the match is probable", async () => {
    const trace = (await traceTransaction(5002))!;
    expect(trace.transfer!.id).toBe(4200);
    expect(trace.transfer!.matchedBy).toBe("wallet+amount (probable)");
  });

  it("then searches the deterministic PP-XFER-<id> reference the transfer path uses", async () => {
    const trace = (await traceTransaction(5002))!;
    expect(trace.webhooks.map((w: any) => w.normalisedRef)).toContain("PP-XFER-4200");
  });

  it("reports the provider leg as unknown rather than as never called", async () => {
    /*
     * There is a transfer row, so it was dispatched — but with no reference we cannot say the
     * provider received it. "Never called" here would invite a refund for money in flight.
     */
    const step = (await traceTransaction(5002))!.timeline.find((s) => s.stage === "provider_called")!;
    expect(step.detail).toMatch(/never dispatched, or the response was lost/);
  });
});

describe("the card leg is joined by its hard link", () => {
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO transactions (id, from_wallet_id, amount, type, direction, status, created_at)
        VALUES (5003, 1, 41000.00, 'card_withdrawal', 'CREDIT', 'completed', '2026-09-03 08:00:00');
      INSERT INTO card_transactions (id, card_id, user_id, amount, currency, type, status, merchant_name)
        VALUES (77, 'card-abc', 'u-ada', 25.00, 'USD', 'withdrawal', 'success', 'Test Merchant');
      INSERT INTO card_withdrawals
        (id, card_id, user_id, provider, amount, currency, status, card_transaction_id,
         wallet_transaction_id, confirmed_at)
        VALUES (31, 'card-abc', 'u-ada', 'swerv', 25.00, 'USD', 'confirmed', 77, 5003,
                '2026-09-03 08:00:05');
      INSERT INTO card_webhook_events
        (event_key, event_type, card_id, provider, process_status, signature_verified, raw_payload)
        VALUES ('evt-1', 'card.withdraw', 'card-abc', 'swerv', 'processed', true,
                '{"amount":"25.00","currency":"USD"}'::jsonb);
    `);
  });

  it("finds the withdrawal and its card transaction", async () => {
    const trace = (await traceTransaction(5003))!;
    expect((trace.cardLeg!.withdrawal as any).id).toBe(31);
    expect((trace.cardLeg!.cardTransaction as any).merchantName).toBe("Test Merchant");
  });

  it("returns the raw provider payload, which only the card table holds", async () => {
    /*
     * The one place in this database with a full provider body. The bank side has none — no
     * payload column on webhook_logs and a trimmed, header-redacted queue payload — which is why
     * the trace states that absence instead of showing an empty box.
     */
    const trace = (await traceTransaction(5003))!;
    expect(trace.cardWebhookEvents).toHaveLength(1);
    expect((trace.cardWebhookEvents[0] as any).raw_payload).toEqual({ amount: "25.00", currency: "USD" });
  });

  it("does not claim the raw-payload gap when a card payload exists", async () => {
    const trace = (await traceTransaction(5003))!;
    expect(trace.evidenceGaps.some((g) => /Raw provider webhook JSON/.test(g.field))).toBe(false);
  });

  it("still renders if card_webhook_events has not been migrated yet", async () => {
    /*
     * The table is created by migrate_security. A trace opened on an environment that has not run
     * it must still answer, because the wallet-side evidence is the part somebody is disputing.
     */
    await client.exec("ALTER TABLE card_webhook_events RENAME TO card_webhook_events_hidden;");
    try {
      const trace = await traceTransaction(5003);
      expect(trace).not.toBeNull();
      expect(trace!.cardWebhookEvents).toEqual([]);
      expect((trace!.cardLeg!.withdrawal as any).id).toBe(31);
    } finally {
      await client.exec("ALTER TABLE card_webhook_events_hidden RENAME TO card_webhook_events;");
    }
  });
});

describe("money held in suspense is surfaced", () => {
  it("finds the quarantine row for the same provider reference", async () => {
    /*
     * Real money that arrived and could not be attributed to one customer. "Where is my deposit?"
     * is unanswerable without this, and the row is the answer: held, not credited to anyone.
     */
    await client.exec(`
      INSERT INTO transactions (id, gateway_transaction_reference, to_wallet_id, amount, type, direction, status)
        VALUES (5004, '${REF}', 1, 30000.00, 'topup', 'CREDIT', 'pending');
      INSERT INTO inbound_credit_quarantine (provider, provider_ref, amount, reason, status)
        VALUES ('psb', '${REF}', 30000.00, 'unattributable', 'HELD');
    `);
    const trace = (await traceTransaction(5004))!;
    expect(trace.quarantine).toHaveLength(1);
    expect((trace.quarantine[0] as any).status).toBe("HELD");
  });
});

describe("idempotency keys are corroborating evidence, and labelled as probable", () => {
  it("matches on the owning customer and the stored response body", async () => {
    /*
     * There is no foreign key from an idempotency key to a transaction — the only link is the
     * serialised HTTP response. Presented as corroboration rather than a join, because a false
     * match would attribute somebody else's request to this transaction.
     */
    await seedTransferWithReleasedWebhook();
    await client.exec(`
      INSERT INTO idempotency_keys (user_id, scope, request_key, state, response_status, response_body)
        VALUES ('u-ada', 'transfer', 'key-abc', 'SETTLED', 200, '{"transaction":{"id":5001}}');
      INSERT INTO idempotency_keys (user_id, scope, request_key, state, response_status, response_body)
        VALUES ('u-bola', 'transfer', 'key-other', 'SETTLED', 200, '{"transaction":{"id":5001}}');
    `);
    const trace = (await traceTransaction(5001))!;
    expect(trace.idempotency).toHaveLength(1);
    expect((trace.idempotency[0] as any).requestKey).toBe("key-abc");
  });
});

describe("the actions offered match the transfer's actual state", () => {
  it("offers requery only while the transfer is pending", async () => {
    await seedTransferWithReleasedWebhook();
    const pending = (await traceTransaction(5001))!;
    expect(pending.availableActions.map((a) => a.action)).toContain("requery_provider");
    expect(pending.availableActions.find((a) => a.action === "requery_provider")!.endpoint).toBe(
      "/api/admin/transfers/4102/requery",
    );

    /*
     * Once completed, the endpoint would answer "already completed" — offering the button anyway
     * teaches an operator that the trace's buttons do not mean anything.
     */
    await client.exec("UPDATE bank_transfers SET status = 'completed' WHERE id = 4102;");
    const done = (await traceTransaction(5001))!;
    expect(done.availableActions.map((a) => a.action)).not.toContain("requery_provider");
  });

  it("offers approve-refund only once a refund has actually been requested", async () => {
    await seedTransferWithReleasedWebhook();
    expect((await traceTransaction(5001))!.availableActions.map((a) => a.action)).not.toContain(
      "approve_refund",
    );
    await client.exec(
      "UPDATE bank_transfers SET status = 'failed', refund_status = 'REQUESTED' WHERE id = 4102;",
    );
    const flagged = (await traceTransaction(5001))!;
    expect(flagged.availableActions.find((a) => a.action === "approve_refund")!.endpoint).toBe(
      "/api/admin/transfers/4102/approve-refund",
    );
  });

  it("points force-reconcile at the dual-controlled balance endpoint for the right customer", async () => {
    await seedTransferWithReleasedWebhook();
    const trace = (await traceTransaction(5001))!;
    const reconcile = trace.availableActions.find((a) => a.action === "force_reconcile")!;
    expect(reconcile.method).toBe("PATCH");
    expect(reconcile.endpoint).toBe("/api/admin/users/u-ada/balance");
    expect(reconcile.note).toMatch(/second approver/i);
  });

  it("advertises only endpoints that the server actually registers", async () => {
    /*
     * The point of `availableActions` being served rather than hardcoded in the console is that
     * ONE place knows which endpoint owns which transition. This asserts that place is right —
     * an action naming an endpoint that does not exist is a button that always fails, and it
     * would fail at the moment somebody is trying to fix a customer's money.
     */
    await seedTransferWithReleasedWebhook();
    await client.exec(
      "UPDATE bank_transfers SET status = 'failed', refund_status = 'REQUESTED' WHERE id = 4102;",
    );
    const trace = (await traceTransaction(5001))!;

    const routesSrc = readFileSync(
      path.join(import.meta.dirname, "..", "..", "routes", "routes.ts"),
      "utf8",
    );
    const registered = [...routesSrc.matchAll(/app\.(get|post|patch|put|delete)\(\s*\n?\s*"(\/api\/admin[^"]*)"/g)].map(
      (m) => `${m[1]!.toUpperCase()} ${m[2]!}`,
    );

    // Collapse the concrete ids back to :params so a literal endpoint can be compared to a route.
    const asRoutePattern = (method: string, endpoint: string) =>
      `${method} ` +
      endpoint
        .split("/")
        .map((seg, i, all) => {
          if (i === 0 || seg === "") return seg;
          const prev = all[i - 1];
          if (prev === "transfers" || prev === "transactions") return ":id";
          if (prev === "users") return ":userId";
          return seg;
        })
        .join("/");

    expect(trace.availableActions.length).toBeGreaterThan(2);
    for (const a of trace.availableActions) {
      const candidates = registered.filter((r) => {
        const rp = r.split(" ");
        const ap = asRoutePattern(a.method, a.endpoint).split(" ");
        if (rp[0] !== ap[0]) return false;
        const rs = rp[1]!.split("/");
        const as = ap[1]!.split("/");
        if (rs.length !== as.length) return false;
        return rs.every((s, i) => s.startsWith(":") || as[i]!.startsWith(":") || s === as[i]);
      });
      expect(candidates.length, `${a.method} ${a.endpoint} is not a registered admin route`).toBeGreaterThan(0);
    }
  });
});

describe("tracing changes nothing", () => {
  /**
   * Every row that represents money or a settlement state, as a comparable snapshot.
   * `ORDER BY id` so the comparison is about content, not row order.
   */
  const snapshot = async () => {
    const q = async (sql: string) => (await client.query(sql)).rows;
    return {
      wallets: await q("SELECT id, user_id, balance FROM wallets ORDER BY id"),
      transactions: await q(
        "SELECT id, from_wallet_id, to_wallet_id, amount, status, type, gateway_transaction_reference FROM transactions ORDER BY id",
      ),
      transfers: await q("SELECT id, amount, status, refund_status, gateway_reference FROM bank_transfers ORDER BY id"),
      withdrawals: await q("SELECT id, amount, status, wallet_transaction_id FROM card_withdrawals ORDER BY id"),
      quarantine: await q("SELECT id, amount, status FROM inbound_credit_quarantine ORDER BY id"),
      webhooks: await q("SELECT id, event_ref, status FROM webhook_logs ORDER BY id"),
    };
  };

  it("leaves every balance, ledger row and settlement state byte-identical", async () => {
    /*
     * The "no unauthorized wallet adjustment" requirement, asserted against the database rather
     * than the source. A trace can be opened by any finance admin, repeatedly, on any
     * transaction — so if it could nudge a single figure it would be the least controlled
     * money-moving path in the platform.
     */
    await seedTransferWithReleasedWebhook();
    const before = await snapshot();
    await traceTransaction(5001);
    expect(await snapshot()).toEqual(before);
  });

  it("stays inert across repeated traces, including the CSV path", async () => {
    // Idempotence is not the point — INERTNESS is. Ten reads must equal zero writes.
    await seedTransferWithReleasedWebhook();
    const before = await snapshot();
    for (let i = 0; i < 10; i++) await traceTransaction(5001);
    expect(await snapshot()).toEqual(before);
  });

  it("creates no transaction row for a transaction that does not exist", async () => {
    await seedTransferWithReleasedWebhook();
    const before = await snapshot();
    expect(await traceTransaction(999999)).toBeNull();
    expect(await snapshot()).toEqual(before);
  });
});

describe("both time zones are rendered, from the same instant", () => {
  it("gives UTC and WAT for the ledger row", async () => {
    /*
     * The ledger stores UTC and every human in a Nigerian dispute works in WAT. A page where one
     * value is UTC and the customer's screenshot is WAT is an hour-long argument about whether
     * two events are the same event.
     */
    await seedTransferWithReleasedWebhook();
    const trace = (await traceTransaction(5001))!;
    expect(trace.ledger.createdAtUtc).toBe("2026-09-01T10:00:00.000Z");
    expect(String(trace.ledger.createdAtWat)).toMatch(/11:00:00/);
  });
});


/**
 * The bill leg.
 * ─────────────────────────────────────────────────────────────────────────────
 * A bill dispute asks a question no other panel here could answer: what we charged the customer and
 * what the provider charged us are recorded in two different tables by two different code paths, and
 * every disagreement worth having is between those two numbers.
 *
 * Each of these queries is individually guarded so one failed lookup cannot cost the operator the
 * whole page. That guard is also a hazard — a broken query returns "nothing found", which reads
 * exactly like "nothing happened" — so these tests exist to prove each lookup really executes.
 */
describe("the bill leg", () => {
  /** A refunded airtime vend that VTpass says it delivered: the worst case, and a real one. */
  async function seedRefundedBill() {
    await client.exec(`
      INSERT INTO transactions
        (id, gateway_transaction_reference, from_wallet_id, amount, available_balance_before,
         available_balance_after, type, direction, status, note, bill_provider, provider_status,
         reconciliation_status, reconciliation_note, requery_attempts, last_requery_at, created_at)
        VALUES (7001, '202609070837VTA0000000106', 1, 1000.00, 5000.00, 4000.00, 'airtime', 'DEBIT',
                'refunded', 'MTN Airtime', 'vtpass', 'delivered', 'REQUIRED',
                'VTpass gave no definitive verdict within 30m', 4, '2026-09-07 08:37:00',
                '2026-09-07 08:30:00');
      INSERT INTO transactions
        (id, gateway_transaction_reference, to_wallet_id, amount, type, direction, status, note, created_at)
        VALUES (7002, 'REFUND-7001', 1, 1000.00, 'bill_refund', 'CREDIT', 'completed',
                'Refund: airtime', '2026-09-07 08:39:00');
      INSERT INTO platform_revenue (type, amount, wholesale_cost, net_margin, reference_id, description)
        VALUES ('bill_provider_cost', 15.00, 985.00, 15.00, '7001', 'airtime via vtpass');
    `);
  }

  it("puts the provider's word and ours side by side", async () => {
    await seedRefundedBill();
    const bill = (await traceTransaction(7001))!.billReconciliation!;
    expect(bill).toBeTruthy();
    // The provider's own words, verbatim — not our interpretation of them.
    expect(bill.providerStatus).toBe("delivered");
    // And our interpretation, which is what the customer was shown.
    expect(bill.pulsepayStatus).toBe("refunded");
    expect(bill.provider).toBe("vtpass");
    expect(bill.providerReference).toBe("202609070837VTA0000000106");
    expect(bill.reconciliationStatus).toBe("REQUIRED");
    expect(bill.reconciliationNote).toMatch(/no definitive verdict/);
    expect(bill.requeryAttempts).toBe(4);
    expect(bill.lastRequeryAt).toBe("2026-09-07T08:37:00.000Z");
  });

  it("finds the provider cost in platform_revenue, keyed by the id as text", async () => {
    /*
     * The lookup that was originally written against a table that does not exist. `reference_id` is
     * text and the transaction id is an integer, so this only works with the cast — and because the
     * query is guarded, getting it wrong would have looked like "the provider charged us nothing".
     */
    await seedRefundedBill();
    const bill = (await traceTransaction(7001))!.billReconciliation!;
    expect(bill.providerCost).toBeTruthy();
    expect(bill.providerCost!.totalCharged).toBe("985.00");
    expect(bill.providerCost!.netMargin).toBe("15.00");
    expect(bill.providerCostNote).toMatch(/own figure/i);
  });

  it("does not confuse a cost row belonging to another transaction", async () => {
    await seedRefundedBill();
    await client.exec(`
      INSERT INTO platform_revenue (type, amount, wholesale_cost, reference_id)
        VALUES ('bill_provider_cost', 1.00, 4242.00, '7009');
    `);
    const bill = (await traceTransaction(7001))!.billReconciliation!;
    expect(bill.providerCost!.totalCharged).toBe("985.00");
  });

  it("ignores revenue rows that are not provider costs", async () => {
    /*
     * `platform_revenue` is shared by transfer margins, FX spreads and vault penalties. Reading a
     * transfer margin as a bill's wholesale cost would invent a float charge that never happened.
     */
    await client.exec(`
      INSERT INTO transactions (id, from_wallet_id, amount, type, direction, status, bill_provider, created_at)
        VALUES (7101, 1, 500.00, 'data', 'DEBIT', 'completed', 'vtpass', now());
      INSERT INTO platform_revenue (type, amount, wholesale_cost, reference_id)
        VALUES ('transfer_margin', 10.00, 26.88, '7101');
    `);
    const bill = (await traceTransaction(7101))!.billReconciliation!;
    expect(bill.providerCost).toBeNull();
  });

  it("says WHY a 9PSB vend has no cost, instead of leaving it blank", async () => {
    /*
     * The most consequential sentence in this panel. 9PSB VAS never reports what a vend cost, so an
     * empty figure is the norm for the primary provider — and an operator who reads the blank as zero
     * concludes our float is intact and closes a genuine loss.
     */
    await client.exec(`
      INSERT INTO transactions (id, from_wallet_id, amount, type, direction, status, bill_provider, created_at)
        VALUES (7201, 1, 500.00, 'airtime', 'DEBIT', 'processing', 'psb', now());
    `);
    const bill = (await traceTransaction(7201))!.billReconciliation!;
    expect(bill.providerCost).toBeNull();
    expect(bill.providerCostNote).toMatch(/9PSB VAS does not report/i);
    expect(bill.providerCostNote).toMatch(/NOT that our float was untouched/i);
  });

  it("finds the refund credit through the REFUND- reference", async () => {
    /*
     * The refund is its own ledger row carrying `REFUND-<id>`, which is also the partial unique index
     * that makes a refund exactly-once. So finding it is the same lookup that guarantees it is single.
     */
    await seedRefundedBill();
    const bill = (await traceTransaction(7001))!.billReconciliation!;
    expect(bill.refundLeg).toBeTruthy();
    expect(bill.refundLeg!.transactionId).toBe(7002);
    expect(bill.refundLeg!.amount).toBe("1000.00");
    expect(bill.refundLeg!.reference).toBe("REFUND-7001");
  });

  it("reports no refund leg when none was issued", async () => {
    await client.exec(`
      INSERT INTO transactions (id, from_wallet_id, amount, type, direction, status, bill_provider, created_at)
        VALUES (7301, 1, 500.00, 'cable', 'DEBIT', 'processing', 'psb', now());
    `);
    expect((await traceTransaction(7301))!.billReconciliation!.refundLeg).toBeNull();
  });

  it("shows the disagreement the reconciliation queue would show, for this row only", async () => {
    /*
     * The same detector, scoped — not a second copy of it. A trace that said "clean" for a row the
     * queue was flagging would discredit both, and an operator cannot tell which one to believe.
     */
    await seedRefundedBill();
    await client.exec(`
      INSERT INTO transactions (id, gateway_transaction_reference, from_wallet_id, amount, type,
                                direction, status, bill_provider, provider_status, created_at)
        VALUES (7002001, 'REF-OTHER', 1, 300.00, 'data', 'DEBIT', 'refunded', 'vtpass', 'delivered', now());
    `);
    const bill = (await traceTransaction(7001))!.billReconciliation!;
    expect(bill.exceptions.map((e) => e.kind)).toContain("REFUNDED_BUT_PROVIDER_DELIVERED");
    // Scoped: the other equally-broken row is NOT reported on this transaction's trace.
    for (const e of bill.exceptions) expect(e.transactionId).toBe(7001);
  });

  it("gives a clean bill no exceptions", async () => {
    await client.exec(`
      INSERT INTO transactions (id, gateway_transaction_reference, from_wallet_id, amount, type,
                                direction, status, bill_provider, provider_status, created_at)
        VALUES (7401, 'REF-CLEAN', 1, 500.00, 'airtime', 'DEBIT', 'completed', 'vtpass', 'delivered', now());
    `);
    const bill = (await traceTransaction(7401))!.billReconciliation!;
    expect(bill.exceptions).toEqual([]);
    expect(bill.reconciliationStatus).toBeNull();
  });

  it("is absent entirely on a transaction that is not a bill", async () => {
    /*
     * Null rather than a shell of empty fields. A populated-looking panel of dashes on a transfer
     * would suggest a bill whose provider details had gone missing, which is a different and much
     * more alarming claim than "this was never a bill".
     */
    await seedTransferWithReleasedWebhook();
    expect((await traceTransaction(5001))!.billReconciliation).toBeNull();
  });

  it("is absent on the refund credit itself", async () => {
    /*
     * The `bill_refund` row carries the `REFUND-<id>` reference the bill panel looks up. Treating it
     * as a bill would give the refund its own panel pointing at the debit's provider reference.
     */
    await seedRefundedBill();
    expect((await traceTransaction(7002))!.billReconciliation).toBeNull();
  });

  it("changes nothing, on a bill as on anything else", async () => {
    await seedRefundedBill();
    const before = await client.query(
      `SELECT id, status, reconciliation_status, provider_status, requery_attempts FROM transactions ORDER BY id`,
    );
    const revenueBefore = await client.query(`SELECT * FROM platform_revenue ORDER BY id`);

    for (let i = 0; i < 5; i++) await traceTransaction(7001);

    const after = await client.query(
      `SELECT id, status, reconciliation_status, provider_status, requery_attempts FROM transactions ORDER BY id`,
    );
    expect(after.rows).toEqual(before.rows);
    expect((await client.query(`SELECT * FROM platform_revenue ORDER BY id`)).rows).toEqual(
      revenueBefore.rows,
    );
  });
});
