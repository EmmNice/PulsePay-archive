/**
 * Every admin read endpoint, executed for real.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM THE FEATURE TESTS
 *
 * These handlers are hand-written SQL. TypeScript checks none of it — a column that
 * does not exist, an enum cast with the wrong type name, a join on a renamed key all
 * typecheck perfectly and fail at runtime. So every endpoint is executed against a
 * real migrated database here, which is the only thing that proves the queries are
 * valid.
 *
 * It also asserts the permission on each route by driving it with a role that lacks
 * it. A table of endpoints is easy to extend and hard to forget, which matters more
 * than elegance: the failure mode being guarded against is an admin endpoint shipped
 * with no permission declared, and that is exactly the sort of thing a per-feature
 * test file does not catch because nobody wrote the file.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../../__tests__/support/database.js";
import { TEST_ORIGIN, type TestApp, createTestApp, drainBackground } from "../../__tests__/support/http.js";
import { seedStaff, signInStaff, staffCookie } from "../../__tests__/support/staff.js";
import { buildRouter } from "../index.js";
import { STAFF_PERMISSIONS, type StaffPermission } from "../../rbac/staffPermissions.js";

let database: TestDatabase;
let app: TestApp;
let superAdminToken: string;
/** A role holding a single, narrow permission set — used as the "wrong role" probe. */
let supportToken: string;
let merchantPublicId: string;

/**
 * Every admin read endpoint, with the permission it must require.
 *
 * `deniedFor` names a role that must NOT be able to call it. `support` holds only
 * dashboard, merchants, transactions, payments and customers reads, so it is a
 * genuine negative probe for everything else.
 */
const READ_ENDPOINTS: readonly {
  readonly path: string;
  readonly permission: StaffPermission;
  readonly deniedForSupport: boolean;
}[] = [
  { path: "/v1/admin/dashboard", permission: "admin:dashboard:read", deniedForSupport: false },
  { path: "/v1/admin/merchants", permission: "admin:merchants:read", deniedForSupport: false },
  { path: "/v1/admin/transactions", permission: "admin:transactions:read", deniedForSupport: false },
  { path: "/v1/admin/customers", permission: "admin:customers:read", deniedForSupport: false },
  { path: "/v1/admin/webhooks/inbound", permission: "admin:webhooks:read", deniedForSupport: true },
  { path: "/v1/admin/webhooks/deliveries", permission: "admin:webhooks:read", deniedForSupport: true },
  { path: "/v1/admin/settlements", permission: "admin:settlements:read", deniedForSupport: true },
  { path: "/v1/admin/reconciliation/runs", permission: "admin:reconciliation:read", deniedForSupport: true },
  { path: "/v1/admin/reconciliation/discrepancies", permission: "admin:reconciliation:read", deniedForSupport: true },
  { path: "/v1/admin/reconciliation/unattributed", permission: "admin:reconciliation:read", deniedForSupport: true },
  { path: "/v1/admin/fees/rules", permission: "admin:fees:read", deniedForSupport: true },
  { path: "/v1/admin/config/currencies", permission: "admin:config:read", deniedForSupport: true },
  { path: "/v1/admin/config/capabilities", permission: "admin:config:read", deniedForSupport: true },
  { path: "/v1/admin/provider/health", permission: "admin:provider:read", deniedForSupport: true },
  { path: "/v1/admin/api/activity", permission: "admin:api:read", deniedForSupport: true },
  { path: "/v1/admin/audit", permission: "admin:audit:read", deniedForSupport: true },
  { path: "/v1/admin/compliance/events", permission: "admin:compliance:read", deniedForSupport: true },
  { path: "/v1/admin/staff", permission: "admin:staff:read", deniedForSupport: true },
];

