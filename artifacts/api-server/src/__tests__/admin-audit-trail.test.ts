import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const inserted: any[] = [];
vi.mock("../db.js", () => ({
  db: {
    insert: () => ({
      values: async (row: any) => {
        inserted.push(row);
      },
    }),
  },
  pool: {},
}));

const {
  adminAuditTrail,
  adminRelativePath,
  buildAuditRow,
  categoryForPath,
  deriveAuditAction,
  redactAuditDetails,
  shouldAudit,
  targetFromParams,
  auditRowFingerprint,
} = await import("../adminAudit.js");

const ACTOR = { id: "admin-1", email: "ops@pulsepay.com.ng", role: "SUPER_ADMIN" };

beforeEach(() => {
  inserted.length = 0;
});

describe("which requests are recorded", () => {
  it("records every mutating request", () => {
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      expect(shouldAudit(method, "/users/u1/balance"), method).toBe(true);
    }
  });

  it("records reads that disclose customer data", () => {
    for (const path of [
      "/users/u1/details",
      "/compliance/str-export",
      "/card-support/search",
      "/referrals/search",
      "/export",
      "/users/u1/cards",
    ]) {
      expect(shouldAudit("GET", path), path).toBe(true);
    }
  });

  it("does not record the console's polling", () => {
    for (const path of ["/session", "/stats", "/transactions", "/kyc/pending", "/controls"]) {
      expect(shouldAudit("GET", path), path).toBe(false);
    }
  });

  it("does not record the sign-in exchange, which is already a security event", () => {
    expect(shouldAudit("POST", "/otp/send")).toBe(false);
    expect(shouldAudit("POST", "/otp/verify")).toBe(false);
  });

  it("ignores preflight and HEAD", () => {
    expect(shouldAudit("OPTIONS", "/users/u1/balance")).toBe(false);
    expect(shouldAudit("HEAD", "/users/u1/details")).toBe(false);
  });
});

describe("naming the action", () => {
  it("generalises the target out of the action, so actions group", () => {
    expect(deriveAuditAction("PATCH", "/users/9f3a2b1c-1111-2222-3333-444455556666/balance"))
      .toBe("PATCH /users/:id/balance");
    expect(deriveAuditAction("POST", "/referrals/42/approve")).toBe("POST /referrals/:id/approve");
    expect(deriveAuditAction("DELETE", "/notifications/7")).toBe("DELETE /notifications/:id");
  });

  it("uses the parsed route params, which is the only reliable way", () => {
    expect(deriveAuditAction("PATCH", "/users/u1/balance", { userId: "u1" }))
      .toBe("PATCH /users/:userId/balance");
    expect(deriveAuditAction("POST", "/cards/abc/freeze", { cardId: "abc" }))
      .toBe("POST /cards/:cardId/freeze");
  });

  it("does not mistake a route name that happens to match a param value", () => {
    expect(deriveAuditAction("POST", "/referrals/approve-batch", { id: "42" }))
      .toBe("POST /referrals/approve-batch");
  });

  it("leaves genuine route names alone", () => {
    expect(deriveAuditAction("POST", "/referrals/approve-batch")).toBe("POST /referrals/approve-batch");
    expect(deriveAuditAction("PATCH", "/controls/referral_enabled")).toBe("PATCH /controls/referral_enabled");
  });

  it("categorises by area, and never throws on something new", () => {
    expect(categoryForPath("/users/u1/suspend")).toBe("USERS");
    expect(categoryForPath("/users/u1/balance")).toBe("USERS");
    expect(categoryForPath("/transactions/9/refund")).toBe("TRANSACTIONS");
    expect(categoryForPath("/controls/referral_enabled")).toBe("CONTROLS");
    expect(categoryForPath("/cards/c1/terminate")).toBe("CARDS");
    expect(categoryForPath("/compliance/users/u1/override")).toBe("COMPLIANCE");
    expect(categoryForPath("/referrals/1/approve")).toBe("REFERRALS");
    expect(categoryForPath("/kyc/review")).toBe("KYC");
    expect(categoryForPath("/something-new/action")).toBe("ADMIN");
  });

  it("takes the target from the route params Express already parsed", () => {
    expect(targetFromParams({ userId: "u1" })).toEqual({ targetId: "u1", targetType: "user" });
    expect(targetFromParams({ cardId: "c1" })).toEqual({ targetId: "c1", targetType: "card" });
    expect(targetFromParams({ key: "referral_enabled" })).toEqual({
      targetId: "referral_enabled",
      targetType: "control",
    });
    expect(targetFromParams({})).toEqual({});
    expect(targetFromParams(undefined)).toEqual({});
  });

  it("strips the mount prefix and the query string", () => {
    expect(adminRelativePath("/api/admin/users/u1/details?full=1")).toBe("/users/u1/details");
    expect(adminRelativePath("/api/admin")).toBe("/");
  });
});

