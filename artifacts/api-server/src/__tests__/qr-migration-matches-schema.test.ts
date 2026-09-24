import { describe, it, expect } from "vitest";
import { getTableColumns } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { qrCommands } = await import("../migrate_qr");
const schema = await import("@workspace/db");

const ddl = qrCommands().join("\n");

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
    .filter((line) => !/^(PRIMARY|UNIQUE|CONSTRAINT|FOREIGN|CHECK)\b/i.test(line))
    .map((line) => line.split(/\s+/)[0].replace(/,$/, ""))
    .filter(Boolean)
    .sort();
}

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
    expect(ddl).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS qr_codes_sub_merchant_no_idx/i);
  });

  it("creates the one-merchant-per-user unique index", () => {
    expect(ddl).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS qr_merchants_user_idx/i);
    expect(ddl).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS qr_merchants_merchant_no_idx/i);
  });

  it("is idempotent — every statement can run on an existing database", () => {
    for (const stmt of qrCommands()) {
      expect(stmt).toMatch(/IF NOT EXISTS/i);
    }
  });
});
