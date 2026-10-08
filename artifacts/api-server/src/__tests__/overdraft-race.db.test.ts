import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const { storage } = await import("../storage");

const USER = "user-1";
const START = "10000.00";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id            varchar PRIMARY KEY,
      is_test_actor boolean NOT NULL DEFAULT false
    );
    CREATE TABLE wallets (
      id       serial PRIMARY KEY,
      user_id  text NOT NULL,
      balance  numeric(10,2) NOT NULL DEFAULT 0,
      currency text NOT NULL DEFAULT 'NGN',
      -- The production CHECK, copied from migrate_wallet_integrity.ts, so the
      -- database-level backstop is exercised too, and so that if the application guard
      -- ever regressed these tests would fail with a constraint violation rather than
      -- quietly recording a negative balance.
      -- The NaN half is not redundant: Postgres holds NaN::numeric equal to itself and
      -- GREATER than every number, so a NaN balance satisfies balance >= 0 and would
      -- pass a naive constraint.
      CONSTRAINT wallets_balance_is_a_sane_amount
        CHECK (balance <> 'NaN'::numeric AND balance >= 0)
    );
    -- Column-for-column with the production table: debitWallet ends both its writes with
    -- an unprojected .returning(), which asks Postgres for EVERY column drizzle knows
    -- about, so a short DDL fails the query rather than the assertion.
    CREATE TABLE transactions (
      id                            serial PRIMARY KEY,
      wallet_transaction_reference  uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
      gateway_transaction_reference text,
      from_wallet_id                integer,
      to_wallet_id                  integer,
      amount                        numeric(10,2) NOT NULL,
      available_balance_before      numeric(12,2),
      available_balance_after       numeric(12,2),
      type                          text NOT NULL,
      direction                     text,
      status                        text NOT NULL DEFAULT 'completed',
      note                          text,
      created_at                    timestamp DEFAULT now(),
      assigned_admin_id             text,
      transfer_note                 text,
      bill_provider                 text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    -- Present so the pre-transaction recovery guard runs its real query and finds no
    -- outstanding debt, rather than failing open on a missing table. The guard catching
    -- its own errors is correct, but a test that leans on that is testing the fallback.
    CREATE TABLE card_obligations (
      id              serial PRIMARY KEY,
      user_id         varchar NOT NULL,
      source          text NOT NULL,
      source_ref      text NOT NULL,
      outstanding_ngn numeric(14,2) NOT NULL DEFAULT 0,
      status          text NOT NULL DEFAULT 'OUTSTANDING'
    );
    -- No CHECK, no lock, no predicate: used only by the negative control below.
    CREATE TABLE wallets_unguarded (
      id      serial PRIMARY KEY,
      balance numeric(14,2) NOT NULL DEFAULT 0
    );
  `);
});

let walletId = 0;

beforeEach(async () => {
  await client.exec(`
    DELETE FROM transactions; DELETE FROM wallets; DELETE FROM users; DELETE FROM card_obligations;
    DELETE FROM wallets_unguarded;
    ALTER SEQUENCE wallets_id_seq RESTART WITH 1;
    INSERT INTO users (id, is_test_actor) VALUES ('user-1', false);
  `);
  const r = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, $2) RETURNING id`,
    [USER, START],
  );
  walletId = r.rows[0].id;
});

async function balance(): Promise<string> {
  const r = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [
    walletId,
  ]);
  return r.rows[0].balance;
}

async function ledger() {
  const r = await client.query<{
    amount: string;
    available_balance_before: string;
    available_balance_after: string;
    direction: string;
  }>(
    `SELECT amount, available_balance_before, available_balance_after, direction
       FROM transactions WHERE from_wallet_id = $1 ORDER BY id`,
    [walletId],
  );
  return r.rows;
}

async function attempt(amount: number): Promise<"ok" | "insufficient" | string> {
  try {
    await storage.debitWallet(walletId, amount, `spend ${amount}`, "airtime");
    return "ok";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return /Insufficient balance/.test(message) ? "insufficient" : message;
  }
}

