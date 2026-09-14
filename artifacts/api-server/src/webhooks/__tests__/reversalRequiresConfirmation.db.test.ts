/**
 * A reversal notification is not permission to return money. A TSQ is.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What was wrong
 *
 * `PsbInboundWebhook.confirm()` answered every reversal with a bare
 * `{ confirmed: true, message: "reversal recorded for refund approval" }`, and the
 * handler did not even call it — the reversal branch went straight to
 * `applyPayoutReversal`. So the complete chain of custody for returning a customer's
 * money was:
 *
 *   1. an inbound HTTP request
 *   2. carrying the correct Basic Auth password
 *   3. naming a payout reference
 *
 * No signature, no timestamp, no nonce, and no question put to 9PSB. Anyone holding
 * that one static shared credential could name a payout that had ALREADY been
 * delivered to its beneficiary and have its value credited back to the sender's
 * wallet. The money leaves to the beneficiary and comes back to the customer: a double
 * spend, initiated by a single HTTP call.
 *
 * ## The rule now enforced
 *
 * `DisbursementResult` already stated it: "Only FAILED authorises a reversal; only
 * SUCCESS authorises completion." A §8 TSQ is run, and:
 *
 *   FAILED             → apply the reversal
 *   SUCCESS            → REFUSE, loudly. The callback contradicts the provider.
 *   PENDING/PROCESSING → throw. Indeterminate is not "no": released and replayable.
 *
 * ## And the reference
 *
 * The fallback idempotency key was `rvsl:${Date.now()}` — unique per DELIVERY, which is
 * the exact inverse of what an idempotency key is for. Now a digest of the payload's
 * identifying fields, so 9PSB's ten retries collapse to one event.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.KYC_ENCRYPTION_KEY ??= "c".repeat(64);
process.env.PSB_WEBHOOK_USERNAME = "hook-user";
process.env.PSB_WEBHOOK_PASSWORD = "hook-pass";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));
vi.mock("../../security", () => ({ verifyPsbWebhookBasicAuth: () => true }));
vi.mock("../../security.js", () => ({ verifyPsbWebhookBasicAuth: () => true }));
vi.mock("../../fees", () => ({ computeInboundFee: async () => 0 }));
vi.mock("../../notifications", () => ({
  createNotification: async () => undefined,
  notifyUser: async () => undefined,
}));
vi.mock("../../notifications/notifyUser", () => ({ notifyUser: async () => undefined }));

/**
 * The TSQ. This is the authority the whole file is about, so it is the one thing
 * stubbed — everything else runs for real, including `autoReverseFailedTransfer` and the
 * ledger writes it makes.
 */
const getDisbursementStatus = vi.fn();
vi.mock("../../psb-transfers", () => ({
  getDisbursementStatus,
  transferProviderEnabled: true,
}));

const { handleInboundWebhook } = await import("../handleInboundWebhook.js");
const { PsbInboundWebhook } = await import("../PsbInboundWebhook.js");
const { creditQuarantineCommands } = await import("../../migrate_credit_quarantine.js");

const provider = new PsbInboundWebhook();

const USER = "u-ada";
const PAYOUT_REF = "DCB063302906562011000";

/** 9PSB's documented LONG-shape reversal body. */
const reversalPayload = (over: Record<string, unknown> = {}) => ({
  transaction: { externalreference: PAYOUT_REF },
  narration: `RVSL-Trf virtual test/${PAYOUT_REF}`,
  order: { amount: "5000.00", amountpaid: "5000.00", currency: "NGN" },
  accountnumber: "1100072516",
  customer: { account: { number: "1100072516", sendername: "ADA OBI" } },
  sourcebank: "9PSB",
  ...over,
});

