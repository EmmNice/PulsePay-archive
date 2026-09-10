/**
 * Refund state, guarded at the edge and at the database.
 * ─────────────────────────────────────────────────────────────────────────────
 * P4 and P5 of the refund hardening, and the last two. P1 made the refund exactly-once, P3 made it
 * authorised by two people, P2 made it visible to the customer. These two remove the remaining ways
 * the WORKFLOW can be wrong while every individual operation is correct.
 *
 * ## P4 — idempotency at the route
 *
 * Said precisely, because it would be easy to oversell: this is not what stops a double refund. P1's
 * unique index and the `refund_status` check under a row lock do that, and they hold with or without
 * the middleware.
 *
 * What it fixes is what a person sees. A double-clicked Approve credits once — correctly — and then
 * answers the second click `409 This refund is not awaiting approval`. The operator has just been
 * told their refund did not happen, when it did, on a screen where the natural response to an
 * apparent failure is to try again or escalate a completed refund as broken.
 *
 * ## P5 — CHECK constraints on the two state columns
 *
 * `bank_transfers.status` and `refund_status` are free-text columns that decide whether money moves,
 * and neither had a constraint. `updateBankTransferStatus`'s own docblock said so: "Since
 * `bank_transfers.status` is free text with no CHECK constraint, the database would not have objected
 * either."
 *
 * The reason this is worth a constraint rather than careful code is that a bad value produces
 * SILENCE, not an error:
 *
 *   • an unexpected `refund_status` is not `'REQUESTED'`, so `approveTransferRefund` reads it as
 *     "not awaiting approval" and the refund becomes permanently unapprovable behind a plausible 409
 *   • an unexpected `status` is not `'pending'`, so the reconciler, the requery job and the pending
 *     queue all skip the row at once — a debited customer nothing will look at again
 */
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

