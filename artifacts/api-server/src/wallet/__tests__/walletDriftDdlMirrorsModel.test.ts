import { describe, it, expect } from "vitest";
import { getTableColumns } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { walletBalanceDrift } = await import("@workspace/db");
const { WALLET_DRIFT_DDL } = await import("../../migrate_wallet_drift.js");

function modelColumnNames(): string[] {
  return Object.values(getTableColumns(walletBalanceDrift)).map((c: any) => c.name);
}

function ddlColumnNames(): string[] {
  const createTable = WALLET_DRIFT_DDL.find((s) => /CREATE TABLE/i.test(s)) ?? "";
  const body = createTable.slice(createTable.indexOf("(") + 1, createTable.lastIndexOf(")"));
  const names: string[] = [];
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const first = line.split(/\s+/)[0].replace(/[(),]/g, "");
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
