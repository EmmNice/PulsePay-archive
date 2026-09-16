/**
 * Confirmed money that cannot be banked is HELD, not dropped.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What was wrong
 *
 * The unattributable and PND paths already held money in `inbound_credit_quarantine`.
 * Two paths that reach exactly the same state did not, and one more could lose revenue
 * silently:
 *
 *  1. **No wallet row.** The customer is IDENTIFIED — attribution succeeded — and
 *     `storage.getWallet` returns nothing. That was a `console.warn` and a mutex release.
 *     The sender's bank had debited them, 9PSB had confirmed the settlement, and the
 *     platform's only record was one warning line plus a `released:<ts>:<ref>` row whose
 *     purpose is to be ignored.
 *
 *  2. **CAP_EXCEEDED.** Same shape: real money, known owner, and a KYC balance cap that
 *     forbids banking it. Released with nothing recorded, while the customer sees no
 *     credit and no explanation. Both lawful resolutions — raise the tier, or return it
 *     to the sender — need somebody to know the money is there.
 *
 *  3. **The inbound fee row.** Written AFTER the wallet credit and unguarded. A throw fell
 *     to the outer catch, which releases the ref; the provider's retry then found the
 *     credit marker present and marked the event `processed`. The customer was correct,
 *     the fee was deducted from the gross, and the `platform_revenue` row was never
 *     written — a silent revenue leak, invisible in every report, growing with volume.
 *
 * ## Why these drive the real handler
 *
 * All three are properties of control flow: which branch runs, and what it leaves in the
 * database. Asserting on source text would prove the code was typed, not that the money
 * is accounted for. So these run the real `handleInboundWebhook` against PGlite and then
 * read the rows.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.KYC_ENCRYPTION_KEY ??= "d".repeat(64);

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

/** The inbound fee is admin-configurable; controlled per-test so the fee path is reachable. */
const inboundFee = vi.fn(async (_amount: number) => 0);
vi.mock("../../fees", () => ({ computeInboundFee: (amt: number) => inboundFee(amt) }));
vi.mock("../../notifications", () => ({
  createNotification: async () => undefined,
  notifyUser: async () => undefined,
}));
vi.mock("../../notifications/notifyUser", () => ({ notifyUser: async () => undefined }));

const { handleInboundWebhook } = await import("../handleInboundWebhook.js");
const { creditQuarantineCommands } = await import("../../migrate_credit_quarantine.js");
const { storage } = await import("../../storage");
import type {
  InboundWebhookProvider,
  NormalizedInboundEvent,
} from "../InboundWebhookProvider";

const OWNER = "user-owner";
const OWNED_NUMBER = "1100072516";
const REF = "nip-suspense-1";

/** Always authenticates, always confirms ₦500 — the provider is not what is under test. */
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
    senderAccountNumber: "0123456789",
    senderBank: "OPAY",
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

const settle = () => new Promise((r) => setTimeout(r, 50));

async function quarantine() {
  const r = await client.query<{
    reason: string;
    amount: string;
    status: string;
    account_number: string | null;
    sender_name: string | null;
    attempts: number;
  }>(
    `SELECT reason, amount, status, account_number, sender_name, attempts
       FROM inbound_credit_quarantine ORDER BY id`,
  );
  return r.rows;
}

async function events(type: string) {
  const r = await client.query<{ severity: string; details: string }>(
    `SELECT severity, details FROM security_events WHERE type = $1`,
    [type],
  );
  return r.rows;
}

