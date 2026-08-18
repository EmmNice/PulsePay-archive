/**
 * Drift detection between the SQL migrations and the Drizzle declarations.
 *
 * The migrations are the source of truth for the schema; the Drizzle tables are
 * a typed view onto it. Nothing stops those two drifting apart, and when they do
 * the failure is unpleasant: a column renamed in SQL but not in Drizzle produces
 * a runtime error on a code path that may only run during settlement, weeks
 * later.
 *
 * So this test builds the real schema and compares it, table by table and column
 * by column, against what Drizzle believes. It is intentionally exhaustive in
 * both directions — a Drizzle column that does not exist, and a real column that
 * Drizzle has not declared, are both failures.
 */
import { getTableName, getTableColumns, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase } from "../../__tests__/support/database.js";
import * as schema from "./index.js";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
}, 60_000);

afterAll(async () => {
  await database?.close();
});

/**
 * Every exported Drizzle table, discovered rather than listed by hand.
 *
 * Widened to `unknown[]` before filtering: the module's export union includes
 * schemas and enums as well as tables, and narrowing a heterogeneous union of
 * concrete table types back to the generic `PgTable` is not something the
 * compiler will do for us.
 */
function drizzleTables(): { name: string; columns: string[] }[] {
  const tables: { name: string; columns: string[] }[] = [];
  for (const value of Object.values(schema) as unknown[]) {
    if (!is(value, PgTable)) continue;
    tables.push({
      name: getTableName(value),
      columns: Object.values(getTableColumns(value))
        .map((column) => column.name)
        .sort(),
    });
  }
  return tables;
}

async function actualColumns(tableName: string): Promise<string[]> {
  const rows = await database.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'collect' AND table_name = $1
      ORDER BY column_name`,
    [tableName],
  );
  return rows.map((r) => r.column_name);
}

describe("Drizzle declarations match the migrations", () => {
  it("declares a substantial number of tables, so the comparison is meaningful", () => {
    // Guards against a false pass if the exports broke and the list came back empty.
    expect(drizzleTables().length).toBeGreaterThanOrEqual(30);
  });

  it("declares only tables that exist in the database", async () => {
    const real = await database.query<{ table_name: string }>(
      `SELECT c.relname AS table_name FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'collect' AND c.relkind = 'r'`,
    );
    const realNames = new Set(real.map((r) => r.table_name));
    const missing = drizzleTables()
      .map((t) => t.name)
      .filter((name) => !realNames.has(name));
    expect(missing).toEqual([]);
  });

  it("declares every column each table actually has, and no extras", async () => {
    const problems: string[] = [];

    for (const table of drizzleTables()) {
      const real = await actualColumns(table.name);
      const declared = table.columns;

      const undeclared = real.filter((c) => !declared.includes(c));
      const phantom = declared.filter((c) => !real.includes(c));

      if (undeclared.length > 0) {
        problems.push(`${table.name}: in the database but not declared → ${undeclared.join(", ")}`);
      }
      if (phantom.length > 0) {
        problems.push(`${table.name}: declared but not in the database → ${phantom.join(", ")}`);
      }
    }

    expect(problems).toEqual([]);
  });

  it("covers every table in the schema, so nothing is queryable only by raw SQL", async () => {
    const real = await database.query<{ table_name: string }>(
      `SELECT c.relname AS table_name FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'collect' AND c.relkind = 'r'
          AND c.relname <> 'schema_migrations'`,
    );
    const declared = new Set(drizzleTables().map((t) => t.name));
    const undeclared = real.map((r) => r.table_name).filter((name) => !declared.has(name));
    expect(undeclared).toEqual([]);
  });

  it("declares every enum with the same values the database has", async () => {
    // An enum value present in SQL but missing from the TypeScript union is a
    // silent narrowing: the code compiles, then throws on a real row.
    const rows = await database.query<{ enum_name: string; labels: string[] }>(
      `SELECT t.typname AS enum_name,
              array_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels
         FROM pg_type t
         JOIN pg_enum e ON e.enumtypid = t.oid
         JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'collect'
        GROUP BY t.typname`,
    );

    const declaredEnums = new Map<string, readonly string[]>();
    for (const value of Object.values(schema)) {
      // Drizzle enum helpers carry `enumName` and `enumValues`.
      const candidate = value as { enumName?: string; enumValues?: readonly string[] };
      if (typeof candidate?.enumName === "string" && Array.isArray(candidate.enumValues)) {
        declaredEnums.set(candidate.enumName, candidate.enumValues);
      }
    }

    expect(rows.length).toBeGreaterThanOrEqual(25);

    const problems: string[] = [];
    for (const row of rows) {
      const declared = declaredEnums.get(row.enum_name);
      if (!declared) {
        problems.push(`${row.enum_name}: exists in the database but is not declared`);
        continue;
      }
      const actual = [...row.labels].sort();
      const expected = [...declared].sort();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        problems.push(
          `${row.enum_name}: database has [${actual.join(", ")}], ` +
            `Drizzle declares [${expected.join(", ")}]`,
        );
      }
    }
    expect(problems).toEqual([]);
  });
});
