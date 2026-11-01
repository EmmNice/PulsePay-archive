import { describe, it, expect, beforeAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.KYC_ENCRYPTION_KEY ??= "c".repeat(64);

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

for (const path of ["../../db", "../../db.js"]) {
  vi.doMock(path, () => ({
    get db() {
      return testDb;
    },
    pool: {},
  }));
}

const { transactionOriginsCommands } = await import("../../migrate_transaction_origins.js");
const { setBudget } = await import("../../fin/budgets.js");
const { createGoal } = await import("../../fin/goals.js");
const { createBill, createCategory, saveSalaryPlan } = await import("../store.js");
const { buildOverview } = await import("../overview.js");
const { buildAnalytics, drillDown } = await import("../analytics.js");
const { loadLedgerRows, listCategories } = await import("../store.js");

const ADA = "u-ada";
const lagos = (iso: string) => new Date(Date.parse(`${iso}+01:00`));
const NOW = lagos("2026-11-10T12:00:00");
let walletId = 0;
let vaultId = 0;

async function tx(type: string, amount: number, at: string, opts: { to?: boolean; note?: string; payee?: string; status?: string } = {}) {
  const r = await client.query<{ id: number }>(
    `INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, status, note, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [opts.to ? null : walletId, opts.to ? walletId : null, amount, type, opts.to ? "CREDIT" : "DEBIT", opts.status ?? "completed", opts.note ?? null, lagos(at).toISOString()],
  );
  if (opts.payee) {
    await client.query(
      `INSERT INTO transaction_origins (transaction_id, user_id, direction, peer_kind, peer_name, match_method) VALUES ($1, $2, 'out', 'bank', $3, 'none')`,
      [r.rows[0]!.id, ADA, opts.payee],
    );
  }
}

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE wallets (id serial PRIMARY KEY, user_id text NOT NULL UNIQUE, balance numeric(14,2) NOT NULL DEFAULT '0.00', currency text NOT NULL DEFAULT 'NGN');
    CREATE TABLE transactions (
      id serial PRIMARY KEY, wallet_transaction_reference uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
      gateway_transaction_reference text, from_wallet_id integer, to_wallet_id integer,
      amount numeric(14,2) NOT NULL, available_balance_before numeric(14,2), available_balance_after numeric(14,2),
      type text NOT NULL, direction text, status text NOT NULL DEFAULT 'completed', note text,
      created_at timestamp DEFAULT now(), assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp, requery_attempts integer NOT NULL DEFAULT 0,
      provider_status text, reconciliation_note text, meter_token text, meter_token_at timestamp
    );
    CREATE TABLE vault_savings (
      id serial PRIMARY KEY, user_id varchar NOT NULL, wallet_id integer NOT NULL, name text NOT NULL,
      target_amount numeric(10,2) NOT NULL, saved_amount numeric(10,2) NOT NULL DEFAULT '0.00',
      interest_rate numeric(5,2) NOT NULL DEFAULT '0.00', lock_until timestamp,
      is_locked boolean NOT NULL DEFAULT false, is_broken boolean NOT NULL DEFAULT false,
      is_completed boolean NOT NULL DEFAULT false, created_at timestamp DEFAULT now()
    );
    CREATE TABLE subscriptions (
      id serial PRIMARY KEY, wallet_id integer NOT NULL, name text NOT NULL, amount numeric(10,2) NOT NULL,
      frequency text NOT NULL, next_payment_date timestamp, is_active boolean DEFAULT true, status text DEFAULT 'ACTIVE'
    );
    CREATE TABLE vault_auto_fund_schedules (
      id serial PRIMARY KEY, vault_id integer NOT NULL, user_id varchar NOT NULL, wallet_id integer NOT NULL,
      amount_kobo integer NOT NULL, frequency text NOT NULL, next_run_at timestamp NOT NULL, status text NOT NULL
    );
  `);
  for (const stmt of transactionOriginsCommands()) await client.exec(stmt);

  walletId = (await client.query<{ id: number }>(`INSERT INTO wallets (user_id, balance) VALUES ($1, 200000) RETURNING id`, [ADA])).rows[0]!.id;
  vaultId = (await client.query<{ id: number }>(
    `INSERT INTO vault_savings (user_id, wallet_id, name, target_amount, saved_amount) VALUES ($1, $2, 'House', 500000, 125000) RETURNING id`,
    [ADA, walletId],
  )).rows[0]!.id;

  await tx("transfer_in", 300_000, "2026-10-25T09:00:00", { to: true });
  await tx("transfer_out", 40_000, "2026-11-03T12:00:00", { payee: "Shoprite Lekki" });
  await tx("data", 9_000, "2026-11-04T12:00:00");
  await tx("airtime", 1_000, "2026-11-05T12:00:00", { status: "failed" });
  await tx("vault_deposit", 50_000, "2026-11-06T12:00:00", { note: "Deposit to vault: House" });

  await client.query(
    `INSERT INTO subscriptions (wallet_id, name, amount, frequency, next_payment_date, status) VALUES ($1, 'Showmax', 3500, 'monthly', $2, 'ACTIVE')`,
    [walletId, lagos("2026-11-18T09:00:00").toISOString()],
  );
  await client.query(
    `INSERT INTO vault_auto_fund_schedules (vault_id, user_id, wallet_id, amount_kobo, frequency, next_run_at, status) VALUES ($1, $2, $3, 1000000, 'weekly', $4, 'active')`,
    [vaultId, ADA, walletId, lagos("2026-11-12T08:00:00").toISOString()],
  );

  await setBudget(ADA, "data", 8_000);
  await createCategory(ADA, { name: "Food", matchTerms: "shoprite, chicken republic", monthlyLimit: 50_000 });
  await createBill(ADA, { name: "DStv", category: "cable", amount: 15_000, frequency: "monthly", nextDueDate: "2026-11-15", remindDays: 2 });
  await createBill(ADA, { name: "Rent", category: "rent", amount: 100_000, frequency: "yearly", nextDueDate: "2027-03-01", remindDays: 7 });
  await createGoal(ADA, { name: "House deposit", target: 500_000, vaultId });
  await saveSalaryPlan(
    ADA,
    { employerName: "Acme", expectedAmount: 300_000, expectedDay: 25, autoAllocate: false },
    [{ label: "Savings", destination: "vault", vaultId, mode: "percent", value: 20 }],
    false,
  );
});

