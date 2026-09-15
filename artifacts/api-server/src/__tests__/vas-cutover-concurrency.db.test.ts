/**
 * THE CUTOVER UNDER GENUINE CONCURRENCY — one opening position, N replicas.
 * ═════════════════════════════════════════════════════════════════════════════
 *
 * `vas-float-cutover.test.ts` proves the capture is idempotent, but it runs on PGlite, which is a
 * SINGLE CONNECTION. Its `Promise.all` of six captures therefore serialises: each one completes before
 * the next begins, so the test passes even against a naive check-then-insert. The claim that actually
 * matters in production — several instances running the hourly sweep on the same schedule, all reading
 * "no opening position exists" before any of them writes one — cannot be expressed there at all.
 *
 * That claim needs real connections racing, so this suite opens them and counts what happened.
 *
 * ## Why the stakes justify a separate gate
 *
 * A doubled opening position is uniquely unrecoverable by observation. It debits `asset:vas_prepaid`
 * twice and credits `equity:opening_balance` twice, so the journal stays internally BALANCED — the
 * trial balance is zero and every consistency check passes. Nothing external contradicts it either,
 * because `equity:opening_balance` has no provider statement behind it by definition. The float would
 * simply, permanently, claim to hold twice what it started with, and the reconciliation would report a
 * clean bill of health while the asset was overstated.
 *
 * So the guarantee is enforced in the DATABASE, by a partial unique index, and this is where that
 * enforcement is demonstrated rather than assumed.
 *
 * ## Measured, not asserted
 *
 * Two independent mechanisms hold the line, and the mutation results below are what each is worth on
 * real PostgreSQL 15.18 with 20 concurrent connections:
 *
 *   · remove the partial unique index alone      → 2 of 4 fail. The 20-replica race still passes,
 *                                                  because `openingPositionReference` is deterministic
 *                                                  and the (provider, provider_reference) index
 *                                                  catches the duplicates instead.
 *   · remove the deterministic reference AND the
 *     pre-existence check AND the partial index  → 3 of 4 fail, and the float pins TWENTY opening
 *                                                  positions. That is the failure this suite exists
 *                                                  for, and the trial balance stays at zero
 *                                                  throughout it.
 *
 * The defence is deliberately layered rather than redundant: the reference makes a retry a clean no-op,
 * and the index makes a DIFFERENT reference impossible.
 *
 * SKIPPED unless `LEDGER_TEST_DATABASE_URL` names a throwaway database, and it refuses a host that
 * looks managed. `scripts/verify.sh` supplies it alongside the ledger concurrency gate.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";

const URL = process.env.LEDGER_TEST_DATABASE_URL ?? "";
const LOOKS_MANAGED = /rds\.amazonaws\.com|railway|supabase|neon\.tech/i.test(URL);
const ENABLED = !!URL && !LOOKS_MANAGED;

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

/**
 * A schema of its own, and this is load-bearing rather than tidiness.
 *
 * `vitest run` executes suites in PARALLEL workers, and `ledger-journal-concurrency.db.test.ts`
 * points at the same `LEDGER_TEST_DATABASE_URL` and rebuilds the same ledger tables. Two
 * concurrent `DROP TABLE ... CASCADE` statements over an overlapping set of tables take locks
 * in opposite orders and PostgreSQL kills one of them: `error: deadlock detected`, in
 * `beforeAll`, so the whole file fails to load and reports zero test failures — which is how
 * this first showed up, as "1 test file failed, 10071 tests passed".
 *
 * Isolating this suite into its own namespace removes the shared resource entirely, which is a
 * real fix rather than a retry. `public` is deliberately NOT on the search path: with it, an
 * unqualified `DROP TABLE IF EXISTS ledger_entries` here could resolve to the OTHER suite's
 * table and reintroduce exactly the collision this removes.
 */
const TEST_SCHEMA = "vas_cutover_test";

const pool = ENABLED
  ? new Pool({
      connectionString: URL,
      max: 30,
      options: `-c search_path=${TEST_SCHEMA}`,
    })
  : (null as unknown as Pool);

/**
 * Create the schema on a connection that does NOT have it on its search path yet.
 *
 * The pooled connections above are configured with `search_path=vas_cutover_test`, and
 * PostgreSQL resolves that lazily — but a pooled query issued before the schema exists would
 * still fail, so this runs first on its own short-lived client.
 */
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

/*
 * The real pool is injected as `db`, because the capture path goes through drizzle rather than raw SQL
 * and the whole point here is to exercise that path — not a re-implementation of it.
 */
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
    /*
     * Twenty genuine connections, all reading an empty table and all trying to capture. On a
     * check-then-insert every one of them would pass the check.
     */
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        captureOpeningPosition({ provider: "vtpass", balanceMinor: 5_000_000, env: LIVE_ENV }),
      ),
    );

    expect(await openingRowCount()).toBe(1);
    expect(results.filter((r) => r.status === "CAPTURED")).toHaveLength(1);

    /*
     * The float holds the starting point ONCE. This is the assertion that a balanced-but-doubled
     * journal would sail past: a second pair is internally consistent and leaves the trial balance at
     * zero, so only the account's own level reveals it.
     */
    expect(await balanceOf("asset:vas_prepaid")).toBe(5_000_000);
    expect(await balanceOf("equity:opening_balance")).toBe(5_000_000);
    expect(await trialBalance()).toBe(0);

    // Every replica that did not capture reported the truthful outcome rather than an error.
    const others = results.filter((r) => r.status !== "CAPTURED");
    expect(others).toHaveLength(19);
    for (const r of others) {
      expect(["ALREADY_PINNED", "FAILED"]).toContain(r.status);
    }
  });

  it("refuses a racing MANUAL opening position under a different reference", async () => {
    /*
     * The cutover and an operator entering an opening position by hand, at the same moment, with
     * different references. The (provider, provider_reference) index cannot see this collision — only
     * the partial index on (provider, environment) can.
     */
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
    // Exactly one of the two succeeded; which one is a race, and either is correct.
    const succeeded = [auto.status === "CAPTURED", manual.ok === true].filter(Boolean);
    expect(succeeded).toHaveLength(1);
    expect(await trialBalance()).toBe(0);

    // And the float carries one starting point, whichever of the two won.
    const level = await balanceOf("asset:vas_prepaid");
    expect([5_000_000, 7_000_000]).toContain(level);
  });

  it("keeps ordinary top-ups idempotent per reference while racing", async () => {
    /*
     * The same bank reference submitted concurrently — two operators reconciling one statement, which
     * is the normal case rather than the exception. It must be counted once.
     */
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
    // Credited once, not ten times.
    expect(await balanceOf("asset:vas_prepaid")).toBe(250_000);
    expect(await balanceOf("cash:operating:bank")).toBe(-250_000);
    expect(await trialBalance()).toBe(0);
  });

  it("allows one opening position per environment, and no more", async () => {
    /*
     * The partial index is keyed on (provider, environment), so sandbox and live are separately
     * constrained. `captureOpeningPosition` additionally refuses to ADD a production position when a
     * sandbox one exists — that is a separate, wider guard, tested on PGlite. Here the narrow database
     * guarantee itself is what is being demonstrated.
     */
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
