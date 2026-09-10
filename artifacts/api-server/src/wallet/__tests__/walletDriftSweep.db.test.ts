/**
 * The wallet drift sweep, end to end against a real Postgres (PGlite).
 *
 * Two things can only be proven with the database in the loop, and both are load-bearing:
 *
 *   1. **Attribution by direction.** An internal transfer writes two rows, each carrying BOTH
 *      wallet ids. The sweep's SQL must hand the sender the `transfer_out` snapshot and the
 *      recipient the `transfer_in` one — attributing by "whichever id is non-null" would give
 *      each wallet the other's balance trajectory. A unit test cannot check the SQL.
 *
 *   2. **The snapshot filter, not a status filter.** A `pending` external-transfer hold still
 *      moved the balance and carries a snapshot, so it must be counted; a row with no snapshot
 *      must not be.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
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
  async executeRows(query: any) {
    const result: any = await testDb.execute(query);
    return result?.rows ?? result ?? [];
  },
}));

const { WALLET_DRIFT_DDL } = await import("../../migrate_wallet_drift.js");
const { sweepWalletBalanceDrift, walletLedgerRows } = await import("../driftSweep.js");

beforeEach(async () => {
  await client.exec(`
    DROP TABLE IF EXISTS transactions;
    DROP TABLE IF EXISTS wallets;
    DROP TABLE IF EXISTS wallet_balance_drift;
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL, balance numeric(10,2) NOT NULL DEFAULT '0.00',
      currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY, from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL, direction text, status text NOT NULL DEFAULT 'completed',
      available_balance_before numeric(12,2), available_balance_after numeric(12,2),
      created_at timestamp DEFAULT now()
    );
  `);
  for (const ddl of WALLET_DRIFT_DDL) await client.exec(ddl);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

async function openFindings() {
  const res: any = await testDb.execute(
    // eslint-disable-next-line
    (await import("drizzle-orm")).sql`SELECT * FROM wallet_balance_drift WHERE status = 'OPEN' ORDER BY wallet_id`,
  );
  return res?.rows ?? res ?? [];
}

describe("attribution: an internal transfer's snapshot goes to the right wallet", () => {
  it("gives the sender the DEBIT trajectory and the recipient the CREDIT one", async () => {
    await client.exec(`
      INSERT INTO wallets (id, user_id, balance) VALUES (1, 'sender', '5000.00'), (2, 'recipient', '3000.00');
      -- One internal transfer of 2000, written as TWO rows each carrying BOTH ids.
      INSERT INTO transactions (id, from_wallet_id, to_wallet_id, amount, direction, status, available_balance_before, available_balance_after) VALUES
        (1, 1, 2, '2000.00', 'DEBIT',  'completed', '7000.00', '5000.00'),
        (2, 1, 2, '2000.00', 'CREDIT', 'completed', '1000.00', '3000.00');
    `);
    const ledger = await walletLedgerRows();

    // Wallet 1 (sender) sees ONLY row 1, its debit — not row 2, which also carries from=1.
    expect(ledger.get(1)).toEqual([
      { id: 1, direction: "DEBIT", amount: 2000, balanceBefore: 7000, balanceAfter: 5000 },
    ]);
    // Wallet 2 (recipient) sees ONLY row 2, its credit.
    expect(ledger.get(2)).toEqual([
      { id: 2, direction: "CREDIT", amount: 2000, balanceBefore: 1000, balanceAfter: 3000 },
    ]);
  });

  it("both wallets agree, so the sweep records nothing", async () => {
    await client.exec(`
      INSERT INTO wallets (id, user_id, balance) VALUES (1, 'sender', '5000.00'), (2, 'recipient', '3000.00');
      INSERT INTO transactions (id, from_wallet_id, to_wallet_id, amount, direction, status, available_balance_before, available_balance_after) VALUES
        (1, 1, 2, '2000.00', 'DEBIT',  'completed', '7000.00', '5000.00'),
        (2, 1, 2, '2000.00', 'CREDIT', 'completed', '1000.00', '3000.00');
    `);
    const summary = await sweepWalletBalanceDrift();
    expect(summary.drifted).toBe(0);
    expect(summary.agreed).toBe(2);
    expect(await openFindings()).toHaveLength(0);
  });
});

describe("the wallet-1 ₦5,000 gap is detected and recorded", () => {
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO wallets (id, user_id, balance) VALUES (1, 'u1', '1800.00');
      -- Row 13 closes at 6800; row 17 opens at 1800. ₦5,000 left with no row.
      INSERT INTO transactions (id, from_wallet_id, to_wallet_id, amount, direction, status, available_balance_before, available_balance_after, created_at) VALUES
        (13, NULL, 1, '800.00', 'CREDIT', 'completed', '6000.00', '6800.00', '2026-07-07 14:44:51'),
        (17, 1, NULL, '0.00',   'DEBIT',  'completed', '1800.00', '1800.00', '2026-08-01 02:00:00');
    `);
  });

  it("records one OPEN finding that localises the gap", async () => {
    const summary = await sweepWalletBalanceDrift();
    expect(summary.drifted).toBe(1);

    const findings = await openFindings();
    expect(findings).toHaveLength(1);
    const f = findings[0];
    expect(Number(f.wallet_id)).toBe(1);
    expect(f.kinds).toContain("CONTINUITY_BREAK");
    expect(f.severity).toBe("high");
    expect(Number(f.net_unexplained)).toBe(-5000);
    expect(Number(f.break_count)).toBe(1);
    // The two rows straddling the gap are kept as evidence.
    expect(f.related_transaction_ids.split(",").map(Number).sort()).toEqual([13, 17]);
  });

  it("does not open a second finding on the next sweep — it re-observes the first", async () => {
    await sweepWalletBalanceDrift();
    await sweepWalletBalanceDrift();
    const findings = await openFindings();
    expect(findings).toHaveLength(1);
    expect(Number(findings[0].check_count)).toBe(2);
  });
});

describe("the filter is snapshot presence, not status", () => {
  it("counts a pending hold that moved the balance, so it is not a false break", async () => {
    /*
     * An external transfer debits under a `pending` row. Its snapshot (5000 → 3000) is real,
     * and the stored balance followed it. A status='completed' filter would drop this row and
     * report the drop to 3000 as an unexplained break; the snapshot filter counts it.
     */
    await client.exec(`
      INSERT INTO wallets (id, user_id, balance) VALUES (1, 'u1', '3000.00');
      INSERT INTO transactions (id, from_wallet_id, to_wallet_id, amount, direction, status, available_balance_before, available_balance_after) VALUES
        (1, NULL, 1, '5000.00', 'CREDIT', 'completed', '0.00',    '5000.00'),
        (2, 1, NULL, '2000.00', 'DEBIT',  'pending',   '5000.00', '3000.00');
    `);
    const summary = await sweepWalletBalanceDrift();
    expect(summary.drifted).toBe(0);
    expect(summary.agreed).toBe(1);
  });

  it("ignores a row with no snapshot, which moved no balance", async () => {
    await client.exec(`
      INSERT INTO wallets (id, user_id, balance) VALUES (1, 'u1', '5000.00');
      INSERT INTO transactions (id, from_wallet_id, to_wallet_id, amount, direction, status, available_balance_before, available_balance_after) VALUES
        (1, NULL, 1, '5000.00', 'CREDIT', 'completed', '0.00', '5000.00'),
        (2, NULL, 1, '9999.00', 'CREDIT', 'processing', NULL, NULL);
    `);
    const summary = await sweepWalletBalanceDrift();
    expect(summary.drifted).toBe(0);
    expect(summary.agreed).toBe(1);
  });
});

describe("a wallet holding money with no ledger at all", () => {
  it("is a critical finding", async () => {
    await client.exec(`INSERT INTO wallets (id, user_id, balance) VALUES (9, 'u9', '4200.00');`);
    const summary = await sweepWalletBalanceDrift();
    expect(summary.drifted).toBe(1);
    const findings = await openFindings();
    expect(findings[0].severity).toBe("critical");
    expect(Number(findings[0].net_unexplained)).toBe(4200);
  });
});
