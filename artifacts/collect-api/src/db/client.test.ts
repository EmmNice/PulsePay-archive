/**
 * Isolation proved through the application client.
 *
 * `tenant-isolation.test.ts` establishes that the *policies* work, using raw SQL.
 * This file establishes that the code which actually runs in production sets
 * scope correctly — that the two are not the same claim is the point. A perfect
 * policy set is worthless if `withTenant` forgets to declare the environment, and
 * hand-written test SQL that happens to set the right session variables would
 * never reveal it.
 */
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TenantScopeError } from "./client.js";
import { businessUsers, currencyConfig, payments } from "./schema/index.js";
import {
  type TestDatabase,
  captureError,
  createTestDatabase,
  seedBusiness,
} from "../__tests__/support/database.js";

let database: TestDatabase;
let alice: number;
let bob: number;

beforeAll(async () => {
  database = await createTestDatabase();
  alice = await seedBusiness(database, { legalName: "Alice Retail Ltd" });
  bob = await seedBusiness(database, { legalName: "Bob Logistics Ltd" });

  // Seeded as the platform would, across both environments and both merchants,
  // so every combination is available to the assertions below.
  const rows: [number, string, "sandbox" | "production", string][] = [
    [alice, "ALICE-SANDBOX", "sandbox", "pay_a_s"],
    [alice, "ALICE-LIVE", "production", "pay_a_p"],
    [bob, "BOB-SANDBOX", "sandbox", "pay_b_s"],
    [bob, "BOB-LIVE", "production", "pay_b_p"],
  ];
  for (const [businessId, reference, environment, publicId] of rows) {
    await database.query(
      `INSERT INTO collect.payments
         (public_id, business_id, environment, reference, amount_minor, currency, status)
       VALUES ($1, $2, $3, $4, 150000, 'NGN', 'initialized')`,
      [publicId, businessId, environment, reference],
    );
  }
}, 60_000);

afterAll(async () => {
  await database?.close();
});

const referencesFor = async (businessId: number, environment: "sandbox" | "production") =>
  database.collect.withTenant({ businessId, environment }, async (scope) => {
    // Deliberately unfiltered: no business_id, no environment. Whatever comes
    // back is what row-level security permitted.
    const found = await scope.tx.select({ reference: payments.reference }).from(payments);
    return found.map((r) => r.reference).sort();
  });

describe("tenant scoping through the client", () => {
  it("returns only the caller's own rows on a completely unfiltered query", async () => {
    expect(await referencesFor(alice, "sandbox")).toEqual(["ALICE-SANDBOX"]);
    expect(await referencesFor(bob, "sandbox")).toEqual(["BOB-SANDBOX"]);
  });

  it("cannot reach another merchant's row by primary key", async () => {
    const bobRow = await database.query<{ id: string }>(
      `SELECT id FROM collect.payments WHERE public_id = 'pay_b_s'`,
    );
    const found = await database.collect.withTenant(
      { businessId: alice, environment: "sandbox" },
      (scope) =>
        scope.tx
          .select({ reference: payments.reference })
          .from(payments)
          .where(eq(payments.id, Number(bobRow[0]!.id))),
    );
    expect(found).toEqual([]);
  });

  it("cannot insert a row belonging to another merchant", async () => {
    const result = await captureError(() =>
      database.collect.withTenant({ businessId: alice, environment: "sandbox" }, (scope) =>
        scope.tx.insert(payments).values({
          publicId: "pay_forged_client",
          businessId: bob,
          environment: "sandbox",
          reference: "FORGED",
          amountMinor: 100,
          currency: "NGN",
          meta: {},
        }),
      ),
    );
    expect(result.code).toBe("42501");
  });
});

describe("environment isolation", () => {
  it("hides production rows from a sandbox scope", async () => {
    // The reason environment moved into the policy. A sandbox API key reaching
    // live payments is exactly what prompt §14 forbids, and before this it was
    // prevented only by remembering to write the predicate.
    expect(await referencesFor(alice, "sandbox")).toEqual(["ALICE-SANDBOX"]);
    expect(await referencesFor(alice, "sandbox")).not.toContain("ALICE-LIVE");
  });

  it("hides sandbox rows from a production scope", async () => {
    expect(await referencesFor(alice, "production")).toEqual(["ALICE-LIVE"]);
  });

  it("refuses to write a row into the other environment", async () => {
    // WITH CHECK covers the environment dimension too, so a sandbox scope cannot
    // manufacture production data.
    const result = await captureError(() =>
      database.collect.withTenant({ businessId: alice, environment: "sandbox" }, (scope) =>
        scope.tx.insert(payments).values({
          publicId: "pay_wrong_env",
          businessId: alice,
          environment: "production",
          reference: "WRONG-ENV",
          amountMinor: 100,
          currency: "NGN",
          meta: {},
        }),
      ),
    );
    expect(result.code).toBe("42501");
  });

  it("cannot update a row in the other environment", async () => {
    await database.collect.withTenant({ businessId: alice, environment: "sandbox" }, (scope) =>
      scope.tx
        .update(payments)
        .set({ description: "touched" })
        .where(eq(payments.reference, "ALICE-LIVE")),
    );
    const row = await database.query<{ description: string | null }>(
      `SELECT description FROM collect.payments WHERE public_id = 'pay_a_p'`,
    );
    expect(row[0]!.description).toBeNull();
  });

  it("still exposes tables that legitimately span environments", async () => {
    // People and identity are not environment-specific: the same person
    // administers both sandbox and live. `business_users` therefore has no
    // environment column, and the policy correctly omits the predicate rather
    // than making the team list vanish in one environment.
    for (const environment of ["sandbox", "production"] as const) {
      const members = await database.collect.withTenant(
        { businessId: alice, environment },
        (scope) =>
          scope.tx
            .select({ email: businessUsers.email })
            .from(businessUsers)
            .where(eq(businessUsers.businessId, alice)),
      );
      expect(members.length, environment).toBe(1);
    }
  });
});