function reqRes(body: unknown, query: Record<string, string> = { event: "reversal" }) {
  const sent: { status?: number; json?: any } = {};
  const req: any = {
    body,
    query,
    headers: { authorization: "Basic aG9vay11c2VyOmhvb2stcGFzcw==" },
    rawBody: JSON.stringify(body),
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

const settle = () => new Promise((r) => setTimeout(r, 60));

async function balanceOf(userId: string) {
  const r = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE user_id = $1`, [
    userId,
  ]);
  return r.rows[0]?.balance ?? "missing";
}

async function transferRow(id: number) {
  const r = await client.query<{ status: string; refund_status: string | null }>(
    `SELECT status, refund_status FROM bank_transfers WHERE id = $1`,
    [id],
  );
  return r.rows[0]!;
}

async function events(type: string) {
  const r = await client.query<{ severity: string; details: string }>(
    `SELECT severity, details FROM security_events WHERE type = $1`,
    [type],
  );
  return r.rows;
}

async function webhookLogFor(ref: string) {
  const r = await client.query<{ status: string; event_ref: string; event_type: string }>(
    `SELECT status, event_ref, event_type FROM webhook_logs WHERE event_ref LIKE '%' || $1 || '%'`,
    [ref],
  );
  return r.rows;
}

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY, email text, first_name text, last_name text,
      kyc_tier integer DEFAULT 2, account_type text DEFAULT 'individual',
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
    CREATE TABLE bank_transfers (
      id serial PRIMARY KEY, user_id varchar NOT NULL, wallet_id integer,
      amount numeric(14,2) NOT NULL, fee numeric(14,2),
      recipient_bank_code text, recipient_bank_name text,
      recipient_account_number text, recipient_account_name text,
      narration text, status text NOT NULL DEFAULT 'pending',
      gateway_reference text, refund_status text, refund_reason text,
      refund_requested_by varchar, refund_requested_at timestamp,
      refund_actioned_by varchar, refund_actioned_at timestamp,
      public_reference text, refund_transaction_id integer,
      created_at timestamp DEFAULT now()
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
    CREATE TABLE platform_revenue (
      id serial PRIMARY KEY, source text NOT NULL, amount numeric(14,2) NOT NULL,
      reference text, description text, created_at timestamp DEFAULT now()
    );
    CREATE UNIQUE INDEX uniq_transactions_credit_marker
      ON transactions (note) WHERE note LIKE '%\\_ref:%';
  `);
  for (const sql of creditQuarantineCommands()) await client.exec(sql);
});

afterAll(async () => {
  await client.close();
});

/** A pending outbound payout of ₦5,000 + ₦50 fee, as the reversal will name. */
async function seedPendingPayout() {
  await client.exec(`
    INSERT INTO bank_transfers
      (id, user_id, wallet_id, amount, fee, recipient_bank_name, recipient_account_number,
       recipient_account_name, status, gateway_reference)
      VALUES (1, '${USER}', 1, 5000.00, 50.00, 'OPAY', '0123456789', 'BOLA EZE',
              'pending', '${PAYOUT_REF}');
    INSERT INTO transactions
      (id, gateway_transaction_reference, from_wallet_id, amount, type, direction, status, note)
      VALUES (900, 'PP-XFER-1', 1, 5050.00, 'transfer', 'DEBIT', 'pending', 'To BOLA EZE');
  `);
}

beforeEach(async () => {
  getDisbursementStatus.mockReset();
  await client.exec(`
    TRUNCATE users, wallets, transactions, bank_transfers, webhook_logs, webhook_queue,
             inbound_credit_quarantine, security_events, platform_revenue, virtual_accounts
      RESTART IDENTITY;
    INSERT INTO users (id, email, first_name, last_name) VALUES ('${USER}', 'ada@example.com', 'Ada', 'Obi');
    INSERT INTO wallets (user_id, balance) VALUES ('${USER}', '1000.00');
  `);
});

describe("a TSQ-confirmed failure is returned", () => {
  it("applies the reversal when 9PSB's TSQ says the payout FAILED", async () => {
    await seedPendingPayout();
    getDisbursementStatus.mockResolvedValue({
      status: "FAILED",
      transactionReference: PAYOUT_REF,
      providerResponseCode: "43",
      providerMessage: "Transaction not found",
    });

    const { req, res, sent } = reqRes(reversalPayload());
    await handleInboundWebhook(provider, req, res);
    await settle();

    expect(sent.status).toBe(200);
    expect(getDisbursementStatus).toHaveBeenCalledWith(PAYOUT_REF);
    const t = await transferRow(1);
    expect(t.status).toBe("failed");
    // The customer gets principal + fee back.
    expect(await balanceOf(USER)).toBe("6050.00");
  });

  it("returns the money exactly once across 9PSB's retries", async () => {
    await seedPendingPayout();
    getDisbursementStatus.mockResolvedValue({
      status: "FAILED",
      transactionReference: PAYOUT_REF,
      providerResponseCode: "43",
      providerMessage: "Transaction not found",
    });

    for (let i = 0; i < 3; i += 1) {
      const { req, res } = reqRes(reversalPayload());
      await handleInboundWebhook(provider, req, res);
      await settle();
    }

    expect(await balanceOf(USER)).toBe("6050.00");
  });
});

