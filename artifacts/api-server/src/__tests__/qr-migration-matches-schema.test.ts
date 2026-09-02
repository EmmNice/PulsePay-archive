/**
 * The QR migration and the QR Drizzle schema must describe the same tables.
 *
 * ## Why this can drift, and why the drift is silent
 *
 * Deploys do not run `drizzle-kit push`. The tables are created by hand-written DDL
 * in `migrate_qr.ts`, and they are READ through Drizzle definitions in
 * `lib/db/src/schema/schema.ts`. Nothing connects the two. Add a column to the
 * schema and forget the migration and everything still compiles, every test that
 * does not touch a real database still passes, and the failure arrives in
 * production as `column "..." does not exist` from inside a route.
 *
 * `verify-migrations.mjs` catches this, but only when someone runs it against a
 * real Postgres. This runs in the ordinary suite, which is where a mistake is
 * actually likely to be noticed.
 *
 * Compares column NAMES only. Types, defaults and nullability are deliberately out
 * of scope — parsing SQL types out of a template string well enough to compare them
 * against Drizzle builders would be a small, wrong SQL parser, and a test that is
 * wrong about types is worse than no test about types.
 */
import { describe, it, expect } from "vitest";
import { getTableColumns } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { qrCommands } = await import("../migrate_qr");
const schema = await import("@workspace/db");

const ddl = qrCommands().join("\n");

/** Column names from a `CREATE TABLE IF NOT EXISTS <name> ( ... );` statement. */
function migrationColumns(table: string): string[] {
  const stmt = qrCommands().find((s) =>
    new RegExp(`CREATE TABLE IF NOT EXISTS\\s+${table}\\s*\\(`, "i").test(s),
  );
  if (!stmt) throw new Error(`no CREATE TABLE for ${table} in migrate_qr.ts`);
  const body = stmt.slice(stmt.indexOf("(") + 1, stmt.lastIndexOf(")"));
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    // First token of each column definition; skip table-level constraints.
    .filter((line) => !/^(PRIMARY|UNIQUE|CONSTRAINT|FOREIGN|CHECK)\b/i.test(line))
    .map((line) => line.split(/\s+/)[0].replace(/,$/, ""))
    .filter(Boolean)
    .sort();
}

/**
 * Column names as Drizzle will ask for them.
 *
 * `getTableColumns` rather than `Object.values(table)`: a Drizzle table object also
 * carries non-column members (`enableRLS` among them) whose `.name` is a string, so
 * duck-typing on `.name` silently produced phantom columns and made this test fail
 * for a reason that had nothing to do with the schema.
 */
function schemaColumns(table: any): string[] {
  return Object.values(getTableColumns(table))
    .map((col: any) => col.name as string)
    .sort();
}

describe("qr_merchants", () => {
  it("has the same columns in the migration and the schema", () => {
    expect(migrationColumns("qr_merchants")).toEqual(schemaColumns(schema.qrMerchants));
  });
});

describe("qr_codes", () => {
  it("has the same columns in the migration and the schema", () => {
    expect(migrationColumns("qr_codes")).toEqual(schemaColumns(schema.qrCodes));
  });
});

describe("the indexes attribution depends on", () => {
  it("creates the sub_merchant_no unique index", () => {
    /*
     * This is the index that makes "who owns this scanned code?" answerable with one
     * row instead of two. Without it, `resolveQrCodeOwner`'s LIMIT 2 guard would
     * start returning `ambiguous` and QR payments would refuse to resolve.
     */
    expect(ddl).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS qr_codes_sub_merchant_no_idx/i);
  });

  it("creates the one-merchant-per-user unique index", () => {
    expect(ddl).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS qr_merchants_user_idx/i);
    expect(ddl).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS qr_merchants_merchant_no_idx/i);
  });

  it("is idempotent — every statement can run on an existing database", () => {
    /*
     * These run on EVERY boot, not once. A statement without IF NOT EXISTS would
     * throw on the second deploy, and because the QR migration is wrapped in a
     * non-fatal try/catch it would fail quietly and leave later statements in the
     * same list unapplied.
     */
    for (const stmt of qrCommands()) {
      expect(stmt).toMatch(/IF NOT EXISTS/i);
    }
  });
});
