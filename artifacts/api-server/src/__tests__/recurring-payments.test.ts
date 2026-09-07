/**
 * A subscription must never be billed twice for the same cycle.
 *
 * ## The gap this closes
 *
 * The original biller read every due subscription with a plain SELECT, outside any
 * lock, then opened one transaction per subscription that locked the WALLET before
 * debiting it. The wallet lock correctly serialised two overlapping runs against
 * each other — but serialising them is not the same as making the second one a
 * no-op. Every decision inside the old transaction (the amount, the next payment
 * date) was computed from the `sub` object captured by the outer SELECT, before
 * either transaction started. The second transaction would simply wait for the
 * first to commit, then charge again, because nothing it read depended on whether
 * the first run had already advanced the date.
 *
 * This cannot be triggered by a customer — it is a cron, not an endpoint — but it
 * is a real double-charge risk: a slow run overlapping the next interval, or two
 * instances processing the same cycle.
 *
 * ## What protects it now
 *
 * Two independent things, and the tests here care about both:
 *
 *   1. The claim. `billSubscription` locks the subscription row with FOR UPDATE
 *      SKIP LOCKED and re-asserts that it is still due from inside that lock.
 *   2. The unique index. A successful charge writes a CHARGED row into
 *      `subscription_billing_attempts`, and a partial unique index on
 *      `(subscription_id, cycle_key) WHERE outcome = 'CHARGED'` makes a second one
 *      impossible. Because that insert shares the transaction with the debit, a
 *      duplicate charge cannot commit even if the claim were somehow defeated.
 *
 * The second is why this suite creates the index: a fixture without it would pass
 * on the strength of the claim alone and would stop testing the guarantee that is
 * meant to hold when the claim does not.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() { return testDb; },
  pool: {},
}));

/*
 * The fixtures below now carry a real biller target, because a subscription without one is refused
 * rather than charged — it would debit with `toWalletId: null` and buy nothing, which the engine's
 * own refusal branch calls theft when the target is merely broken.
 *
 * Airtime, because `pricing.ts` neither re-prices it nor adds a convenience fee to it, so the
 * charged figure is still exactly `SUB_AMOUNT` and every assertion here keeps its meaning.
 *
 * `deliverBill` is mocked as delivered. The real one would find no provider configured, answer
 * `unconfigured` and refund — undoing the very debit these tests exist to count.
 */
vi.mock("../bills.js", () => ({
  deliverBill: async (opts: any) => ({
    status: "delivered",
    providerRef: `TEST-${opts.transactionId}`,
  }),
}));

const { storage } = await import("../storage");

