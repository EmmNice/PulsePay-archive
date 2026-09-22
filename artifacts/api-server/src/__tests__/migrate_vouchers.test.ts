/**
 * The voucher migration.
 *
 * Asserted as SQL strings rather than by running them, which is why `voucherCommands()` is exported
 * separately from its runner. The point is not that Postgres accepts the DDL — it is that the DDL says
 * what the Drizzle model says, and that it is safe to run on every boot against a database where it
 * has already run.
 *
 * The class of bug this catches has bitten this repo: a table declared in the schema but absent from a
 * migration exists in every developer's type checker and in nobody's production database. For vouchers
 * the consequence is the worst available shape — wallet debited, gift card bought at the provider, and
 * the code arriving into a table that cannot store it.
 */
import { describe, it, expect } from "vitest";

/*
 * The migration module imports `pool` at load time, which demands a connection string. Stubbed with an
 * address nothing ever dials: these tests assert over the SQL as text and never open a socket.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { voucherCommands } = await import("../migrate_vouchers");
const { voucherOrders, VOUCHER_ORDER_STATUSES } = await import("@workspace/db");

const commands = voucherCommands();
const sql = commands.join("\n");

describe("idempotency", () => {
  it("guards every statement so a re-run is a no-op", () => {
    /*
     * This runs on EVERY boot. A bare CREATE TABLE or CREATE INDEX would throw on the second deploy,
     * and because this migration is deliberately non-fatal the throw would silently cost the voucher
     * table for the life of that container — leaving a deployment that looks healthy and cannot sell.
     */
    for (const command of commands) {
      const trimmed = command.trim();
      const guarded =
        /CREATE TABLE IF NOT EXISTS/i.test(trimmed) ||
        /CREATE (UNIQUE )?INDEX IF NOT EXISTS/i.test(trimmed) ||
        /ADD COLUMN IF NOT EXISTS/i.test(trimmed) ||
        /^COMMENT ON/i.test(trimmed) ||
        // Constraints: Postgres has no ADD CONSTRAINT IF NOT EXISTS, so they are wrapped in a
        // pg_constraint existence check instead.
        /IF NOT EXISTS \(SELECT 1 FROM pg_constraint/i.test(trimmed);
      expect(guarded, `unguarded statement:\n${trimmed.slice(0, 160)}`).toBe(true);
    }
  });

  it("adds each constraint through a pg_constraint check rather than a swallowed error", () => {
    /*
     * Catching the duplicate-object error would also swallow the case where the constraint failed
     * because existing data violates it — the one case somebody has to hear about.
     */
    const constraintStatements = commands.filter((c) => /ADD CONSTRAINT/i.test(c));
    expect(constraintStatements.length).toBeGreaterThanOrEqual(3);
    for (const c of constraintStatements) {
      expect(c).toMatch(/IF NOT EXISTS \(SELECT 1 FROM pg_constraint WHERE conname = '[a-z_]+'\)/i);
    }
  });
});

describe("the DDL matches the Drizzle model", () => {
  it("creates a column for every column the model declares", () => {
    /*
     * The parity check that makes the two definitions one. Read from the model rather than listed by
     * hand, so adding a column to the schema without adding it here fails instead of drifting.
     */
    const modelColumns = Object.values(voucherOrders).flatMap((c: any) =>
      c && typeof c === "object" && typeof c.name === "string" ? [c.name] : [],
    );
    expect(modelColumns.length).toBeGreaterThan(20);
    for (const column of modelColumns) {
      expect(sql, `column missing from the migration: ${column}`).toContain(column);
    }
  });

  it("constrains status to exactly the statuses the model defines", () => {
    // A typo'd status is a row no sweep will ever pick up again — a pending voucher that silently
    // stops being reconciled. So the database refuses it rather than trusting every writer.
    for (const status of VOUCHER_ORDER_STATUSES) {
      expect(sql).toContain(`'${status}'`);
    }
    expect(sql).toMatch(/CHECK \(status IN \(/i);
  });
});

describe("the double-charge guards are in the database, not only in the middleware", () => {
  it("makes the provider reference unique", () => {
    // A reference is minted once and persisted before the order call. Uniqueness turns an accidental
    // re-order against the same reference into a failed insert rather than a second charge.
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS voucher_orders_provider_reference_idx ON voucher_orders \(provider_reference\)/i,
    );
  });

  it("allows only one voucher order per ledger row", () => {
    /*
     * The last line of defence behind the idempotency middleware: if a retry ever slipped past it,
     * this turns a double purchase into a failed insert instead of two gift cards for one payment.
     */
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS voucher_orders_transaction_idx ON voucher_orders \(transaction_id\)/i,
    );
  });
});