describe("the Money Manager overview, read from a real database", () => {
  it("works out safe-to-spend from everything promised before payday", async () => {
    const o = (await buildOverview(ADA, NOW))!;
    expect(o.salary.nextPayday).toBe("2026-11-25");
    expect(o.safeToSpend.reserved).toEqual({ bills: 15_000, subscriptions: 3_500, savings: 20_000, setAside: 0, total: 38_500 });
    expect(o.safeToSpend.safeToSpend).toBe(161_500);
    expect(o.safeToSpend.daysLeft).toBe(15);
  });

  it("measures budgets, including the customer's own category", async () => {
    const o = (await buildOverview(ADA, NOW))!;
    expect(o.budgets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "data", spent: 9_000, limit: 8_000, state: "over" }),
        expect.objectContaining({ key: expect.stringMatching(/^custom:\d+$/), label: "Food", spent: 40_000, state: "approaching" }),
      ]),
    );
    expect(o.insights[0]).toMatchObject({ kind: "over_budget", category: "data" });
  });

  it("reports this month without own-account moves or failed payments", async () => {
    const o = (await buildOverview(ADA, NOW))!;
    expect(o.month.moneyOut).toBe(49_000);
    expect(o.month.lastMonthLabel).toBe("October 2026");
  });

  it("shows bills, goals, Vaults and the salary split", async () => {
    const o = (await buildOverview(ADA, NOW))!;
    expect(o.bills.map((b) => [b.name, b.state])).toEqual([["DStv", "upcoming"], ["Rent", "upcoming"]]);
    expect(o.goals[0]).toMatchObject({ name: "House deposit", saved: 125_000, share: 0.25 });
    expect(o.vaults[0]).toMatchObject({ name: "House", saved: 125_000 });
    expect(o.salary.preview?.splits[0]).toMatchObject({ label: "Savings", amount: 60_000 });
    expect(o.salary.candidates).toEqual([]);
  });

  it("totals each category over three months for Fin to quote", async () => {
    const o = (await buildOverview(ADA, NOW))!;
    expect(o.month.categoryHistory.months).toEqual(["September 2026", "October 2026", "November 2026"]);
    const transfers = o.month.categoryHistory.rows.find((r) => r.key === "transfers");
    expect(transfers).toMatchObject({ byMonth: [0, 0, 40_000], total: 40_000 });
  });

  it("returns nothing for someone without a wallet", async () => {
    expect(await buildOverview("u-nobody", NOW)).toBeNull();
  });

  it("drives the analytics and drill-down from the same rows", async () => {
    const rows = await loadLedgerRows(walletId, lagos("2026-11-01T00:00:00"));
    const categories = await listCategories(ADA);
    const a = buildAnalytics({ rows, customCategories: categories, from: lagos("2026-11-01T00:00:00"), until: lagos("2026-12-01T00:00:00") });
    expect(a.totals.moneyOut).toBe(49_000);
    expect(a.customCategories[0]).toMatchObject({ name: "Food", spent: 40_000 });
    const food = drillDown({ rows, customCategories: categories, from: lagos("2026-11-01T00:00:00"), until: lagos("2026-12-01T00:00:00"), category: `custom:${categories[0]!.id}` });
    expect(food).toHaveLength(1);
    expect(food[0]).toMatchObject({ payee: "Shoprite Lekki", amount: 40_000 });
  });
});
