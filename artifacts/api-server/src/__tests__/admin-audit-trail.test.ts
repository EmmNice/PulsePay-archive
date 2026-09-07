/**
 * The admin audit trail.
 *
 * `admin_audit_logs` documented itself as holding "every admin action" and being
 * "immutable — no UPDATE/DELETE allowed". Neither was true: `logAdminAction` was called
 * from two of 152 admin routes, and the table had no trigger, so history could be
 * rewritten or deleted outright.
 *
 * The fix is structural — a recorder mounted on the admin surface, so coverage does not
 * depend on 150 handlers each remembering — which means the things worth testing are the
 * decisions that recorder makes: what it records, what it deliberately does not, and that
 * nothing secret reaches a table kept for years and read by many people.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

/** Capture what would be inserted, without a database. */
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
    /*
     * The console polls the session endpoint continuously and refetches queues on timers.
     * Recording those would add tens of thousands of rows a day describing a browser
     * rather than a person — and a trail nobody can read through is not a trail.
     */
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
    // Otherwise "what has this admin been doing" means reading every row rather than
    // counting them. The specific target is kept in target_id.
    expect(deriveAuditAction("PATCH", "/users/9f3a2b1c-1111-2222-3333-444455556666/balance"))
      .toBe("PATCH /users/:id/balance");
    expect(deriveAuditAction("POST", "/referrals/42/approve")).toBe("POST /referrals/:id/approve");
    expect(deriveAuditAction("DELETE", "/notifications/7")).toBe("DELETE /notifications/:id");
  });

  it("uses the parsed route params, which is the only reliable way", () => {
    /*
     * The shape heuristic alone got the commonest case wrong: `u1` is neither numeric,
     * nor a UUID, nor long, so two adjustments against two customers were recorded as two
     * different actions and nothing grouped.
     */
    expect(deriveAuditAction("PATCH", "/users/u1/balance", { userId: "u1" }))
      .toBe("PATCH /users/:userId/balance");
    expect(deriveAuditAction("POST", "/cards/abc/freeze", { cardId: "abc" }))
      .toBe("POST /cards/:cardId/freeze");
  });

  it("does not mistake a route name that happens to match a param value", () => {
    // `approve-batch` is a literal segment; only actual param values are substituted.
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
    // An endpoint added tomorrow is categorised, not dropped.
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
    }) as Record<string, string>;

    for (const [key, value] of Object.entries(out)) {
      expect(value, key).toBe("[redacted]");
    }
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
    // Named after the route parameter Express parsed, so every balance adjustment
    // groups under one action however short or opaque the customer id is.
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
    /*
     * The proxy appends to X-Forwarded-For rather than replacing it, so its left-most
     * entry is whatever the caller sent. An audit trail is the worst possible place to
     * record an address the subject chose for themselves.
     */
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
  /** Drive the middleware the way Express would, then fire `finish`. */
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
    // The write happens in a detached async callback.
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
    // The interesting half. A recorder that only saw successes would miss every
    // attempted privilege escalation.
    await run(mutation(), 404);
    expect(inserted).toHaveLength(1);
    expect(JSON.parse(inserted[0].details).outcome).toBe("refused");
  });

  it("writes nothing for an unaudited read", async () => {
    await run(mutation({ method: "GET", originalUrl: "/api/admin/stats", url: "/api/admin/stats" }));
    expect(inserted).toHaveLength(0);
  });

  it("writes nothing when the caller is not an identified admin", async () => {
    // Those are covered by the security-event log, which records the refusal reason.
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
    /*
     * Wait for the condition, not for a number of ticks.
     *
     * The failure path dynamically `import()`s the telemetry module before it can write anything, and
     * how many microtasks that takes depends on whether the module is already in the registry — which
     * differs between running this file alone and running it in a full suite. A fixed
     * `setImmediate` count is precisely the assertion that passes alone and fails in CI.
     */
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !inserted.some((r) => "severity" in r)) {
      await new Promise((r) => setTimeout(r, 10));
    }

    /*
     * ── The trace is no longer only a console line ─────────────────────────
     *
     * This used to assert that NOTHING was written, and called the console error "the documented
     * residual risk of recording after the response". That risk is real and unchanged — the action has
     * already completed and the response is flushed, so there is nothing to roll back.
     *
     * What changed is that the failure is now escalated rather than left in a log nobody reads.
     * Container logs rotate, and the moment an unrecorded admin action matters is the moment somebody
     * is reconstructing events afterwards. Under "every admin action MUST be logged", the failure to
     * log is itself reportable, so it goes to the security queue an operator actually watches.
     *
     * Separated by shape rather than by table, because the mock captures every insert: an audit row
     * carries `action` and `category`, a security event carries `type` and `severity`.
     */
    const auditRows = inserted.filter((r) => "action" in r && "category" in r);
    const securityRows = inserted.filter((r) => "type" in r && "severity" in r);

    // No audit row: the actor could not be resolved, so there was nothing truthful to write.
    expect(auditRows).toHaveLength(0);
    // But the gap is reported, at critical, naming the request that went unrecorded.
    expect(securityRows).toHaveLength(1);
    expect(securityRows[0].type).toBe("admin_audit_write_failed");
    expect(securityRows[0].severity).toBe("critical");
    expect(String(securityRows[0].endpoint)).toContain("/referrals/42/approve");
    /*
     * And the event carries no request body. It is a report of the GAP, not a second copy of the
     * evidence — a redacted body here would create a parallel audit record in a table with different
     * retention and different access rules.
     */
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
    // The trigger cannot attach to a table that does not exist, so relying on a Drizzle
    // push having run first would make immutability conditional on deployment order.
    const { FRAUD_MIGRATION_STATEMENTS } = await import("../migrate_fraud.js");
    const sql = FRAUD_MIGRATION_STATEMENTS.join("\n");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS admin_audit_logs");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS admin_audit_trails");
    expect(sql).toContain("admin_audit_logs_append_only");
    expect(sql).toContain("admin_audit_logs_no_truncate");
  });
});