describe("scope validation", () => {
  it("rejects a non-positive or non-integer business id", async () => {
    // These would coerce to a setting the policy reads as NULL, which returns no
    // rows — safe, but silent. A caller passing a bad id should hear about it.
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expect(
        database.collect.withTenant(
          { businessId: bad, environment: "sandbox" },
          async () => undefined,
        ),
      ).rejects.toThrow(TenantScopeError);
    }
  });

  it("rejects an unrecognised environment", async () => {
    await expect(
      database.collect.withTenant(
        // Deliberately bypassing the type to simulate a value arriving from
        // configuration or a request body.
        { businessId: alice, environment: "staging" as "sandbox" },
        async () => undefined,
      ),
    ).rejects.toThrow(TenantScopeError);
  });
});

describe("transaction behaviour", () => {
  it("does not leak scope onto the connection after the unit of work", async () => {
    // The failure this prevents is the worst available: a setting surviving on a
    // pooled connection would hand one merchant's scope to the next request.
    await database.collect.withTenant({ businessId: alice, environment: "sandbox" }, async () => {});
    const leaked = await database.query<{ scope: string | null; env: string | null }>(
      `SELECT NULLIF(current_setting('app.business_id', true), '') AS scope,
              NULLIF(current_setting('app.environment', true), '') AS env`,
    );
    expect(leaked[0]).toEqual({ scope: null, env: null });
  });

  it("rolls back on a thrown error, leaving nothing behind", async () => {
    await expect(
      database.collect.withTenant({ businessId: alice, environment: "sandbox" }, async (scope) => {
        await scope.tx.insert(payments).values({
          publicId: "pay_rollback",
          businessId: alice,
          environment: "sandbox",
          reference: "ROLLBACK-ME",
          amountMinor: 100,
          currency: "NGN",
          meta: {},
        });
        throw new Error("deliberate failure");
      }),
    ).rejects.toThrow("deliberate failure");

    const rows = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM collect.payments WHERE reference = 'ROLLBACK-ME'`,
    );
    expect(rows[0]!.count).toBe(0);
  });

  it("commits a successful unit of work", async () => {
    await database.collect.withTenant({ businessId: alice, environment: "sandbox" }, (scope) =>
      scope.tx.insert(payments).values({
        publicId: "pay_committed",
        businessId: alice,
        environment: "sandbox",
        reference: "COMMITTED",
        amountMinor: 100,
        currency: "NGN",
        meta: {},
      }),
    );
    expect(await referencesFor(alice, "sandbox")).toContain("COMMITTED");
  });

  it("returns the callback's value", async () => {
    const value = await database.collect.withTenant(
      { businessId: alice, environment: "sandbox" },
      async () => ({ ok: true }),
    );
    expect(value).toEqual({ ok: true });
  });

  it("isolates consecutive scopes on the same connection", async () => {
    const first = await referencesFor(alice, "production");
    const second = await referencesFor(bob, "production");
    expect(first).toEqual(["ALICE-LIVE"]);
    expect(second).toEqual(["BOB-LIVE"]);
  });
});

describe("the service scope", () => {
  it("spans merchants and environments", async () => {
    // Necessary, not a loophole: an inbound provider webhook has no merchant
    // until it has been attributed, and reconciliation is cross-tenant by nature.
    const all = await database.collect.withService((scope) =>
      scope.tx.select({ reference: payments.reference }).from(payments),
    );
    const references = all.map((r) => r.reference);
    expect(references).toContain("ALICE-SANDBOX");
    expect(references).toContain("ALICE-LIVE");
    expect(references).toContain("BOB-SANDBOX");
    expect(references).toContain("BOB-LIVE");
  });

  it("can read platform tables the tenant role is refused on outright", async () => {
    const rows = await database.collect.withService((scope) =>
      scope.tx.select({ currency: currencyConfig.currency }).from(currencyConfig),
    );
    expect(rows.map((r) => r.currency).sort()).toEqual(["EUR", "GBP", "NGN", "USD"]);
  });

  it("leaves the tenant scope unset, since its policy does not consult one", async () => {
    // Setting a scope here would imply a constraint that is not being applied,
    // which is worse than not setting it: a future reader would assume the
    // service role is somehow bounded when it is not.
    const observed = await database.collect.withService((scope) =>
      scope.tx.execute(
        sql`SELECT NULLIF(current_setting('app.business_id', true), '') AS scope, current_user`,
      ),
    );
    const row = (observed as unknown as { rows: { scope: string | null; current_user: string }[] })
      .rows[0]!;
    expect(row.scope).toBeNull();
    expect(row.current_user).toBe("collect_service");
  });

  it("runs as collect_app under a tenant scope", async () => {
    const observed = await database.collect.withTenant(
      { businessId: alice, environment: "sandbox" },
      (scope) => scope.tx.execute(sql`SELECT current_user`),
    );
    const row = (observed as unknown as { rows: { current_user: string }[] }).rows[0]!;
    expect(row.current_user).toBe("collect_app");
  });
});