describe("nothing secret reaches the trail", () => {
  it("redacts credentials whatever the key is called", () => {
    const out = redactAuditDetails({
      pin: "1234",
      newPin: "5678",
      new_pin: "9999",
      TRANSFERPIN: "0000",
      password: "hunter2",
      otp: "123456",
      token: "abc",
      cvv: "999",
      bvn: "22222222222",
      cardNumber: "4111111111111111",
      providerCardId: "4111 1111 1111 1111",
    }) as Record<string, string>;

    for (const [key, value] of Object.entries(out)) {
      expect(value, key).toBe("[redacted]");
    }
  });

  it("redacts formatted PAN, phone, and email values even under ordinary keys", () => {
    const out = redactAuditDetails({
      reason: "Issuer notes 4111.1111.1111.1111 and phone (080) 1234 5678",
      note: "Contact jane@example.com",
    }) as any;
    expect(out.reason).not.toContain("4111");
    expect(out.reason).not.toContain("080");
    expect(out.note).not.toContain("jane@example.com");
    expect(out.reason).toContain("[redacted]");
  });

  it("keeps the fields an investigation actually needs", () => {
    const out = redactAuditDetails({ amount: 50000, note: "goodwill credit", reason: "duplicate" }) as any;
    expect(out.amount).toBe(50000);
    expect(out.note).toBe("goodwill credit");
    expect(out.reason).toBe("duplicate");
  });

  it("redacts inside nested objects", () => {
    const out = redactAuditDetails({ user: { profile: { pin: "1234", name: "Ada" } } }) as any;
    expect(out.user.profile.pin).toBe("[redacted]");
    expect(out.user.profile.name).toBe("Ada");
  });

  it("truncates a huge string rather than storing a document in an audit row", () => {
    const out = redactAuditDetails({ image: "x".repeat(5000) }) as any;
    expect(out.image.length).toBeLessThan(600);
    expect(out.image).toContain("5000 chars");
  });

  it("caps a bulk action's id list but records how many there were", () => {
    const out = redactAuditDetails({ ids: Array.from({ length: 120 }, (_, i) => i) }) as any;
    expect(out.ids).toHaveLength(51);
    expect(out.ids[50]).toBe("…70 more");
  });

  it("does not recurse forever on a deep structure", () => {
    let deep: any = "leaf";
    for (let i = 0; i < 12; i++) deep = { nested: deep };
    expect(() => redactAuditDetails(deep)).not.toThrow();
  });
});

describe("the row that gets written", () => {
  const request = (over: Partial<Record<string, any>> = {}) =>
    ({
      method: "PATCH",
      originalUrl: "/api/admin/users/u1/balance",
      params: { userId: "u1" },
      body: { amount: 5000, note: "goodwill", pin: "1234" },
      query: {},
      headers: { "user-agent": "AdminConsole/1" },
      ip: "203.0.113.7",
      ...over,
    }) as any;

  it("records who, what, which target, from where, and on what browser", () => {
    const row = buildAuditRow(request(), 200, ACTOR);
    expect(row.adminId).toBe("admin-1");
    expect(row.adminEmail).toBe("ops@pulsepay.com.ng");
    expect(row.adminRole).toBe("SUPER_ADMIN");
    expect(row.action).toBe("PATCH /users/:userId/balance");
    expect(row.category).toBe("USERS");
    expect(row.targetId).toBe("u1");
    expect(row.targetType).toBe("user");
    expect(row.ipAddress).toBe("203.0.113.7");
    expect(row.userAgent).toBe("AdminConsole/1");
  });

  it("records the outcome, so a refused attempt is distinguishable", () => {
    expect(JSON.parse(buildAuditRow(request(), 200, ACTOR).details).outcome).toBe("ok");
    const refused = JSON.parse(buildAuditRow(request(), 404, ACTOR).details);
    expect(refused.outcome).toBe("refused");
    expect(refused.status).toBe(404);
  });

  it("carries the request body, redacted", () => {
    const details = JSON.parse(buildAuditRow(request(), 200, ACTOR).details);
    expect(details.body.amount).toBe(5000);
    expect(details.body.pin).toBe("[redacted]");
  });

  it("takes the address from req.ip and not from a forwarded header", () => {
    const row = buildAuditRow(
      request({ headers: { "user-agent": "x", "x-forwarded-for": "10.0.0.1, 203.0.113.7" } }),
      200,
      ACTOR,
    );
    expect(row.ipAddress).toBe("203.0.113.7");
  });

  it("does not attach a body to an audited read", () => {
    const details = JSON.parse(
      buildAuditRow(request({ method: "GET", originalUrl: "/api/admin/users/u1/details" }), 200, ACTOR).details,
    );
    expect(details.body).toBeUndefined();
    expect(details.path).toBe("/users/u1/details");
  });
});

