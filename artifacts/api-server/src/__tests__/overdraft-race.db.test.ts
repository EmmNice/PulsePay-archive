/**
 * Concurrent debits cannot overdraw a wallet.
 *
 * ## Why this needed its own file
 *
 * `limits.test.ts` already proves — thoroughly, with a negative control — that parallel
 * spends cannot exceed the DAILY LIMIT. That is a different guarantee from this one, and
 * conflating them is easy: the daily limit is a policy ceiling computed from the ledger,
 * whereas this is the balance itself. A wallet can be far inside its daily allowance and
 * still not have the money.
 *
 * Nothing was exercising the balance guard under real concurrency. `debitWallet` defends
 * it two ways —
 *
 *     await tx.execute(sql`SELECT id FROM wallets WHERE id = ${walletId} FOR UPDATE`);
 *     const [updated] = await tx.update(wallets)
 *       .set({ balance: sql`${wallets.balance} - ${amount}::numeric` })
 *       .where(sql`${wallets.id} = ${walletId} AND ${wallets.balance} >= ${amount}::numeric`)
 *
 * — a row lock that serialises the contenders, and a predicate that re-checks sufficiency
 * in the same statement that performs the subtraction. Either alone would be sufficient;
 * having both is deliberate. But "sufficient" was an argument from reading, not a
 * measurement, and the failure it guards against is the worst kind: a wallet spending money
 * it does not have, discovered later from a negative balance.
 *
 * ## What is under test
 *
 * The REAL `storage.debitWallet`, not a reimplementation of its SQL. That matters here
 * because the property belongs to the interaction between the lock, the predicate and the
 * transaction boundary — a hand-mirrored harness could get the outcome right for the wrong
 * reasons. PGlite is real Postgres, so the locking and the numeric arithmetic are the
 * production ones.
 *
 * `enforceLimitsForUserId` is deliberately NOT passed, so `assertSpendWithinLimits` is
 * skipped and the daily ceiling cannot be what makes these tests pass. The only thing
 * standing between ten concurrent debits and an overdrawn wallet is the balance guard.
 */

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
    DELETE FROM transactions; DELETE FROM wallets; DELETE FROM card_obligations;
    DELETE FROM wallets_unguarded;
    ALTER SEQUENCE wallets_id_seq RESTART WITH 1;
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

/** One debit attempt, resolved to a flat outcome so a storm can be counted. */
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
    // ₦10,000 on hand, ten simultaneous ₦2,000 debits — ₦20,000 demanded, five affordable.
    const results = await Promise.all(Array.from({ length: 10 }, () => attempt(2000)));

    expect(results.filter((r) => r === "ok")).toHaveLength(5);
    expect(results.filter((r) => r === "insufficient")).toHaveLength(5);
    /*
     * No third outcome, and this assertion earns its place.
     *
     * Verified by removing the row lock and the sufficiency predicate from `debitWallet`
     * and re-running: the balance still did NOT go negative, because the CHECK constraint
     * refused the write. Only three tests failed — this one, the uncontended
     * larger-than-balance case, and the source guard. So the "balance is exactly zero"
     * assertion alone would have stayed green against a genuinely broken guard.
     *
     * What changed was the SHAPE of the failures: clean "Insufficient balance" refusals
     * became raw constraint-violation errors. That is the difference this line detects, and
     * it is the reason the application predicate and the database CHECK are both worth
     * having — the constraint keeps the ledger honest, but only the predicate turns a race
     * into an answer a customer can be shown.
     */
    expect(results.filter((r) => r !== "ok" && r !== "insufficient")).toEqual([]);
  });

  it("leaves the balance at exactly zero, never negative", async () => {
    await Promise.all(Array.from({ length: 10 }, () => attempt(2000)));

    // Exactly "0.00" — not merely non-negative. A wallet that lands on 0.01 or -0.01 means
    // the arithmetic drifted, which is a different bug wearing the same clothes.
    expect(await balance()).toBe("0.00");
  });

  it("writes one ledger row per successful debit and none for a refusal", async () => {
    /*
     * The pairing is the point. A debit that moved money without a ledger row is
     * unreconcilable; a ledger row without a debit overstates what the customer spent.
     * Both live in one transaction, so a refused attempt must leave nothing behind.
     */
    await Promise.all(Array.from({ length: 10 }, () => attempt(2000)));

    const rows = await ledger();
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.amount === "2000.00")).toBe(true);
    expect(rows.every((r) => r.direction === "DEBIT")).toBe(true);
  });

  it("keeps the balance equal to the starting figure minus the ledger", async () => {
    // The invariant an auditor would check, asserted after contention rather than in calm.
    await Promise.all(Array.from({ length: 10 }, () => attempt(2000)));

    const spent = (await ledger()).reduce((sum, r) => sum + Number(r.amount), 0);
    expect(Number(await balance())).toBeCloseTo(Number(START) - spent, 2);
  });

  it("produces a coherent running-balance chain under contention", async () => {
    /*
     * Each row records the balance before and after ITS OWN debit. Under concurrency the
     * commit order is arbitrary, so the chain is verified as a set rather than a sequence:
     * every row's before/after must differ by exactly its amount, the set of "after"
     * figures must be the five distinct steps down from 10,000, and the last must be 0.
     *
     * This is what catches a `balanceAfter + amount` computed in floating point — the
     * defect the docblock on `runningBalance` was written for.
     */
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
    // The uncontended case, so a failure above can be read as a concurrency problem
    // rather than the guard simply not working at all.
    expect(await attempt(10_000.01)).toBe("insufficient");
    expect(await balance()).toBe(START);
    expect(await ledger()).toHaveLength(0);
  });

  it("admits a debit for the exact balance — the boundary is >=, not >", async () => {
    expect(await attempt(10_000)).toBe("ok");
    expect(await balance()).toBe("0.00");
  });

  it("survives a mixed storm of affordable and unaffordable amounts", async () => {
    /*
     * Equal amounts can pass by luck if the guard is subtly wrong — say it compares against
     * a stale figure that happens to be a multiple of the amount. Uneven sizes competing
     * for the same ₦10,000 remove that coincidence.
     */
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
    // At least one must have got through, or the test proves nothing about admission.
    expect(results.filter((r) => r === "ok").length).toBeGreaterThan(0);
  });
});

