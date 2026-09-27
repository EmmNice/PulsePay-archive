// Cross-user isolation for Fin's financial reads, proved against a real database.
//
// The source-text assertions in finDataAccessSurface.test.ts check that the ownership predicates
// are WRITTEN. This file checks that they WORK: two customers are given a full set of financial
// records each, then every accessor is called with Alice's scope and asserted to return nothing
// belonging to Bob — transactions, balance, vaults, Auto Fund, fees and recurring payments.
//
// It runs on PGlite with the module-level `db` mocked out, the same pattern as the other
// integration suites here. The tables are created by hand rather than generated from the drizzle
// schema so that the column set under test is explicit and a schema change cannot quietly alter
// what the isolation test is exercising.

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const client = new PGlite();
const testDb = drizzle(client);

vi.mock("../../db.js", () => ({
  db: testDb,
  // `query` is stubbed because importing dataAccess pulls in storage, which sets up a shared
  // rate-limit counter table on the pool. Not under test here; stubbed to keep the output clean.
  pool: { end: async () => {}, query: async () => ({ rows: [] }) },
}));

const ALICE = "user-alice-0000-0000-0000-000000000001";
const BOB = "user-bob-0000-0000-0000-000000000002";

let access: typeof import("../dataAccess.js");
let aliceScope: NonNullable<Awaited<ReturnType<typeof access.resolveFinScope>>>;
let bobScope: NonNullable<Awaited<ReturnType<typeof access.resolveFinScope>>>;

const SINCE = new Date("2026-01-01T00:00:00.000Z");

