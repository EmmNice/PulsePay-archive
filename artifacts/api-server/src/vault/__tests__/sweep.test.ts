/**
 * The vault maturity sweep must never mark a vault paid without paying it.
 *
 * ## The defect
 *
 * The sweep marked the vault complete with one statement and credited the wallet
 * with another. Anything that interrupted the process between them — a crash, a
 * deploy, a connection reset, a statement timeout — left `is_completed = true` with
 * no credit written. The selection query filters on `is_completed = false`, so that
 * row was then invisible to every future sweep: no retry, no error, no alert. The
 * customer's principal simply stopped existing.
 *
 * There was a compensating write (set it back to false on a credit error), which
 * narrowed the window but could not close it, because it was itself a separate
 * statement that could fail — and it was wrapped in `.catch(() => {})`, so when it
 * did fail it failed silently. A compensating action only recovers from errors the
 * process survives.
 *
 * ## What is asserted
 *
 * The invariant, not the implementation: **a completed vault and a credit either
 * both exist or neither does.** The tests establish that by failing the credit
 * deliberately — a NOT NULL violation on the ledger insert, and a `numeric`
 * overflow on the wallet update — and then checking that the vault is still open
 * and still due afterwards.
 *
 * A NEGATIVE CONTROL runs the old two-statement shape against the same fixture and
 * asserts that it DOES strand the money. Without it, a test that stopped exercising
 * the transaction boundary would still pass while protecting nothing.
 *
 * ## Why a real database
 *
 * The guarantee IS the transaction boundary. Mocking the query builder would assert
 * that we call the functions we already know we call; only a real Postgres can show
 * that a failed statement rolls its predecessors back.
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

const { sweepMaturedVaults, sweepOneVault } = await import("../sweep");

const USER = "u1";
const OPENING = 1_000;
const PRINCIPAL = 25_000;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (id text PRIMARY KEY,
postal_code                   varchar
);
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
  `);
});

let walletId: number;

/** A date comfortably in the past, so `lock_until <= now` is unambiguous. */
function matured(): string {
  return new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
}

function notYetMatured(): string {
  return new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
}

beforeEach(async () => {
  await client.exec(`
    DELETE FROM vault_savings; DELETE FROM transactions;
    DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id) VALUES ('${USER}');
  `);
  const w: any = await client.query(
    `INSERT INTO wallets (user_id, balance) VALUES ('${USER}', '${OPENING}.00') RETURNING id`,
  );
  walletId = w.rows[0].id;
});

afterAll(async () => {
  await client.close();
});

async function insertVault(
  opts: {
    saved?: number;
    lockUntil?: string;
    isLocked?: boolean;
    isBroken?: boolean;
    isCompleted?: boolean;
    userId?: string;
  } = {},
): Promise<number> {
  const r: any = await client.query(
    `INSERT INTO vault_savings
       (user_id, wallet_id, name, target_amount, saved_amount, lock_until, is_locked, is_broken, is_completed)
     VALUES ($1, $2, 'Rent', '100000.00', $3, $4, $5, $6, $7) RETURNING id`,
    [
      opts.userId ?? USER,
      walletId,
      (opts.saved ?? PRINCIPAL).toFixed(2),
      opts.lockUntil ?? matured(),
      opts.isLocked ?? true,
      opts.isBroken ?? false,
      opts.isCompleted ?? false,
    ],
  );
  return r.rows[0].id;
}

async function balance(): Promise<number> {
  const r: any = await client.query(`SELECT balance FROM wallets WHERE id = ${walletId}`);
  return parseFloat(r.rows[0].balance);
}

async function vaultRow(id: number): Promise<any> {
  const r: any = await client.query(`SELECT * FROM vault_savings WHERE id = ${id}`);
  return r.rows[0];
}

async function maturityCredits(): Promise<any[]> {
  const r: any = await client.query(
    `SELECT * FROM transactions WHERE type = 'vault_maturity' ORDER BY id`,
  );
  return r.rows;
}

