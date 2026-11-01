import type { AddressInfo } from "node:net";

import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createIdentityTestDb, truncateIdentity } from "./pgliteHarness";

/**
 * The identity HTTP surface, end to end over a real socket.
 *
 * The customer and staff gates are stand-ins (the real ones are covered by their own suites and by
 * adminRouteGuards.test.ts), but the PERMISSION decision uses the real `hasPermission` table, the
 * rate limiters are the real limiters on an in-memory store, and the database is PGlite with the
 * real DDL. Biometric outcomes come from the SIMULATED provider.
 */

const { client, db: testDb } = await createIdentityTestDb();

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));
vi.mock("../../securityTelemetry", () => ({
  logSecurityEvent: async () => {},
  getClientIp: (req: any) => req?.ip ?? "127.0.0.1",
}));
// Real limiter logic, process-local store (the shared store needs the production Postgres pool).
vi.mock("../../rateLimitStore", () => ({ sharedRateLimitStore: () => undefined }));

process.env.ALLOW_TEST_MODE = "true";
process.env.FACIAL_ENROLLMENT_PROVIDER = "mock";

const { encryptPii } = await import("../../piiCrypto");
const { hasPermission } = await import("../../adminPermissions");
const { registerIdentityRoutes } = await import("../identityRoutes");
const { registerIdentityAdminRoutes } = await import("../identityAdminRoutes");
const { mockFaceProviderControl } = await import("../providers/mockFaceProvider");
const { recordConfirmedVerification } = await import("../identityVault");

const BVN = "22212345678";

const app = express();
app.use(express.json());

const isAuthenticated: express.RequestHandler = (req: any, res, next) => {
  const id = req.header("x-test-user");
  if (!id) {
    res.status(401).json({ message: "Unauthorized" });
    return;
  }
  req.session = { userId: id };
  next();
};
const isAdminMiddleware: express.RequestHandler = (req: any, res, next) => {
  const staff = req.header("x-test-staff");
  if (!staff) {
    res.status(401).json({ code: "ADMIN_2FA_REQUIRED" });
    return;
  }
  const roles = String(req.header("x-test-roles") ?? "").split(",").filter(Boolean);
  req.staff = { staffId: staff, email: `${staff}@pulsepay.test`, roles };
  req.staffFlags = {
    isSuperAdmin: roles.includes("super_admin"),
    isComplianceAdmin: roles.includes("compliance"),
    isSupportAdmin: roles.includes("support"),
    isFinanceAdmin: roles.includes("finance"),
    isCardAdmin: roles.includes("technical"),
  };
  next();
};
const requirePermission = (p: any): express.RequestHandler => (req: any, res, next) => {
  if (hasPermission(req.staffFlags, p)) return next();
  res.status(403).json({ code: "STAFF_FORBIDDEN" });
};

// The REAL four-eyes middleware over an in-memory store; a test approves a draft by hand.
const { requireDualControl, DUAL_CONTROL_ACTIONS } = await import("../../fourEyes");
const drafts = new Map<number, any>();
const dualStore = {
  async create(a: any) {
    const id = drafts.size + 1;
    drafts.set(id, { ...a, id, state: "PENDING", approvedBy: null });
    return id;
  },
  async findById(id: number) {
    return drafts.get(id) ?? null;
  },
  async claimForExecution(id: number) {
    const d = drafts.get(id);
    if (!d || d.state !== "APPROVED") return false;
    d.state = "EXECUTED";
    return true;
  },
};
const eraseDualControl = requireDualControl(DUAL_CONTROL_ACTIONS.IDENTITY_ERASE, {
  store: dualStore as any,
  actorOf: (req: any) => (req.staff ? { id: req.staff.staffId } : null),
  countEligibleApprovers: async () => 1,
});
function approve(id: number, approver: string) {
  const d = drafts.get(id)!;
  d.state = "APPROVED";
  d.approvedBy = approver;
}

registerIdentityAdminRoutes(app, { isAdminMiddleware, requirePermission, eraseDualControl });
registerIdentityRoutes(app, {
  isAuthenticated,
  checkSuspension: (_req, _res, next) => next(),
  getUserId: (req: any) => req.session.userId,
  publicOrigin: () => "https://pulsepay.test",
});

let base = "";
let server: any;

beforeAll(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server?.close();
  await client.close();
});

