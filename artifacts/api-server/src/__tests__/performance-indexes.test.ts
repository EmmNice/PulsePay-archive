import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { ensurePerformanceIndexes, PERFORMANCE_INDEXES } = await import(
  "../migrate_performance_indexes.js"
);

const client = new PGlite();
const q = {
  query: (sql: string, params?: unknown[]) =>
    client.query(sql, params as any[]) as Promise<{ rows: any[] }>,
};

const DDL = `
  CREATE TABLE transactions (
    id serial PRIMARY KEY,
    from_wallet_id integer,
    to_wallet_id integer,
    status text NOT NULL DEFAULT 'completed',
    created_at timestamp DEFAULT now(),
    bill_provider text,
    reconciliation_status         text,
    last_requery_at               timestamp,
    requery_attempts              integer NOT NULL DEFAULT 0,
    provider_status               text,
    reconciliation_note           text,
    meter_token                   text,
    meter_token_at                timestamp
  );
  CREATE TABLE notifications (
    id serial PRIMARY KEY, user_id varchar, created_at timestamp DEFAULT now()
  );
  CREATE TABLE bank_transfers (
    id serial PRIMARY KEY, user_id varchar, status text, created_at timestamp DEFAULT now()
  );
  CREATE TABLE virtual_cards (
    id serial PRIMARY KEY, user_id varchar, created_at timestamp DEFAULT now()
  );
  CREATE TABLE security_events (
    id serial PRIMARY KEY, type text, severity text, created_at timestamp DEFAULT now(),
    acknowledged_at timestamp, acknowledged_by varchar, acknowledged_note text
  );
  CREATE TABLE platform_revenue (
    id serial PRIMARY KEY, type text, created_at timestamp DEFAULT now()
  );
  CREATE TABLE active_sessions (
    id serial PRIMARY KEY, user_id varchar
  );
`;

async function indexNames(): Promise<string[]> {
  const r = await client.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE indexname = ANY($1::text[]) ORDER BY indexname`,
    [PERFORMANCE_INDEXES.map((i) => i.name)],
  );
  return r.rows.map((x) => x.indexname);
}

beforeAll(async () => {
  await client.exec(DDL);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  for (const idx of PERFORMANCE_INDEXES) {
    await client.exec(`DROP INDEX IF EXISTS ${idx.name};`);
  }
});

describe("the migration builds every declared index", () => {
  it("creates all of them on a database that has none", async () => {
    const before = await indexNames();
    expect(before).toEqual([]);

    const r = await ensurePerformanceIndexes(q);

    expect(r.failed).toEqual([]);
    expect(r.created.sort()).toEqual(PERFORMANCE_INDEXES.map((i) => i.name).sort());
    expect((await indexNames()).length).toBe(PERFORMANCE_INDEXES.length);
  });

  it("covers both legs of the OR that reads a customer's ledger", async () => {
    await ensurePerformanceIndexes(q);
    const names = await indexNames();
    expect(names).toContain("transactions_from_wallet_created_idx");
    expect(names).toContain("transactions_to_wallet_created_idx");
  });

  it("includes created_at in the ledger indexes so the sort is satisfied by the scan", async () => {
    await ensurePerformanceIndexes(q);
    const r = await client.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'transactions_from_wallet_created_idx'`,
    );
    expect(r.rows[0].indexdef).toMatch(/created_at DESC/);
  });

  it("is idempotent — a second run creates nothing and reports them present", async () => {
    await ensurePerformanceIndexes(q);
    const second = await ensurePerformanceIndexes(q);
    expect(second.created).toEqual([]);
    expect(second.failed).toEqual([]);
    expect(second.alreadyPresent.length).toBe(PERFORMANCE_INDEXES.length);
  });
});

describe("an interrupted previous run is recovered, not inherited", () => {
  it("drops an INVALID index and rebuilds it", async () => {
    await ensurePerformanceIndexes(q);
    await client.exec(`
      UPDATE pg_index SET indisvalid = false
       WHERE indexrelid = 'transactions_from_wallet_created_idx'::regclass;
    `);

    const r = await ensurePerformanceIndexes(q);

    expect(r.droppedInvalid).toContain("transactions_from_wallet_created_idx");
    expect(r.created).toContain("transactions_from_wallet_created_idx");

    const check = await client.query<{ indisvalid: boolean }>(
      `SELECT i.indisvalid FROM pg_index i
        WHERE i.indexrelid = 'transactions_from_wallet_created_idx'::regclass`,
    );
    expect(check.rows[0].indisvalid).toBe(true);
    expect(r.failed).toEqual([]);
  });
});

describe("it degrades safely", () => {
  it("skips an index whose table does not exist rather than failing the boot", async () => {
    await client.exec(`DROP TABLE IF EXISTS platform_revenue;`);
    try {
      const r = await ensurePerformanceIndexes(q);
      expect(r.skippedMissingTable).toContain("platform_revenue_type_created_idx");
      expect(r.failed).toEqual([]);
    } finally {
      await client.exec(
        `CREATE TABLE platform_revenue (id serial PRIMARY KEY, type text, created_at timestamp DEFAULT now());`,
      );
    }
  });

  it("names every index it declares, so a failure is actionable", () => {
    for (const idx of PERFORMANCE_INDEXES) {
      expect(idx.name.length).toBeGreaterThan(5);
      expect(idx.table.length).toBeGreaterThan(2);
      expect(idx.serves.length, `${idx.name} does not say what it serves`).toBeGreaterThan(10);
      expect(idx.definition).toContain(`ON ${idx.table}`);
    }
  });

  it("uses CONCURRENTLY, so building an index cannot lock a live table", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.resolve(__dirname, "..", "migrate_performance_indexes.ts"),
      "utf8",
    );
    expect(src).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS");
  });
});
