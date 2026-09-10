/**
 * The `wallet_balance_drift` migration DDL must mirror the drizzle model.
 *
 * The repository keeps a hand-written `CREATE TABLE` alongside the drizzle table on purpose —
 * so a divergence fails here, in a test, rather than at runtime when a column the code writes
 * does not exist. This asserts every column on the model appears in the DDL, and vice versa.
 */
import { describe, it, expect } from "vitest";
import { getTableColumns } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { walletBalanceDrift } = await import("@workspace/db");
const { WALLET_DRIFT_DDL } = await import("../../migrate_wallet_drift.js");

/** The snake_case DB column names the drizzle model declares. */
function modelColumnNames(): string[] {
  return Object.values(getTableColumns(walletBalanceDrift)).map((c: any) => c.name);
}

/** The column names inside the `CREATE TABLE` statement of the DDL. */
function ddlColumnNames(): string[] {
  const createTable = WALLET_DRIFT_DDL.find((s) => /CREATE TABLE/i.test(s)) ?? "";
  const body = createTable.slice(createTable.indexOf("(") + 1, createTable.lastIndexOf(")"));
  const names: string[] = [];
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const first = line.split(/\s+/)[0].replace(/[(),]/g, "");
    // Skip the PRIMARY KEY continuation and anything that is not a bare column name.
    if (/^[a-z_]+$/.test(first)) names.push(first);
  }
  return names;
}

describe("wallet_balance_drift DDL and model agree", () => {
  it("every model column exists in the DDL", () => {
    const ddl = new Set(ddlColumnNames());
    for (const col of modelColumnNames()) {
      expect(ddl.has(col), `DDL is missing column "${col}"`).toBe(true);
    }
  });

  it("every DDL column exists on the model", () => {
    const model = new Set(modelColumnNames());
    for (const col of ddlColumnNames()) {
      expect(model.has(col), `model is missing column "${col}"`).toBe(true);
    }
  });

  it("declares the one-open-incident-per-wallet unique index", () => {
    const joined = WALLET_DRIFT_DDL.join("\n");
    expect(joined).toMatch(/CREATE UNIQUE INDEX[^;]*wallet_balance_drift[^;]*\(wallet_id\)[^;]*WHERE status = 'OPEN'/s);
  });
});