beforeEach(async () => {
  await truncateIdentity(client);
  mockFaceProviderControl.reset();
  await client.query(
    `INSERT INTO users (id, email, first_name, last_name, kyc_tier, identity_status, bvn_verified, bvn_encrypted)
     VALUES ('cust-1', 'ada@example.com', 'Ada', 'Obi', 1, 'VERIFIED', true, $1)`,
    [encryptPii(BVN)],
  );
  await recordConfirmedVerification({
    userId: "cust-1", kind: "BVN", source: "PROVIDER_RESPONSE", providerRef: "PSB-1", dedupeKey: "BVN:PASSED:PSB-1",
    profile: { firstName: "Ada", lastName: "Obi", dateOfBirth: "1990-05-05", phoneNumber: "08012345678", address: "1 Marina" },
  });
});

async function call(method: string, path: string, opts: { user?: string; staff?: string; roles?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.user) headers["x-test-user"] = opts.user;
  if (opts.staff) headers["x-test-staff"] = opts.staff;
  if (opts.roles) headers["x-test-roles"] = opts.roles;
  const res = await fetch(`${base}${path}`, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json, text };
}

describe("unauthorized access", () => {
  it.each([
    ["GET", "/api/identity/status"],
    ["POST", "/api/identity/facial/enrollment/initiate"],
    ["POST", "/api/identity/facial/verification/initiate"],
    ["GET", "/api/identity/facial/sessions/00000000-0000-0000-0000-000000000000"],
    ["POST", "/api/identity/facial/sessions/00000000-0000-0000-0000-000000000000/complete"],
    ["POST", "/api/identity/facial/consent/withdraw"],
    ["POST", "/api/identity/corrections"],
  ])("%s %s needs a customer session", async (method, path) => {
    expect((await call(method, path)).status).toBe(401);
  });

  it.each([
    ["POST", "/api/admin/identity/records/search"],
    ["GET", "/api/admin/identity/records/cust-1?reason=checking%20a%20complaint"],
    ["GET", "/api/admin/identity/failures"],
    ["GET", "/api/admin/identity/audit"],
    ["POST", "/api/admin/identity/records/cust-1/facial/revoke"],
  ])("a signed-in CUSTOMER cannot reach %s %s", async (method, path) => {
    expect((await call(method, path, { user: "cust-1" })).status).toBe(401);
  });

  it("support staff (no identity permission) are refused", async () => {
    const res = await call("POST", "/api/admin/identity/records/search", { staff: "s1", roles: "support", body: { userId: "cust-1" } });
    expect(res.status).toBe(403);
  });

  it("finance staff are refused", async () => {
    expect((await call("GET", "/api/admin/identity/failures", { staff: "f1", roles: "finance" })).status).toBe(403);
  });

  it("a super admin can read the audit log; support staff cannot revoke an enrollment", async () => {
    expect((await call("GET", "/api/admin/identity/audit", { staff: "a1", roles: "super_admin" })).status).toBe(200);
    const revoke = await call("POST", "/api/admin/identity/records/cust-1/facial/revoke", {
      staff: "s1",
      roles: "support",
      body: { reason: "should not be allowed" },
    });
    expect(revoke.status).toBe(403);
  });
});