async function balanceOf(userId: string) {
  const r = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE user_id = $1`, [
    userId,
  ]);
  return r.rows[0]?.balance ?? "missing";
}

async function revenueRows() {
  const r = await client.query<{ type: string; amount: string; reference_id: string | null }>(
    `SELECT type, amount, reference_id FROM platform_revenue`,
  );
  return r.rows;
}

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
      balance numeric(14,2) NOT NULL DEFAULT '0.00', currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
      gateway_transaction_reference text, from_wallet_id integer, to_wallet_id integer,
      amount numeric(14,2) NOT NULL, available_balance_before numeric(14,2),
      available_balance_after numeric(14,2), type text NOT NULL, direction text,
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
    CREATE TABLE webhook_queue (
      id serial PRIMARY KEY, provider text NOT NULL, payload text NOT NULL,
      headers text, status text NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0, last_error text,
      processed_at timestamp, created_at timestamp DEFAULT now()
    );
    CREATE TABLE security_events (
      id serial PRIMARY KEY, type text NOT NULL, severity text NOT NULL,
      user_id varchar, ip_address text, details text, endpoint text,
      acknowledged_at timestamp, acknowledged_by varchar, acknowledged_note text,
      created_at timestamp DEFAULT now()
    );
    -- Mirrors the model exactly. An earlier draft of this file used source/reference,
    -- which do not exist, so every recordRevenue call failed the insert — and the fee
    -- guard under test caught it, kept the customer credited and raised the alert. The
    -- guard behaving correctly against a real unexpected failure is how the wrong DDL
    -- was found, but a test must fail for the reason it claims.
    CREATE TABLE platform_revenue (
      id serial PRIMARY KEY, type text NOT NULL, amount numeric(14,2) NOT NULL,
      wholesale_cost numeric(14,2), net_margin numeric(14,2),
      reference_id text, description text, created_at timestamp DEFAULT now()
    );
    CREATE UNIQUE INDEX uniq_transactions_credit_marker
      ON transactions (note) WHERE note LIKE '%\\_ref:%';
  `);
  for (const sql of creditQuarantineCommands()) await client.exec(sql);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  inboundFee.mockReset();
  inboundFee.mockResolvedValue(0);
  await client.exec(`
    DELETE FROM inbound_credit_quarantine;
    DELETE FROM transactions;
    DELETE FROM webhook_logs;
    DELETE FROM webhook_queue;
    DELETE FROM security_events;
    DELETE FROM platform_revenue;
    DELETE FROM virtual_accounts;
    DELETE FROM wallets;
    DELETE FROM users;
    INSERT INTO users (id, email, first_name, last_name, kyc_tier)
      VALUES ('${OWNER}', 'owner@example.com', 'Ada', 'Obi', 2);
    INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, provider)
      VALUES ('${OWNER}', 'REF-OWNER', 'PP / ADA OBI', '${OWNED_NUMBER}', '9PSB', 'psb');
  `);
});

/** Give the owner a wallet. Omitted deliberately in the no-wallet tests. */
async function giveWallet(balance = "1000.00") {
  await client.query(`INSERT INTO wallets (user_id, balance) VALUES ($1, $2)`, [OWNER, balance]);
}

describe("an identified customer with no wallet", () => {
  it("holds the confirmed money instead of dropping it", async () => {
    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    const held = await quarantine();
    expect(held).toHaveLength(1);
    expect(held[0]!.reason).toBe("wallet_not_found");
    expect(Number(held[0]!.amount)).toBe(500);
    expect(held[0]!.status).toBe("open");
    expect(held[0]!.account_number).toBe(OWNED_NUMBER);
  });

  it("keeps the sender's details, which are how the money gets returned", async () => {
    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    expect((await quarantine())[0]!.sender_name).toBe("MUSA BELLO");
  });

  it("raises a critical alert that says what to do about it", async () => {
    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    const alerts = await events("inbound_credit_quarantined");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.severity).toBe("critical");
    expect(alerts[0]!.details).toContain("Provision their wallet");
  });

  it("still releases the ref, so a retry settles it once the wallet exists", async () => {
    const first = reqRes();
    await handleInboundWebhook(provider, first.req, first.res);
    await settle();

    // An operator provisions the wallet; 9PSB retries.
    await giveWallet("0.00");
    const second = reqRes();
    await handleInboundWebhook(provider, second.req, second.res);
    await settle();

    expect(await balanceOf(OWNER)).toBe("500.00");
  });

  it("does not open a second hold when the same credit is redelivered", async () => {
    for (let i = 0; i < 3; i += 1) {
      const { req, res } = reqRes();
      await handleInboundWebhook(provider, req, res);
      await settle();
    }

    const held = await quarantine();
    expect(held).toHaveLength(1);
    expect(held[0]!.attempts).toBeGreaterThan(1);
    // And only the FIRST one pages.
    expect(await events("inbound_credit_quarantined")).toHaveLength(1);
  });
});

