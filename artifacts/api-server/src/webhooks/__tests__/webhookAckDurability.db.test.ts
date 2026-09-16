/**
 * The 200 is a promise. This is the test that it is backed by something durable.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What was wrong
 *
 * The durable replay record was written inside a bare `catch` annotated "non-fatal".
 * It was not non-fatal. Acking 9PSB tells them "delivered and understood" and they stop
 * retrying — so the queue row is the ONLY thing that can recover a delivery if this
 * process then dies before the credit lands. With the insert silently skipped, a real
 * settlement could leave the sender's account and leave nothing behind on our side.
 *
 * ## The contract asserted here
 *
 * If we cannot write the replay record, we do not ack. We answer 500, we credit nothing,
 * and we release the idempotency ref so 9PSB's retry (10 attempts, WaaS v3.1 §9) is not
 * answered "duplicate, success".
 *
 * Refusing a delivery while our database is unwell costs a retry. Accepting one without a
 * durable record can cost a customer their deposit. The asymmetry is the whole point.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.KYC_ENCRYPTION_KEY ??= "b".repeat(64);

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));
vi.mock("../../fees", () => ({ computeInboundFee: async () => 0 }));
vi.mock("../../notifications", () => ({
  createNotification: async () => undefined,
  notifyUser: async () => undefined,
}));
vi.mock("../../notifications/notifyUser", () => ({ notifyUser: async () => undefined }));

const { handleInboundWebhook } = await import("../handleInboundWebhook.js");
const { creditQuarantineCommands } = await import("../../migrate_credit_quarantine.js");
import type {
  InboundWebhookProvider,
  NormalizedInboundEvent,
} from "../InboundWebhookProvider";

const OWNER = "user-owner";
const OWNED_NUMBER = "1100072516";
const REF = "nip-durability-1";

const provider: InboundWebhookProvider = {
  name: "psb",
  enabled: true,
  authenticate: () => true,
  parse: (): NormalizedInboundEvent => ({
    kind: "bank_credit",
    providerRef: REF,
    accountNumber: OWNED_NUMBER,
    amount: "500.00",
    senderName: "MUSA BELLO",
    raw: {},
  }),
  confirm: async () => ({ confirmed: true, amount: "500.00" }),
  ack: () => ({ status: true }),
};

function reqRes() {
  const sent: { status?: number; json?: any } = {};
  const req: any = {
    body: {},
    query: {},
    headers: { authorization: "Basic dXNlcjpwYXNz" },
    rawBody: "{}",
    ip: "127.0.0.1",
    get: () => undefined,
  };
  const res: any = {
    headersSent: false,
    status(code: number) {
      sent.status = code;
      return this;
    },
    json(payload: any) {
      sent.json = payload;
      this.headersSent = true;
      return this;
    },
  };
  return { req, res, sent };
}

const settle = () => new Promise((r) => setTimeout(r, 40));

const QUEUE_DDL = `
  CREATE TABLE webhook_queue (
    id serial PRIMARY KEY, provider text NOT NULL, payload text NOT NULL,
    headers text, status text NOT NULL DEFAULT 'pending',
    attempts integer NOT NULL DEFAULT 0, last_error text,
    processed_at timestamp, created_at timestamp DEFAULT now()
  );
`;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY, email text, first_name text, last_name text,
      kyc_tier integer DEFAULT 2, account_type text DEFAULT 'individual',
      effective_tier text,
      premium_vip_daily_ngn numeric(14,2), premium_vip_per_txn_ngn numeric(14,2),
      premium_vip_balance_uncapped boolean NOT NULL DEFAULT false,
      onboarding_step text DEFAULT 'COMPLETE', pnd_restricted_at timestamp,
      postal_code varchar
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL UNIQUE,
      balance numeric(10,2) NOT NULL DEFAULT '0.00', currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
      gateway_transaction_reference text, from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL, available_balance_before numeric(12,2),
      available_balance_after numeric(12,2), type text NOT NULL, direction text,
      status text NOT NULL DEFAULT 'completed', note text, created_at timestamp DEFAULT now(),
      assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp,
      requery_attempts integer NOT NULL DEFAULT 0, provider_status text,
      reconciliation_note text, meter_token text, meter_token_at timestamp
    );
    CREATE TABLE virtual_accounts (
      id serial PRIMARY KEY, user_id varchar NOT NULL,
      account_reference text NOT NULL UNIQUE, account_name text NOT NULL,
      account_number text NOT NULL, bank_name text NOT NULL, bank_code text,
      all_accounts text, contract_code text, currency_code text DEFAULT 'NGN',
      provider text NOT NULL DEFAULT 'legacy', is_active boolean DEFAULT true,
      provider_tier text,
      provider_tier_checked_at timestamp,
      provider_upgrade_requested_tier text,
      provider_upgrade_requested_at timestamp,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE webhook_logs (
      id serial PRIMARY KEY, provider text NOT NULL, event_ref text NOT NULL,
      event_type text, status text NOT NULL DEFAULT 'processed',
      processed_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX webhook_logs_provider_event_ref_idx ON webhook_logs (provider, event_ref);
    CREATE TABLE security_events (
      id serial PRIMARY KEY, type text NOT NULL, severity text NOT NULL,
      user_id varchar, ip_address text, details text, endpoint text,
      acknowledged_at timestamp, acknowledged_by varchar, acknowledged_note text,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE platform_revenue (
      id serial PRIMARY KEY, source text NOT NULL, amount numeric(14,2) NOT NULL,
      reference text, description text, created_at timestamp DEFAULT now()
    );
    CREATE UNIQUE INDEX uniq_transactions_credit_marker
      ON transactions (note) WHERE note LIKE '%\\_ref:%';
  `);
  await client.exec(QUEUE_DDL);
  for (const sql of creditQuarantineCommands()) await client.exec(sql);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  // Recreate the queue table in case a test dropped it.
  await client.exec(`DROP TABLE IF EXISTS webhook_queue;`);
  await client.exec(QUEUE_DDL);
  await client.exec(`
    DELETE FROM inbound_credit_quarantine;
    DELETE FROM transactions;
    DELETE FROM webhook_logs;
    DELETE FROM security_events;
    DELETE FROM virtual_accounts;
    DELETE FROM wallets;
    DELETE FROM users;
    INSERT INTO users (id, email, first_name, last_name, kyc_tier)
      VALUES ('${OWNER}', 'owner@example.com', 'Ada', 'Obi', 2);
    INSERT INTO wallets (user_id, balance) VALUES ('${OWNER}', '1000.00');
    INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, provider)
      VALUES ('${OWNER}', 'REF-OWNER', 'PP / ADA OBI', '${OWNED_NUMBER}', '9PSB', 'psb');
  `);
});

async function balanceOf(userId: string) {
  const r = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE user_id = $1`, [
    userId,
  ]);
  return r.rows[0]?.balance ?? "missing";
}

describe("a delivery is only acked once it is durably recorded", () => {
  it("writes the replay record and acks 200 on the happy path", async () => {
    const { req, res, sent } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    expect(sent.status).toBe(200);
    const q = await client.query<{ status: string; payload: string }>(
      `SELECT status, payload FROM webhook_queue`,
    );
    expect(q.rows).toHaveLength(1);
    expect(await balanceOf(OWNER)).toBe("1500.00");
  });

  it("keeps the sender's identity out of the stored row", async () => {
    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    const q = await client.query<{ payload: string }>(`SELECT payload FROM webhook_queue`);
    expect(q.rows[0]!.payload).not.toContain("MUSA BELLO");
  });

  it("REFUSES the delivery with 500 when the replay record cannot be written", async () => {
    await client.exec(`DROP TABLE webhook_queue;`);

    const { req, res, sent } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    expect(sent.status).toBe(500);
    expect(sent.json?.success).toBe(false);
  });

  it("credits nothing when it refuses the delivery", async () => {
    await client.exec(`DROP TABLE webhook_queue;`);

    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    expect(await balanceOf(OWNER)).toBe("1000.00");
    const tx = await client.query(`SELECT id FROM transactions`);
    expect(tx.rows).toHaveLength(0);
  });

  it("releases the idempotency ref so the provider's retry is not deduped away", async () => {
    await client.exec(`DROP TABLE webhook_queue;`);

    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    // The original ref must be free again...
    const held = await client.query(
      `SELECT id FROM webhook_logs WHERE provider = 'psb' AND event_ref = $1`,
      [REF],
    );
    expect(held.rows).toHaveLength(0);

    // ...and the audit row must survive under a released name, with its reason.
    const released = await client.query<{ event_ref: string; status: string; event_type: string }>(
      `SELECT event_ref, status, event_type FROM webhook_logs WHERE event_ref LIKE 'released:%'`,
    );
    expect(released.rows).toHaveLength(1);
    expect(released.rows[0]!.status).toBe("failed");
    expect(released.rows[0]!.event_type).toContain("queue_unavailable");
  });

  it("raises a critical alert saying the delivery was refused", async () => {
    await client.exec(`DROP TABLE webhook_queue;`);

    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    const ev = await client.query<{ severity: string; details: string }>(
      `SELECT severity, details FROM security_events WHERE type = 'webhook_queue_unavailable'`,
    );
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0]!.severity).toBe("critical");
    expect(ev.rows[0]!.details).toContain("REFUSED");
  });

  it("survives a retry after the database recovers, crediting exactly once", async () => {
    await client.exec(`DROP TABLE webhook_queue;`);
    const first = reqRes();
    await handleInboundWebhook(provider, first.req, first.res);
    await settle();
    expect(first.sent.status).toBe(500);

    // 9PSB retries; by now the table is back.
    await client.exec(QUEUE_DDL);
    const second = reqRes();
    await handleInboundWebhook(provider, second.req, second.res);
    await settle();

    expect(second.sent.status).toBe(200);
    expect(await balanceOf(OWNER)).toBe("1500.00");
    const tx = await client.query(`SELECT id FROM transactions WHERE note LIKE '%_ref:%'`);
    expect(tx.rows).toHaveLength(1);
  });
});
