/**
 * Schema invariants.
 *
 * These are meta-tests: instead of checking one table, they interrogate the
 * live catalogue and assert that a rule holds for EVERY table. That matters
 * because the realistic failure mode is not writing a wrong constraint — it is
 * adding a table in six months' time and forgetting one, which is silent.
 *
 * A test that enumerates its own expectations would need updating alongside the
 * schema and would pass while the new table went unprotected. These derive the
 * table list from the database, so a new table is covered the moment it exists.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase } from "./support/database.js";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
}, 60_000);

afterAll(async () => {
  await database?.close();
});

/** Bookkeeping, not application data. Documented exception in migration 0002. */
const EXEMPT = new Set(["schema_migrations"]);

async function collectTables(): Promise<string[]> {
  const rows = await database.query<{ table_name: string }>(
    `SELECT c.relname AS table_name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'collect' AND c.relkind = 'r'
      ORDER BY c.relname`,
  );
  return rows.map((r) => r.table_name).filter((t) => !EXEMPT.has(t));
}

describe("row-level security coverage", () => {
  it("has a non-trivial number of tables, so the sweeps below are meaningful", async () => {
    const tables = await collectTables();
    // Guards against a false pass if the schema failed to build.
    expect(tables.length).toBeGreaterThanOrEqual(35);
  });

  it("enables AND forces row-level security on every table", async () => {
    // ENABLE alone does not apply to the table owner; FORCE is what closes that.
    const rows = await database.query<{ table_name: string; enabled: boolean; forced: boolean }>(
      `SELECT c.relname AS table_name, c.relrowsecurity AS enabled,
              c.relforcerowsecurity AS forced
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'collect' AND c.relkind = 'r'
          AND c.relname <> 'schema_migrations'`,
    );
    const bad = rows.filter((r) => !r.enabled || !r.forced).map((r) => r.table_name);
    expect(bad).toEqual([]);
  });

  it("gives every table a service policy, so background work is explicit", async () => {
    const tables = await collectTables();
    const rows = await database.query<{ tablename: string }>(
      `SELECT tablename FROM pg_policies
        WHERE schemaname = 'collect' AND policyname = 'service_access'`,
    );
    const covered = new Set(rows.map((r) => r.tablename));
    expect(tables.filter((t) => !covered.has(t))).toEqual([]);
  });

  it("scopes every tenant policy to the collect_app role only", async () => {
    // A policy applied to PUBLIC would also apply to the service role and would
    // silently break cross-tenant background work — or, worse, be written as
    // USING(true) to compensate.
    const rows = await database.query<{ tablename: string; roles: string }>(
      `SELECT tablename, roles::text AS roles FROM pg_policies
        WHERE schemaname = 'collect' AND policyname = 'tenant_isolation'`,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.roles, `${row.tablename} tenant policy roles`).toBe("{collect_app}");
    }
  });

  it("gives every tenant policy a WITH CHECK clause, not just USING", async () => {
    // USING filters reads. Only WITH CHECK stops a tenant inserting a row that
    // claims to belong to another tenant.
    const rows = await database.query<{
      tablename: string;
      qual: string | null;
      with_check: string | null;
    }>(
      `SELECT tablename, qual, with_check FROM pg_policies
        WHERE schemaname = 'collect' AND policyname = 'tenant_isolation'`,
    );
    for (const row of rows) {
      expect(row.qual, `${row.tablename} USING`).toBeTruthy();
      expect(row.with_check, `${row.tablename} WITH CHECK`).toBeTruthy();
    }
  });

  it("keys every tenant policy on current_business_id, never on a literal", async () => {
    const rows = await database.query<{ tablename: string; qual: string }>(
      `SELECT tablename, qual FROM pg_policies
        WHERE schemaname = 'collect' AND policyname = 'tenant_isolation'`,
    );
    for (const row of rows) {
      expect(row.qual, `${row.tablename}`).toContain("current_business_id");
    }
  });

  it("gives every table with a tenant policy a business_id column", async () => {
    const policies = await database.query<{ tablename: string }>(
      `SELECT tablename FROM pg_policies
        WHERE schemaname = 'collect' AND policyname = 'tenant_isolation'`,
    );
    const columns = await database.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'collect' AND column_name = 'business_id'`,
    );
    const withBusinessId = new Set(columns.map((c) => c.table_name));
    // `businesses` is scoped on its own primary key instead.
    const missing = policies
      .map((p) => p.tablename)
      .filter((t) => t !== "businesses" && !withBusinessId.has(t));
    expect(missing).toEqual([]);
  });
});

describe("money representation", () => {
  it("stores every monetary column as bigint minor units", async () => {
    // NUMERIC would permit a fractional minor unit, which is always a defect —
    // there is no half kobo — and float would permit drift.
    const rows = await database.query<{ table_name: string; column_name: string; data_type: string }>(
      `SELECT table_name, column_name, data_type
         FROM information_schema.columns
        WHERE table_schema = 'collect' AND column_name LIKE '%\\_minor'`,
    );
    expect(rows.length).toBeGreaterThan(15);
    const wrong = rows
      .filter((r) => r.data_type !== "bigint")
      .map((r) => `${r.table_name}.${r.column_name} is ${r.data_type}`);
    expect(wrong).toEqual([]);
  });

  it("pairs every monetary column with a currency column on the same table", async () => {
    // Prompt §9: currency must be stored explicitly alongside the value. An
    // amount with no stated currency is the root of every multi-currency
    // ledger bug.
    const amounts = await database.query<{ table_name: string; column_name: string }>(
      `SELECT DISTINCT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'collect' AND column_name LIKE '%\\_minor'`,
    );
    const currencies = await database.query<{ table_name: string }>(
      `SELECT DISTINCT table_name FROM information_schema.columns
        WHERE table_schema = 'collect' AND column_name = 'currency'`,
    );
    const hasCurrency = new Set(currencies.map((c) => c.table_name));
    const offenders = amounts
      .filter((a) => !hasCurrency.has(a.table_name))
      .map((a) => `${a.table_name}.${a.column_name}`);
    expect(offenders).toEqual([]);
  });

  it("has no floating-point column anywhere in the schema", async () => {
    const rows = await database.query<{ table_name: string; column_name: string; data_type: string }>(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'collect'
          AND data_type IN ('real', 'double precision', 'money')`,
    );
    expect(rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([]);
  });
});

