/**
 * Tenant isolation proof.
 *
 * Prompt §6 and §25 require that merchant A can never reach merchant B's data,
 * and that the enforcement is server-side rather than a frontend filter. The
 * instruction was explicit: prove the row-level-security behaviour with
 * automated tests before relying on it.
 *
 * So these tests do not check that the application remembers to add
 * `WHERE business_id = ?`. They check that the DATABASE refuses, with the
 * application's own connection role, even when the query deliberately omits the
 * filter or names another tenant's primary key directly. That is the difference
 * between an application bug being a bug and an application bug being a breach.
 *
 * Every assertion runs through `asTenant`, which switches to `collect_app` and
 * sets `app.business_id` with SET LOCAL — exactly what a request does.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type TestDatabase,
  captureError,
  createTestDatabase,
  seedBusiness,
} from "./support/database.js";

let database: TestDatabase;
let alice: number;
let bob: number;

beforeAll(async () => {
  database = await createTestDatabase();
  alice = await seedBusiness(database, { legalName: "Alice Retail Ltd" });
  bob = await seedBusiness(database, { legalName: "Bob Logistics Ltd" });

  // Seed one payment per merchant, as the platform/service role would.
  for (const [businessId, reference] of [
    [alice, "SHARED-REF-001"],
    [bob, "SHARED-REF-001"],
  ] as const) {
    await database.query(
      `INSERT INTO collect.payments
         (public_id, business_id, environment, reference, amount_minor, currency, status)
       VALUES ($1, $2, 'sandbox', $3, 250000, 'NGN', 'initialized')`,
      [`pay_${businessId}_1`, businessId, reference],
    );
  }
}, 60_000);

afterAll(async () => {
  await database?.close();
});

describe("reads", () => {
  it("shows a merchant only its own rows on an unfiltered query", async () => {
    // The query has NO WHERE clause. This is the case that must not leak.
    const rows = await database.asTenant(alice, (tx) =>
      tx.query<{ business_id: string }>(`SELECT business_id FROM collect.payments`),
    );
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.business_id)).toBe(alice);
  });

  it("returns nothing for another merchant's row addressed by primary key", async () => {
    // The IDOR case: the attacker knows the id and asks for it directly.
    const bobPayment = await database.query<{ id: string }>(
      `SELECT id FROM collect.payments WHERE business_id = $1`,
      [bob],
    );
    const rows = await database.asTenant(alice, (tx) =>
      tx.query(`SELECT id FROM collect.payments WHERE id = $1`, [bobPayment[0]!.id]),
    );
    expect(rows).toEqual([]);
  });

  it("returns nothing when tenant scope was never set", async () => {
    // The dangerous failure mode: a code path that forgot to establish scope.
    // `current_setting(..., true)` yields the empty string, and NULLIF turns it
    // into NULL so the policy predicate is NULL rather than raising a cast
    // error that would abort the transaction. Fail-closed and clean.
    const rows = await database.asTenant(null, (tx) =>
      tx.query(`SELECT id FROM collect.payments`),
    );
    expect(rows).toEqual([]);
  });

  it("returns nothing when a business is declared but no environment is", async () => {
    /*
     * Half-declared scope is refused as firmly as no scope at all.
     *
     * This assertion exists because the change that introduced it broke eight
     * previously-passing tests, which was the useful part: those tests declared
     * only a business, and under the old policy they saw payments. Under the
     * current one they see nothing, because sandbox and production rows share
     * every table and a query that has not said which it wants must not get
     * either. That is prompt §14 enforced by the database rather than by
     * remembering to write a predicate.
     */
    const rows = await database.asTenantWithoutEnvironment(alice, (tx) =>
      tx.query(`SELECT id FROM collect.payments`),
    );
    expect(rows).toEqual([]);
  });

  it("still exposes tables that legitimately span environments without one declared", async () => {
    // Identity is not environment-specific, so `business_users` carries no
    // environment column and its policy omits the predicate. Otherwise a team
    // list would vanish whenever the environment was not stated.
    const rows = await database.asTenantWithoutEnvironment(alice, (tx) =>
      tx.query(`SELECT email FROM collect.business_users`),
    );
    expect(rows).toHaveLength(1);
  });

  it("cannot widen its own scope with an OR in the WHERE clause", async () => {
    const rows = await database.asTenant(alice, (tx) =>
      tx.query(
        `SELECT business_id FROM collect.payments WHERE business_id = $1 OR business_id = $2`,
        [alice, bob],
      ),
    );
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.business_id)).toBe(alice);
  });

  it("cannot count another merchant's rows, so existence does not leak", async () => {
    // A count is the classic side channel: 404 vs 403 is pointless if COUNT(*)
    // still reveals that something is there.
    const rows = await database.asTenant(alice, (tx) =>
      tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM collect.payments`),
    );
    expect(rows[0]!.count).toBe(1);
  });

  it("cannot reach another merchant's rows through a join", async () => {
    const rows = await database.asTenant(alice, (tx) =>
      tx.query(
        `SELECT p.id FROM collect.payments p
           JOIN collect.businesses b ON b.id = p.business_id`,
      ),
    );
    expect(rows).toHaveLength(1);
  });

  it("sees only its own business row", async () => {
    // `businesses` is scoped on its own primary key rather than a business_id
    // column, so it is worth asserting separately.
    const rows = await database.asTenant(alice, (tx) =>
      tx.query<{ legal_name: string }>(`SELECT legal_name FROM collect.businesses`),
    );
    expect(rows).toEqual([{ legal_name: "Alice Retail Ltd" }]);
  });

  it("is refused outright on platform-only tables, not merely given zero rows", async () => {
    // Reference data reaches merchants through the API, which reads it with the
    // service role and scopes the response — never by direct tenant access.
    //
    // The privilege is revoked rather than left policy-less on purpose. Zero
    // rows would be safe but indistinguishable from "nothing is configured",
    // which sends whoever debugs it to the wrong place. A privilege error names
    // the table and the role.
    for (const table of ["currency_config", "provider_webhook_events", "reconciliation_runs"]) {
      const result = await captureError(() =>
        database.asTenant(alice, (tx) => tx.query(`SELECT * FROM collect.${table}`)),
      );
      expect(result.code, `${table} should be a privilege error`).toBe("42501");
    }
  });
});

describe("writes", () => {
  it("cannot update another merchant's row", async () => {
    const affected = await database.asTenant(alice, (tx) =>
      tx.affected(
        `UPDATE collect.payments SET description = 'tampered' WHERE business_id = $1`,
        [bob],
      ),
    );
    expect(affected).toBe(0);

    // And confirm from the platform view that nothing actually changed.
    const rows = await database.query<{ description: string | null }>(
      `SELECT description FROM collect.payments WHERE business_id = $1`,
      [bob],
    );
    expect(rows[0]!.description).toBeNull();
  });

  it("cannot delete another merchant's row", async () => {
    const affected = await database.asTenant(alice, (tx) =>
      tx.affected(`DELETE FROM collect.payments WHERE business_id = $1`, [bob]),
    );
    expect(affected).toBe(0);

    const rows = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM collect.payments WHERE business_id = $1`,
      [bob],
    );
    expect(rows[0]!.count).toBe(1);
  });

  it("cannot insert a row belonging to another merchant", async () => {
    // This is what WITH CHECK exists for. Without it the insert succeeds and
    // one merchant can plant rows in another's account.
    const result = await captureError(() =>
      database.asTenant(alice, (tx) =>
        tx.query(
          `INSERT INTO collect.payments
             (public_id, business_id, environment, reference, amount_minor, currency, status)
           VALUES ('pay_forged', $1, 'sandbox', 'FORGED-001', 100, 'NGN', 'initialized')`,
          [bob],
        ),
      ),
    );
    expect(result.code).toBe("42501");
    expect(result.message).toMatch(/row-level security/i);
  });

  it("cannot reassign its own row to another merchant", async () => {
    // Privilege escalation by mutation: take a row you legitimately own and
    // hand it to someone else, or to yourself from someone else.
    const result = await captureError(() =>
      database.asTenant(alice, (tx) =>
        tx.query(`UPDATE collect.payments SET business_id = $1 WHERE business_id = $2`, [
          bob,
          alice,
        ]),
      ),
    );
    expect(result.code).toBe("42501");
  });

  it("can insert and read back its own row", async () => {
    // The control case: isolation must not be achieved by breaking the product.
    await database.asTenant(alice, (tx) =>
      tx.query(
        `INSERT INTO collect.payments
           (public_id, business_id, environment, reference, amount_minor, currency, status)
         VALUES ('pay_alice_own', $1, 'sandbox', 'ALICE-OWN-001', 500, 'NGN', 'initialized')`,
        [alice],
      ),
    );
    const rows = await database.asTenant(alice, (tx) =>
      tx.query(`SELECT id FROM collect.payments WHERE reference = 'ALICE-OWN-001'`),
    );
    expect(rows).toHaveLength(1);
  });
});