/*
 * Set before the import below, not decoration. `migrate_wallet_integrity.ts` imports `pool` from
 * `db.ts`, which resolves a connection string at module load and throws without one — so a static
 * import of the constraint list would fail this file before a single test ran. Nothing here connects
 * to that pool; the SQL builders are pure and the assertions run against PGlite.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { CONSTRAINTS, addConstraintSql, violationCountSql, violatingValuesSql } = await import(
  "../migrate_wallet_integrity.js"
);

// ════════════════════════════════════════════════════════════════════════════
// P4. THE ROUTES CLAIM AN IDEMPOTENCY KEY
// ════════════════════════════════════════════════════════════════════════════

/** routes.ts with comments stripped. */
function routesCode(): string {
  const src = fs.readFileSync(path.join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");
  /*
   * Stripped first, and necessary here: the explanatory notes above both routes quote
   * `idempotent("refund.approve", ...)` and the scope names while explaining them, so an unstripped
   * search finds the prose and reports the wiring as present when it is not.
   */
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** One route's registration line — everything up to the handler. */
function registrationOf(method: string, routePath: string): string {
  const code = routesCode();
  const at = code.indexOf(`app.${method}("${routePath}"`);
  expect(at, `${method.toUpperCase()} ${routePath} is not registered`).toBeGreaterThan(-1);
  return code.slice(at, code.indexOf("\n", at));
}

describe("the refund routes are idempotent at the edge", () => {
  it("approving claims a key derived from the transfer id", () => {
    const line = registrationOf("post", "/api/admin/transfers/:id/approve-refund");
    expect(line).toContain('idempotent("refund.approve"');
    expect(line).toContain('fingerprintOf({ params: ["id"] })');
  });

  it("rejecting claims one too, because it closes a customer's claim", () => {
    const line = registrationOf("post", "/api/admin/transfers/:id/reject-refund");
    expect(line).toContain('idempotent("refund.reject"');
    expect(line).toContain('fingerprintOf({ params: ["id"] })');
  });

  it("uses DIFFERENT scopes for approve and reject", () => {
    /*
     * The failure a shared scope would cause: the key is derived from the transfer id, so an admin
     * who rejected a refund and then approved a re-requested one within the 120-second window would
     * be served a REPLAY OF THE REJECTION — the wrong answer, cached, on a money operation.
     */
    const approve = registrationOf("post", "/api/admin/transfers/:id/approve-refund");
    const reject = registrationOf("post", "/api/admin/transfers/:id/reject-refund");
    const scopeOf = (line: string) => line.match(/idempotent\("([^"]+)"/)?.[1];
    expect(scopeOf(approve)).toBe("refund.approve");
    expect(scopeOf(reject)).toBe("refund.reject");
    expect(scopeOf(approve)).not.toBe(scopeOf(reject));
  });

  it("claims the key AFTER the permission gates, so a 403 does not consume one", () => {
    for (const route of ["approve-refund", "reject-refund"]) {
      const line = registrationOf("post", `/api/admin/transfers/:id/${route}`);
      const permAt = line.indexOf('requirePermission("refunds.approve")');
      const idemAt = line.indexOf("idempotent(");
      expect(permAt, `${route} lost its permission gate`).toBeGreaterThan(-1);
      expect(idemAt, `${route} is not idempotent`).toBeGreaterThan(-1);
      expect(permAt, `${route} claims a key before checking permission`).toBeLessThan(idemAt);
    }
  });

  it("keeps every authorisation gate P3 added", () => {
    /*
     * Regression guard on the composition itself. Inserting middleware into a chain is exactly the
     * kind of edit that drops a neighbour, and the neighbours here are what make refunds four-eyed.
     */
    for (const route of ["approve-refund", "reject-refund"]) {
      const line = registrationOf("post", `/api/admin/transfers/:id/${route}`);
      expect(line).toContain("isAuthenticated");
      expect(line).toContain("isAdminMiddleware");
      expect(line).toContain("isFinanceAdminMiddleware");
      expect(line).toContain('requirePermission("refunds.approve")');
    }
  });

  it("derives the key, because no admin console sends an Idempotency-Key header", () => {
    /*
     * Which is what bounds the replay window to `DERIVED_KEY_TTL_MS`. That bound is the reason
     * deriving from the transfer id is safe at all: a refund legitimately rejected, re-requested and
     * approved days later must be a new operation, not a replay of the old one.
     */
    const idem = fs.readFileSync(path.join(import.meta.dirname, "..", "idempotency.ts"), "utf8");
    expect(idem).toContain("const DERIVED_KEY_TTL_MS = 120_000;");
    // And the derived key really is aged out rather than replayed forever.
    expect(idem).toMatch(/if \(derived && age >= DERIVED_KEY_TTL_MS\)/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// P5. THE DATABASE REFUSES AN UNKNOWN STATE
// ════════════════════════════════════════════════════════════════════════════

const client = new PGlite();

/** The two constraints under test, taken from the shipped list rather than restated. */
const statusConstraint = CONSTRAINTS.find((c) => c.name === "bank_transfers_status_is_known")!;
const refundStatusConstraint = CONSTRAINTS.find(
  (c) => c.name === "bank_transfers_refund_status_is_known",
)!;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE bank_transfers (
      id serial PRIMARY KEY,
      status text NOT NULL DEFAULT 'pending',
      refund_status text
    );
  `);
  await client.exec(addConstraintSql(statusConstraint));
  await client.exec(addConstraintSql(refundStatusConstraint));
});

describe("bank_transfers.status", () => {
  it("accepts the three states the workflow actually uses", async () => {
    for (const status of ["pending", "completed", "failed"]) {
      await client.query(`INSERT INTO bank_transfers (status) VALUES ($1)`, [status]);
    }
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM bank_transfers`,
    );
    expect(rows[0]!.n).toBe(3);
  });

  it("refuses anything else, including the near-misses", async () => {
    /*
     * `Pending` and `PENDING` are refused deliberately. A case variant is invisible to
     * `WHERE status = 'pending'` while looking correct to a human reading the row, which is the worst
     * combination available — the row is skipped by every reconciliation query and nobody scanning
     * the table would notice.
     */
    for (const bad of ["processing", "reversed", "Pending", "PENDING", "", "success"]) {
      await expect(
        client.query(`INSERT INTO bank_transfers (status) VALUES ($1)`, [bad]),
      ).rejects.toThrow();
    }
  });

  it("refuses an UPDATE into an unknown state, not only an INSERT", async () => {
    /*
     * The direction that matters more. Every real transition is an UPDATE, and
     * `updateBankTransferStatus` takes `status: string` — so an unchecked caller reaches the database
     * with whatever it was given.
     */
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO bank_transfers (status) VALUES ('pending') RETURNING id`,
    );
    const id = rows[0]!.id;
    await expect(
      client.query(`UPDATE bank_transfers SET status = 'settled' WHERE id = $1`, [id]),
    ).rejects.toThrow();
    // The legitimate transition still works.
    await client.query(`UPDATE bank_transfers SET status = 'completed' WHERE id = $1`, [id]);
  });
});

describe("bank_transfers.refund_status", () => {
  it("accepts NULL, which is what most transfers are", async () => {
    /*
     * NULL is the honest state for a transfer nobody has asked to refund, and it is the overwhelming
     * majority of the table. A constraint that forced a sentinel string here would have required
     * backfilling every historical row.
     */
    await client.query(`INSERT INTO bank_transfers (status, refund_status) VALUES ('completed', NULL)`);
    await client.query(`INSERT INTO bank_transfers (status) VALUES ('completed')`);
  });

  it("does not report the NULL majority as a violation", async () => {
    /*
     * The `refund_status IS NULL OR ...` clause is REDUNDANT for enforcement and load-bearing for
     * reporting, which is worth stating because it looks like belt-and-braces and is not.
     *
     * A Postgres CHECK passes unless it evaluates to FALSE, and `NULL IN ('REQUESTED', ...)` is NULL
     * — so `refund_status IN (...)` on its own already accepts a NULL row. Dropping the clause
     * changes nothing about which rows the database allows.
     *
     * It changes the REPORT. `violationCountSql` deliberately uses `IS NOT TRUE` so an unknown result
     * counts as a violation, matching what a VALIDATE would... which means without `IS NULL OR`,
     * every never-refunded transfer — very nearly the whole table — is counted, and the migration
     * logs `CRITICAL: 4213 row(s) violate` at every boot for a database that is entirely correct. An
     * alert that fires on healthy data is worse than no alert, because it trains the operator to
     * ignore the one time it means something.
     *
     * This is the assertion that a mutation run found missing: removing `IS NULL OR` left the whole
     * suite green.
     */
    await client.exec(`CREATE TABLE null_refunds (id serial PRIMARY KEY, refund_status text);`);
    await client.query(
      `INSERT INTO null_refunds (refund_status) VALUES (NULL), (NULL), ('REQUESTED'), (NULL)`,
    );
    const { rows } = await client.query<{ n: number }>(
      violationCountSql({ ...refundStatusConstraint, table: "null_refunds" }),
    );
    expect(rows[0]!.n).toBe(0);
  });

  it("accepts the three refund states", async () => {
    for (const rs of ["REQUESTED", "REFUNDED", "REJECTED"]) {
      await client.query(`INSERT INTO bank_transfers (status, refund_status) VALUES ('failed', $1)`, [
        rs,
      ]);
    }
  });

  it("refuses anything else, including lowercase", async () => {
    /*
     * `requested` in lowercase is the dangerous one: `approveTransferRefund` compares against
     * `'REQUESTED'` exactly, so the refund would be silently unapprovable — the endpoint answering
     * "not awaiting approval" about a refund that is, in fact, awaiting approval.
     */
    for (const bad of ["requested", "Requested", "APPROVED", "PENDING", "", "DONE"]) {
      await expect(
        client.query(`INSERT INTO bank_transfers (status, refund_status) VALUES ('failed', $1)`, [bad]),
      ).rejects.toThrow();
    }
  });
});

describe("the migration reports rather than rewrites", () => {
  it("uses NOT VALID, so a historical row cannot fail the deploy", () => {
    for (const c of [statusConstraint, refundStatusConstraint]) {
      expect(addConstraintSql(c)).toContain("NOT VALID");
    }
  });

  it("is idempotent, so a redeploy is a no-op", async () => {
    await client.exec(addConstraintSql(statusConstraint));
    await client.exec(addConstraintSql(refundStatusConstraint));
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_constraint WHERE conname = $1`,
      [statusConstraint.name],
    );
    expect(rows[0]!.n).toBe(1);
  });

  it("counts violations with IS NOT TRUE, so a NULL check does not read as compliant", async () => {
    /*
     * `WHERE NOT (check)`, which this was, misses rows where the check evaluates to NULL: `NOT NULL`
     * is NULL, which is not TRUE, so the row goes uncounted while Postgres would still reject it.
     * Demonstrated on a nullable column rather than asserted about the string, because the whole
     * point is the three-valued logic.
     */
    await client.exec(`
      CREATE TABLE null_probe (id serial PRIMARY KEY, state text);
    `);
    await client.query(`INSERT INTO null_probe (state) VALUES (NULL), ('ok')`);
    const nullable = { table: "null_probe", name: "x", check: "state IN ('ok')", reason: "", reportColumn: "state" };

    const { rows: correct } = await client.query<{ n: number }>(violationCountSql(nullable));
    expect(correct[0]!.n).toBe(1); // the NULL row IS a violation

    // The old form, for contrast: it reports zero.
    const { rows: oldForm } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM null_probe WHERE NOT (state IN ('ok'))`,
    );
    expect(oldForm[0]!.n).toBe(0);
  });

  it("reports the offending VALUES, not just a count", async () => {
    /*
     * Because the operator's next decision depends on which value it is — correct the rows, or widen
     * the constraint — and a bare count cannot tell them. It matters more than usual here: NOT VALID
     * skips the initial scan but is enforced on every later UPDATE, so a violating transfer row
     * cannot be settled or refunded until somebody looks at it.
     */
    const { rows } = await client.query<{ value: string | null }>(violatingValuesSql({
      table: "null_probe",
      name: "x",
      check: "state IN ('ok')",
      reason: "",
      reportColumn: "state",
    }));
    expect(rows.map((r) => r.value)).toEqual([null]);
  });

  it("names a report column on both refund-state constraints", () => {
    // Without one the runner falls back to a bare count, which is what this replaced.
    expect(statusConstraint.reportColumn).toBe("status");
    expect(refundStatusConstraint.reportColumn).toBe("refund_status");
  });
});