describe("the middleware", () => {
  const run = async (
    req: any,
    statusCode = 200,
    actor: typeof ACTOR | null = ACTOR,
  ): Promise<{ nexted: boolean }> => {
    const listeners: Array<() => void> = [];
    const res: any = { statusCode, on: (event: string, fn: () => void) => { if (event === "finish") listeners.push(fn); } };
    let nexted = false;
    const middleware = adminAuditTrail(async () => actor);
    middleware(req, res, () => { nexted = true; });
    for (const fn of listeners) fn();
    await new Promise((r) => setImmediate(r));
    return { nexted };
  };

  const mutation = (over: Partial<Record<string, any>> = {}) =>
    ({
      method: "POST",
      originalUrl: "/api/admin/referrals/42/approve",
      url: "/api/admin/referrals/42/approve",
      params: { id: "42" },
      body: {},
      query: {},
      headers: { "user-agent": "AdminConsole/1" },
      ip: "203.0.113.7",
      ...over,
    }) as any;

  it("always calls next, so auditing cannot break a request", async () => {
    expect((await run(mutation())).nexted).toBe(true);
  });

  it("writes one row for a mutation", async () => {
    await run(mutation());
    expect(inserted).toHaveLength(1);
    expect(inserted[0].action).toBe("POST /referrals/:id/approve");
    expect(inserted[0].category).toBe("REFERRALS");
  });

  it("writes a row for a REFUSED mutation too", async () => {
    await run(mutation(), 404);
    expect(inserted).toHaveLength(1);
    expect(JSON.parse(inserted[0].details).outcome).toBe("refused");
  });

  it("writes nothing for an unaudited read", async () => {
    await run(mutation({ method: "GET", originalUrl: "/api/admin/stats", url: "/api/admin/stats" }));
    expect(inserted).toHaveLength(0);
  });

  it("writes nothing when the caller is not an identified admin", async () => {
    await run(mutation(), 401, null);
    expect(inserted).toHaveLength(0);
  });

  it("survives a database failure without throwing into the request", async () => {
    const boom = adminAuditTrail(async () => {
      throw new Error("db down");
    });
    const listeners: Array<() => void> = [];
    const res: any = { statusCode: 200, on: (e: string, fn: () => void) => { if (e === "finish") listeners.push(fn); } };
    let nexted = false;
    expect(() => boom(mutation(), res, () => { nexted = true; })).not.toThrow();
    expect(nexted).toBe(true);
    for (const fn of listeners) fn();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !inserted.some((r) => "severity" in r)) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const auditRows = inserted.filter((r) => "action" in r && "category" in r);
    const securityRows = inserted.filter((r) => "type" in r && "severity" in r);

    expect(auditRows).toHaveLength(0);
    expect(securityRows).toHaveLength(1);
    expect(securityRows[0].type).toBe("admin_audit_write_failed");
    expect(securityRows[0].severity).toBe("critical");
    expect(String(securityRows[0].endpoint)).toContain("/referrals/42/approve");
    expect(JSON.stringify(securityRows[0])).not.toContain("secret");
  });
});

