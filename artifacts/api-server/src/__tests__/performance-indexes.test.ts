/**
 * The indexes the hot read paths depend on, built against a real PostgreSQL.
 *
 * ## What was wrong
 *
 * ~60 tables were declared and 17 had any index. The worst gap was `transactions` — the
 * largest table, on the two hottest customer reads — which had nothing beyond its primary
 * key and a unique on `wallet_transaction_reference`. So every read of a customer's ledger
 * was a sequential scan plus an in-memory sort, and the web client polled it every 8
 * seconds.
 *
 * A `.references()` foreign key does NOT create an index in PostgreSQL. That is the trap
 * behind most of the rest: `notifications.user_id`, `bank_transfers.user_id`,
 * `virtual_cards.user_id` and `active_sessions.user_id` all look indexed in the schema and
 * were not.
 *
 * ## Why these run against a database
 *
 * The migration's difficulty is not the SQL, it is `CREATE INDEX CONCURRENTLY`'s failure
 * behaviour: it cannot run inside a transaction, and a failed build leaves an INVALID index
 * that the planner ignores while writes still maintain it — and which `IF NOT EXISTS` then
 * sees as "already there", so a retry silently does nothing and the table stays unindexed
 * for ever. That is a property of the engine, so it is tested on the engine (PGlite).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { ensurePerformanceIndexes, PERFORMANCE_INDEXES } = await import(
  "../migrate_performance_indexes.js"
);

const client = new PGlite();
/** Adapter to the module's minimal queryable surface. */
const q = {
  query: (sql: string, params?: unknown[]) =>
    client.query(sql, params as any[]) as Promise<{ rows: any[] }>,
};

/** Just enough of each table for an index to be creatable. */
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
    /*
     * `walletStatementScope` is `from_wallet_id = $1 OR to_wallet_id = $1`. No single index
     * can serve both sides of an OR — PostgreSQL combines two with a BitmapOr — so a
     * composite on `(from, to, created_at)` would serve only the leading column and leave
     * every incoming transaction unindexed. Both must exist.
     */
    await ensurePerformanceIndexes(q);
    const names = await indexNames();
    expect(names).toContain("transactions_from_wallet_created_idx");
    expect(names).toContain("transactions_to_wallet_created_idx");
  });

  it("includes created_at in the ledger indexes so the sort is satisfied by the scan", async () => {
    // Without it the planner still sorts every matched row, which for a long history is
    // most of the cost — the index would remove the scan and leave the sort.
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
    /*
     * The failure mode that makes this migration worth testing. A `CREATE INDEX
     * CONCURRENTLY` that fails leaves the index present but INVALID: the planner will not
     * use it, yet every write still maintains it. And because it EXISTS, an `IF NOT EXISTS`
     * retry sees it and does nothing — so without the explicit drop the table stays
     * unindexed permanently, and slightly slower than having no index at all, with no error
     * anywhere.
     *
     * PGlite cannot easily produce a genuinely invalid index, so invalidity is simulated by
     * flipping `pg_index.indisvalid` directly — which is exactly the state the catalog would
     * be left in.
     */
    await ensurePerformanceIndexes(q);
    await client.exec(`
      UPDATE pg_index SET indisvalid = false
       WHERE indexrelid = 'transactions_from_wallet_created_idx'::regclass;
    `);

    const r = await ensurePerformanceIndexes(q);

    expect(r.droppedInvalid).toContain("transactions_from_wallet_created_idx");
    expect(r.created).toContain("transactions_from_wallet_created_idx");

    // And it is valid again.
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
    /*
     * A partially-migrated database is normal — this runs at boot alongside a dozen other
     * migrations, and the order is not guaranteed to have created every table yet. A
     * missing table must be a skip, not an error, or the log fills with failures that
     * resolve themselves on the next deploy.
     */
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
    // A failure report saying "an index failed" is useless at 2am.
    for (const idx of PERFORMANCE_INDEXES) {
      expect(idx.name.length).toBeGreaterThan(5);
      expect(idx.table.length).toBeGreaterThan(2);
      expect(idx.serves.length, `${idx.name} does not say what it serves`).toBeGreaterThan(10);
      expect(idx.definition).toContain(`ON ${idx.table}`);
    }
  });

  it("uses CONCURRENTLY, so building an index cannot lock a live table", async () => {
    /*
     * A plain CREATE INDEX takes ACCESS EXCLUSIVE, blocking every read AND write for the
     * duration of the build. On `transactions` that is an outage of the entire product.
     */
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.resolve(__dirname, "..", "migrate_performance_indexes.ts"),
      "utf8",
    );
    expect(src).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS");
  });
});