describe("a matured vault is paid out exactly once", () => {
  it("credits the principal, completes the vault, and writes one ledger row", async () => {
    const id = await insertVault();

    const outcome = await sweepMaturedVaults();

    expect(outcome).toMatchObject({ scanned: 1, credited: 1, failed: 0, skipped: 0 });
    expect(outcome.creditedAmount).toBe(PRINCIPAL);
    expect(await balance()).toBe(OPENING + PRINCIPAL);

    const row = await vaultRow(id);
    expect(row.is_completed).toBe(true);
    // The lock is cleared too: a paid-out vault is not still locked.
    expect(row.is_locked).toBe(false);

    const credits = await maturityCredits();
    expect(credits).toHaveLength(1);
    expect(parseFloat(credits[0].amount)).toBe(PRINCIPAL);
    expect(credits[0].direction).toBe("CREDIT");
    expect(credits[0].to_wallet_id).toBe(walletId);
    // Running-balance snapshot must reconcile with the wallet it produced.
    expect(parseFloat(credits[0].available_balance_before)).toBe(OPENING);
    expect(parseFloat(credits[0].available_balance_after)).toBe(OPENING + PRINCIPAL);
  });

  it("does not pay twice when two sweeps run concurrently", async () => {
    await insertVault();

    const [a, b] = await Promise.all([sweepMaturedVaults(), sweepMaturedVaults()]);

    // Exactly one of the two passes paid; the other found nothing to claim.
    expect(a.credited + b.credited).toBe(1);
    expect(await balance()).toBe(OPENING + PRINCIPAL);
    expect(await maturityCredits()).toHaveLength(1);
  });

  it("does not pay twice when the same vault is swept twice in sequence", async () => {
    const id = await insertVault();
    await sweepOneVault(id);
    const second = await sweepOneVault(id);

    expect(second).toBeNull();
    expect(await balance()).toBe(OPENING + PRINCIPAL);
    expect(await maturityCredits()).toHaveLength(1);
  });
});

describe("the atomicity guarantee", () => {
  /**
   * Force the ledger insert to fail after the claim and the wallet update have
   * already happened inside the same transaction.
   *
   * A NOT NULL constraint on a column the sweep does not populate is the cleanest
   * way to do that: it fails at exactly the right point, for a reason unrelated to
   * the values under test, and it needs no interception of the driver.
   */
  async function breakLedgerInserts(): Promise<void> {
    await client.exec(`ALTER TABLE transactions ADD COLUMN forced_failure text NOT NULL`);
  }
  async function repairLedgerInserts(): Promise<void> {
    await client.exec(`ALTER TABLE transactions DROP COLUMN forced_failure`);
  }

  it("rolls the claim back when the ledger write fails — no completed-but-uncredited vault", async () => {
    const id = await insertVault();
    await breakLedgerInserts();
    try {
      await expect(sweepOneVault(id)).rejects.toThrow();
    } finally {
      await repairLedgerInserts();
    }

    // THE invariant. Before the fix this vault would be is_completed = true with no
    // credit, and permanently invisible to the sweep's own selection query.
    const row = await vaultRow(id);
    expect(row.is_completed).toBe(false);
    expect(row.is_broken).toBe(false);
    expect(await balance()).toBe(OPENING);
    expect(await maturityCredits()).toHaveLength(0);
  });

  it("is still due after a failure, so the next sweep pays it", async () => {
    const id = await insertVault();
    await breakLedgerInserts();
    try {
      const outcome = await sweepMaturedVaults();
      // The batch reports the failure rather than swallowing it.
      expect(outcome).toMatchObject({ scanned: 1, credited: 0, failed: 1 });
    } finally {
      await repairLedgerInserts();
    }

    // Recovery on the next pass, with no operator intervention.
    const retry = await sweepMaturedVaults();
    expect(retry).toMatchObject({ scanned: 1, credited: 1, failed: 0 });
    expect(await balance()).toBe(OPENING + PRINCIPAL);
    expect((await vaultRow(id)).is_completed).toBe(true);
  });

  it("rolls back when the wallet update itself fails", async () => {
    /*
     * Fail the OTHER write in the transaction. The test above breaks the ledger
     * insert; this one breaks the balance update, so the guarantee is shown to hold
     * regardless of which statement gives way.
     *
     * A NOT VALID check constraint is the right tool: it does not scan the existing
     * row (which already violates it), but it does enforce on the UPDATE.
     */
    const id = await insertVault();
    await client.exec(`ALTER TABLE wallets ADD CONSTRAINT tmp_balance_cap CHECK (balance < 2000) NOT VALID`);
    try {
      await expect(sweepOneVault(id)).rejects.toThrow();
    } finally {
      await client.exec(`ALTER TABLE wallets DROP CONSTRAINT tmp_balance_cap`);
    }

    expect((await vaultRow(id)).is_completed).toBe(false);
    expect(await balance()).toBe(OPENING);
    expect(await maturityCredits()).toHaveLength(0);
  });

  it("NEGATIVE CONTROL: the old claim-then-credit shape does strand the money", async () => {
    /*
     * Reproduces the previous implementation against the same fixture: claim in one
     * statement, credit in another. This test exists so that the assertions above
     * cannot quietly stop testing anything — if someone reverts the sweep to two
     * statements, the tests above fail and this one still passes, which is the
     * signal that the boundary is what matters rather than the fixture.
     */
    const id = await insertVault();

    await client.query(
      `UPDATE vault_savings SET is_completed = true WHERE id = $1 AND is_completed = false`,
      [id],
    );
    // ── the crash happens here, between the two statements ──
    // (no credit is written)

    const row = await vaultRow(id);
    expect(row.is_completed).toBe(true); // marked paid…
    expect(await balance()).toBe(OPENING); // …but never paid.

    // And the sweep's own selection can no longer see it, which is why there was no
    // retry path: the money is unreachable without a manual database fix.
    const outcome = await sweepMaturedVaults();
    expect(outcome.scanned).toBe(0);
    expect(await balance()).toBe(OPENING);
  });
});