beforeAll(async () => {
  access = await import("../dataAccess.js");

  await client.exec(`
    CREATE TABLE users (
      id         VARCHAR PRIMARY KEY,
      first_name TEXT,
      last_name  TEXT,
      email      TEXT
    );

    CREATE TABLE wallets (
      id      SERIAL PRIMARY KEY,
      user_id VARCHAR NOT NULL,
      balance NUMERIC(14,2) NOT NULL DEFAULT 0
    );

    CREATE TABLE transactions (
      id                          SERIAL PRIMARY KEY,
      from_wallet_id              INTEGER,
      to_wallet_id                INTEGER,
      amount                      NUMERIC(14,2) NOT NULL,
      type                        TEXT NOT NULL,
      direction                   TEXT,
      status                      TEXT NOT NULL,
      note                        TEXT,
      transfer_note               TEXT,
      gateway_transaction_reference TEXT,
      available_balance_before    NUMERIC(14,2),
      available_balance_after     NUMERIC(14,2),
      created_at                  TIMESTAMP NOT NULL DEFAULT now()
    );

    CREATE TABLE bank_transfers (
      id                       SERIAL PRIMARY KEY,
      user_id                  VARCHAR NOT NULL,
      wallet_id                INTEGER NOT NULL,
      amount                   NUMERIC(14,2) NOT NULL,
      fee                      NUMERIC(14,2) NOT NULL DEFAULT 0,
      recipient_bank_code      TEXT NOT NULL DEFAULT '000',
      recipient_bank_name      TEXT NOT NULL,
      recipient_account_number TEXT NOT NULL,
      recipient_account_name   TEXT NOT NULL,
      narration                TEXT,
      status                   TEXT NOT NULL DEFAULT 'completed',
      created_at               TIMESTAMP NOT NULL DEFAULT now()
    );

    CREATE TABLE subscriptions (
      id                SERIAL PRIMARY KEY,
      wallet_id         INTEGER NOT NULL,
      name              TEXT NOT NULL,
      amount            NUMERIC(14,2) NOT NULL,
      frequency         TEXT NOT NULL DEFAULT 'monthly',
      next_payment_date TIMESTAMP NOT NULL,
      is_active         BOOLEAN NOT NULL DEFAULT true,
      status            TEXT NOT NULL DEFAULT 'ACTIVE',
      paused_at         TIMESTAMP,
      created_at        TIMESTAMP NOT NULL DEFAULT now()
    );

    CREATE TABLE vault_savings (
      id            SERIAL PRIMARY KEY,
      user_id       VARCHAR NOT NULL,
      wallet_id     INTEGER NOT NULL,
      name          TEXT NOT NULL,
      target_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      saved_amount  NUMERIC(14,2) NOT NULL DEFAULT 0,
      interest_rate NUMERIC(5,2) NOT NULL DEFAULT 7.00,
      lock_until    TIMESTAMP,
      is_locked     BOOLEAN NOT NULL DEFAULT false,
      is_broken     BOOLEAN NOT NULL DEFAULT false,
      is_completed  BOOLEAN NOT NULL DEFAULT false,
      created_at    TIMESTAMP NOT NULL DEFAULT now()
    );

    CREATE TABLE vault_payouts (
      id             SERIAL PRIMARY KEY,
      vault_id       INTEGER NOT NULL,
      user_id        VARCHAR NOT NULL,
      wallet_id      INTEGER NOT NULL,
      gross_amount   NUMERIC(12,2) NOT NULL,
      penalty_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      net_amount     NUMERIC(12,2) NOT NULL,
      status         TEXT NOT NULL DEFAULT 'pending',
      requested_at   TIMESTAMP NOT NULL DEFAULT now(),
      available_at   TIMESTAMP NOT NULL,
      credited_at    TIMESTAMP,
      cancelled_at   TIMESTAMP
    );

    CREATE TABLE vault_auto_fund_schedules (
      id               SERIAL PRIMARY KEY,
      vault_id         INTEGER NOT NULL,
      user_id          VARCHAR NOT NULL,
      wallet_id        INTEGER NOT NULL,
      amount_kobo      INTEGER NOT NULL,
      frequency        TEXT NOT NULL,
      execution_day    INTEGER,
      execution_hour   INTEGER NOT NULL,
      execution_minute INTEGER NOT NULL DEFAULT 0,
      start_date       TIMESTAMP NOT NULL,
      end_date         TIMESTAMP,
      status           TEXT NOT NULL DEFAULT 'active',
      next_run_at      TIMESTAMP NOT NULL,
      last_run_at      TIMESTAMP,
      cancelled_reason TEXT,
      created_at       TIMESTAMP NOT NULL DEFAULT now(),
      updated_at       TIMESTAMP NOT NULL DEFAULT now()
    );

    CREATE TABLE vault_auto_fund_occurrences (
      id                  SERIAL PRIMARY KEY,
      schedule_id         INTEGER NOT NULL,
      vault_id            INTEGER NOT NULL,
      user_id             VARCHAR NOT NULL,
      wallet_id           INTEGER NOT NULL,
      occurrence_key      TEXT NOT NULL,
      scheduled_for       TIMESTAMP NOT NULL,
      amount_kobo         INTEGER NOT NULL,
      status              TEXT NOT NULL,
      skip_reason         TEXT,
      transaction_id      INTEGER,
      reference           TEXT NOT NULL,
      wallet_balance_kobo INTEGER,
      created_at          TIMESTAMP NOT NULL DEFAULT now()
    );
  `);

  // Two customers, each with a complete financial footprint.
  for (const [userId, first, last, balance] of [
    [ALICE, "Alice", "Adeyemi", "50000.00"],
    [BOB, "Bob", "Balogun", "900000.00"],
  ] as const) {
    await testDb.execute(sql`
      INSERT INTO users (id, first_name, last_name, email)
      VALUES (${userId}, ${first}, ${last}, ${`${first.toLowerCase()}@example.com`})
    `);
    await testDb.execute(sql`
      INSERT INTO wallets (user_id, balance) VALUES (${userId}, ${balance})
    `);
  }

  const walletOf = async (userId: string): Promise<number> => {
    const r = await testDb.execute<{ id: number }>(
      sql`SELECT id FROM wallets WHERE user_id = ${userId}`,
    );
    return Number((r.rows as any[])[0]!.id);
  };

  const aliceWallet = await walletOf(ALICE);
  const bobWallet = await walletOf(BOB);

  // Ledger: one ordinary spend and one fee each, with distinctive amounts and narrations.
  for (const [wallet, amount, feeAmount, who] of [
    [aliceWallet, "1500.00", "100.00", "alice"],
    [bobWallet, "777777.00", "9999.00", "bob"],
  ] as const) {
    await testDb.execute(sql`
      INSERT INTO transactions
        (from_wallet_id, amount, type, direction, status, note,
         available_balance_before, available_balance_after, created_at)
      VALUES
        (${wallet}, ${amount}, 'airtime', 'DEBIT', 'completed', ${`airtime for ${who}`},
         '10000.00', '8500.00', '2026-09-20T10:00:00Z')
    `);
    await testDb.execute(sql`
      INSERT INTO transactions
        (from_wallet_id, amount, type, direction, status, note, created_at)
      VALUES
        (${wallet}, ${feeAmount}, 'kyc_lookup_fee', 'DEBIT', 'completed',
         ${`fee for ${who}`}, '2026-09-21T10:00:00Z')
    `);
  }

  await testDb.execute(sql`
    INSERT INTO bank_transfers
      (user_id, wallet_id, amount, fee, recipient_bank_name, recipient_account_number,
       recipient_account_name, narration, created_at)
    VALUES
      (${ALICE}, ${aliceWallet}, '5000.00', '26.88', 'Alice Bank', '0000000001',
       'Alice Recipient', 'food stuff for alice', '2026-09-22T10:00:00Z'),
      (${BOB}, ${bobWallet}, '600000.00', '5375.00', 'Bob Bank', '0000000002',
       'Bob Recipient', 'food stuff for bob', '2026-09-22T10:00:00Z')
  `);

  await testDb.execute(sql`
    INSERT INTO subscriptions (wallet_id, name, amount, next_payment_date, status)
    VALUES
      (${aliceWallet}, 'Alice DStv', '7500.00', '2026-09-29T00:00:00Z', 'ACTIVE'),
      (${bobWallet}, 'Bob Private Jet', '4000000.00', '2026-09-29T00:00:00Z', 'ACTIVE')
  `);

  await testDb.execute(sql`
    INSERT INTO vault_savings (user_id, wallet_id, name, target_amount, saved_amount)
    VALUES
      (${ALICE}, ${aliceWallet}, 'Alice Rent', '500000.00', '120000.00'),
      (${BOB}, ${bobWallet}, 'Bob Yacht', '90000000.00', '45000000.00')
  `);

  const vaultOf = async (userId: string): Promise<number> => {
    const r = await testDb.execute<{ id: number }>(
      sql`SELECT id FROM vault_savings WHERE user_id = ${userId}`,
    );
    return Number((r.rows as any[])[0]!.id);
  };

  const aliceVault = await vaultOf(ALICE);
  const bobVault = await vaultOf(BOB);

  // A withdrawal each, on the same day, so only ownership separates them.
  await testDb.execute(sql`
    INSERT INTO vault_payouts
      (vault_id, user_id, wallet_id, gross_amount, net_amount, status,
       requested_at, available_at, credited_at)
    VALUES
      (${aliceVault}, ${ALICE}, ${aliceWallet}, '40000.00', '39000.00', 'credited',
       '2026-08-01T10:00:00Z', '2026-08-01T10:30:00Z', '2026-08-01T10:30:00Z'),
      (${bobVault}, ${BOB}, ${bobWallet}, '8000000.00', '7800000.00', 'credited',
       '2026-08-01T10:00:00Z', '2026-08-01T10:30:00Z', '2026-08-01T10:30:00Z')
  `);

  await testDb.execute(sql`
    INSERT INTO vault_auto_fund_schedules
      (vault_id, user_id, wallet_id, amount_kobo, frequency, execution_day, execution_hour,
       start_date, next_run_at)
    VALUES
      (${aliceVault}, ${ALICE}, ${aliceWallet}, 1000000, 'weekly', 5, 9,
       '2026-07-03T08:00:00Z', '2026-10-02T08:00:00Z'),
      (${bobVault}, ${BOB}, ${bobWallet}, 250000000, 'monthly', 1, 6,
       '2026-07-01T05:00:00Z', '2026-10-01T05:00:00Z')
  `);

  const scheduleOf = async (userId: string): Promise<number> => {
    const r = await testDb.execute<{ id: number }>(
      sql`SELECT id FROM vault_auto_fund_schedules WHERE user_id = ${userId}`,
    );
    return Number((r.rows as any[])[0]!.id);
  };

  await testDb.execute(sql`
    INSERT INTO vault_auto_fund_occurrences
      (schedule_id, vault_id, user_id, wallet_id, occurrence_key, scheduled_for,
       amount_kobo, status, reference)
    VALUES
      (${await scheduleOf(ALICE)}, ${aliceVault}, ${ALICE}, ${aliceWallet}, '20260925T0900',
       '2026-09-25T08:00:00Z', 1000000, 'funded', 'VAULT-AF-A'),
      (${await scheduleOf(BOB)}, ${bobVault}, ${BOB}, ${bobWallet}, '20260901T0600',
       '2026-09-01T05:00:00Z', 250000000, 'funded', 'VAULT-AF-B')
  `);

  aliceScope = (await access.resolveFinScope(ALICE))!;
  bobScope = (await access.resolveFinScope(BOB))!;
  expect(aliceScope).toBeTruthy();
  expect(bobScope).toBeTruthy();
  expect(aliceScope.walletId).not.toBe(bobScope.walletId);
}, 60_000);