describe("a storm of concurrent debits", () => {
  it("lets through only as many as the balance affords", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => attempt(2000)));

    expect(results.filter((r) => r === "ok")).toHaveLength(5);
    expect(results.filter((r) => r === "insufficient")).toHaveLength(5);
    expect(results.filter((r) => r !== "ok" && r !== "insufficient")).toEqual([]);
  });

  it("leaves the balance at exactly zero, never negative", async () => {
    await Promise.all(Array.from({ length: 10 }, () => attempt(2000)));

    expect(await balance()).toBe("0.00");
  });

  it("writes one ledger row per successful debit and none for a refusal", async () => {
    await Promise.all(Array.from({ length: 10 }, () => attempt(2000)));

    const rows = await ledger();
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.amount === "2000.00")).toBe(true);
    expect(rows.every((r) => r.direction === "DEBIT")).toBe(true);
  });

  it("keeps the balance equal to the starting figure minus the ledger", async () => {
    await Promise.all(Array.from({ length: 10 }, () => attempt(2000)));

    const spent = (await ledger()).reduce((sum, r) => sum + Number(r.amount), 0);
    expect(Number(await balance())).toBeCloseTo(Number(START) - spent, 2);
  });

  it("produces a coherent running-balance chain under contention", async () => {
    await Promise.all(Array.from({ length: 10 }, () => attempt(2000)));
    const rows = await ledger();

    for (const row of rows) {
      expect(Number(row.available_balance_before) - Number(row.available_balance_after)).toBeCloseTo(
        Number(row.amount),
        2,
      );
    }

    const afters = rows.map((r) => Number(r.available_balance_after)).sort((a, b) => b - a);
    expect(afters).toEqual([8000, 6000, 4000, 2000, 0]);
  });

  it("refuses a single debit larger than the balance", async () => {
    expect(await attempt(10_000.01)).toBe("insufficient");
    expect(await balance()).toBe(START);
    expect(await ledger()).toHaveLength(0);
  });

  it("admits a debit for the exact balance — the boundary is >=, not >", async () => {
    expect(await attempt(10_000)).toBe("ok");
    expect(await balance()).toBe("0.00");
  });

  it("survives a mixed storm of affordable and unaffordable amounts", async () => {
    const results = await Promise.all([
      attempt(7000),
      attempt(6000),
      attempt(4000),
      attempt(3000),
      attempt(2500),
      attempt(9000),
    ]);

    const spent = (await ledger()).reduce((sum, r) => sum + Number(r.amount), 0);
    expect(spent).toBeLessThanOrEqual(Number(START));
    expect(Number(await balance())).toBe(Number(START) - spent);
    expect(Number(await balance())).toBeGreaterThanOrEqual(0);
    expect(results.filter((r) => r === "ok").length).toBeGreaterThan(0);
  });
});

describe("NEGATIVE CONTROL: the naive implementation really does overdraw", () => {
  it("read-then-write with no lock and no predicate spends money that is not there", async () => {
    const r = await client.query<{ id: number }>(
      `INSERT INTO wallets_unguarded (balance) VALUES ($1) RETURNING id`,
      [START],
    );
    const id = r.rows[0].id;

    const naive = async (amount: number) => {
      const read = await client.query<{ balance: string }>(
        `SELECT balance FROM wallets_unguarded WHERE id = $1`,
        [id],
      );
      if (Number(read.rows[0].balance) < amount) return "insufficient";
      await client.query(
        `UPDATE wallets_unguarded SET balance = balance - $1::numeric WHERE id = $2`,
        [amount.toFixed(2), id],
      );
      return "ok";
    };

    const results = await Promise.all(Array.from({ length: 10 }, () => naive(2000)));
    const after = await client.query<{ balance: string }>(
      `SELECT balance FROM wallets_unguarded WHERE id = $1`,
      [id],
    );

    expect(results.filter((x) => x === "ok")).toHaveLength(10);
    expect(Number(after.rows[0].balance)).toBe(-10_000);
  });
});