describe("a credit that would breach the KYC balance cap", () => {
  /** Tier 2's cap is finite; a balance already at it makes any credit a breach. */
  async function walletAtCap() {
    await giveWallet("999999999.00");
  }

  it("holds the confirmed money rather than releasing it silently", async () => {
    await walletAtCap();
    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    const held = await quarantine();
    expect(held).toHaveLength(1);
    expect(held[0]!.reason).toBe("cap_exceeded");
    // The GROSS confirmed amount — no fee is taken on money we are not banking.
    expect(Number(held[0]!.amount)).toBe(500);
  });

  it("credits nothing", async () => {
    await walletAtCap();
    const before = await balanceOf(OWNER);
    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    expect(await balanceOf(OWNER)).toBe(before);
  });

  it("tells the operator both lawful resolutions", async () => {
    await walletAtCap();
    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    const alerts = await events("inbound_credit_quarantined");
    expect(alerts[0]!.details).toContain("upgrade their tier");
    expect(alerts[0]!.details).toContain("return the");
    expect(alerts[0]!.details).toContain("Do not part-credit");
  });
});

describe("a fee row that fails cannot unwind a correct credit", () => {
  beforeEach(async () => {
    await giveWallet("1000.00");
    inboundFee.mockResolvedValue(25);
  });

  it("records the fee normally when nothing goes wrong", async () => {
    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    // Net credit: 500 - 25.
    expect(await balanceOf(OWNER)).toBe("1475.00");
    const rev = await revenueRows();
    expect(rev).toHaveLength(1);
    expect(rev[0]!.type).toBe("inbound_fee");
    expect(Number(rev[0]!.amount)).toBe(25);
    expect(rev[0]!.reference_id).toBe(REF);
    // And no alert, because nothing went wrong.
    expect(await events("inbound_fee_unrecorded")).toHaveLength(0);
  });

  it("leaves NO revenue row when it throws — the leak this alert exists to surface", async () => {
    const spy = vi
      .spyOn(storage, "recordRevenue")
      .mockRejectedValueOnce(new Error("platform_revenue unavailable"));

    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    expect(await revenueRows()).toHaveLength(0);
    spy.mockRestore();
  });

  it("leaves the customer correctly credited when the revenue row throws", async () => {
    const spy = vi
      .spyOn(storage, "recordRevenue")
      .mockRejectedValueOnce(new Error("platform_revenue unavailable"));

    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    expect(await balanceOf(OWNER)).toBe("1475.00");
    spy.mockRestore();
  });

  it("raises a critical alert with the figures needed to post the row by hand", async () => {
    const spy = vi
      .spyOn(storage, "recordRevenue")
      .mockRejectedValueOnce(new Error("platform_revenue unavailable"));

    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    const alerts = await events("inbound_fee_unrecorded");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.severity).toBe("critical");
    expect(alerts[0]!.details).toContain("must not be re-credited");
    expect(alerts[0]!.details).toContain("₦25");
    expect(alerts[0]!.details).toContain(REF);
    spy.mockRestore();
  });

  it("settles the delivery as processed, so no retry runs against credited money", async () => {
    const spy = vi
      .spyOn(storage, "recordRevenue")
      .mockRejectedValueOnce(new Error("platform_revenue unavailable"));

    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    const logs = await client.query<{ status: string; event_ref: string }>(
      `SELECT status, event_ref FROM webhook_logs WHERE event_ref = $1`,
      [REF],
    );
    expect(logs.rows[0]!.status).toBe("processed");

    const q = await client.query<{ status: string }>(`SELECT status FROM webhook_queue`);
    expect(q.rows[0]!.status).toBe("done");
    spy.mockRestore();
  });

  it("does not put credited money into the suspense register", async () => {
    const spy = vi
      .spyOn(storage, "recordRevenue")
      .mockRejectedValueOnce(new Error("platform_revenue unavailable"));

    const { req, res } = reqRes();
    await handleInboundWebhook(provider, req, res);
    await settle();

    // Quarantine is for money that has NOT reached a customer. This money has.
    expect(await quarantine()).toHaveLength(0);
    spy.mockRestore();
  });
});