afterAll(async () => {
  await client.close();
});

describe("a scope can only be built from a real user", () => {
  it("resolves the caller's own wallet", async () => {
    expect(aliceScope.userId).toBe(ALICE);
    expect(bobScope.userId).toBe(BOB);
  });

  it("returns null for an unknown user rather than any wallet", async () => {
    expect(await access.resolveFinScope("user-nobody")).toBeNull();
  });

  it("returns null for blank or missing identity", async () => {
    expect(await access.resolveFinScope("")).toBeNull();
    expect(await access.resolveFinScope("   ")).toBeNull();
    expect(await access.resolveFinScope(undefined as unknown as string)).toBeNull();
  });
});

describe("balances are isolated", () => {
  it("gives each customer their own balance", async () => {
    expect((await access.getCurrentBalance(aliceScope))!.balance).toBe(50_000);
    expect((await access.getCurrentBalance(bobScope))!.balance).toBe(900_000);
  });

  it("will not return a balance for a wallet the user does not own", async () => {
    // A forged scope pairing Alice's id with Bob's wallet must resolve to nothing: the query
    // requires BOTH to match, so neither half alone is sufficient.
    const forged = { userId: ALICE, walletId: bobScope.walletId, __finScope: true } as const;
    expect(await access.getCurrentBalance(forged)).toBeNull();
  });
});