const USER = "u1";
const WALLET_BALANCE = "50000.00";
const SUB_AMOUNT = "2000.00";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (id text PRIMARY KEY,
postal_code                   varchar
);
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id text NOT NULL UNIQUE,
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer,
      to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(12,2),
      available_balance_after numeric(12,2),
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
    CREATE TABLE subscriptions (
      id serial PRIMARY KEY,
      wallet_id integer NOT NULL,
      name text NOT NULL,
      amount numeric(10,2) NOT NULL,
      frequency text NOT NULL DEFAULT 'monthly',
      next_payment_date timestamp NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamp DEFAULT now(),
      status text NOT NULL DEFAULT 'ACTIVE',
      retry_count integer NOT NULL DEFAULT 0,
      next_retry_at timestamp,
      last_attempt_at timestamp,
      last_charged_at timestamp,
      last_failure_reason text,
      current_cycle_key text,
      -- Delivery target, added with migrate_subscription_delivery.ts. Present here
      -- because drizzle selects every column the schema declares, so a table without
      -- them fails the claiming SELECT before any charge is even attempted.
      biller_kind text,
      biller_params jsonb,
      -- Customer pause, plus the MANDATE (evidence of authorisation and the ceiling it may not
      -- exceed) and the pre-debit sweep's per-cycle warning key. Same reason as above: drizzle
      -- selects every declared column, so omitting them fails the claiming SELECT.
      paused_at timestamp,
      authorised_at timestamp,
      authorisation_method text,
      authorised_max_amount numeric(12,2),
      last_warned_cycle_key text,
      updated_at timestamp DEFAULT now()
    );
    CREATE TABLE subscription_billing_attempts (
      id serial PRIMARY KEY,
      subscription_id integer NOT NULL,
      wallet_id integer NOT NULL,
      cycle_key text NOT NULL,
      attempt_number integer NOT NULL,
      outcome text NOT NULL,
      amount numeric(12,2) NOT NULL,
      balance_at_attempt numeric(12,2),
      transaction_id integer,
      detail text,
      -- Delivery outcome, added with migrate_subscription_delivery.ts. Same reason.
      delivery_status text,
      delivery_ref text,
      delivery_detail text,
      created_at timestamp NOT NULL DEFAULT now()
    );
    -- The real guarantee, created exactly as migrate_subscription_dunning does.
    CREATE UNIQUE INDEX subscription_billing_attempts_charged_cycle_idx
      ON subscription_billing_attempts (subscription_id, cycle_key)
      WHERE outcome = 'CHARGED';
  `);
});

let walletId: number;
let subId: number;

/** Yesterday at midnight, so the subscription is unambiguously due. */
function yesterday(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - 1);
  return d;
}

beforeEach(async () => {
  await client.exec(`
    DELETE FROM subscription_billing_attempts;
    DELETE FROM transactions; DELETE FROM subscriptions;
    DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id) VALUES ('${USER}');
  `);
  const walletRow: any = await client.query(
    `INSERT INTO wallets (user_id, balance) VALUES ('${USER}', '${WALLET_BALANCE}') RETURNING id`,
  );
  walletId = walletRow.rows[0].id;
  const subRow: any = await client.query(
    `INSERT INTO subscriptions (wallet_id, name, amount, frequency, next_payment_date, is_active,
                                biller_kind, biller_params)
       VALUES (${walletId}, 'MTN airtime', '${SUB_AMOUNT}', 'monthly', '${yesterday().toISOString()}', true,
               'airtime', '{"network":"MTN","phoneNumber":"08031234567"}')
       RETURNING id`,
  );
  subId = subRow.rows[0].id;
});

afterAll(async () => {
  await client.close();
});

async function walletBalance(): Promise<number> {
  const r: any = await client.query(`SELECT balance FROM wallets WHERE id = ${walletId}`);
  return parseFloat(r.rows[0].balance);
}

async function debitCount(): Promise<number> {
  const r: any = await client.query(
    `SELECT COUNT(*)::int AS n FROM transactions WHERE type = 'subscription' AND from_wallet_id = ${walletId}`,
  );
  return r.rows[0].n;
}

async function subscriptionRow(): Promise<any> {
  const r: any = await client.query(`SELECT * FROM subscriptions WHERE id = ${subId}`);
  return r.rows[0];
}

async function attempts(): Promise<any[]> {
  const r: any = await client.query(
    `SELECT * FROM subscription_billing_attempts WHERE subscription_id = ${subId} ORDER BY id`,
  );
  return r.rows;
}

describe("the double-charge this closes", () => {
  it("bills a due subscription exactly once when two cron runs overlap", async () => {
    // Simulates a slow run still in flight when the next interval fires — both
    // call the biller before either has committed.
    await Promise.all([storage.processRecurringPayments(), storage.processRecurringPayments()]);

    expect(await debitCount()).toBe(1);
    expect(await walletBalance()).toBe(parseFloat(WALLET_BALANCE) - parseFloat(SUB_AMOUNT));

    const row = await subscriptionRow();
    // Advanced exactly once from yesterday's date, not twice.
    const expectedNext = yesterday();
    expectedNext.setMonth(expectedNext.getMonth() + 1);
    expect(new Date(row.next_payment_date).getUTCMonth()).toBe(expectedNext.getUTCMonth());

    // And exactly one CHARGED attempt exists for that cycle.
    const charged = (await attempts()).filter((a) => a.outcome === "CHARGED");
    expect(charged).toHaveLength(1);
  });

  it("a normal single run bills once and advances the date", async () => {
    await storage.processRecurringPayments();
    expect(await debitCount()).toBe(1);
    expect(await walletBalance()).toBe(parseFloat(WALLET_BALANCE) - parseFloat(SUB_AMOUNT));
  });

  it("running it again immediately after does not bill a second time", async () => {
    // The date was just advanced into the future, so it is no longer due.
    await storage.processRecurringPayments();
    await storage.processRecurringPayments();
    expect(await debitCount()).toBe(1);
  });

  it("charges nothing and does not advance the cycle on insufficient balance", async () => {
    await client.query(`UPDATE wallets SET balance = '10.00' WHERE id = ${walletId}`);
    await storage.processRecurringPayments();

    expect(await debitCount()).toBe(0);
    const row = await subscriptionRow();
    /*
     * The cycle is NOT advanced. A customer who could not pay this month must not
     * be silently skipped to next month — they owe this cycle, and the dunning
     * ladder is what decides when to try it again.
     */
    expect(new Date(row.next_payment_date).getTime()).toBeLessThanOrEqual(Date.now());
    // What IS new: the failure is recorded rather than being a silent `return`.
    expect(row.status).toBe("PAST_DUE");
    expect(row.retry_count).toBe(1);
    expect(row.next_retry_at).not.toBeNull();
    const rows = await attempts();
    expect(rows).toHaveLength(1);
    expect(rows[0].outcome).toBe("INSUFFICIENT_FUNDS");
  });

  it("an inactive subscription is never billed", async () => {
    await client.query(`UPDATE subscriptions SET is_active = false WHERE id = ${subId}`);
    await storage.processRecurringPayments();
    expect(await debitCount()).toBe(0);
  });

  it("a subscription not yet due is left untouched", async () => {
    const future = new Date();
    future.setDate(future.getDate() + 10);
    await client.query(`UPDATE subscriptions SET next_payment_date = '${future.toISOString()}' WHERE id = ${subId}`);
    await storage.processRecurringPayments();
    expect(await debitCount()).toBe(0);
    expect(await walletBalance()).toBe(parseFloat(WALLET_BALANCE));
  });

  it("one failing subscription does not stop the others from billing", async () => {
    const otherWalletRow: any = await client.query(
      `INSERT INTO wallets (user_id, balance) VALUES ('u2', '${WALLET_BALANCE}') RETURNING id`,
    );
    const otherWalletId = otherWalletRow.rows[0].id;
    await client.query(`INSERT INTO users (id) VALUES ('u2')`);
    await client.query(
      `INSERT INTO subscriptions (wallet_id, name, amount, frequency, next_payment_date, is_active,
                                  biller_kind, biller_params)
         VALUES (${otherWalletId}, 'MTN airtime', '1000.00', 'monthly', '${yesterday().toISOString()}', true,
                 'airtime', '{"network":"MTN","phoneNumber":"08031234567"}')`,
    );
    // Point the first subscription at a wallet that does not exist.
    await client.query(`UPDATE subscriptions SET wallet_id = 999999 WHERE id = ${subId}`);

    await storage.processRecurringPayments();

    const otherBalance: any = await client.query(`SELECT balance FROM wallets WHERE id = ${otherWalletId}`);
    expect(parseFloat(otherBalance.rows[0].balance)).toBe(parseFloat(WALLET_BALANCE) - 1000);

    // The broken one is suspended rather than retried for ever against a wallet
    // that cannot exist.
    const broken = await subscriptionRow();
    expect(broken.status).toBe("SUSPENDED");
    expect(broken.is_active).toBe(false);
  });
});