describe("a reversal the provider contradicts is REFUSED", () => {
  it("returns nothing when the TSQ says the payout SUCCEEDED", async () => {
    await seedPendingPayout();
    getDisbursementStatus.mockResolvedValue({
      status: "SUCCESS",
      transactionReference: PAYOUT_REF,
      providerResponseCode: "00",
      providerMessage: "Approved or completed successfully",
    });

    const { req, res } = reqRes(reversalPayload());
    await handleInboundWebhook(provider, req, res);
    await settle();

    // No money moved, and the transfer was not walked backwards.
    expect(await balanceOf(USER)).toBe("1000.00");
    expect((await transferRow(1)).status).toBe("pending");
  });

  it("pages ONCE across the provider's ten retries, not ten times", async () => {
    /*
     * The refusal path releases the idempotency ref by design, so 9PSB redeliver the same
     * notification and the queue row is independently replayable — previously raising a
     * fresh CRITICAL email each pass. This is the alert that may mean somebody is using our
     * webhook credential to pull money out; twenty copies is how it gets filtered away.
     */
    await seedPendingPayout();
    getDisbursementStatus.mockResolvedValue({
      status: "SUCCESS",
      transactionReference: PAYOUT_REF,
      providerResponseCode: "00",
      providerMessage: "Approved or completed successfully",
    });

    for (let i = 0; i < 5; i += 1) {
      const { req, res } = reqRes(reversalPayload());
      await handleInboundWebhook(provider, req, res);
      await settle();
    }

    expect(await events("transfer_reversal_unconfirmed")).toHaveLength(1);
    // And still no money moved, on any of the five.
    expect(await balanceOf(USER)).toBe("1000.00");
  });

  it("raises a critical alert naming the credential-rotation possibility", async () => {
    await seedPendingPayout();
    getDisbursementStatus.mockResolvedValue({
      status: "SUCCESS",
      transactionReference: PAYOUT_REF,
      providerResponseCode: "00",
      providerMessage: "Approved or completed successfully",
    });

    const { req, res } = reqRes(reversalPayload());
    await handleInboundWebhook(provider, req, res);
    await settle();

    const alerts = await events("transfer_reversal_unconfirmed");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.severity).toBe("critical");
    expect(alerts[0]!.details).toContain("SUCCEEDED");
    expect(alerts[0]!.details).toContain("PSB_WEBHOOK_PASSWORD");
  });

  it("refuses a reversal that names no reference at all", async () => {
    await seedPendingPayout();
    // No externalreference, no "/" in the narration, no orderref.
    const { req, res } = reqRes(
      reversalPayload({ transaction: {}, narration: "RVSL no reference here" }),
    );
    await handleInboundWebhook(provider, req, res);
    await settle();

    expect(await balanceOf(USER)).toBe("1000.00");
    // Never asked the provider, because there was nothing to ask about.
    expect(getDisbursementStatus).not.toHaveBeenCalled();
    expect(await events("transfer_reversal_unconfirmed")).toHaveLength(1);
  });
});

