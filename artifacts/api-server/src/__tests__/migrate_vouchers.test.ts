import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { voucherCommands } = await import("../migrate_vouchers");
const { voucherOrders, VOUCHER_ORDER_STATUSES } = await import("@workspace/db");

const commands = voucherCommands();
const sql = commands.join("\n");

describe("idempotency", () => {
  it("guards every statement so a re-run is a no-op", () => {
    for (const command of commands) {
      const trimmed = command.trim();
      const guarded =
        /CREATE TABLE IF NOT EXISTS/i.test(trimmed) ||
        /CREATE (UNIQUE )?INDEX IF NOT EXISTS/i.test(trimmed) ||
        /ADD COLUMN IF NOT EXISTS/i.test(trimmed) ||
        /^COMMENT ON/i.test(trimmed) ||
        /IF NOT EXISTS \(SELECT 1 FROM pg_constraint/i.test(trimmed);
      expect(guarded, `unguarded statement:\n${trimmed.slice(0, 160)}`).toBe(true);
    }
  });

  it("adds each constraint through a pg_constraint check rather than a swallowed error", () => {
    const constraintStatements = commands.filter((c) => /ADD CONSTRAINT/i.test(c));
    expect(constraintStatements.length).toBeGreaterThanOrEqual(3);
    for (const c of constraintStatements) {
      expect(c).toMatch(/IF NOT EXISTS \(SELECT 1 FROM pg_constraint WHERE conname = '[a-z_]+'\)/i);
    }
  });
});

describe("the DDL matches the Drizzle model", () => {
  it("creates a column for every column the model declares", () => {
    const modelColumns = Object.values(voucherOrders).flatMap((c: any) =>
      c && typeof c === "object" && typeof c.name === "string" ? [c.name] : [],
    );
    expect(modelColumns.length).toBeGreaterThan(20);
    for (const column of modelColumns) {
      expect(sql, `column missing from the migration: ${column}`).toContain(column);
    }
  });

  it("constrains status to exactly the statuses the model defines", () => {
    for (const status of VOUCHER_ORDER_STATUSES) {
      expect(sql).toContain(`'${status}'`);
    }
    expect(sql).toMatch(/CHECK \(status IN \(/i);
  });
});

describe("the double-charge guards are in the database, not only in the middleware", () => {
  it("makes the provider reference unique", () => {
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS voucher_orders_provider_reference_idx ON voucher_orders \(provider_reference\)/i,
    );
  });

  it("allows only one voucher order per ledger row", () => {
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS voucher_orders_transaction_idx ON voucher_orders \(transaction_id\)/i,
    );
  });
});

describe("the constraints make the dangerous states unrepresentable", () => {
  it("refuses an 'issued' voucher that carries no code", () => {
    expect(sql).toMatch(/CHECK \(status <> 'issued' OR voucher_code_encrypted IS NOT NULL\)/i);
  });

  it("refuses non-positive money", () => {
    expect(sql).toMatch(/CHECK \(face_value > 0 AND amount_paid > 0\)/i);
  });
});

describe("the sweep index supports the reconciler it exists for", () => {
  it("orders unresolved rows by least-recently-requeried, nulls first", () => {
    expect(sql).toMatch(/voucher_orders_sweep_idx ON voucher_orders \(status, last_requery_at NULLS FIRST\)/i);
  });
});

describe("the database documents its own secrets", () => {
  it("marks both halves of the bearer instrument as such", () => {
    for (const column of ["voucher_code_encrypted", "voucher_pin_encrypted"]) {
      const comment = commands.find(
        (c) => /^COMMENT ON COLUMN/i.test(c.trim()) && c.includes(column),
      );
      expect(comment, `no COMMENT ON for ${column}`).toBeTruthy();
      expect(comment).toMatch(/BEARER SECRET/);
      expect(comment).toMatch(/encryptPii/);
    }
  });

  it("explains why the serial is NOT encrypted", () => {
    const comment = commands.find((c) => c.includes("voucher_orders.voucher_serial"));
    expect(comment).toBeTruthy();
    expect(comment).toMatch(/without being able to spend it/i);
  });

  it("warns that the provider's order number is not customer-facing", () => {
    const comment = commands.find((c) => c.includes("voucher_orders.provider_order_number"));
    expect(comment).toMatch(/never shown to a customer/i);
  });
});

describe("columns added after the table was already deployed", () => {
  const LATER_COLUMNS = ["provider_amount_due", "balance", "balance_updated_at"] as const;

  it.each(LATER_COLUMNS)("adds %s with an idempotent ALTER, not only in CREATE TABLE", (column) => {
    const alters = voucherCommands().filter(
      (c) => /ALTER TABLE\s+voucher_orders\s+ADD COLUMN IF NOT EXISTS/i.test(c) && c.includes(column),
    );
    expect(
      alters.length,
      `${column} has no 'ALTER TABLE … ADD COLUMN IF NOT EXISTS' — it would be missing from the ` +
        `already-deployed table, and production would be the only place that breaks`,
    ).toBeGreaterThan(0);
  });

  it("also declares them in CREATE TABLE, so a fresh database does not need the ALTERs to matter", () => {
    const create = voucherCommands().find((c) => /CREATE TABLE IF NOT EXISTS voucher_orders/i.test(c));
    expect(create).toBeTruthy();
    for (const column of LATER_COLUMNS) {
      expect(create, `${column} missing from CREATE TABLE`).toContain(column);
    }
  });

  it("allows a zero balance but not a negative one", () => {
    const sql = voucherCommands().join("\n");
    expect(sql).toMatch(/balance IS NULL OR balance >= 0/i);
    expect(sql).not.toMatch(/CHECK \(balance > 0\)/i);
  });

  it("keeps our cost positive when it is known", () => {
    expect(voucherCommands().join("\n")).toMatch(
      /provider_amount_due IS NULL OR provider_amount_due > 0/i,
    );
  });

  it("does not fold the later columns into the original amounts constraint", () => {
    const amounts = voucherCommands().find((c) => c.includes("voucher_orders_amounts_chk"));
    expect(amounts).toBeTruthy();
    expect(amounts).not.toContain("balance");
    expect(amounts).not.toContain("provider_amount_due");
  });
});
