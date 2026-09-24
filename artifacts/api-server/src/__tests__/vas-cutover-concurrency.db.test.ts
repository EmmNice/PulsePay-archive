import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";

const URL = process.env.LEDGER_TEST_DATABASE_URL ?? "";
const LOOKS_MANAGED = /rds\.amazonaws\.com|railway|supabase|neon\.tech/i.test(URL);
const ENABLED = !!URL && !LOOKS_MANAGED;

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const TEST_SCHEMA = "vas_cutover_test";

const pool = ENABLED
  ? new Pool({
      connectionString: URL,
      max: 30,
      options: `-c search_path=${TEST_SCHEMA}`,
    })
  : (null as unknown as Pool);

async function ensureSchema(): Promise<void> {
  const bootstrap = new Pool({ connectionString: URL, max: 1 });
  try {
    await bootstrap.query(`CREATE SCHEMA IF NOT EXISTS ${TEST_SCHEMA}`);
  } finally {
    await bootstrap.end();
  }
}
const schema = await import("@workspace/db");
const realDb = ENABLED ? drizzle(pool, { schema }) : (null as any);

vi.mock("../db", () => ({
  get db() {
    return realDb;
  },
  get pool() {
    return pool;
  },
}));

vi.mock("../securityTelemetry", () => ({ logSecurityEvent: async () => {} }));

const { doubleEntryLedgerCommands, ledgerSeedCommands } = await import(
  "../migrate_double_entry_ledger.js"
);
const { VAS_PREPAID_DDL, recordVasTopup } = await import("../migrate_vas_prepaid.js");
const { captureOpeningPosition } = await import("../vas/openingPosition.js");

const LIVE_ENV = { PROVIDER_ENV: "live" } as NodeJS.ProcessEnv;

const BASE_DDL = `
  /*
   * Every table this suite creates is dropped here, INCLUDING platform_revenue.
   *
   * Not tidiness. The database this runs against persists between invocations, so a table created but
   * never dropped makes the FIRST run pass and the second fail with "relation already exists" — a
   * flake that only appears once the database has state, which is the hardest kind to diagnose and
   * exactly what happened while writing this file.
   */
  DROP TABLE IF EXISTS ledger_entries, ledger_transactions, ledger_account_balances,
                       ledger_accounts, ledger_posting_rules, transactions, wallets,
                       platform_revenue,
                       ledger_authority_violation, ledger_authority_config,
                       ledger_skipped_transactions,
                       vas_provider_balance_snapshot, vas_provider_topup CASCADE;
  CREATE TABLE wallets (
    id serial PRIMARY KEY, user_id text NOT NULL,
    balance numeric(10,2) NOT NULL DEFAULT 0.00, currency text NOT NULL DEFAULT 'NGN'
  );
  CREATE TABLE transactions (
    id serial PRIMARY KEY, from_wallet_id integer, to_wallet_id integer,
    amount numeric(10,2) NOT NULL, type text NOT NULL,
    status text NOT NULL DEFAULT 'completed', note text,
    created_at timestamp DEFAULT now(), gateway_transaction_reference text,
    available_balance_before numeric(12,2), available_balance_after numeric(12,2),
    direction text, bill_provider text, refund_status text
  );
  CREATE TABLE platform_revenue (
    id serial PRIMARY KEY, type text NOT NULL,
    amount numeric(10,2) NOT NULL, wholesale_cost numeric(10,2), net_margin numeric(10,2),
    reference_id text, description text, created_at timestamp DEFAULT now()
  );
`;

async function applyAll() {
  for (const cmd of doubleEntryLedgerCommands()) await pool.query(cmd);
  for (const cmd of ledgerSeedCommands()) await pool.query(cmd);
  for (const cmd of VAS_PREPAID_DDL) await pool.query(cmd);
}

async function openingRowCount(): Promise<number> {
  const r = await pool.query(
    `SELECT count(*)::int AS n FROM vas_provider_topup WHERE source = 'OPENING_POSITION'`,
  );
  return Number(r.rows[0].n);
}

async function balanceOf(code: string): Promise<number> {
  const r = await pool.query(
    `SELECT COALESCE(b.balance_minor, 0)::bigint AS m
       FROM ledger_accounts a LEFT JOIN ledger_account_balances b ON b.account_id = a.id
      WHERE a.code = $1`,
    [code],
  );
  return Number(r.rows[0]?.m ?? 0);
}

async function trialBalance(): Promise<number> {
  const r = await pool.query(`
    SELECT COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE -amount_minor END), 0)::bigint AS d
      FROM ledger_entries`);
  return Number(r.rows[0].d);
}