describe("the constraints make the dangerous states unrepresentable", () => {
  it("refuses an 'issued' voucher that carries no code", () => {
    /*
     * This is what makes the classifier's caution enforceable at rest. `suregifts.ts` treats
     * "COMPLETED with no voucher code" as INDETERMINATE; this makes it impossible to persist the
     * contradiction even if a later code path decides to trust the status word. A customer whose
     * voucher reads "issued" with nothing in it has been charged for an empty box.
     */
    expect(sql).toMatch(/CHECK \(status <> 'issued' OR voucher_code_encrypted IS NOT NULL\)/i);
  });

  it("refuses non-positive money", () => {
    expect(sql).toMatch(/CHECK \(face_value > 0 AND amount_paid > 0\)/i);
  });
});

describe("the sweep index supports the reconciler it exists for", () => {
  it("orders unresolved rows by least-recently-requeried, nulls first", () => {
    /*
     * `NULLS FIRST` so a row that has never been requeried is picked up before one that has.
     * Without it a backlog would starve exactly the newest pending orders — the ones a customer is
     * actually waiting on.
     */
    expect(sql).toMatch(/voucher_orders_sweep_idx ON voucher_orders \(status, last_requery_at NULLS FIRST\)/i);
  });
});

describe("the database documents its own secrets", () => {
  it("marks both halves of the bearer instrument as such", () => {
    /*
     * Written for whoever opens this table during an incident with no access to the source. A reader
     * who does not know these are spendable is a reader who might select them into a support export.
     */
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
    // Support needs something safe to quote. Having nothing is how plaintext codes end up in tickets.
    const comment = commands.find((c) => c.includes("voucher_orders.voucher_serial"));
    expect(comment).toBeTruthy();
    expect(comment).toMatch(/without being able to spend it/i);
  });

  it("warns that the provider's order number is not customer-facing", () => {
    // White label: their order id identifies us to them, and means nothing to a customer.
    const comment = commands.find((c) => c.includes("voucher_orders.provider_order_number"));
    expect(comment).toMatch(/never shown to a customer/i);
  });
});


describe("columns added after the table was already deployed", () => {
  /*
   * ## The failure this prevents
   *
   * `CREATE TABLE IF NOT EXISTS` is a NO-OP against a table that already exists — and this table
   * already exists in production. So a column added only to the `CREATE TABLE` body would appear on
   * every freshly created database and on none of the deployed ones.
   *
   * That divergence is invisible until something writes the column, at which point production alone
   * fails while every test environment and every local database is fine. For a voucher row, "insert
   * failed in production only" means the customer was debited and the code has nowhere to go.
   *
   * Hence: any column introduced after the initial ship needs its own `ALTER TABLE … ADD COLUMN IF
   * NOT EXISTS`. The column-parity test above is satisfied by the `CREATE TABLE` body alone, so it
   * cannot catch this.
   */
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
    /*
     * Zero is a fully-redeemed gift card — the normal end of its life — so the positive-money
     * constraint the other columns share would be wrong here. Negative would mean more was spent than
     * the card ever held.
     */
    const sql = voucherCommands().join("\n");
    expect(sql).toMatch(/balance IS NULL OR balance >= 0/i);
    expect(sql).not.toMatch(/CHECK \(balance > 0\)/i);
  });

  it("keeps our cost positive when it is known", () => {
    // A zero cost to us would mean a free voucher, which is a reconciliation bug with a plausible face.
    expect(voucherCommands().join("\n")).toMatch(
      /provider_amount_due IS NULL OR provider_amount_due > 0/i,
    );
  });

  it("does not fold the later columns into the original amounts constraint", () => {
    /*
     * Adding them to `voucher_orders_amounts_chk` would mean altering an existing constraint, which
     * Postgres cannot do in place — it would have to be dropped and recreated, and a dropped
     * constraint on a money table is a window where bad rows can land.
     */
    const amounts = voucherCommands().find((c) => c.includes("voucher_orders_amounts_chk"));
    expect(amounts).toBeTruthy();
    expect(amounts).not.toContain("balance");
    expect(amounts).not.toContain("provider_amount_due");
  });
});