describe("staff console: masking and audit", () => {
  const compliance = { staff: "comp-1", roles: "compliance" };

  it("search by full BVN returns a masked result and logs which term TYPE was used, not the value", async () => {
    const res = await call("POST", "/api/admin/identity/records/search", { ...compliance, body: { identityNumber: BVN } });
    expect(res.status).toBe(200);
    expect(res.json.results).toHaveLength(1);
    expect(res.text).not.toContain(BVN);
    expect(res.text).not.toContain("ada@example.com");
    const { rows } = await client.query<any>(`SELECT * FROM identity_access_logs WHERE action = 'SEARCH'`);
    expect(rows[0]).toMatchObject({ actor_id: "comp-1", actor_type: "staff" });
    expect(JSON.stringify(rows)).not.toContain(BVN);
    expect(rows[0].fields).toEqual(["identityNumber"]);
  });

  it("refuses an empty search", async () => {
    expect((await call("POST", "/api/admin/identity/records/search", { ...compliance, body: {} })).status).toBe(400);
  });

  it("rate-limits one staff member walking the customer base", async () => {
    let last = 0;
    for (let i = 0; i < 32; i++) {
      last = (await call("POST", "/api/admin/identity/records/search", { staff: "walker", roles: "compliance", body: { userId: `u-${i}` } })).status;
    }
    expect(last).toBe(429);
    // A different staff member is unaffected.
    expect((await call("POST", "/api/admin/identity/records/search", { staff: "other", roles: "compliance", body: { userId: "cust-1" } })).status).toBe(200);
  });

  it("opening a record requires a reason and records it", async () => {
    expect((await call("GET", "/api/admin/identity/records/cust-1", compliance)).json.code).toBe("ACCESS_REASON_REQUIRED");
    const res = await call("GET", "/api/admin/identity/records/cust-1?reason=customer%20complaint%20%23123", compliance);
    expect(res.status).toBe(200);
    expect(res.json.masked).toBe(true);
    expect(res.json.record.bvn.maskedNumber).toBe("•••••••5678");
    expect(res.json.record.verifiedProfile).toEqual({ name: "Ada Obi", gender: null, birthYear: "1990", phone: "•••••••5678", hasAddress: true });
    expect(res.text).not.toContain("1990-05-05");
    expect(res.text).not.toContain("1 Marina");
    expect(res.json.record.bvnConfirmationSource).toBe("PROVIDER_RESPONSE");
    expect(res.text).not.toContain(BVN);
    const { rows } = await client.query<any>(`SELECT reason, target_user_id FROM identity_access_logs WHERE action = 'VIEW_RECORD'`);
    expect(rows[0]).toEqual({ reason: "customer complaint #123", target_user_id: "cust-1" });
  });

  it("an unknown record is a 404, and a malformed id never reaches the database", async () => {
    expect((await call("GET", "/api/admin/identity/records/nobody?reason=looking%20for%20someone", compliance)).status).toBe(404);
    expect((await call("GET", "/api/admin/identity/records/x'%20OR%201=1?reason=looking%20for%20someone", compliance)).status).toBe(404);
  });

  it("clearing a duplicate flag needs identity.manage and a reason, and is logged", async () => {
    await client.query(`UPDATE identity_records SET duplicate_flagged_at = now(), duplicate_of_user_id = 'cust-x' WHERE user_id = 'cust-1'`);
    expect((await call("POST", "/api/admin/identity/records/cust-1/duplicate/clear", { staff: "s1", roles: "support", body: { reason: "reviewed with 9PSB" } })).status).toBe(403);
    expect((await call("POST", "/api/admin/identity/records/cust-1/duplicate/clear", { ...compliance, body: { reason: "short" } })).status).toBe(400);
    const ok = await call("POST", "/api/admin/identity/records/cust-1/duplicate/clear", { ...compliance, body: { reason: "Reviewed with 9PSB: legitimate second profile" } });
    expect(ok.json).toEqual({ cleared: true });
    const { rows } = await client.query<any>(`SELECT reason FROM identity_access_logs WHERE action = 'CLEAR_DUPLICATE_FLAG'`);
    expect(rows[0].reason).toMatch(/Reviewed with 9PSB/);
  });

  it("every console read is in the access log", async () => {
    await call("GET", "/api/admin/identity/failures", compliance);
    await call("GET", "/api/admin/identity/audit", compliance);
    const { rows } = await client.query<any>(`SELECT action FROM identity_access_logs ORDER BY created_at`);
    expect(rows.map((r) => r.action)).toEqual(["LIST_FAILURES", "VIEW_AUDIT"]);
  });
});