describe("the service role", () => {
  it("spans tenants, because inbound webhooks have no tenant context yet", async () => {
    // An inbound provider webhook arrives with no idea which merchant it
    // belongs to; attribution is the whole job. So background work needs a role
    // that can see across tenants, and that role is explicit and separate.
    const rows = await database.asService((tx) =>
      tx.query(`SELECT business_id FROM collect.payments`),
    );
    expect(rows.length).toBeGreaterThanOrEqual(3);
  });

  it("can read platform-only tables", async () => {
    const rows = await database.asService((tx) =>
      tx.query(`SELECT currency FROM collect.currency_config`),
    );
    expect(rows).toHaveLength(4);
  });
});

describe("scope leakage", () => {
  it("does not carry tenant scope across transactions on the same connection", async () => {
    // Connections are pooled, so a leaked SET would hand one merchant's scope to
    // the next request. SET LOCAL is transaction-scoped; this asserts it.
    await database.asTenant(alice, (tx) => tx.query(`SELECT 1`));
    const leaked = await database.query<{ scope: string | null }>(
      `SELECT NULLIF(current_setting('app.business_id', true), '') AS scope`,
    );
    expect(leaked[0]!.scope).toBeNull();
  });

  it("isolates two tenants used back to back", async () => {
    const aliceRows = await database.asTenant(alice, (tx) =>
      tx.query<{ business_id: string }>(`SELECT business_id FROM collect.payments`),
    );
    const bobRows = await database.asTenant(bob, (tx) =>
      tx.query<{ business_id: string }>(`SELECT business_id FROM collect.payments`),
    );
    expect(new Set(aliceRows.map((r) => Number(r.business_id)))).toEqual(new Set([alice]));
    expect(new Set(bobRows.map((r) => Number(r.business_id)))).toEqual(new Set([bob]));
  });
});