beforeAll(async () => {
  database = await createTestDatabase();
  app = createTestApp(database);

  const superAdmin = await seedStaff(database, { role: "super_admin" });
  const support = await seedStaff(database, { role: "support" });
  superAdminToken = await signInStaff(app, superAdmin, { database, origin: TEST_ORIGIN });
  supportToken = await signInStaff(app, support, { database, origin: TEST_ORIGIN });

  const businessId = await seedBusiness(database, { legalName: "Surface Test Ltd" });
  const rows = await database.query<{ public_id: string }>(
    "SELECT public_id FROM collect.businesses WHERE id = $1",
    [businessId],
  );
  merchantPublicId = rows[0]!.public_id;
}, 120_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

describe("every admin read endpoint runs against a real database", () => {
  for (const endpoint of READ_ENDPOINTS) {
    it(`GET ${endpoint.path} executes`, async () => {
      const response = await app.send("GET", endpoint.path, {
        headers: staffCookie(superAdminToken),
      });
      /*
       * A 500 here means the SQL is wrong — a column that does not exist, a bad enum
       * cast, a join on a renamed key. None of those are visible to the type checker,
       * which is the entire reason this test exists.
       */
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    });
  }

  it("accepts an environment parameter on every environment-scoped endpoint", async () => {
    // The audit endpoint is deliberately not environment-filtered by default, because
    // audit_logs.environment is nullable for platform-wide actions — but it must still
    // accept the parameter rather than rejecting it.
    for (const endpoint of READ_ENDPOINTS) {
      const response = await app.send("GET", `${endpoint.path}?environment=production`, {
        headers: staffCookie(superAdminToken),
      });
      expect(response.status, `${endpoint.path}: ${JSON.stringify(response.body)}`).toBe(200);
    }
  });

  it("paginates every list endpoint with a stable cursor", async () => {
    for (const endpoint of READ_ENDPOINTS) {
      const response = await app.send("GET", `${endpoint.path}?limit=1`, {
        headers: staffCookie(superAdminToken),
      });
      expect(response.status, endpoint.path).toBe(200);

      const body = app.json(response);
      // The dashboard, provider health, currencies, capabilities, fees and staff are
      // single documents rather than cursors; the rest carry the list envelope.
      if ("items" in body) {
        expect(Array.isArray(body.items), endpoint.path).toBe(true);
        expect(typeof body.hasMore, endpoint.path).toBe("boolean");
        expect(endpoint.path in body ? true : "nextCursor" in body, endpoint.path).toBe(true);
      }
    }
  });

  it("rejects a malformed cursor instead of silently returning the first page", async () => {
    /*
     * A cursor that quietly fell back to page one would make an operator believe they
     * had reached the end of a queue. That is a data-loss-shaped bug in a screen whose
     * entire job is to make sure nothing is missed.
     */
    const response = await app.send("GET", "/v1/admin/transactions?cursor=not-a-number", {
      headers: staffCookie(superAdminToken),
    });
    expect(response.status).toBe(400);
  });
});

describe("every admin read endpoint is permission-gated", () => {
  it("refuses an unauthenticated caller on every endpoint", async () => {
    for (const endpoint of READ_ENDPOINTS) {
      const response = await app.send("GET", endpoint.path);
      expect(response.status, endpoint.path).toBe(401);
    }
  });

  it("refuses the support role on every endpoint outside its remit", async () => {
    /*
     * The positive half of this is covered by the smoke test above. This is the half
     * that catches an endpoint shipped with the wrong permission — a settlement screen
     * declaring admin:merchants:read would pass every other test in the suite.
     */
    for (const endpoint of READ_ENDPOINTS.filter((e) => e.deniedForSupport)) {
      const response = await app.send("GET", endpoint.path, {
        headers: staffCookie(supportToken),
      });
      expect(response.status, `${endpoint.path} should be denied to support`).toBe(403);
    }
  });

  it("allows the support role exactly where it should", async () => {
    for (const endpoint of READ_ENDPOINTS.filter((e) => !e.deniedForSupport)) {
      const response = await app.send("GET", endpoint.path, {
        headers: staffCookie(supportToken),
      });
      expect(response.status, `${endpoint.path} should be allowed for support`).toBe(200);
    }
  });
});

describe("the route table itself is well formed", () => {
  it("declares a staff permission on every admin route that is not an auth route", () => {
    /*
     * Read off the router rather than from a list maintained by hand, so a new admin
     * endpoint is covered the moment it is registered. This is the guard against the
     * worst possible mistake in this whole feature: an admin endpoint with no
     * permission, which the router would accept if it carried a publicReason.
     */
    const AUTH_PATHS = new Set([
      "/v1/admin/auth/login",
      "/v1/admin/auth/mfa",
      "/v1/admin/auth/mfa/setup",
      "/v1/admin/auth/mfa/confirm",
      "/v1/admin/auth/logout",
      "/v1/admin/me",
    ]);

    const unguarded = buildRouter()
      .all()
      .filter((route) => route.path.startsWith("/v1/admin/"))
      .filter((route) => !AUTH_PATHS.has(route.path))
      .filter((route) => !route.staffPermission)
      .map((route) => `${route.method} ${route.path}`);

    expect(unguarded).toEqual([]);
  });

  it("declares no merchant permission on any admin route", () => {
    // The router refuses both at construction, so this asserts the router's own rule
    // is actually in force over the real route table rather than only in its unit test.
    const mixed = buildRouter()
      .all()
      .filter((route) => route.path.startsWith("/v1/admin/") && route.permission !== null)
      .map((route) => `${route.method} ${route.path}`);

    expect(mixed).toEqual([]);
  });

  it("uses only permissions that exist in the vocabulary", () => {
    const known = new Set<string>(STAFF_PERMISSIONS);
    const unknown = buildRouter()
      .all()
      .filter((route) => route.staffPermission && !known.has(route.staffPermission))
      .map((route) => `${route.method} ${route.path} → ${route.staffPermission}`);

    expect(unknown).toEqual([]);
  });
});

describe("merchant-scoped filters work across the surface", () => {
  it("accepts a merchantId filter without error", async () => {
    for (const path of [
      "/v1/admin/transactions",
      "/v1/admin/webhooks/inbound",
      "/v1/admin/webhooks/deliveries",
      "/v1/admin/settlements",
      "/v1/admin/reconciliation/discrepancies",
      "/v1/admin/fees/rules",
      "/v1/admin/api/activity",
      "/v1/admin/audit",
      "/v1/admin/customers",
    ]) {
      const response = await app.send("GET", `${path}?merchantId=${merchantPublicId}`, {
        headers: staffCookie(superAdminToken),
      });
      expect(response.status, `${path}: ${JSON.stringify(response.body)}`).toBe(200);
    }
  });

  it("returns an empty list for a merchant id that does not exist", async () => {
    // Not an error, and not everything. A filter that matched nothing must return
    // nothing — the "silently dropped filter" failure again, from the other direction.
    const response = await app.send("GET", "/v1/admin/transactions?merchantId=biz_nope", {
      headers: staffCookie(superAdminToken),
    });
    expect(response.status).toBe(200);
    expect(app.json(response).items).toEqual([]);
  });
});