describe("customer facial flow over HTTP (SIMULATED provider)", () => {
  it("rejects a start without consent", async () => {
    const res = await call("POST", "/api/identity/facial/enrollment/initiate", { user: "cust-1", body: {} });
    expect(res.status).toBe(400);
    expect(res.json.code).toBe("CONSENT_REQUIRED");
  });

  it("returns a capture URL whose token is only in the fragment, and never echoes it elsewhere", async () => {
    const res = await call("POST", "/api/identity/facial/enrollment/initiate", { user: "cust-1", body: { consent: true } });
    expect(res.status).toBe(201);
    const url = new URL(res.json.captureUrl);
    expect(url.origin).toBe("https://pulsepay.test");
    expect(url.pathname).toBe("/identity/face-capture");
    expect(url.search).toBe("");
    const fragment = new URLSearchParams(url.hash.slice(1));
    expect(fragment.get("s")).toBe(res.json.sessionId);
    expect(fragment.get("c")!.length).toBeGreaterThan(30);
    expect(Object.keys(res.json)).not.toContain("captureToken");
  });

  it("ignores a client-claimed success", async () => {
    const start = await call("POST", "/api/identity/facial/enrollment/initiate", { user: "cust-1", body: { consent: true } });
    const res = await call("POST", `/api/identity/facial/sessions/${start.json.sessionId}/complete`, {
      user: "cust-1",
      body: { status: "PASSED", verified: true, success: true, result: { liveness: 1 } },
    });
    expect(res.status).toBe(200);
    expect(res.json.status).toBe("CREATED");
  });

  it("enrolls when the provider's server-side status is CLEAR", async () => {
    const start = await call("POST", "/api/identity/facial/enrollment/initiate", { user: "cust-1", body: { consent: true } });
    const token = new URLSearchParams(new URL(start.json.captureUrl).hash.slice(1)).get("c");
    const cfg = await call("POST", "/api/identity/facial/capture/config", { body: { captureToken: token } });
    expect(cfg.status).toBe(200);
    expect(cfg.json.sessionId).toBe(start.json.sessionId);
    const { rows } = await client.query<any>(`SELECT provider_subject_id FROM facial_enrollments`);
    mockFaceProviderControl.seedJob("job_mock_http", { subjectId: rows[0].provider_subject_id, state: "CLEAR", createdAt: new Date() });
    const done = await call("POST", `/api/identity/facial/sessions/${start.json.sessionId}/complete`, { user: "cust-1", body: { jobId: "job_mock_http" } });
    expect(done.json).toMatchObject({ status: "PASSED", environment: "SIMULATED" });
    const status = await call("GET", "/api/identity/status", { user: "cust-1" });
    expect(status.json.identity.facial.status).toBe("ENROLLED");
    expect(status.json.identity.bvn.maskedNumber).toBe("•••••••5678");
    expect(status.text).not.toContain(BVN);
  });

  it("another customer cannot read or complete my session", async () => {
    await client.query(`INSERT INTO users (id, identity_status, bvn_verified) VALUES ('cust-2', 'VERIFIED', true)`);
    const start = await call("POST", "/api/identity/facial/enrollment/initiate", { user: "cust-1", body: { consent: true } });
    expect((await call("GET", `/api/identity/facial/sessions/${start.json.sessionId}`, { user: "cust-2" })).status).toBe(404);
    expect((await call("POST", `/api/identity/facial/sessions/${start.json.sessionId}/complete`, { user: "cust-2", body: {} })).status).toBe(404);
  });

  it("an invalid capture token is refused, and guessing is rate limited", async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) {
      last = (await call("POST", "/api/identity/facial/capture/config", { body: { captureToken: "x".repeat(40) } })).status;
    }
    expect(last).toBe(429);
  });

  it("the provider callback needs a valid signature", async () => {
    expect((await call("POST", "/api/webhooks/smile-id", { body: { status: "clear" } })).status).toBe(401);
  });
});