describe("transactions are isolated", () => {
  it("returns only the caller's ledger rows", async () => {
    const rows = await access.getTransactionHistory(aliceScope, { since: SINCE });
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.fromWalletId).toBe(aliceScope.walletId);
    expect(rows.map((r) => r.note).join(" ")).not.toMatch(/bob/i);
    expect(rows.map((r) => String(r.amount))).not.toContain("777777.00");
  });

  it("does not leak the other customer's rows into Bob's read either", async () => {
    const rows = await access.getTransactionHistory(bobScope, { since: SINCE });
    expect(rows.map((r) => r.note).join(" ")).not.toMatch(/alice/i);
  });

  it("isolates balance snapshots", async () => {
    const rows = await access.getBalanceSnapshots(aliceScope, { since: SINCE });
    expect(rows.length).toBeGreaterThan(0);
    const bobRows = await access.getBalanceSnapshots(bobScope, { since: SINCE });
    // Both customers have snapshots; the point is that neither read returns the other's count
    // plus its own.
    expect(rows.length).toBe(1);
    expect(bobRows.length).toBe(1);
  });

  it("isolates the narration search, which is otherwise unbounded in time", async () => {
    const hits = await access.searchTransactionNarration(aliceScope, {
      pattern: "%fee for%",
      limit: 20,
    });
    expect(hits.length).toBe(1);
    expect(hits[0]!.note).toBe("fee for alice");
  });

  it("finds nothing when searching for the other customer's narration", async () => {
    const hits = await access.searchTransactionNarration(aliceScope, {
      pattern: "%for bob%",
      limit: 20,
    });
    expect(hits).toEqual([]);
  });
});

