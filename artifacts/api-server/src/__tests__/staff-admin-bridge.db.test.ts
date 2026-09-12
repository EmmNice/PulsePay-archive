/**
 * The staff→admin-console bridge, against a real Postgres planner (pglite), no `users` table.
 *
 * The bridge is how the existing `/api/admin/*` console handlers get re-pointed onto the staff
 * identity without rewriting each one: it authenticates the staff session and presents it as
 * `req.staff` / `req.staffFlags` / `req.localUser`, in the shape the legacy role predicates and
 * `getUserId` already read.
 *
 * Proven here:
 *   - a valid staff session is accepted and mapped to users-row-shaped flags derived ONLY from
 *     staff roles (property 3, and property 2's converse: staff DO get in);
 *   - `getUserId`-compatible `req.localUser.id` is the staff account id (audit attribution);
 *   - no staff session → refused (property 2: a customer, holding no staff session, cannot enter);
 *   - a suspended account is refused (property 5).
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "test-session-secret-at-least-16-chars-long";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const { staffIdentityCommands } = await import("../migrate_staff_identity");
const staffAccounts = await import("../staff/staffAccounts");
const { authenticateStaffAdmin, flagsFromStaffRoles } = await import("../staff/staffAdminBridge");
const { issueStaffToken } = await import("../staff/staff-token");

beforeAll(async () => {
  for (const sql of staffIdentityCommands()) await client.exec(sql);
});
beforeEach(async () => {
  await client.exec(`TRUNCATE staff_accounts RESTART IDENTITY CASCADE;`);
});

function fakeReqRes(headers: Record<string, string> = {}) {
  const req: any = { ip: "1.2.3.4", path: "/api/admin/stats", headers: { "user-agent": "test", ...headers }, cookies: {} };
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    status(c: number) {
      this.statusCode = c;
      return this;
    },
    json(p: any) {
      this.body = p;
      return this;
    },
    cookie() {},
    clearCookie() {},
  };
  return { req, res };
}

describe("flagsFromStaffRoles maps roles to the legacy users-row shape", () => {
  it("super_admin lights every flag; a sub-role lights only its own", () => {
    expect(flagsFromStaffRoles("x", ["super_admin"])).toMatchObject({
      isAdmin: true,
      isSuperAdmin: true,
      isFinanceAdmin: false,
    });
    expect(flagsFromStaffRoles("x", ["finance"])).toMatchObject({
      isAdmin: true,
      isSuperAdmin: false,
      isFinanceAdmin: true,
      isSupportAdmin: false,
    });
    expect(flagsFromStaffRoles("x", [])).toMatchObject({ isAdmin: false, isSuperAdmin: false });
  });
});

describe("authenticateStaffAdmin", () => {
  it("accepts a valid staff token and populates the legacy request shape", async () => {
    const acct = await staffAccounts.createStaffAccount({
      email: "console@pulsepay.com.ng",
      fullName: "Console User",
      department: "FINANCE",
      roles: ["finance"],
      password: "consolepass1",
    });
    const { req, res } = fakeReqRes({ "x-staff-token": issueStaffToken(acct.id)! });
    const identity = await authenticateStaffAdmin(req, res);
    expect(identity?.id).toBe(acct.id);
    expect(req.staffFlags).toMatchObject({ isFinanceAdmin: true, isSuperAdmin: false });
    // getUserId(req) reads req.localUser.id — it must be the staff account id.
    expect(req.localUser?.id).toBe(acct.id);
  });

  it("refuses a request with no staff session (a customer cannot enter the console)", async () => {
    const { req, res } = fakeReqRes();
    const identity = await authenticateStaffAdmin(req, res);
    expect(identity).toBeNull();
    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe("ADMIN_2FA_REQUIRED");
  });

  it("refuses a fully-authenticated CUSTOMER (session + bearer) with no staff session", async () => {
    // Property 2, end to end: a customer who is signed in as a customer — cookie, session userId,
    // req.user and a customer bearer — carries nothing the console gate reads. Only a staff session
    // (staff cookie or X-Staff-Token) is accepted, and this request has none.
    const { req, res } = fakeReqRes({
      "x-user-id": "cust-123",
      authorization: "Bearer customer-access-token",
    });
    req.session = { userId: "cust-123" };
    req.user = { claims: { sub: "cust-123" } };
    req.localUser = { id: "cust-123" };
    req.cookies = { pulse_user_session: "a-valid-customer-session", connect_sid: "s:abc" };
    const identity = await authenticateStaffAdmin(req, res);
    expect(identity).toBeNull();
    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe("ADMIN_2FA_REQUIRED");
  });

  it("refuses a suspended account", async () => {
    const acct = await staffAccounts.createStaffAccount({
      email: "susp@pulsepay.com.ng",
      fullName: "Suspended",
      department: "FINANCE",
      roles: ["finance"],
      password: "susppass12345",
    });
    const token = issueStaffToken(acct.id)!;
    await staffAccounts.setStaffStatus(acct.id, "SUSPENDED");
    const { req, res } = fakeReqRes({ "x-staff-token": token });
    const identity = await authenticateStaffAdmin(req, res);
    expect(identity).toBeNull();
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe("STAFF_SUSPENDED");
  });
});