describe("the database CHECK is the backstop, not the primary control", () => {
  it("refuses a direct unguarded UPDATE that would go negative", async () => {
    await expect(
      client.query(`UPDATE wallets SET balance = balance - 20000 WHERE id = $1`, [walletId]),
    ).rejects.toThrow(/wallets_balance_is_a_sane_amount|violates check constraint/i);

    expect(await balance()).toBe(START);
  });

  it("refuses a NaN balance, which would otherwise satisfy every comparison", async () => {
    await expect(
      client.query(`UPDATE wallets SET balance = 'NaN'::numeric WHERE id = $1`, [walletId]),
    ).rejects.toThrow(/wallets_balance_is_a_sane_amount|violates check constraint/i);
  });
});

describe("debitWallet still has the shape these tests rely on", () => {
  it("locks the row and re-checks sufficiency in the UPDATE predicate", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs
      .readFileSync(path.join(__dirname, "..", "storage.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

    const at = src.indexOf("async debitWallet(");
    expect(at).toBeGreaterThan(-1);
    const fn = src.slice(at, src.indexOf("\n  async ", at + 10));

    expect(fn).toMatch(/SELECT id FROM wallets WHERE id = \$\{walletId\} FOR UPDATE/);
    expect(fn.replace(/\s+/g, " ")).toMatch(
      /\$\{wallets\.balance\} >= \$\{amount\.toFixed\(2\)\}::numeric/,
    );
    expect(fn).toMatch(/tx\s*\.update\(wallets\)/);
    expect(fn).toMatch(/tx\.insert\(transactions\)/);
  });
});


describe("test-actor debit isolation", () => {
  const certEnv = () => {
    process.env.BILL_E2E_CERT_ENABLED = "true";
    process.env.BILL_E2E_CERT_EXPIRES_AT = "2099-01-01T00:00:00.000Z";
    process.env.PROVIDER_BILLS = "psb,flutterwave";
    process.env.PSB_BASE_URL = "http://102.216.128.75:9090";
    process.env.FLW_SECRET_KEY = "FLWSECK_TEST-certification";
  };
  const clearCertEnv = () => {
    for (const key of [
      "BILL_E2E_CERT_ENABLED",
      "BILL_E2E_CERT_EXPIRES_AT",
      "PROVIDER_BILLS",
      "PSB_BASE_URL",
      "FLW_SECRET_KEY",
    ]) delete process.env[key];
  };

  it("allows an approved bill debit only while test-provider certification is active", async () => {
    await client.query(`UPDATE users SET is_test_actor = true WHERE id = $1`, [USER]);
    certEnv();
    try {
      await expect(storage.debitWallet(walletId, 100, "cert airtime", "airtime")).resolves.toBeTruthy();
      expect(await balance()).toBe("9900.00");
    } finally {
      clearCertEnv();
    }
  });

  it("refuses transfer-shaped debits from a funded test actor", async () => {
    await client.query(`UPDATE users SET is_test_actor = true WHERE id = $1`, [USER]);
    certEnv();
    try {
      await expect(
        storage.debitWallet(walletId, 100, "must not escape", "internal_transfer"),
      ).rejects.toThrow(/TEST_ACCOUNT_DEBIT_NOT_ALLOWED/);
      expect(await balance()).toBe(START);
    } finally {
      clearCertEnv();
    }
  });

  it("fails closed after the certification window expires", async () => {
    await client.query(`UPDATE users SET is_test_actor = true WHERE id = $1`, [USER]);
    certEnv();
    process.env.BILL_E2E_CERT_EXPIRES_AT = "2020-01-01T00:00:00.000Z";
    try {
      await expect(storage.debitWallet(walletId, 100, "expired", "airtime")).rejects.toThrow(
        /TEST_ACCOUNT_PROVIDER_MODE_NOT_ALLOWED/,
      );
      expect(await balance()).toBe(START);
    } finally {
      clearCertEnv();
    }
  });
});