// "Find the receipt where I wrote food stuff" is answered from bank_transfers.narration, because
// that is the customer's own text and the only copy that sits beside the recipient's name and bank.
// A second searchable column is a second way to read the wrong account, so it is isolated here too.
// `vault_savings` records THAT a vault was withdrawn and not WHEN, so the payout row is the only date
// available — and it is what lets Fin stop volunteering a vault the customer emptied months ago. A
// second table Fin can read is a second way to read the wrong account, so it is isolated here too.
describe("vault closure dates are isolated", () => {
  it("returns only the caller's payout dates", async () => {
    const rows = await access.getVaultClosures(aliceScope);
    expect(rows.length).toBe(1);
    expect(rows[0]!.status).toBe("credited");
    expect(rows[0]!.creditedAt).toBeInstanceOf(Date);

    // The row must belong to a vault Alice owns, not merely be a row.
    const owned = await testDb.execute<{ id: number }>(
      sql`SELECT id FROM vault_savings WHERE user_id = ${ALICE}`,
    );
    const aliceVaultIds = (owned.rows as any[]).map((r) => Number(r.id));
    expect(aliceVaultIds).toContain(Number(rows[0]!.vaultId));
  });

  it("does not return the other customer's withdrawal, made the same day", async () => {
    const alice = await access.getVaultClosures(aliceScope);
    const bob = await access.getVaultClosures(bobScope);
    expect(alice.length).toBe(1);
    expect(bob.length).toBe(1);
    expect(alice[0]!.vaultId).not.toBe(bob[0]!.vaultId);
  });

  it("carries no amount, so a withdrawal's size cannot leak through it", async () => {
    const rows = await access.getVaultClosures(aliceScope);
    const serialised = JSON.stringify(rows);
    expect(serialised).not.toContain("40000");
    expect(serialised).not.toContain("39000");
    expect(Object.keys(rows[0]!).sort()).toEqual([
      "creditedAt",
      "requestedAt",
      "status",
      "vaultId",
    ]);
  });
});

describe("the transfer narration search is isolated", () => {
  it("returns the caller's transfer, with the name and bank needed to answer who and where", async () => {
    const hits = await access.searchTransferNarration(aliceScope, {
      pattern: "%food stuff%",
      limit: 20,
    });
    expect(hits.length).toBe(1);
    expect(hits[0]!.narration).toBe("food stuff for alice");
    expect(hits[0]!.name).toBe("Alice Recipient");
    expect(hits[0]!.bank).toBe("Alice Bank");
  });

  it("does not return the other customer's transfer for the very same words", async () => {
    // Both narrations contain "food stuff". Only ownership separates them.
    const hits = await access.searchTransferNarration(bobScope, {
      pattern: "%food stuff%",
      limit: 20,
    });
    expect(hits.map((h) => h.narration)).toEqual(["food stuff for bob"]);
  });

  it("finds nothing when aimed at the other customer's wording", async () => {
    const hits = await access.searchTransferNarration(aliceScope, {
      pattern: "%for bob%",
      limit: 20,
    });
    expect(hits).toEqual([]);
  });

  it("does not carry the recipient's account number, which the customer did not ask for", async () => {
    const hits = await access.searchTransferNarration(aliceScope, {
      pattern: "%food stuff%",
      limit: 20,
    });
    expect(JSON.stringify(hits)).not.toContain("0000000001");
    expect(Object.keys(hits[0]!)).not.toContain("recipientAccountNumber");
  });
});