describe("it is wired to the admin surface, not to individual handlers", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const routes = fs.readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8");

  it("is mounted once for every admin route", () => {
    expect(routes).toContain('app.use(\n    "/api/admin",\n    adminAuditTrail(');
  });

  it("is mounted BEFORE the admin gate, so refused attempts are recorded", () => {
    const mountAt = routes.indexOf('adminAuditTrail(');
    const gateAt = routes.indexOf("const isAdminMiddleware");
    expect(mountAt).toBeGreaterThan(-1);
    expect(mountAt).toBeLessThan(gateAt);
  });

  it("derives the role from one shared helper, so two tables cannot disagree", () => {
    expect(routes).toContain("const adminRoleOf =");
    expect(routes).toContain("adminRoleOf(user)");
  });
});

describe("history cannot be rewritten", () => {
  it("lists both admin trails as append-only", async () => {
    const { APPEND_ONLY_TABLES } = await import("../migrate_fraud.js");
    expect(APPEND_ONLY_TABLES).toContain("admin_audit_logs");
    expect(APPEND_ONLY_TABLES).toContain("admin_audit_trails");
  });

  it("creates the tables in the same migration that protects them", async () => {
    const { FRAUD_MIGRATION_STATEMENTS } = await import("../migrate_fraud.js");
    const sql = FRAUD_MIGRATION_STATEMENTS.join("\n");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS admin_audit_logs");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS admin_audit_trails");
    expect(sql).toContain("admin_audit_logs_append_only");
    expect(sql).toContain("admin_audit_logs_no_truncate");
  });
});

describe("every audit row names the acting officer by staff ID", () => {
  it("carries the staff ID when the actor has one", () => {
    const row = buildAuditRow(
      { originalUrl: "/api/admin/users/u9/suspend", method: "POST", params: { userId: "u9" }, body: {}, query: {}, headers: {}, ip: "1.2.3.4" } as any,
      200,
      { id: "admin-uuid", email: "ada@pulsepay.com.ng", role: "COMPLIANCE", staffId: "PP-2026-0012" },
    );
    expect(row.adminStaffId).toBe("PP-2026-0012");
    expect(row.adminId).toBe("admin-uuid");
  });

  it("leaves it null rather than inventing one", () => {
    const row = buildAuditRow(
      { originalUrl: "/api/admin/users/u9/suspend", method: "POST", params: {}, body: {}, query: {}, headers: {}, ip: "1.2.3.4" } as any,
      200,
      { id: "admin-uuid", email: "ada@pulsepay.com.ng", role: "ADMIN" },
    );
    expect(row.adminStaffId).toBeNull();
  });

  it("still records the row when the staff ID is missing", () => {
    const row = buildAuditRow(
      { originalUrl: "/api/admin/users/u9/suspend", method: "POST", params: {}, body: {}, query: {}, headers: {}, ip: "1.2.3.4" } as any,
      200,
      { id: "admin-uuid", email: "x@y.z", role: "ADMIN", staffId: null },
    );
    expect(row.action).toBeTruthy();
    expect(row.adminId).toBe("admin-uuid");
  });

  it("includes the staff ID in the integrity fingerprint", () => {
    const base = {
      adminId: "admin-uuid",
      adminName: "Ada Obi",
      adminEmail: "a@b.c",
      adminRole: "ADMIN",
      action: "POST /users/:userId/suspend",
      category: "USERS" as const,
      details: "{}",
      ipAddress: "1.2.3.4",
      userAgent: null,
    };
    const at = "2026-09-06T10:00:00.000Z";
    const one = auditRowFingerprint({ ...base, adminStaffId: "PP-2026-0012" }, at);
    const two = auditRowFingerprint({ ...base, adminStaffId: "PP-2026-0099" }, at);
    expect(one).not.toBe(two);
  });
});

describe("an audit write that fails is itself reported", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const source = fs.readFileSync(path.resolve(__dirname, "../adminAudit.ts"), "utf8");

  it("raises a security event, not only a console line", () => {
    expect(source).toMatch(/reportAuditFailure/);
    expect(source).toMatch(/admin_audit_write_failed/);
  });

  it("imports the telemetry lazily, so this module stays unit-testable", () => {
    expect(source).toMatch(/await import\("\.\/securityTelemetry\.js"\)/);
  });

  it("does not let the reporting path throw out of the finish handler", () => {
    const fn = source.slice(source.indexOf("async function reportAuditFailure"));
    expect(fn.slice(0, 1200)).toMatch(/catch \(err: any\)/);
  });
});
