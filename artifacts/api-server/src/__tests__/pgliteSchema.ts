/**
 * Render `CREATE TABLE` for a Drizzle table so a test can run against real Postgres.
 * ─────────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * Most database tests in this package hand-write the DDL for the handful of columns
 * they touch, and for those tests that is the right call: the DDL mirrors a real
 * migration, so a column that exists only in `schema.ts` and was never migrated shows
 * up as a failure rather than passing quietly. Several suites exist specifically to
 * catch that, and they must keep hand-writing their tables.
 *
 * This helper is for the other case: code that does `db.select().from(users)`. Drizzle
 * selects every column in the model, so the test table needs every column too —
 * `users` is over 130 of them. Hand-writing that list would be a day's typing, wrong
 * within a week, and would fail for reasons that have nothing to do with the
 * behaviour under test.
 *
 * ## What it deliberately does NOT do
 *
 * It does not prove production has these columns. It reads `schema.ts`, which is the
 * same source the code under test reads, so the two agree by construction. Use it
 * only when the thing being tested is BEHAVIOUR — a route's control flow, a unique
 * constraint doing its job — and never as evidence that a migration shipped.
 *
 * ## Fidelity
 *
 * Column names, SQL types, nullability, primary keys, literal defaults, unique
 * constraints and unique indexes are reproduced. Non-unique indexes are skipped
 * (they change plans, not results), and so are foreign keys — test fixtures insert
 * rows in whatever order is convenient, and enforcing referential order here would
 * make every suite build a full object graph to test one field.
 */

import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";

/** `serial`/`bigserial` already carry their own sequence default. */
function isSerial(sqlType: string): boolean {
  return /serial/i.test(sqlType);
}

/**
 * Renders a literal default, or nothing.
 *
 * Drizzle holds three different things in this position: a literal (`false`, `'local'`,
 * `0`), an `sql` template object, and a JavaScript `$defaultFn` that runs client-side.
 * Only the literal can be turned into SQL here — the other two arrive as objects, and
 * interpolating one produced `DEFAULT [object Object]` and a syntax error.
 *
 * For the two that cannot be rendered:
 *  - timestamps get `now()`, which is what every `sql`-defaulted timestamp in this
 *    schema actually means, and a test row with no `created_at` is a nuisance;
 *  - everything else gets no default. `$defaultFn` columns are id generators, and a
 *    test that inserts a row without naming its id is a test that cannot assert on it.
 */
function renderDefault(col: any): string {
  if (!col.hasDefault) return "";
  const d = col.default;
  if (typeof d === "string") return ` DEFAULT '${d.replace(/'/g, "''")}'`;
  if (typeof d === "number" || typeof d === "boolean") return ` DEFAULT ${d}`;
  if (/timestamp|date/i.test(col.getSQLType())) return " DEFAULT now()";
  return "";
}

/**
 * One `CREATE TABLE` plus any `CREATE UNIQUE INDEX` the model declares.
 *
 * Returned as a single string of statements so callers can concatenate several tables
 * and hand the lot to one `exec`.
 */
export function createTableSql(table: PgTable): string {
  const cfg = getTableConfig(table);

  const columns = cfg.columns.map((col: any) => {
    const type = col.getSQLType();
    let sql = `"${col.name}" ${type}`;
    if (col.primary) sql += " PRIMARY KEY";
    else if (col.notNull) sql += " NOT NULL";
    if (col.isUnique && !col.primary) sql += " UNIQUE";
    if (!isSerial(type)) sql += renderDefault(col);
    return sql;
  });

  // Composite primary keys and table-level UNIQUE(...) declarations.
  for (const pk of cfg.primaryKeys ?? []) {
    columns.push(`PRIMARY KEY (${pk.columns.map((c: any) => `"${c.name}"`).join(", ")})`);
  }
  for (const uq of cfg.uniqueConstraints ?? []) {
    columns.push(`UNIQUE (${uq.columns.map((c: any) => `"${c.name}"`).join(", ")})`);
  }

  const statements = [`CREATE TABLE "${cfg.name}" (${columns.join(", ")});`];

  /*
   * Unique indexes are reproduced because they are a CORRECTNESS guarantee — the email
   * outbox's `UNIQUE (dedupe_key)` is the thing that stops a retried request mailing a
   * customer twice, and a test asserting that against a table without the index proves
   * nothing. Plain indexes are skipped: they only change the plan.
   *
   * Partial and expression indexes are skipped too. Drizzle exposes the `where` clause
   * as an unrendered SQL object, and emitting the index without its predicate would
   * turn a conditional constraint into an absolute one — a test would then fail on
   * inserts production accepts, which is worse than not having the index.
   */
  for (const idx of cfg.indexes ?? []) {
    const c = (idx as any).config;
    if (!c?.unique || c.where) continue;
    const cols = (c.columns ?? [])
      .map((col: any) => (col?.name ? `"${col.name}"` : null))
      .filter(Boolean);
    if (cols.length !== (c.columns ?? []).length || cols.length === 0) continue;
    statements.push(
      `CREATE UNIQUE INDEX "${c.name}" ON "${cfg.name}" (${cols.join(", ")});`,
    );
  }

  return statements.join("\n");
}

/** DDL for several tables, in the order given. */
export function createTablesSql(...tables: PgTable[]): string {
  return tables.map(createTableSql).join("\n");
}

/** `DROP TABLE IF EXISTS` for each, so a suite can reset between cases. */
export function dropTablesSql(...tables: PgTable[]): string {
  return tables
    .map((t) => `DROP TABLE IF EXISTS "${getTableConfig(t).name}" CASCADE;`)
    .join("\n");
}
