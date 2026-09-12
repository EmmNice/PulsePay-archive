/**
 * A card debit must never be reversed twice.
 *
 * ## The bug this replaces
 *
 * The admin reversal route decided whether a transaction was reversible with a
 * plain SELECT and an `if (tx.type === "REVERSAL")` check, then credited the
 * wallet and inserted a new REVERSAL row — with nothing atomic tying those
 * steps together. Two admins reversing the same transaction at once, or one
 * admin double-clicking "Reverse", both read "not yet reversed" before either
 * had recorded anything: one original debit, refunded twice.
 *
 * `cards/reversal.ts` fixes this with an atomic claim — a conditional UPDATE
 * on `reversed_at IS NULL`, inside the same transaction as the wallet credit.
 * This test proves the race is closed against a real Postgres transaction
 * (PGlite), not by reading the source for the right statement order.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() { return testDb; },
  pool: {},
}));

const reversal = await import("../reversal");

const USER = "u1";
const CARD = "the issuer-card-1";
const ADMIN_A = "admin-a";
const ADMIN_B = "admin-b";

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
    CREATE TABLE card_transactions (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      amount numeric(10,4) NOT NULL,
      currency text NOT NULL,
      type text NOT NULL,
      status text NOT NULL DEFAULT 'SUCCESS',
      description text,
      provider_ref text,
      provider_name text,
      provider_transaction_id text,
      provider_reference text,
      provider_event_type text,
      -- Merchant identity, added with migrate_card_merchants.ts. Present here
      -- because drizzle selects every column in the schema, so a table without
      -- them fails the SELECT rather than just the INSERT.
      merchant_name text,
      merchant_key text,
      merchant_mcc text,
      merchant_mid text,
      merchant_city text,
      merchant_country text,
      -- Recurrence, added with migrate_recurring_charges.ts. Same reason as the
      -- merchant columns above: drizzle selects every column the schema declares, so a
      -- table without these fails reads as well as writes.
      provider_category text,
      is_recurring boolean NOT NULL DEFAULT FALSE,
      recurring_reason text,
      source_amount_ngn numeric(14,2),
      fx_rate numeric(14,4),
      fx_base_rate numeric(14,4),
      fx_markup_rate numeric(10,6),
      fx_spread_ngn numeric(14,2),
      funding_settled_at timestamp,
      funding_balance_applied_at timestamp,
      funding_balance_reversed_at timestamp,
      reversed_at timestamp,
      reversed_by text,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE card_settings (
      id serial PRIMARY KEY,
      key text NOT NULL UNIQUE,
      value text NOT NULL,
      description text,
      updated_at timestamp,
      updated_by text
    );
  `);
});

let originalTxId: number;

beforeEach(async () => {
  await client.exec(`
    DELETE FROM card_transactions; DELETE FROM transactions;
    DELETE FROM wallets; DELETE FROM users; DELETE FROM card_settings;
    INSERT INTO users (id) VALUES ('${USER}');
    INSERT INTO wallets (user_id, balance) VALUES ('${USER}', '0.00');
  `);
  const row: any = await client.query(`
    INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status, description)
      VALUES ('${CARD}', '${USER}', '2000.00', 'NGN', 'DEBIT', 'SUCCESS', 'NGN card purchase')
      RETURNING id
  `);
  originalTxId = row.rows[0].id;
});

afterAll(async () => {
  await client.close();
});

async function walletBalance(): Promise<number> {
  const r: any = await client.query(`SELECT balance FROM wallets WHERE user_id = '${USER}'`);
  return parseFloat(r.rows[0].balance);
}

async function reversalRowCount(): Promise<number> {
  const r: any = await client.query(
    `SELECT COUNT(*)::int AS n FROM card_transactions WHERE type = 'REVERSAL' AND card_id = '${CARD}'`,
  );
  return r.rows[0].n;
}

describe("the race this closes", () => {
  it("reverses a transaction exactly once when two admins race the same reversal", async () => {
    const [a, b] = await Promise.all([
      reversal.reverseCardTransaction({ txId: originalTxId, adminId: ADMIN_A, reason: "duplicate charge" }),
      reversal.reverseCardTransaction({ txId: originalTxId, adminId: ADMIN_B, reason: "duplicate charge" }),
    ]);

    const results = [a, b];
    const succeeded = results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);

    // Exactly one wins — this is the assertion that would fail against the old
    // unguarded read-then-write under real concurrency.
    expect(succeeded.length).toBe(1);
    expect(failed.length).toBe(1);
    expect((failed[0] as any).failure.code).toBe("ALREADY_REVERSED");

    // The wallet was credited exactly once.
    expect(await walletBalance()).toBe(2000);
    expect(await reversalRowCount()).toBe(1);
  });

  it("a normal single reversal credits the wallet and records who did it", async () => {
    const result = await reversal.reverseCardTransaction({
      txId: originalTxId,
      adminId: ADMIN_A,
      reason: "issuer confirmed failed settlement",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.amountNgn).toBe(2000);
    expect(result.userId).toBe(USER);
    expect(await walletBalance()).toBe(2000);

    const row: any = await client.query(`SELECT reversed_by FROM card_transactions WHERE id = ${originalTxId}`);
    expect(row.rows[0].reversed_by).toBe(ADMIN_A);
  });

  it("refuses to reverse the same transaction a second time, sequentially", async () => {
    await reversal.reverseCardTransaction({ txId: originalTxId, adminId: ADMIN_A, reason: "first" });
    const second = await reversal.reverseCardTransaction({ txId: originalTxId, adminId: ADMIN_B, reason: "second" });
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error("expected failure");
    expect(second.failure.code).toBe("ALREADY_REVERSED");
    // Only the first reversal's credit landed.
    expect(await walletBalance()).toBe(2000);
  });

  it("refuses to reverse a REVERSAL row itself", async () => {
    await reversal.reverseCardTransaction({ txId: originalTxId, adminId: ADMIN_A, reason: "first" });
    const reversalRow: any = await client.query(
      `SELECT id FROM card_transactions WHERE type = 'REVERSAL' AND card_id = '${CARD}'`,
    );
    const result = await reversal.reverseCardTransaction({
      txId: reversalRow.rows[0].id,
      adminId: ADMIN_B,
      reason: "trying to reverse the refund",
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.failure.code).toBe("ALREADY_REVERSAL");
  });

  it("refuses to reverse a CREDIT transaction", async () => {
    const creditRow: any = await client.query(`
      INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status)
        VALUES ('${CARD}', '${USER}', '500.00', 'NGN', 'CREDIT', 'SUCCESS')
        RETURNING id
    `);
    const result = await reversal.reverseCardTransaction({
      txId: creditRow.rows[0].id,
      adminId: ADMIN_A,
      reason: "should not be allowed",
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.failure.code).toBe("NOT_REVERSIBLE");
    expect(await walletBalance()).toBe(0);
  });

  it("a transaction id that does not exist is reported as not found", async () => {
    const result = await reversal.reverseCardTransaction({ txId: 999999, adminId: ADMIN_A, reason: "x" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.failure.code).toBe("NOT_FOUND");
  });

  it("converts a USD debit back to naira at the rate the original transaction recorded, not today's rate", async () => {
    const row: any = await client.query(`
      INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status, fx_base_rate)
        VALUES ('${CARD}', '${USER}', '10.00', 'USD', 'DEBIT', 'SUCCESS', '1700.0000')
        RETURNING id
    `);
    // A different "current" rate on file — must not be used, since a historical
    // snapshot is present.
    await client.query(`INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '2000')`);

    const result = await reversal.reverseCardTransaction({ txId: row.rows[0].id, adminId: ADMIN_A, reason: "x" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.amountNgn).toBe(17000); // 10 * 1700, not 10 * 2000
  });

  it("falls back to the current wholesale rate when no historical snapshot exists", async () => {
    const row: any = await client.query(`
      INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status)
        VALUES ('${CARD}', '${USER}', '5.00', 'USD', 'FEE', 'SUCCESS')
        RETURNING id
    `);
    await client.query(`INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '1800')`);

    const result = await reversal.reverseCardTransaction({ txId: row.rows[0].id, adminId: ADMIN_A, reason: "x" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.amountNgn).toBe(9000); // 5 * 1800
  });
});
