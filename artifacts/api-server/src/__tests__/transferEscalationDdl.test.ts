import { describe, it, expect } from "vitest";
import { getTableColumns } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { bankTransfers } = await import("@workspace/db");
const { TRANSFER_ESCALATION_DDL } = await import("../migrate_transfer_escalation.js");

const joined = TRANSFER_ESCALATION_DDL.join("\n");

/*
 * Nothing keeps the model and the migration in step. A column added only to `schema.ts` typechecks
 * and then fails at runtime, and here that means the reconciler throws while recording a stuck
 * transfer.
 */
describe("bank_transfers.stuck_escalated_at migration", () => {
  it("the model declares the column the reconciler writes", () => {
    const columns = Object.values(getTableColumns(bankTransfers)).map((c: any) => c.name);
    expect(columns).toContain("stuck_escalated_at");
  });

  it("the DDL adds that same column", () => {
    expect(joined).toMatch(/ALTER TABLE bank_transfers\s+ADD COLUMN IF NOT EXISTS stuck_escalated_at timestamp/);
  });

  it("is nullable, because NULL is the honest record for a transfer never escalated", () => {
    // A NOT NULL default would make every historical pending transfer look already raised and
    // suppress its first real alert.
    expect(joined).not.toMatch(/stuck_escalated_at[^\n]*NOT NULL/i);
    expect(joined).not.toMatch(/stuck_escalated_at[^\n]*DEFAULT/i);
  });

  it("is re-runnable, because boot migrations run on every start", () => {
    for (const statement of TRANSFER_ESCALATION_DDL) {
      expect(statement).toMatch(/IF NOT EXISTS/i);
    }
  });

  it("indexes only the rows the reconciler still has to raise", () => {
    // Partial, because once escalated a row is never re-read by this query.
    expect(joined).toMatch(/CREATE INDEX IF NOT EXISTS[^;]*bank_transfers[^;]*WHERE stuck_escalated_at IS NULL/s);
  });
});