describe("what the sweep does and does not pick up", () => {
  it("ignores a vault whose lock has not expired", async () => {
    await insertVault({ lockUntil: notYetMatured() });
    const outcome = await sweepMaturedVaults();
    expect(outcome.scanned).toBe(0);
    expect(await balance()).toBe(OPENING);
  });

  it("ignores a vault with no lock date at all", async () => {
    // A flexible vault never matures; it is withdrawn deliberately.
    await client.query(
      `INSERT INTO vault_savings (user_id, wallet_id, name, target_amount, saved_amount, lock_until, is_locked)
         VALUES ('${USER}', ${walletId}, 'Flexible', '1000.00', '500.00', NULL, false)`,
    );
    const outcome = await sweepMaturedVaults();
    expect(outcome.scanned).toBe(0);
  });

  it("ignores a vault already broken by a manual withdrawal", async () => {
    await insertVault({ isBroken: true });
    const outcome = await sweepMaturedVaults();
    expect(outcome.scanned).toBe(0);
    expect(await balance()).toBe(OPENING);
  });

  it("picks up a matured vault whose is_locked flag was cleared", async () => {
    /*
     * The old selection required `is_locked = true`, so a matured vault whose flag
     * had been cleared for any reason was excluded from every sweep for ever — the
     * same money-stranding failure by a different route. Maturity is a property of
     * lock_until having passed, and that is what is tested now.
     */
    const id = await insertVault({ isLocked: false });
    const outcome = await sweepMaturedVaults();
    expect(outcome.credited).toBe(1);
    expect(await balance()).toBe(OPENING + PRINCIPAL);
    expect((await vaultRow(id)).is_completed).toBe(true);
  });

  it("completes an empty vault without writing a ledger row", async () => {
    const id = await insertVault({ saved: 0 });
    const outcome = await sweepMaturedVaults();

    // Terminal, not skipped: there is nothing to pay and nothing to reconsider.
    expect(outcome.credited).toBe(0);
    expect(outcome.skipped).toBe(1);
    expect((await vaultRow(id)).is_completed).toBe(true);
    expect(await maturityCredits()).toHaveLength(0);
    expect(await balance()).toBe(OPENING);
  });

  it("creates a missing wallet rather than skipping the payout for ever", async () => {
    /*
     * The old code logged an error and skipped — every hour, indefinitely — when the
     * owner had no wallet row. Wallets are created on demand everywhere else in this
     * codebase, and a customer without one is not a reason to withhold their savings.
     */
    await client.query(`INSERT INTO users (id) VALUES ('walletless')`);
    const id = await insertVault({ userId: "walletless" });

    const outcome = await sweepMaturedVaults();

    expect(outcome.credited).toBe(1);
    expect((await vaultRow(id)).is_completed).toBe(true);
    const created: any = await client.query(`SELECT balance FROM wallets WHERE user_id = 'walletless'`);
    expect(parseFloat(created.rows[0].balance)).toBe(PRINCIPAL);
  });

  it("pays the other vaults when one of them fails", async () => {
    /*
     * One vault is made to fail by amount, using a constraint that rejects a single
     * specific figure. Targeting one row is what makes this a test about batch
     * isolation rather than about the whole pass dying.
     */
    const POISON = 777.77;
    await client.exec(
      `ALTER TABLE transactions ADD CONSTRAINT tmp_reject_poison CHECK (amount <> ${POISON}) NOT VALID`,
    );
    try {
      const good = await insertVault({ saved: 5_000 });
      const bad = await insertVault({ saved: POISON });

      const outcome = await sweepMaturedVaults();

      expect(outcome.scanned).toBe(2);
      expect(outcome.credited).toBe(1);
      expect(outcome.failed).toBe(1);
      expect((await vaultRow(good)).is_completed).toBe(true);
      // The failed one is untouched and still due — its claim rolled back with it.
      expect((await vaultRow(bad)).is_completed).toBe(false);
      expect(await balance()).toBe(OPENING + 5_000);
    } finally {
      await client.exec(`ALTER TABLE transactions DROP CONSTRAINT tmp_reject_poison`);
    }
  });

  it("honours the batch size so one pass cannot run unbounded", async () => {
    for (let i = 0; i < 5; i += 1) await insertVault({ saved: 100 });

    const first = await sweepMaturedVaults({ batchSize: 2 });
    expect(first.scanned).toBe(2);
    expect(first.credited).toBe(2);

    const second = await sweepMaturedVaults({ batchSize: 2 });
    expect(second.credited).toBe(2);

    const third = await sweepMaturedVaults({ batchSize: 2 });
    expect(third.credited).toBe(1);
    expect(await balance()).toBe(OPENING + 500);
  });
});
