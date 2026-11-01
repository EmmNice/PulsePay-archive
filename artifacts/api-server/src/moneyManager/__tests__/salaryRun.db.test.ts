import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.KYC_ENCRYPTION_KEY ??= "c".repeat(64);

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));
vi.mock("../../db.js", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const { transactionOriginsCommands } = await import("../../migrate_transaction_origins.js");
const { saveSalaryPlan, pauseAutoAllocation } = await import("../store.js");
const { allocateSalaryEvent, detectForUser, salaryReference, setAsideThisCycle } = await import("../salaryRun.js");

const ADA = "u-ada";
const lagos = (iso: string) => new Date(Date.parse(`${iso}+01:00`));
const PAYDAY = lagos("2026-10-25T09:00:00");

async function q<T = any>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await client.query<T>(text, params)).rows;
}

async function balance(): Promise<number> {
  return Number((await q<{ balance: string }>(`SELECT balance FROM wallets WHERE user_id = $1`, [ADA]))[0]!.balance);
}

async function vaultSaved(id: number): Promise<number> {
  return Number((await q<{ saved_amount: string }>(`SELECT saved_amount FROM vault_savings WHERE id = $1`, [id]))[0]!.saved_amount);
}

let walletId = 0;
let vaultId = 0;

async function salaryArrives(amount: number, payer = "ACME NIGERIA LIMITED", at = PAYDAY): Promise<number> {
  await client.query(`UPDATE wallets SET balance = balance + $1 WHERE id = $2`, [amount, walletId]);
  const [row] = await q<{ id: number }>(
    `INSERT INTO transactions (to_wallet_id, amount, type, direction, status, note, created_at)
     VALUES ($1, $2, 'transfer_in', 'CREDIT', 'completed', 'Inbound transfer', $3) RETURNING id`,
    [walletId, amount, at.toISOString()],
  );
  await client.query(
    `INSERT INTO transaction_origins (transaction_id, user_id, direction, peer_kind, peer_name, match_method)
     VALUES ($1, $2, 'in', 'bank', $3, 'none')`,
    [row!.id, ADA, payer],
  );
  return row!.id;
}