beforeAll(async () => {
  if (!ENABLED) return;
  await ensureSchema();
  await pool.query(BASE_DDL);
  await applyAll();
});

beforeEach(async () => {
  if (!ENABLED) return;
  await pool.query(`
    DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions;
    DROP TRIGGER IF EXISTS transactions_post_to_ledger_after_update ON transactions;
    DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries;
    DROP TRIGGER IF EXISTS ledger_transactions_append_only ON ledger_transactions;
  `);
  await pool.query(`
    TRUNCATE ledger_entries, ledger_transactions, ledger_account_balances RESTART IDENTITY CASCADE;
    TRUNCATE vas_provider_topup RESTART IDENTITY;
    TRUNCATE vas_provider_balance_snapshot RESTART IDENTITY;
    DELETE FROM ledger_accounts;
  `);
  await applyAll();
});

afterAll(async () => {
  if (ENABLED) await pool.end();
});

const maybe = ENABLED ? describe : describe.skip;

maybe("the cutover under real concurrency", () => {
  it("pins exactly ONE opening position when 20 replicas race", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        captureOpeningPosition({ provider: "vtpass", balanceMinor: 5_000_000, env: LIVE_ENV }),
      ),
    );

    expect(await openingRowCount()).toBe(1);
    expect(results.filter((r) => r.status === "CAPTURED")).toHaveLength(1);

    expect(await balanceOf("asset:vas_prepaid")).toBe(5_000_000);
    expect(await balanceOf("equity:opening_balance")).toBe(5_000_000);
    expect(await trialBalance()).toBe(0);

    const others = results.filter((r) => r.status !== "CAPTURED");
    expect(others).toHaveLength(19);
    for (const r of others) {
      expect(["ALREADY_PINNED", "FAILED"]).toContain(r.status);
    }
  });

  it("refuses a racing MANUAL opening position under a different reference", async () => {
    const [auto, manual] = await Promise.all([
      captureOpeningPosition({ provider: "vtpass", balanceMinor: 5_000_000, env: LIVE_ENV }),
      recordVasTopup({
        provider: "vtpass",
        amountMinor: 7_000_000,
        providerReference: "TYPED-BY-HAND",
        source: "OPENING_POSITION",
        occurredAt: new Date(),
        recordedBy: "staff-1",
        environment: "live",
        declaredEnvironment: "live",
        providerHost: "https://vtpass.com",
      }),
    ]);

    expect(await openingRowCount()).toBe(1);
    const succeeded = [auto.status === "CAPTURED", manual.ok === true].filter(Boolean);
    expect(succeeded).toHaveLength(1);
    expect(await trialBalance()).toBe(0);

    const level = await balanceOf("asset:vas_prepaid");
    expect([5_000_000, 7_000_000]).toContain(level);
  });

  it("keeps ordinary top-ups idempotent per reference while racing", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        recordVasTopup({
          provider: "vtpass",
          amountMinor: 250_000,
          providerReference: "NIBSS-REF-DUPLICATE",
          source: "MANUAL_BANK_TRANSFER",
          occurredAt: new Date(),
          recordedBy: "staff-1",
          environment: "live",
          declaredEnvironment: "live",
          providerHost: "https://vtpass.com",
        }),
      ),
    );

    const rows = await pool.query(
      `SELECT count(*)::int AS n FROM vas_provider_topup WHERE provider_reference = 'NIBSS-REF-DUPLICATE'`,
    );
    expect(Number(rows.rows[0].n)).toBe(1);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await balanceOf("asset:vas_prepaid")).toBe(250_000);
    expect(await balanceOf("cash:operating:bank")).toBe(-250_000);
    expect(await trialBalance()).toBe(0);
  });

  it("allows one opening position per environment, and no more", async () => {
    const first = await recordVasTopup({
      provider: "vtpass",
      amountMinor: 100_000,
      providerReference: "OPENING:vtpass:sandbox",
      source: "OPENING_POSITION",
      occurredAt: new Date(),
      recordedBy: "system:cutover",
      environment: "sandbox",
      declaredEnvironment: "sandbox",
      providerHost: "https://sandbox.vtpass.com",
    });
    expect(first.ok).toBe(true);

    const second = await recordVasTopup({
      provider: "vtpass",
      amountMinor: 200_000,
      providerReference: "OPENING:vtpass:sandbox:again",
      source: "OPENING_POSITION",
      occurredAt: new Date(),
      recordedBy: "system:cutover",
      environment: "sandbox",
      declaredEnvironment: "sandbox",
      providerHost: "https://sandbox.vtpass.com",
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toMatch(/one starting point|already exists/i);
    expect(await openingRowCount()).toBe(1);
  });
});
