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
      -- One internal transfer of 2000, written as two rows that each carry both ids.
      INSERT INTO transactions (id, from_wallet_id, to_wallet_id, amount, direction, status, available_balance_before, available_balance_after) VALUES
        (1, 1, 2, '2000.00', 'DEBIT',  'completed', '7000.00', '5000.00'),
        (2, 1, 2, '2000.00', 'CREDIT', 'completed', '1000.00', '3000.00');
    `);
    const ledger = await walletLedgerRows();

    expect(ledger.get(1)).toEqual([
      { id: 1, direction: "DEBIT", amount: 2000, balanceBefore: 7000, balanceAfter: 5000 },
    ]);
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