describe("fees are isolated", () => {
  it("returns only the caller's transfer fee records", async () => {
    const rows = await access.getTransferFees(aliceScope, {
      from: SINCE,
      to: new Date("2027-01-01T00:00:00.000Z"),
    });
    expect(rows.map((r) => String(r.fee))).toEqual(["26.88"]);
  });

  it("will not return another customer's transfer by id", async () => {
    // The ids are guessable; ownership is what stops the read, not obscurity.
    const bobTransfers = await access.getTransferRecords(bobScope, { ids: [1, 2, 3, 4, 5] });
    const aliceTransfers = await access.getTransferRecords(aliceScope, { ids: [1, 2, 3, 4, 5] });
    expect(aliceTransfers.map((t) => t.name)).toEqual(["Alice Recipient"]);
    expect(bobTransfers.map((t) => t.name)).toEqual(["Bob Recipient"]);
  });

  it("does not expose the recipient account number", async () => {
    const [transfer] = await access.getTransferRecords(aliceScope, { ids: [1, 2, 3, 4, 5] });
    expect(Object.keys(transfer!)).not.toContain("recipientAccountNumber");
    expect(JSON.stringify(transfer)).not.toContain("0000000001");
  });
});

describe("vaults and Auto Fund are isolated", () => {
  it("returns only the caller's vaults", async () => {
    const rows = await access.getVaults(aliceScope);
    expect(rows.map((v) => v.name)).toEqual(["Alice Rent"]);
    expect(await access.getVaults(bobScope)).toHaveLength(1);
  });

  it("returns only the caller's Auto Fund schedules", async () => {
    const rows = await access.getAutoFundSchedules(aliceScope);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.amountKobo).toBe(1_000_000);
    // Bob's ₦2,500,000 schedule must not appear.
    expect(rows.map((r) => r.amountKobo)).not.toContain(250_000_000);
  });

  it("returns only the caller's Auto Fund occurrences", async () => {
    const rows = await access.getAutoFundOccurrences(aliceScope);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.amountKobo).toBe(1_000_000);
  });
});

describe("recurring payments are isolated", () => {
  it("returns only the caller's subscriptions", async () => {
    const rows = await access.getRecurringPayments(aliceScope);
    expect(rows.map((r) => r.name)).toEqual(["Alice DStv"]);
  });

  it("does not leak the other customer's subscription", async () => {
    const rows = await access.getRecurringPayments(aliceScope);
    expect(rows.map((r) => r.name)).not.toContain("Bob Private Jet");
    expect(rows.map((r) => String(r.amount))).not.toContain("4000000.00");
  });
});

describe("the counterparty lookup is the one cross-user read, and it is narrow", () => {
  it("returns a name for the other side of a transfer", async () => {
    const rows = await access.getCounterpartyNames(aliceScope, {
      walletIds: [bobScope.walletId],
    });
    expect(rows).toEqual([{ walletId: bobScope.walletId, firstName: "Bob", lastName: "Balogun" }]);
  });

  it("returns a name and nothing else — no email, no balance", async () => {
    const [row] = await access.getCounterpartyNames(aliceScope, {
      walletIds: [bobScope.walletId],
    });
    expect(Object.keys(row!).sort()).toEqual(["firstName", "lastName", "walletId"]);
    expect(JSON.stringify(row)).not.toContain("bob@example.com");
    expect(JSON.stringify(row)).not.toContain("900000");
  });

  it("excludes the caller's own wallet", async () => {
    const rows = await access.getCounterpartyNames(aliceScope, {
      walletIds: [aliceScope.walletId],
    });
    expect(rows).toEqual([]);
  });
});