describe("an indeterminate TSQ decides nothing", () => {
  it("does not return money while the TSQ is PENDING", async () => {
    await seedPendingPayout();
    getDisbursementStatus.mockResolvedValue({
      status: "PENDING",
      transactionReference: PAYOUT_REF,
      providerResponseCode: "97",
      providerMessage: "Timeout",
    });

    const { req, res } = reqRes(reversalPayload());
    await handleInboundWebhook(provider, req, res);
    await settle();

    expect(await balanceOf(USER)).toBe("1000.00");
    expect((await transferRow(1)).status).toBe("pending");
  });

  it("releases the ref so a later delivery can settle it, rather than skipping it", async () => {
    await seedPendingPayout();
    getDisbursementStatus.mockResolvedValue({
      status: "PENDING",
      transactionReference: PAYOUT_REF,
      providerResponseCode: "97",
      providerMessage: "Timeout",
    });

    const first = reqRes(reversalPayload());
    await handleInboundWebhook(provider, first.req, first.res);
    await settle();

    const logs = await webhookLogFor(PAYOUT_REF);
    const released = logs.filter((l) => l.event_ref.startsWith("released:"));
    expect(released).toHaveLength(1);
    expect(released[0]!.status).toBe("failed");

    // 9PSB retries; by now their TSQ has caught up and reports the failure.
    getDisbursementStatus.mockResolvedValue({
      status: "FAILED",
      transactionReference: PAYOUT_REF,
      providerResponseCode: "43",
      providerMessage: "Transaction not found",
    });
    const second = reqRes(reversalPayload());
    await handleInboundWebhook(provider, second.req, second.res);
    await settle();

    expect(await balanceOf(USER)).toBe("6050.00");
  });

  it("does not return money when the TSQ itself is unreachable", async () => {
    await seedPendingPayout();
    getDisbursementStatus.mockRejectedValue(new Error("ETIMEDOUT"));

    const { req, res } = reqRes(reversalPayload());
    await handleInboundWebhook(provider, req, res);
    await settle();

    expect(await balanceOf(USER)).toBe("1000.00");
    expect((await transferRow(1)).status).toBe("pending");
  });
});

describe("a confirmed reversal we cannot attribute leaves an exception", () => {
  it("records a critical unmatched-reversal event and credits nobody", async () => {
    // No bank_transfers row seeded — the payout is not ours.
    getDisbursementStatus.mockResolvedValue({
      status: "FAILED",
      transactionReference: PAYOUT_REF,
      providerResponseCode: "43",
      providerMessage: "Transaction not found",
    });

    const { req, res } = reqRes(reversalPayload());
    await handleInboundWebhook(provider, req, res);
    await settle();

    expect(await balanceOf(USER)).toBe("1000.00");
    const alerts = await events("transfer_reversal_unmatched");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.severity).toBe("critical");
    expect(alerts[0]!.details).toContain("matches no bank_transfer");
    expect(alerts[0]!.details).toContain("do NOT credit");
  });

  it("marks the delivery failed so it lands in the dead-letter view", async () => {
    getDisbursementStatus.mockResolvedValue({
      status: "FAILED",
      transactionReference: PAYOUT_REF,
      providerResponseCode: "43",
      providerMessage: "Transaction not found",
    });

    const { req, res } = reqRes(reversalPayload());
    await handleInboundWebhook(provider, req, res);
    await settle();

    const q = await client.query<{ status: string; last_error: string | null }>(
      `SELECT status, last_error FROM webhook_queue`,
    );
    expect(q.rows[0]!.status).toBe("failed");
    expect(q.rows[0]!.last_error).toContain("matched no transfer");
  });
});

describe("the fallback idempotency key is stable", () => {
  it("derives the same reference from the same payload, not a clock reading", () => {
    const body = reversalPayload({ transaction: {}, narration: "RVSL no reference" });
    const a = provider.parse({ headers: {}, body, query: { event: "reversal" }, rawBody: "" });
    const b = provider.parse({ headers: {}, body, query: { event: "reversal" }, rawBody: "" });

    expect(a.providerRef).toBe(b.providerRef);
    expect(a.providerRef).toMatch(/^rvsl:[0-9a-f]{32}$/);
  });

  it("distinguishes two genuinely different unreferenced reversals", () => {
    const one = provider.parse({
      headers: {},
      body: reversalPayload({ transaction: {}, narration: "RVSL a", order: { amount: "100.00" } }),
      query: { event: "reversal" },
      rawBody: "",
    });
    const two = provider.parse({
      headers: {},
      body: reversalPayload({ transaction: {}, narration: "RVSL b", order: { amount: "200.00" } }),
      query: { event: "reversal" },
      rawBody: "",
    });

    expect(one.providerRef).not.toBe(two.providerRef);
  });

  it("prefers the real payout reference over the fallback whenever one exists", () => {
    const evt = provider.parse({
      headers: {},
      body: reversalPayload(),
      query: { event: "reversal" },
      rawBody: "",
    });

    expect(evt.providerRef).toBe(PAYOUT_REF);
    expect(evt.reversalOriginalRef).toBe(PAYOUT_REF);
  });
});
