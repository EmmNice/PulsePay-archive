import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { CONSTRAINTS, addConstraintSql, violationCountSql, violatingValuesSql } = await import(
  "../migrate_wallet_integrity.js"
);

function routesCode(): string {
  const src = fs.readFileSync(path.join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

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
    for (const route of ["approve-refund", "reject-refund"]) {
      const line = registrationOf("post", `/api/admin/transfers/:id/${route}`);
      expect(line).toContain("isAdminMiddleware");
      expect(line).toContain("isFinanceAdminMiddleware");
      expect(line).toContain('requirePermission("refunds.approve")');
    }
  });

  it("derives the key, because no admin console sends an Idempotency-Key header", () => {
    const idem = fs.readFileSync(path.join(import.meta.dirname, "..", "idempotency.ts"), "utf8");
    expect(idem).toContain("const DERIVED_KEY_TTL_MS = 120_000;");
    expect(idem).toMatch(/if \(derived && age >= DERIVED_KEY_TTL_MS\)/);
  });
});

const client = new PGlite();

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
    for (const bad of ["processing", "reversed", "Pending", "PENDING", "", "success"]) {
      await expect(
        client.query(`INSERT INTO bank_transfers (status) VALUES ($1)`, [bad]),
      ).rejects.toThrow();
    }
  });

  it("refuses an UPDATE into an unknown state, not only an INSERT", async () => {
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO bank_transfers (status) VALUES ('pending') RETURNING id`,
    );
    const id = rows[0]!.id;
    await expect(
      client.query(`UPDATE bank_transfers SET status = 'settled' WHERE id = $1`, [id]),
    ).rejects.toThrow();
    await client.query(`UPDATE bank_transfers SET status = 'completed' WHERE id = $1`, [id]);
  });
});

describe("bank_transfers.refund_status", () => {
  it("accepts NULL, which is what most transfers are", async () => {
    await client.query(`INSERT INTO bank_transfers (status, refund_status) VALUES ('completed', NULL)`);
    await client.query(`INSERT INTO bank_transfers (status) VALUES ('completed')`);
  });

  it("does not report the NULL majority as a violation", async () => {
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
    await client.exec(`
      CREATE TABLE null_probe (id serial PRIMARY KEY, state text);
    `);
    await client.query(`INSERT INTO null_probe (state) VALUES (NULL), ('ok')`);
    const nullable = { table: "null_probe", name: "x", check: "state IN ('ok')", reason: "", reportColumn: "state" };

    const { rows: correct } = await client.query<{ n: number }>(violationCountSql(nullable));
    expect(correct[0]!.n).toBe(1);

    const { rows: oldForm } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM null_probe WHERE NOT (state IN ('ok'))`,
    );
    expect(oldForm[0]!.n).toBe(0);
  });

  it("reports the offending VALUES, not just a count", async () => {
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
    expect(statusConstraint.reportColumn).toBe("status");
    expect(refundStatusConstraint.reportColumn).toBe("refund_status");
  });
});
