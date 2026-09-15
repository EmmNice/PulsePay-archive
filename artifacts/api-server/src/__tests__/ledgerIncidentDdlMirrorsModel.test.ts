/**
 * The `ledger_verification_incident` migration DDL must mirror the drizzle model.
 *
 * The repository keeps a hand-written `CREATE TABLE` alongside the drizzle table on purpose — so a
 * divergence fails here, in a test, rather than at runtime when a column the sweep writes does not
 * exist. Directly modelled on `wallet/__tests__/walletDriftDdlMirrorsModel.test.ts`.
 */
import { describe, it, expect } from "vitest";
import { getTableColumns } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { ledgerVerificationIncident } = await import("@workspace/db");
const { LEDGER_INCIDENT_DDL } = await import("../migrate_ledger_incidents.js");

/** The snake_case DB column names the drizzle model declares. */
function modelColumnNames(): string[] {
  return Object.values(getTableColumns(ledgerVerificationIncident)).map((c: any) => c.name);
}

/** The column names inside the `CREATE TABLE` statement of the DDL. */
function ddlColumnNames(): string[] {
  const createTable = LEDGER_INCIDENT_DDL.find((s) => /CREATE TABLE/i.test(s)) ?? "";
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

describe("ledger_verification_incident DDL and model agree", () => {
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

  it("declares the one-open-incident-per-kind unique index", () => {
    /*
     * This index is what makes the sweep safe to run on every replica: without it, N instances
     * finding the same discrepancy would each open an incident and each raise an alert.
     */
    const joined = LEDGER_INCIDENT_DDL.join("\n");
    expect(joined).toMatch(
      /CREATE UNIQUE INDEX[^;]*ledger_verification_incident[^;]*\(kind\)[^;]*WHERE status = 'OPEN'/s,
    );
  });
});