describe("NEGATIVE CONTROL: the naive implementation really does overdraw", () => {
  it("read-then-write with no lock and no predicate spends money that is not there", async () => {
    /*
     * Without this, the tests above prove nothing: an assertion that a wallet did not go
     * negative is only meaningful if a plausible alternative implementation WOULD have sent
     * it negative.
     *
     * This is the shape the guard exists to prevent — read the balance, decide in
     * JavaScript, then subtract — and it is exactly what several routes did before
     * `debitWallet` became the chokepoint. Run against an unconstrained table so the race
     * is isolated from the CHECK; on the real table Postgres would refuse the write, which
     * is the backstop asserted separately below.
     */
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

    // All ten believed there was room, and the wallet is ₦10,000 overdrawn.
    expect(results.filter((x) => x === "ok")).toHaveLength(10);
    expect(Number(after.rows[0].balance)).toBe(-10_000);
  });
});

describe("the database CHECK is the backstop, not the primary control", () => {
  it("refuses a direct unguarded UPDATE that would go negative", async () => {
    /*
     * The application predicate is what produces a clean refusal; this constraint is what
     * makes a negative balance unrepresentable even if some future code path forgets. Both
     * matter, and they are separate claims — `migrate_wallet_integrity.ts` adds this
     * NOT VALID precisely so it binds every future write without a table scan.
     */
    await expect(
      client.query(`UPDATE wallets SET balance = balance - 20000 WHERE id = $1`, [walletId]),
    ).rejects.toThrow(/wallets_balance_is_a_sane_amount|violates check constraint/i);

    expect(await balance()).toBe(START);
  });

  it("refuses a NaN balance, which would otherwise satisfy every comparison", async () => {
    /*
     * `balance >= 0` alone does NOT catch this: Postgres orders 'NaN'::numeric above every
     * number, so a NaN balance passes the sufficiency predicate for ANY amount — every
     * future debit on that wallet would succeed for ever. Hence the `<> 'NaN'` half.
     */
    await expect(
      client.query(`UPDATE wallets SET balance = 'NaN'::numeric WHERE id = $1`, [walletId]),
    ).rejects.toThrow(/wallets_balance_is_a_sane_amount|violates check constraint/i);
  });
});

describe("debitWallet still has the shape these tests rely on", () => {
  it("locks the row and re-checks sufficiency in the UPDATE predicate", async () => {
    /*
     * The behavioural tests above would still pass if someone removed the conditional
     * predicate and relied on `FOR UPDATE` alone — serialised contenders each re-reading
     * would also be correct. That is a fair implementation, but it is a WEAKER one: it has
     * a single point of failure, and a later refactor that moved the read outside the
     * transaction would reintroduce the race silently.
     *
     * Both halves are therefore pinned, so dropping either is a deliberate, visible choice.
     */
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
    // And the ledger row is written on the same transaction handle as the debit.
    expect(fn).toMatch(/tx\s*\.update\(wallets\)/);
    expect(fn).toMatch(/tx\.insert\(transactions\)/);
  });
});
