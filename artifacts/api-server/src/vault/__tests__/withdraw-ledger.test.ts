/**
 * Vault withdrawal ledger tests.
 *
 * ## The defect
 *
 * Breaking a locked vault credited the wallet with the NET payout and wrote ONE
 * ledger row for it. A ₦10,000 vault therefore produced a single ₦9,750 "Vault
 * withdrawal" credit and nothing at all accounting for the missing ₦250. The
 * customer could not reconcile their own statement, and support had no row to
 * point at when asked where the money went. The company side was recorded
 * (`platform_revenue`), so the money was not lost — but only one of the two
 * parties to the fee could see it.
 *
 * ## What is asserted
 *
 * The withdrawal is now a genuine double entry: a gross credit and an explicit
 * penalty debit. The tests check the invariant that matters — that the wallet
 * ends up with exactly the payout, AND that the ledger rows independently
 * explain how it got there. Checking only the final balance would pass on the
 * old, unexplained single-row version.
 *
 * ## Why a real database
 *
 * The balance arithmetic is done in SQL (`balance + x`, `balance - y` on a
 * numeric column) and the running-balance snapshots are captured from the
 * returned rows. Mocking the query builder would assert that we call the
 * functions we already know we call, and would not catch a wrong operator, a
 * numeric-precision loss, or a snapshot taken from the wrong UPDATE.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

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

const { storage } = await import("../../storage");
const { VAULT_EARLY_BREAK_PENALTY_RATE } = await import("../policy");

const USER = "u1";
const WALLET = 1;
/** Balance the wallet starts every test with, so credits are visible as a delta. */
const OPENING = 1_000;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (id text PRIMARY KEY, kyc_tier integer NOT NULL DEFAULT 1);
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      balance numeric(12,2) NOT NULL DEFAULT 0,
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
      created_at timestamp NOT NULL DEFAULT now(),
      assigned_admin_id text,
      transfer_note text
    );
    CREATE TABLE vault_savings (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      wallet_id integer NOT NULL,
      name text NOT NULL,
      target_amount numeric(10,2) NOT NULL,
      saved_amount numeric(10,2) NOT NULL DEFAULT '0.00',
      interest_rate numeric(5,2) NOT NULL DEFAULT '7.00',
      lock_until timestamp,
      is_locked boolean NOT NULL DEFAULT false,
      is_broken boolean NOT NULL DEFAULT false,
      is_completed boolean NOT NULL DEFAULT false,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE platform_revenue (
      id serial PRIMARY KEY,
      type text NOT NULL,
      amount numeric(10,2) NOT NULL,
      wholesale_cost numeric(10,2),
      net_margin numeric(10,2),
      reference_id text,
      description text,
      created_at timestamp DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM platform_revenue; DELETE FROM vault_savings;
    DELETE FROM transactions;    DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id) VALUES ('${USER}');
    INSERT INTO wallets (id, user_id, balance) VALUES (${WALLET}, '${USER}', ${OPENING}.00);
    SELECT setval('wallets_id_seq', ${WALLET});
  `);
});

afterAll(async () => {
  await client.close();
});

async function seedVault(opts: {
  saved: number;
  locked: boolean;
  lockOffsetHours?: number;
}): Promise<number> {
  const lock =
    opts.lockOffsetHours === undefined
      ? "NULL"
      : `now() + interval '${opts.lockOffsetHours} hours'`;
  const r: any = await client.query(
    `INSERT INTO vault_savings (user_id, wallet_id, name, target_amount, saved_amount, is_locked, lock_until)
     VALUES ('${USER}', ${WALLET}, 'Rent Fund', 50000.00, ${opts.saved.toFixed(2)}, ${opts.locked}, ${lock})
     RETURNING id`,
  );
  return r.rows[0].id;
}

async function balance(): Promise<number> {
  const r: any = await client.query(`SELECT balance::float AS b FROM wallets WHERE id = ${WALLET}`);
  return r.rows[0].b;
}

async function ledger(): Promise<Array<{
  type: string;
  amount: number;
  direction: string | null;
  note: string | null;
  before: number | null;
  after: number | null;
}>> {
  const r: any = await client.query(
    `SELECT type, amount::float AS amount, direction, note,
            available_balance_before::float AS before, available_balance_after::float AS after
     FROM transactions ORDER BY id`,
  );
  return r.rows;
}

describe("breaking a locked vault early", () => {
  const SAVED = 10_000;
  const PENALTY = SAVED * VAULT_EARLY_BREAK_PENALTY_RATE; // 250
  const PAYOUT = SAVED - PENALTY; // 9750

  it("leaves the wallet with exactly the net payout", async () => {
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const result = await storage.withdrawFromVault(vaultId, USER);

    expect(result.penalty).toBe(PENALTY);
    expect(result.payout).toBe(PAYOUT);
    expect(await balance()).toBe(OPENING + PAYOUT);
  });

  it("writes TWO ledger rows: the gross return and the fee that explains the difference", async () => {
    // This is the defect. Previously there was one row, for the net amount, and
    // the ₦250 was invisible to the customer.
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);

    const rows = await ledger();
    expect(rows).toHaveLength(2);

    const [withdrawal, penalty] = rows;
    expect(withdrawal.type).toBe("vault_withdrawal");
    expect(withdrawal.direction).toBe("CREDIT");
    expect(withdrawal.amount).toBe(SAVED); // GROSS, not net

    expect(penalty.type).toBe("vault_break_penalty");
    expect(penalty.direction).toBe("DEBIT");
    expect(penalty.amount).toBe(PENALTY);
  });

  it("gives the penalty row a note a customer can understand on a statement", async () => {
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);

    const penalty = (await ledger()).find((r) => r.type === "vault_break_penalty")!;
    expect(penalty.note).toContain("Rent Fund");
    expect(penalty.note).toContain("2.5%");
  });

  it("keeps the running-balance snapshots continuous across both rows", async () => {
    // A statement whose per-row balances do not chain is worse than no balances
    // at all — it looks like money appeared or vanished between lines.
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);

    const [withdrawal, penalty] = await ledger();
    expect(withdrawal.before).toBe(OPENING);
    expect(withdrawal.after).toBe(OPENING + SAVED);
    expect(penalty.before).toBe(OPENING + SAVED);
    expect(penalty.after).toBe(OPENING + PAYOUT);
  });

  it("records the company side exactly once", async () => {
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);

    const r: any = await client.query(
      `SELECT type, amount::float AS amount, reference_id FROM platform_revenue`,
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].type).toBe("vault_break_penalty");
    expect(r.rows[0].amount).toBe(PENALTY);
    expect(r.rows[0].reference_id).toBe(String(vaultId));
  });

  it("the two customer rows net to the same figure the API reports as payout", async () => {
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const { payout } = await storage.withdrawFromVault(vaultId, USER);

    const rows = await ledger();
    const net = rows.reduce((sum, r) => sum + (r.direction === "CREDIT" ? r.amount : -r.amount), 0);
    expect(net).toBeCloseTo(payout, 2);
  });
});

describe("withdrawing a matured vault", () => {
  it("writes a single row and charges nothing", async () => {
    // No penalty means no penalty row — the statement should not carry a ₦0.00
    // line implying a fee was considered.
    const vaultId = await seedVault({ saved: 10_000, locked: true, lockOffsetHours: -48 });
    const { penalty, payout } = await storage.withdrawFromVault(vaultId, USER);

    expect(penalty).toBe(0);
    expect(payout).toBe(10_000);
    expect(await balance()).toBe(OPENING + 10_000);

    const rows = await ledger();
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe("vault_withdrawal");
    expect(rows[0].amount).toBe(10_000);
  });

  it("charges nothing on a vault that was never locked", async () => {
    const vaultId = await seedVault({ saved: 2_500, locked: false });
    const { penalty, payout } = await storage.withdrawFromVault(vaultId, USER);
    expect(penalty).toBe(0);
    expect(payout).toBe(2_500);
    expect(await ledger()).toHaveLength(1);
  });
});

describe("withdrawal remains claim-once", () => {
  it("refuses a second withdrawal of the same vault", async () => {
    // Preserving the existing guarantee: the claim is what stops a double payout.
    const vaultId = await seedVault({ saved: 5_000, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);
    await expect(storage.withdrawFromVault(vaultId, USER)).rejects.toThrow(/already withdrawn|not found/);
    expect(await balance()).toBe(OPENING + 4_875);
  });

  it("refuses a withdrawal by someone who does not own the vault", async () => {
    await client.exec(`INSERT INTO users (id) VALUES ('attacker')`);
    const vaultId = await seedVault({ saved: 5_000, locked: true, lockOffsetHours: 48 });
    await expect(storage.withdrawFromVault(vaultId, "attacker")).rejects.toThrow(/not found/);
    expect(await balance()).toBe(OPENING);
    expect(await ledger()).toHaveLength(0);
  });

  it("does not pay out or write rows for an empty vault", async () => {
    const vaultId = await seedVault({ saved: 0, locked: true, lockOffsetHours: 48 });
    const { penalty, payout } = await storage.withdrawFromVault(vaultId, USER);
    expect(penalty).toBe(0);
    expect(payout).toBe(0);
    expect(await balance()).toBe(OPENING);
    expect(await ledger()).toHaveLength(0);
  });
});

describe("the early-break fee does not consume the daily transaction allowance", () => {
  it("is excluded from the rolling-24h spend total", async () => {
    // The penalty is a charge PulsePay levies, not spending the customer chose.
    // Counting it would quietly shrink the allowance they were promised, and
    // could produce a "daily limit reached" error on a transfer they were
    // entitled to make.
    const { sumDailySpend } = await import("../../limits");
    const vaultId = await seedVault({ saved: 10_000, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);

    expect(await sumDailySpend(testDb as any, WALLET)).toBe(0);
  });
});
