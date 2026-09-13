/**
 * The staff gate, exercised against a real Postgres planner (pglite) with NO `users` table.
 *
 * Properties proven here:
 *   2. A customer cannot access the staff console — a request with no staff credential (or with a
 *      customer/admin credential the gate does not read) is refused.
 *   5. Suspension prevents access on the very next request the gate handles.
 *   7. The gate populates only `req.staff` and never a customer identity (`req.user`), and reading
 *      the staff credential requires the staff cookie/token specifically — a customer or admin
 *      credential contributes nothing.
 *   + permission enforcement: a role that lacks a permission is refused by requireStaffPermission.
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
const { staffGate, requireStaffPermission, resolveStaffSession } = await import("../staff/staffGate");
const { issueStaffToken } = await import("../staff/staff-token");

beforeAll(async () => {
  for (const sql of staffIdentityCommands()) await client.exec(sql);
});

beforeEach(async () => {
  await client.exec(
    `TRUNCATE staff_accounts, staff_webauthn_credentials, staff_webauthn_challenges, staff_invites, staff_audit_logs RESTART IDENTITY;`,
  );
});

/** A minimal Express-like req/res pair capturing the response. */
function fakeReqRes(headers: Record<string, string> = {}, cookies: Record<string, string> = {}) {
  const req: any = { ip: "1.2.3.4", path: "/api/staff/accounts", headers: { "user-agent": "test", ...headers }, cookies };
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    cookies: {} as Record<string, unknown>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
    cookie(name: string, value: string) {
      this.cookies[name] = value;
    },
    clearCookie(name: string) {
      this.cookies[name] = null;
    },
  };
  return { req, res };
}

async function activeFinanceStaff() {
  return staffAccounts.createStaffAccount({
    email: "gatefin@pulsepay.com.ng",
    fullName: "Gate Finance",
    department: "FINANCE",
    roles: ["finance"],
    password: "financepass1",
  });
}

describe("staff gate accepts a valid staff credential (property 7: staff identity only)", () => {
  it("populates req.staff from a valid staff token and never sets a customer identity", async () => {
    const acct = await activeFinanceStaff();
    const { req, res } = fakeReqRes({ "x-staff-token": issueStaffToken(acct.id)! });
    let nexted = false;
    await staffGate(req, res, () => {
      nexted = true;
    });
    expect(nexted).toBe(true);
    expect(req.staff?.id).toBe(acct.id);
    expect(req.staff?.roles).toEqual(["finance"]);
    // No customer identity is ever established by the staff gate.
    expect(req.user).toBeUndefined();
  });
});

describe("a customer cannot access the staff console (property 2)", () => {
  it("refuses a request with no staff credential", async () => {
    const { req, res } = fakeReqRes();
    let nexted = false;
    await staffGate(req, res, () => {
      nexted = true;
    });
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe("STAFF_AUTH_REQUIRED");
  });

  it("ignores a customer session cookie and an admin token — neither is a staff credential", async () => {
    const acct = await activeFinanceStaff();
    // A customer session cookie and an admin bearer are present, but no staff cookie/token.
    const { req, res } = fakeReqRes(
      { "x-admin-token": "some-admin-token", "x-user-id": acct.id },
      { pulse_user_session: "customer-session-value", connect_sid: "abc" },
    );
    expect(resolveStaffSession(req)).toBeNull();
    let nexted = false;
    await staffGate(req, res, () => {
      nexted = true;
    });
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
  });
});

describe("suspension prevents access at the gate immediately (property 5)", () => {
  it("refuses on the next request after the account is suspended", async () => {
    const acct = await activeFinanceStaff();
    const token = issueStaffToken(acct.id)!;

    // First request: allowed.
    {
      const { req, res } = fakeReqRes({ "x-staff-token": token });
      let ok = false;
      await staffGate(req, res, () => {
        ok = true;
      });
      expect(ok).toBe(true);
    }

    // Suspend, then reuse the SAME token — the gate re-reads the row and refuses.
    await staffAccounts.setStaffStatus(acct.id, "SUSPENDED", { reason: "test" });
    {
      const { req, res } = fakeReqRes({ "x-staff-token": token });
      let ok = false;
      await staffGate(req, res, () => {
        ok = true;
      });
      expect(ok).toBe(false);
      expect(res.statusCode).toBe(403);
      expect(res.body.code).toBe("STAFF_SUSPENDED");
    }
  });
});

describe("permission enforcement", () => {
  it("requireStaffPermission refuses a role that lacks the permission", async () => {
    const acct = await activeFinanceStaff();
    const { req, res } = fakeReqRes({ "x-staff-token": issueStaffToken(acct.id)! });
    await staffGate(req, res, () => {});
    expect(req.staff?.roles).toEqual(["finance"]);

    // Finance can read transactions but cannot manage admins (super-only escalation permission).
    const allow = requireStaffPermission("transactions.read");
    let allowed = false;
    allow(req, res, () => {
      allowed = true;
    });
    expect(allowed).toBe(true);

    const deny = requireStaffPermission("admins.manage");
    const { res: res2 } = fakeReqRes();
    let denied = true;
    deny(req, res2, () => {
      denied = false;
    });
    expect(denied).toBe(true);
    expect(res2.statusCode).toBe(403);
    expect(res2.body.code).toBe("STAFF_FORBIDDEN");
  });
});