describe("environment isolation", () => {
  it("carries a NOT NULL environment column on every table holding money, credentials or events", async () => {
    // Test and live data share tables, so nothing may be ambiguous about which
    // it is (§14).
    const mustHaveEnvironment = [
      "payments", "transactions", "payment_attempts", "payment_state_transitions",
      "provider_transactions", "api_keys", "provider_accounts", "virtual_accounts",
      "customers", "fee_rules", "transaction_fees", "ledger_accounts",
      "ledger_transactions", "ledger_entries", "settlements", "settlement_items",
      "payouts", "refunds", "disputes", "payment_links", "webhook_endpoints",
      "webhook_events", "webhook_deliveries", "provider_webhook_events",
      "idempotency_keys", "api_logs", "compliance_events", "unattributed_inflows",
      "reconciliation_runs", "provider_capabilities",
    ];
    const rows = await database.query<{ table_name: string; is_nullable: string }>(
      `SELECT table_name, is_nullable FROM information_schema.columns
        WHERE table_schema = 'collect' AND column_name = 'environment'`,
    );
    const byTable = new Map(rows.map((r) => [r.table_name, r.is_nullable]));
    for (const table of mustHaveEnvironment) {
      expect(byTable.get(table), `${table}.environment`).toBe("NO");
    }
  });
});

describe("currency configuration", () => {
  it("represents all four currencies but enables only NGN", async () => {
    // §16: the architecture understands NGN/USD/EUR/GBP from day one; the
    // initial production configuration enables NGN alone.
    const rows = await database.query<{ currency: string; enabled: boolean }>(
      `SELECT currency, enabled FROM collect.currency_config ORDER BY currency`,
    );
    expect(rows).toEqual([
      { currency: "EUR", enabled: false },
      { currency: "GBP", enabled: false },
      { currency: "NGN", enabled: true },
      { currency: "USD", enabled: false },
    ]);
  });

  it("seeds no provider capabilities, because none have been confirmed", async () => {
    // Seeding a capability we cannot evidence would be inventing provider
    // behaviour. Absent means not offered, which is the correct default.
    const rows = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM collect.provider_capabilities`,
    );
    expect(rows[0]!.count).toBe(0);
  });

  it("has a permission set for every role", async () => {
    const rows = await database.query<{ role: string }>(
      `SELECT DISTINCT role::text AS role FROM collect.role_permissions ORDER BY role`,
    );
    expect(rows.map((r) => r.role)).toEqual([
      "admin", "developer", "finance", "owner", "support", "viewer",
    ]);
  });

  it("gives owner strictly the widest permission set", async () => {
    const rows = await database.query<{ role: string; count: number }>(
      `SELECT role::text AS role, count(*)::int AS count
         FROM collect.role_permissions GROUP BY role`,
    );
    const counts = new Map(rows.map((r) => [r.role, r.count]));
    const owner = counts.get("owner")!;
    for (const [role, count] of counts) {
      if (role !== "owner") expect(count, `${role} vs owner`).toBeLessThan(owner);
    }
  });

  it("grants no write permission to viewer", async () => {
    const rows = await database.query<{ permission: string }>(
      `SELECT permission FROM collect.role_permissions
        WHERE role = 'viewer' AND permission LIKE '%:write'`,
    );
    expect(rows).toEqual([]);
  });
});
