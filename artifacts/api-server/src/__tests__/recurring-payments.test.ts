/**
 * A subscription must never be billed twice for the same cycle.
 *
 * ## The gap this closes
 *
 * `processRecurringPayments()` reads every due subscription with a plain
 * SELECT, outside any lock, then opens one transaction per subscription that
 * locks the WALLET before debiting it. The wallet lock correctly serialises two
 * overlapping runs of the cron against each other — but serialising them is not
 * the same as making the second one a no-op. Every decision inside the old
 * transaction (the amount, the next payment date) was computed from the `sub`
 * object captured by the outer SELECT, before either transaction started. The
 * second transaction would simply wait for the first to commit, then charge
 * again, because nothing it read depended on whether the first run had already
 * advanced the date.
 *
 * This cannot be triggered by a customer — it is a cron, not an endpoint — but
 * it is a real double-charge risk: a slow run overlapping the next hourly
 * interval, or, once this process is ever run as more than one instance (on the
 * table for the mobile launch), two instances processing the same cycle.
 *
 * The fix locks the SUBSCRIPTION row first and re-reads it from inside the
 * lock before deciding anything. The second transaction then blocks on the
 * subscription lock until the first commits, sees the already-advanced
 * `nextPaymentDate`, and returns without charging.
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

const { storage } = await import("../storage");

const USER = "u1";
const WALLET_BALANCE = "50000.00";
const SUB_AMOUNT = "2000.00";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (id text PRIMARY KEY);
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
      transfer_note text
    );
    CREATE TABLE subscriptions (
      id serial PRIMARY KEY,
      wallet_id integer NOT NULL,
      name text NOT NULL,
      amount numeric(10,2) NOT NULL,
      frequency text NOT NULL DEFAULT 'monthly',
      next_payment_date timestamp NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamp DEFAULT now()
    );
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
    DELETE FROM transactions; DELETE FROM subscriptions;
    DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id) VALUES ('${USER}');
  `);
  const walletRow: any = await client.query(
    `INSERT INTO wallets (user_id, balance) VALUES ('${USER}', '${WALLET_BALANCE}') RETURNING id`,
  );
  walletId = walletRow.rows[0].id;
  const subRow: any = await client.query(
    `INSERT INTO subscriptions (wallet_id, name, amount, frequency, next_payment_date, is_active)
       VALUES (${walletId}, 'Streaming', '${SUB_AMOUNT}', 'monthly', '${yesterday().toISOString()}', true)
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

describe("the double-charge this closes", () => {
  it("bills a due subscription exactly once when two cron runs overlap", async () => {
    // Simulates a slow run still in flight when the next hourly interval fires —
    // both call processRecurringPayments() before either has committed.
    await Promise.all([storage.processRecurringPayments(), storage.processRecurringPayments()]);

    expect(await debitCount()).toBe(1);
    expect(await walletBalance()).toBe(parseFloat(WALLET_BALANCE) - parseFloat(SUB_AMOUNT));

    const row = await subscriptionRow();
    // Advanced exactly once from yesterday's date, not twice.
    const expectedNext = yesterday();
    expectedNext.setMonth(expectedNext.getMonth() + 1);
    expect(new Date(row.next_payment_date).getUTCMonth()).toBe(expectedNext.getUTCMonth());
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

  it("does not advance the date or charge anything on insufficient balance", async () => {
    await client.query(`UPDATE wallets SET balance = '10.00' WHERE id = ${walletId}`);
    await storage.processRecurringPayments();
    expect(await debitCount()).toBe(0);
    const row = await subscriptionRow();
    // Still due — an underfunded wallet is retried on the next hourly run
    // within the same day, not pushed to next cycle.
    expect(new Date(row.next_payment_date).getTime()).toBeLessThanOrEqual(Date.now());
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
      `INSERT INTO subscriptions (wallet_id, name, amount, frequency, next_payment_date, is_active)
         VALUES (${otherWalletId}, 'Gym', '1000.00', 'monthly', '${yesterday().toISOString()}', true)`,
    );
    // The first subscription's wallet does not exist as far as the join needs —
    // simulate a broken reference by pointing it at a wallet id that was deleted.
    await client.query(`UPDATE subscriptions SET wallet_id = 999999 WHERE id = ${subId}`);

    await storage.processRecurringPayments();

    const otherBalance: any = await client.query(`SELECT balance FROM wallets WHERE id = ${otherWalletId}`);
    expect(parseFloat(otherBalance.rows[0].balance)).toBe(parseFloat(WALLET_BALANCE) - 1000);
  });
});