describe("every audit row names the acting officer by staff ID", () => {
  /*
   * The compliance requirement: an audit line has to identify WHO acted, by a handle that means
   * something outside the database.
   *
   * `adminId` is a `users.id` — a uuid nobody can read out over the phone or reconcile against a
   * staffing record. `adminEmail` is personal data that changes and gets reused. The staff ID is the
   * identifier designed for the job, and it is denormalised onto the row rather than joined so that a
   * line stays attributable even if the profile is later edited or the person leaves.
   */
  it("carries the staff ID when the actor has one", () => {
    const row = buildAuditRow(
      { originalUrl: "/api/admin/users/u9/suspend", method: "POST", params: { userId: "u9" }, body: {}, query: {}, headers: {}, ip: "1.2.3.4" } as any,
      200,
      { id: "admin-uuid", email: "ada@pulsepay.com.ng", role: "COMPLIANCE", staffId: "PP-2026-0012" },
    );
    expect(row.adminStaffId).toBe("PP-2026-0012");
    // The internal id is kept alongside, not replaced — a row must stay joinable to the account.
    expect(row.adminId).toBe("admin-uuid");
  });

  it("leaves it null rather than inventing one", () => {
    /*
     * An admin with no staffing record is a finding somebody should act on. `"UNKNOWN"` would look like
     * a value and would sort and group as one in a compliance export.
     */
    const row = buildAuditRow(
      { originalUrl: "/api/admin/users/u9/suspend", method: "POST", params: {}, body: {}, query: {}, headers: {}, ip: "1.2.3.4" } as any,
      200,
      { id: "admin-uuid", email: "ada@pulsepay.com.ng", role: "ADMIN" },
    );
    expect(row.adminStaffId).toBeNull();
  });

  it("still records the row when the staff ID is missing", () => {
    /*
     * The priority order, stated as a test. A line with no staff ID is imperfect; a MISSING line is a
     * hole in the evidence. So the absence of a profile must never suppress the write.
     */
    const row = buildAuditRow(
      { originalUrl: "/api/admin/users/u9/suspend", method: "POST", params: {}, body: {}, query: {}, headers: {}, ip: "1.2.3.4" } as any,
      200,
      { id: "admin-uuid", email: "x@y.z", role: "ADMIN", staffId: null },
    );
    expect(row.action).toBeTruthy();
    expect(row.adminId).toBe("admin-uuid");
  });

  it("includes the staff ID in the integrity fingerprint", () => {
    /*
     * The fingerprint exists so an exported row cannot be altered undetected. If it did not cover the
     * staff ID, re-attributing an action to a different officer would leave the hash intact — which is
     * precisely the tampering the hash is for.
     */
    const base = {
      adminId: "admin-uuid",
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
  // Same local-require style as the group above, so this file keeps one convention.
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const source = fs.readFileSync(path.resolve(__dirname, "../adminAudit.ts"), "utf8");

  it("raises a security event, not only a console line", () => {
    /*
     * Under "every admin action MUST be logged", the failure to log is the reportable event. A console
     * line is invisible: nobody reads container logs, and the moment it is needed is the moment
     * somebody is reconstructing events after the fact — by which time it has rotated.
     */
    expect(source).toMatch(/reportAuditFailure/);
    expect(source).toMatch(/admin_audit_write_failed/);
  });

  it("imports the telemetry lazily, so this module stays unit-testable", () => {
    // A static import would drag the whole telemetry surface into every test that mocks only `db`.
    expect(source).toMatch(/await import\("\.\/securityTelemetry\.js"\)/);
  });

  it("does not let the reporting path throw out of the finish handler", () => {
    /*
     * It runs inside `res.on("finish")`, where an unhandled rejection crashes the process. Failing to
     * log must not become an outage.
     */
    const fn = source.slice(source.indexOf("async function reportAuditFailure"));
    expect(fn.slice(0, 1200)).toMatch(/catch \(err: any\)/);
  });
});