async function planWith(autoAllocate: boolean, pinVerified = autoAllocate) {
  return saveSalaryPlan(
    ADA,
    { employerName: "Acme", expectedAmount: 300_000, expectedDay: 25, autoAllocate },
    [
      { label: "Savings", destination: "vault", vaultId, mode: "percent", value: 20 },
      { label: "Rent", destination: "set_aside", vaultId: null, mode: "fixed", value: 100_000 },
    ],
    pinVerified,
  );
}

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (id text PRIMARY KEY, security_restriction text);
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL UNIQUE,
      balance numeric(14,2) NOT NULL DEFAULT '0.00', currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
      gateway_transaction_reference text, from_wallet_id integer, to_wallet_id integer,
      amount numeric(14,2) NOT NULL, available_balance_before numeric(14,2),
      available_balance_after numeric(14,2), type text NOT NULL, direction text,
      status text NOT NULL DEFAULT 'completed', note text, created_at timestamp DEFAULT now(),
      assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp,
      requery_attempts integer NOT NULL DEFAULT 0, provider_status text,
      reconciliation_note text, meter_token text, meter_token_at timestamp
    );
    CREATE TABLE vault_savings (
      id serial PRIMARY KEY, user_id varchar NOT NULL, wallet_id integer NOT NULL, name text NOT NULL,
      target_amount numeric(10,2) NOT NULL, saved_amount numeric(10,2) NOT NULL DEFAULT '0.00',
      interest_rate numeric(5,2) NOT NULL DEFAULT '0.00', lock_until timestamp,
      is_locked boolean NOT NULL DEFAULT false, is_broken boolean NOT NULL DEFAULT false,
      is_completed boolean NOT NULL DEFAULT false, created_at timestamp DEFAULT now()
    );
  `);
  for (const stmt of transactionOriginsCommands()) await client.exec(stmt);
});

beforeEach(async () => {
  await client.exec(`
    DROP TABLE IF EXISTS mm_salary_allocations, mm_salary_events, mm_salary_rules, mm_salary_plans, mm_bills, mm_categories;
    DELETE FROM transaction_origins; DELETE FROM transactions; DELETE FROM vault_savings; DELETE FROM wallets;
  `);
  // The schema promise is cached per process; reset it so the dropped tables are recreated.
  vi.resetModules();
  const fresh = await import("../schema.js");
  await fresh.ensureMoneyManagerSchema();
  const [w] = await q<{ id: number }>(`INSERT INTO wallets (user_id, balance) VALUES ($1, 5000) RETURNING id`, [ADA]);
  walletId = w!.id;
  const [v] = await q<{ id: number }>(
    `INSERT INTO vault_savings (user_id, wallet_id, name, target_amount) VALUES ($1, $2, 'House', 1000000) RETURNING id`,
    [ADA, walletId],
  );
  vaultId = v!.id;
});

describe("recognising a salary", () => {
  it("records the matching credit once, however often the sweep runs", async () => {
    await planWith(false);
    const txId = await salaryArrives(300_000);
    const first = await detectForUser(ADA, lagos("2026-10-25T12:00:00"));
    const second = await detectForUser(ADA, lagos("2026-10-25T12:10:00"));
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    const events = await q(`SELECT transaction_id, amount, payer_name, status FROM mm_salary_events`);
    expect(events).toEqual([{ transaction_id: txId, amount: "300000.00", payer_name: "ACME NIGERIA LIMITED", status: "detected" }]);
  });

  it("ignores money from someone else, or far from payday", async () => {
    await planWith(false);
    await salaryArrives(300_000, "Mum");
    await salaryArrives(300_000, "ACME NIGERIA LIMITED", lagos("2026-10-12T09:00:00"));
    expect(await detectForUser(ADA, lagos("2026-10-25T12:00:00"))).toBeNull();
  });
});

describe("splitting a salary", () => {
  it("moves the Vault share, keeps the rest aside, and records it on the ledger", async () => {
    await planWith(true);
    await salaryArrives(300_000);
    const eventId = (await detectForUser(ADA, lagos("2026-10-25T12:00:00")))!;

    const result = await allocateSalaryEvent(eventId, { confirmedByCustomer: false });
    expect(result?.status).toBe("allocated");
    expect(result?.splits).toEqual([
      { label: "Savings", destination: "vault", amount: 60_000, status: "moved" },
      { label: "Rent", destination: "set_aside", amount: 100_000, status: "set_aside" },
    ]);
    expect(await balance()).toBe(245_000);
    expect(await vaultSaved(vaultId)).toBe(60_000);

    const ledger = await q(
      `SELECT type, amount, from_wallet_id, gateway_transaction_reference, available_balance_before, available_balance_after
       FROM transactions WHERE type = 'vault_deposit'`,
    );
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      amount: "60000.00",
      from_wallet_id: walletId,
      available_balance_before: "305000.00",
      available_balance_after: "245000.00",
    });
    expect(String((ledger[0] as any).gateway_transaction_reference)).toMatch(/^mm-salary:\d+:\d+$/);
    expect(await setAsideThisCycle(ADA, lagos("2026-10-26T12:00:00"))).toBe(100_000);
  });

  it("never moves the same split twice", async () => {
    await planWith(true);
    await salaryArrives(300_000);
    const eventId = (await detectForUser(ADA, lagos("2026-10-25T12:00:00")))!;
    await allocateSalaryEvent(eventId, { confirmedByCustomer: false });
    const again = await allocateSalaryEvent(eventId, { confirmedByCustomer: false });
    const confirmedAgain = await allocateSalaryEvent(eventId, { confirmedByCustomer: true, userId: ADA });
    expect(again?.status).toBe("already_done");
    expect(confirmedAgain?.status).toBe("already_done");
    expect(await vaultSaved(vaultId)).toBe(60_000);
    expect(await q(`SELECT id FROM transactions WHERE type = 'vault_deposit'`)).toHaveLength(1);
  });

  it("moves nothing without the customer's authorisation", async () => {
    await planWith(true, false); // asked for automatic splitting, but no PIN was verified
    await salaryArrives(300_000);
    const eventId = (await detectForUser(ADA, lagos("2026-10-25T12:00:00")))!;
    const result = await allocateSalaryEvent(eventId, { confirmedByCustomer: false });
    expect(result?.status).toBe("not_authorised");
    expect(await balance()).toBe(305_000);
    expect(await vaultSaved(vaultId)).toBe(0);
  });

  it("stops moving money once automatic splitting is paused", async () => {
    await planWith(true);
    await pauseAutoAllocation(ADA);
    await salaryArrives(300_000);
    const eventId = (await detectForUser(ADA, lagos("2026-10-25T12:00:00")))!;
    expect((await allocateSalaryEvent(eventId, { confirmedByCustomer: false }))?.status).toBe("not_authorised");
    expect(await vaultSaved(vaultId)).toBe(0);
  });

  it("moves money when the customer confirms one salary by hand", async () => {
    await planWith(false);
    await salaryArrives(300_000);
    const eventId = (await detectForUser(ADA, lagos("2026-10-25T12:00:00")))!;
    await allocateSalaryEvent(eventId, { confirmedByCustomer: false });
    const confirmed = await allocateSalaryEvent(eventId, { confirmedByCustomer: true, userId: ADA });
    expect(confirmed?.status).toBe("allocated");
    expect(await vaultSaved(vaultId)).toBe(60_000);
  });

  it("refuses another customer's salary", async () => {
    await planWith(false);
    await salaryArrives(300_000);
    const eventId = (await detectForUser(ADA, lagos("2026-10-25T12:00:00")))!;
    expect(await allocateSalaryEvent(eventId, { confirmedByCustomer: true, userId: "u-bisi" })).toBeNull();
    expect(await vaultSaved(vaultId)).toBe(0);
  });

  it("does nothing to the wallet when the money is no longer there, and can be retried later", async () => {
    await planWith(true);
    await salaryArrives(300_000);
    const eventId = (await detectForUser(ADA, lagos("2026-10-25T12:00:00")))!;
    // The customer spent it before the sweep ran.
    await client.query(`UPDATE wallets SET balance = 1000 WHERE id = $1`, [walletId]);

    const result = await allocateSalaryEvent(eventId, { confirmedByCustomer: false });
    expect(result?.status).toBe("partial");
    expect(result?.splits.find((s) => s.label === "Savings")?.status).toBe("insufficient");
    expect(await balance()).toBe(1_000);
    expect(await vaultSaved(vaultId)).toBe(0);

    await client.query(`UPDATE wallets SET balance = 80000 WHERE id = $1`, [walletId]);
    const retried = await allocateSalaryEvent(eventId, { confirmedByCustomer: true, userId: ADA });
    expect(retried?.status).toBe("allocated");
    expect(await balance()).toBe(20_000);
    expect(await vaultSaved(vaultId)).toBe(60_000);
    expect(await q(`SELECT id FROM transactions WHERE type = 'vault_deposit'`)).toHaveLength(1);
  });

  it("leaves the money in the wallet when the Vault has been closed", async () => {
    await planWith(true);
    await client.query(`UPDATE vault_savings SET is_broken = true WHERE id = $1`, [vaultId]);
    await salaryArrives(300_000);
    const eventId = (await detectForUser(ADA, lagos("2026-10-25T12:00:00")))!;
    const result = await allocateSalaryEvent(eventId, { confirmedByCustomer: false });
    expect(result?.splits.find((s) => s.label === "Savings")?.status).toBe("vault_unavailable");
    expect(await balance()).toBe(305_000);
  });

  it("uses a reference that names the salary and the split", () => {
    expect(salaryReference(12, 3)).toBe("mm-salary:12:3");
  });
});