describe("authorized erasure and provider deletion", () => {
  const superAdmin = { staff: "sa-1", roles: "super_admin" };

  it("only a super admin may erase, with a second super admin's approval, only for an ELIGIBLE_FOR_ERASURE account, and a tombstone remains", async () => {
    const reason = { reason: "Retention expired; erasure ticket DPO-77" };
    expect((await call("POST", "/api/admin/identity/records/cust-1/erase", { staff: "c1", roles: "compliance", body: reason })).status).toBe(403);
    // Not eligible: even an approved request is refused by the state check.
    const d0 = await call("POST", "/api/admin/identity/records/cust-1/erase", { ...superAdmin, body: reason });
    approve(d0.json.approvalId, "sa-2");
    const early = await call("POST", "/api/admin/identity/records/cust-1/erase", { ...superAdmin, body: { ...reason, approvalId: d0.json.approvalId } });
    expect(early.status).toBe(409);
    expect(early.json.code).toBe("NOT_ELIGIBLE_FOR_ERASURE");

    await client.query(`UPDATE users SET deletion_state = 'ELIGIBLE_FOR_ERASURE' WHERE id = 'cust-1'`);
    // Four-eyes: the first request only drafts; nothing is erased yet.
    const draft = await call("POST", "/api/admin/identity/records/cust-1/erase", { ...superAdmin, body: reason });
    expect(draft.status).toBe(202);
    expect(draft.json.code).toBe("DUAL_CONTROL_REQUIRED");
    expect((await client.query<any>(`SELECT erased_at FROM identity_records WHERE user_id = 'cust-1'`)).rows[0].erased_at).toBeNull();
    // Unapproved resubmission is refused.
    const early2 = await call("POST", "/api/admin/identity/records/cust-1/erase", { ...superAdmin, body: { ...reason, approvalId: draft.json.approvalId } });
    expect(early2.status).toBe(409);
    approve(draft.json.approvalId, "sa-2");
    const ok = await call("POST", "/api/admin/identity/records/cust-1/erase", { ...superAdmin, body: { ...reason, approvalId: draft.json.approvalId } });
    expect(ok.status).toBe(200);
    expect(ok.json.erased).toBe(true);
    const { rows } = await client.query<any>(`SELECT * FROM identity_records WHERE user_id = 'cust-1'`);
    expect(rows[0].erased_at).not.toBeNull();
    expect([rows[0].bvn_last4, rows[0].bvn_index, rows[0].verified_profile_encrypted, rows[0].bvn_provider_ref]).toEqual([null, null, null, null]);
    expect((await client.query<any>(`SELECT count(*)::int AS n FROM identity_verification_events WHERE user_id = 'cust-1'`)).rows[0].n).toBe(0);
    const log = await client.query<any>(`SELECT actor_id, reason FROM identity_access_logs WHERE action = 'ERASE_IDENTITY'`);
    expect(log.rows[0]).toEqual({ actor_id: "sa-1", reason: reason.reason });
  });

  it("lists pending provider deletions and records completion with a reference", async () => {
    await client.query(
      `INSERT INTO facial_enrollments (id, user_id, provider, provider_subject_id, status, consent_id, environment, provider_deletion_status)
       VALUES ('11111111-1111-1111-1111-111111111111', 'cust-1', 'smile_id', 'pp_abc', 'REVOKED', 'c', 'SANDBOX', 'PENDING')`,
    );
    expect((await call("GET", "/api/admin/identity/provider-deletions", { staff: "s", roles: "support" })).status).toBe(403);
    const list = await call("GET", "/api/admin/identity/provider-deletions", { staff: "c1", roles: "compliance" });
    expect(list.json.pending).toEqual([expect.objectContaining({ providerSubjectId: "pp_abc" })]);
    const done = await call("POST", "/api/admin/identity/enrollments/11111111-1111-1111-1111-111111111111/provider-deleted", {
      staff: "c1", roles: "compliance", body: { reason: "Deleted in Smile ID portal, ticket SM-123" },
    });
    expect(done.json).toEqual({ done: true });
    expect((await call("GET", "/api/admin/identity/provider-deletions", { staff: "c1", roles: "compliance" })).json.pending).toEqual([]);
  });
});

describe("customer status never shows provider decline text", () => {
  it("returns customer-safe copy for a rejected submission", async () => {
    await client.query(`UPDATE users SET identity_status = 'FAILED', kyc_rejection_reason = 'Upgrade declined by 9PSB: NIN name mismatch' WHERE id = 'cust-1'`);
    const res = await call("GET", "/api/identity/status", { user: "cust-1" });
    expect(res.json.identity.submission.status).toBe("REJECTED");
    expect(res.text).not.toMatch(/9PSB|name mismatch/i);
    expect(res.json.identity.submission.rejectionReason).toMatch(/banking partner/);
  });
});

describe("data correction workflow", () => {
  it("customer raises, compliance resolves as REVERIFY; staff cannot edit the verified value", async () => {
    const raised = await call("POST", "/api/identity/corrections", {
      user: "cust-1",
      body: { field: "name", description: "My middle name is missing from my profile" },
    });
    expect(raised.status).toBe(201);
    const list = await call("GET", "/api/admin/identity/corrections", { staff: "comp-1", roles: "compliance" });
    expect(list.json.requests).toHaveLength(1);
    const resolved = await call("POST", `/api/admin/identity/corrections/${raised.json.id}/resolve`, {
      staff: "comp-1",
      roles: "compliance",
      body: { outcome: "REVERIFY", note: "Customer to re-run BVN verification" },
    });
    expect(resolved.json.request.status).toBe("REVERIFY");
    const again = await call("POST", `/api/admin/identity/corrections/${raised.json.id}/resolve`, {
      staff: "comp-1",
      roles: "compliance",
      body: { outcome: "REJECTED", note: "second resolution attempt" },
    });
    expect(again.status).toBe(404);
    const mine = await call("GET", "/api/identity/corrections", { user: "cust-1" });
    expect(mine.json.requests[0].status).toBe("REVERIFY");
  });

  it("rejects a vague correction request", async () => {
    expect((await call("POST", "/api/identity/corrections", { user: "cust-1", body: { field: "name", description: "wrong" } })).status).toBe(400);
  });
});
