import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  canApprove,
  canonicalise,
  DUAL_CONTROL_ACTIONS,
  DUAL_CONTROL_TTL_MS,
  approverRoleFor,
  evaluateApproval,
  fingerprintAction,
  nextState,
  requireDualControl,
  type StoredAction,
} from "../fourEyes";

const NOW = new Date("2026-08-18T10:00:00.000Z");
const LATER = new Date(NOW.getTime() + DUAL_CONTROL_TTL_MS - 1000);
const AFTER_EXPIRY = new Date(NOW.getTime() + DUAL_CONTROL_TTL_MS + 1000);

function stored(over: Partial<StoredAction> = {}): StoredAction {
  return {
    id: 7,
    actionKey: "USER_BALANCE_ADJUST",
    fingerprint: "fp",
    state: "APPROVED",
    requestedBy: "drafter",
    approvedBy: "approver",
    expiresAt: new Date(NOW.getTime() + DUAL_CONTROL_TTL_MS),
    ...over,
  };
}

const EXPECTED = { actionKey: "USER_BALANCE_ADJUST", fingerprint: "fp", requesterId: "drafter" };

describe("fingerprinting the action", () => {
  const base = { actionKey: "USER_BALANCE_ADJUST", method: "PATCH", path: "/api/admin/users/u1/balance", body: { amount: "100", note: "goodwill" } };

  it("is stable across key order", () => {
    // Same instruction, different serialisation. An approval must not be invalidated by
    // which browser sent it.
    expect(fingerprintAction(base)).toBe(
      fingerprintAction({ ...base, body: { note: "goodwill", amount: "100" } }),
    );
  });

  it("changes when the amount changes", () => {
    // This is the property that stops an approval for ₦100 licensing ₦10,000,000.
    expect(fingerprintAction({ ...base, body: { amount: "10000000", note: "goodwill" } }))
      .not.toBe(fingerprintAction(base));
  });

  it("changes when the target changes", () => {
    expect(fingerprintAction({ ...base, path: "/api/admin/users/u2/balance" }))
      .not.toBe(fingerprintAction(base));
  });

  it("changes when the action key changes", () => {
    expect(fingerprintAction({ ...base, actionKey: "USER_UNSUSPEND" })).not.toBe(fingerprintAction(base));
  });

  it("ignores the approval fields themselves", () => {
    // The second request carries approvalId and the first cannot; including it would
    // guarantee every approval mismatched.
    expect(fingerprintAction({ ...base, body: { ...base.body, approvalId: 12 } })).toBe(fingerprintAction(base));
  });

  it("treats an absent field and an undefined field as the same instruction", () => {
    expect(fingerprintAction({ ...base, body: { amount: "100", note: "goodwill", extra: undefined } }))
      .toBe(fingerprintAction(base));
  });

  it("canonicalises nested objects and arrays", () => {
    expect(JSON.stringify(canonicalise({ b: 1, a: [{ d: 1, c: 2 }] })))
      .toBe(JSON.stringify({ a: [{ c: 2, d: 1 }], b: 1 }));
  });
});

describe("deciding whether an approval licenses this request", () => {
  it("accepts an approved, unexpired, other-approved draft", () => {
    expect(evaluateApproval(stored(), EXPECTED, LATER)).toEqual({ ok: true });
  });

  it("refuses a missing draft", () => {
    expect(evaluateApproval(null, EXPECTED, NOW)).toEqual({ ok: false, reason: "not_found" });
  });

  it("refuses a draft raised for a different action", () => {
    expect(evaluateApproval(stored({ actionKey: "USER_UNSUSPEND" }), EXPECTED, NOW))
      .toEqual({ ok: false, reason: "wrong_action" });
  });

  it("refuses when the payload no longer matches what was approved", () => {
    expect(evaluateApproval(stored({ fingerprint: "different" }), EXPECTED, NOW))
      .toEqual({ ok: false, reason: "payload_changed" });
  });

  it("refuses a draft that is still pending", () => {
    expect(evaluateApproval(stored({ state: "PENDING", approvedBy: null }), EXPECTED, NOW))
      .toEqual({ ok: false, reason: "not_approved" });
  });

  it("refuses a draft that was already spent", () => {
    expect(evaluateApproval(stored({ state: "EXECUTED" }), EXPECTED, NOW))
      .toEqual({ ok: false, reason: "already_used" });
  });

  it("refuses a rejected draft", () => {
    expect(evaluateApproval(stored({ state: "REJECTED" }), EXPECTED, NOW))
      .toEqual({ ok: false, reason: "rejected" });
  });

  it("refuses an expired approval, however valid it once was", () => {
    expect(evaluateApproval(stored(), EXPECTED, AFTER_EXPIRY))
      .toEqual({ ok: false, reason: "expired" });
  });

  it("refuses a self-approval even if the row says APPROVED", () => {
    /*
     * Re-checked at execution, not trusted from approval time. If the approve endpoint
     * were ever bypassed or a row written by hand, this is the check that still holds
     * the two-person rule up.
     */
    expect(evaluateApproval(stored({ approvedBy: "drafter" }), EXPECTED, LATER))
      .toEqual({ ok: false, reason: "self_approved" });
  });

  it("refuses an APPROVED row with no approver recorded", () => {
    expect(evaluateApproval(stored({ approvedBy: null }), EXPECTED, LATER))
      .toEqual({ ok: false, reason: "self_approved" });
  });
});

describe("who may approve", () => {
  const action = { requestedBy: "drafter", approverRole: "finance" as const };

  it("never the requester, not even a super-admin", () => {
    expect(canApprove({ requestedBy: "same", approverRole: null }, { id: "same", isSuperAdmin: true }))
      .toEqual({ ok: false, reason: "self_approval" });
  });

  it("a finance admin for a finance action", () => {
    expect(canApprove(action, { id: "other", isFinanceAdmin: true })).toEqual({ ok: true });
  });

  it("a super-admin for any action", () => {
    expect(canApprove(action, { id: "other", isSuperAdmin: true })).toEqual({ ok: true });
    expect(canApprove({ requestedBy: "drafter", approverRole: "super" }, { id: "other", isSuperAdmin: true }))
      .toEqual({ ok: true });
  });

  it("not a plain admin when a role is required", () => {
    expect(canApprove(action, { id: "other" })).toEqual({ ok: false, reason: "insufficient_role" });
  });

  it("not a support-only admin standing in for finance", () => {
    expect(canApprove(action, { id: "other", isComplianceAdmin: true }))
      .toEqual({ ok: false, reason: "insufficient_role" });
  });

  it("any other admin when the action names no role", () => {
    expect(canApprove({ requestedBy: "drafter", approverRole: null }, { id: "other" })).toEqual({ ok: true });
  });
});

describe("the state machine", () => {
  it("allows the two paths out of PENDING", () => {
    expect(nextState("PENDING", "approve")).toBe("APPROVED");
    expect(nextState("PENDING", "reject")).toBe("REJECTED");
  });

  it("allows an approved draft to be withdrawn before it is spent", () => {
    expect(nextState("APPROVED", "reject")).toBe("REJECTED");
  });

  it("refuses to execute something that was never approved", () => {
    expect(nextState("PENDING", "execute")).toBeNull();
  });

  it("refuses every transition out of a terminal state", () => {
    for (const state of ["EXECUTED", "REJECTED", "EXPIRED"]) {
      for (const event of ["approve", "reject", "execute"] as const) {
        expect(nextState(state, event), `${state} + ${event}`).toBeNull();
      }
    }
  });

  it("refuses to approve twice", () => {
    expect(nextState("APPROVED", "approve")).toBeNull();
  });
});

describe("the middleware", () => {
  function harness(over: { find?: StoredAction | null; claim?: boolean } = {}) {
    const created: any[] = [];
    const claims: number[] = [];
    const refusals: any[] = [];
    const executions: any[] = [];
    const store = {
      create: vi.fn(async (input: any) => { created.push(input); return 99; }),
      findById: vi.fn(async () => over.find ?? null),
      claimForExecution: vi.fn(async (id: number) => { claims.push(id); return over.claim ?? true; }),
    };
    const middleware = requireDualControl(DUAL_CONTROL_ACTIONS.USER_BALANCE_ADJUST, {
      store,
      actorOf: () => ({ id: "drafter", email: "drafter@example.com" }),
      onRefused: (i) => refusals.push(i),
      onExecuted: (i) => executions.push(i),
      now: () => NOW,
    });
    return { middleware, store, created, claims, refusals, executions };
  }

  function reqres(body: any, params: any = { userId: "u1" }) {
    const res = {
      statusCode: 0,
      body: null as any,
      status(c: number) { this.statusCode = c; return this; },
      json(p: any) { this.body = p; return this; },
    };
    let nexted = false;
    const req = { method: "PATCH", path: "/api/admin/users/u1/balance", baseUrl: "", params, body, ip: "203.0.113.7" };
    return { req, res, next: () => { nexted = true; }, wasNexted: () => nexted };
  }

  it("does not execute the first request — it records a draft and answers 202", async () => {
    const h = harness();
    const { req, res, next, wasNexted } = reqres({ amount: "5000", note: "goodwill" });
    await h.middleware(req as any, res as any, next);
    expect(wasNexted()).toBe(false);
    expect(res.statusCode).toBe(202);
    expect(res.body.code).toBe("DUAL_CONTROL_REQUIRED");
    expect(res.body.approvalId).toBe(99);
    expect(h.created).toHaveLength(1);
  });

  it("records the drafter, the target and the values, so the approver can see what they are approving", async () => {
    const h = harness();
    const { req, res, next } = reqres({ amount: "5000", note: "goodwill", dualControlReason: "customer complaint 41" });
    await h.middleware(req as any, res as any, next);
    const draft = h.created[0];
    expect(draft.requestedBy).toBe("drafter");
    expect(draft.targetId).toBe("u1");
    expect(draft.reason).toBe("customer complaint 41");
    expect(JSON.parse(draft.payload)).toMatchObject({ amount: "5000", note: "goodwill" });
    expect(draft.expiresAt.getTime()).toBe(NOW.getTime() + DUAL_CONTROL_TTL_MS);
  });

  it("answers 202 rather than 200, so a console cannot read it as done", async () => {
    // A 200 here is how an operator ends up telling a customer they have been credited
    // when nothing has happened yet.
    const h = harness();
    const { req, res, next } = reqres({ amount: "5000" });
    await h.middleware(req as any, res as any, next);
    expect(res.statusCode).not.toBe(200);
  });

  it("executes when a second admin approved this exact payload", async () => {
    const body = { amount: "5000", note: "goodwill" };
    const fingerprint = fingerprintAction({
      actionKey: "USER_BALANCE_ADJUST", method: "PATCH", path: "/api/admin/users/u1/balance", body,
    });
    const h = harness({ find: stored({ fingerprint }) });
    const { req, res, next, wasNexted } = reqres({ ...body, approvalId: 7 });
    await h.middleware(req as any, res as any, next);
    expect(wasNexted()).toBe(true);
    expect(h.claims).toEqual([7]);
    expect(h.executions[0]).toMatchObject({ id: 7, approverId: "approver" });
  });

  it("refuses when the drafter edited the amount after approval", async () => {
    const approvedFor = fingerprintAction({
      actionKey: "USER_BALANCE_ADJUST", method: "PATCH", path: "/api/admin/users/u1/balance",
      body: { amount: "5000" },
    });
    const h = harness({ find: stored({ fingerprint: approvedFor }) });
    const { req, res, next, wasNexted } = reqres({ amount: "5000000", approvalId: 7 });
    await h.middleware(req as any, res as any, next);
    expect(wasNexted()).toBe(false);
    expect(res.statusCode).toBe(409);
    expect(res.body.reason).toBe("payload_changed");
    expect(h.claims).toEqual([]);
  });

  it("claims the approval BEFORE running the handler, so a concurrent replay cannot also spend it", async () => {
    const body = { amount: "5000" };
    const fingerprint = fingerprintAction({
      actionKey: "USER_BALANCE_ADJUST", method: "PATCH", path: "/api/admin/users/u1/balance", body,
    });
    // The second caller loses the conditional UPDATE.
    const h = harness({ find: stored({ fingerprint }), claim: false });
    const { req, res, next, wasNexted } = reqres({ ...body, approvalId: 7 });
    await h.middleware(req as any, res as any, next);
    expect(wasNexted()).toBe(false);
    expect(res.statusCode).toBe(409);
    expect(res.body.reason).toBe("already_used");
  });

  it("reports each refusal so the attempt is visible", async () => {
    const h = harness({ find: null });
    const { req, res, next } = reqres({ amount: "5000", approvalId: 7 });
    await h.middleware(req as any, res as any, next);
    expect(res.statusCode).toBe(404);
    expect(h.refusals[0]).toMatchObject({ reason: "not_found", actorId: "drafter" });
  });

  it("rejects a malformed approval reference without touching the store", async () => {
    const h = harness();
    const { req, res, next } = reqres({ amount: "5000", approvalId: "not-a-number" });
    await h.middleware(req as any, res as any, next);
    expect(res.statusCode).toBe(400);
    expect(h.store.findById).not.toHaveBeenCalled();
  });

  it("passes through untouched when the action does not apply in this direction", async () => {
    // Suspending protects a customer and stays immediate; only lifting is controlled.
    const middleware = requireDualControl(DUAL_CONTROL_ACTIONS.USER_UNSUSPEND, {
      store: { create: vi.fn(), findById: vi.fn(), claimForExecution: vi.fn() } as any,
      actorOf: () => ({ id: "drafter" }),
      now: () => NOW,
    });
    const { req, res, next, wasNexted } = reqres({ suspend: true, reason: "fraud" });
    await middleware(req as any, res as any, next);
    expect(wasNexted()).toBe(true);
    expect(res.statusCode).toBe(0);
  });

  it("requires approval when a suspension is being lifted", async () => {
    const created: any[] = [];
    const middleware = requireDualControl(DUAL_CONTROL_ACTIONS.USER_UNSUSPEND, {
      store: {
        create: async (i: any) => { created.push(i); return 5; },
        findById: async () => null,
        claimForExecution: async () => false,
      },
      actorOf: () => ({ id: "drafter" }),
      now: () => NOW,
    });
    const { req, res, next, wasNexted } = reqres({ suspend: false });
    await middleware(req as any, res as any, next);
    expect(wasNexted()).toBe(false);
    expect(res.statusCode).toBe(202);
    expect(created).toHaveLength(1);
  });

  it("treats the string \"false\" as lifting too, because a form sends strings", async () => {
    const middleware = requireDualControl(DUAL_CONTROL_ACTIONS.USER_UNSUSPEND, {
      store: { create: async () => 5, findById: async () => null, claimForExecution: async () => false },
      actorOf: () => ({ id: "drafter" }),
      now: () => NOW,
    });
    const { req, res, next, wasNexted } = reqres({ suspend: "false" });
    await middleware(req as any, res as any, next);
    expect(wasNexted()).toBe(false);
    expect(res.statusCode).toBe(202);
  });
});

describe("the policy", () => {
  it("covers every action under dual control, and nothing has been added silently", () => {
    /*
     * Manual ledger adjustment, unfreezing an account, system limits, and lifting Post No
     * Debit.
     *
     * An exact list rather than a `toContain`, deliberately: this assertion's job is to
     * make ADDING an action a visible decision. A new entry means a new route somebody
     * decided needs two pairs of eyes — or, worse, an existing route that quietly acquired
     * a second approver and now blocks in production until a second admin exists.
     */
    expect(Object.keys(DUAL_CONTROL_ACTIONS).sort())
      .toEqual(["USER_BALANCE_ADJUST", "USER_PND_LIFT", "USER_UNSUSPEND", "VELOCITY_LIMITS_UPDATE"]);
  });

  it("controls only the LIFTING of Post No Debit, never the applying", () => {
    /*
     * The asymmetry that makes this safe. PND is applied at the moment somebody believes
     * money is being stolen, so requiring a second approver to apply it would leave the
     * account paying out while two people coordinate. Lifting is the action an attacker — or
     * a compromised admin session — actually needs.
     */
    const action = DUAL_CONTROL_ACTIONS.USER_PND_LIFT;
    expect(action.appliesWhen?.({ body: { restricted: false } } as any)).toBe(true);
    expect(action.appliesWhen?.({ body: { restricted: "false" } } as any)).toBe(true);
    expect(action.appliesWhen?.({ body: { restricted: true } } as any)).toBe(false);
    // A compliance officer approves it, not a treasury approver: PND is applied on a fraud
    // report or a court order, and judging whether that is resolved is a compliance call.
    expect(action.approverRole).toBe("compliance");
  });

  it("resolves the approver role from one table, so the mount and the approval agree", () => {
    expect(approverRoleFor("USER_BALANCE_ADJUST")).toBe("finance");
    expect(approverRoleFor("VELOCITY_LIMITS_UPDATE")).toBe("super");
    expect(approverRoleFor("UNKNOWN_ACTION")).toBeUndefined();
  });
});

describe("the wiring", () => {
  const routes = readFileSync(join(__dirname, "../routes/routes.ts"), "utf8");
  const schema = readFileSync(join(__dirname, "../../../../lib/db/src/schema/schema.ts"), "utf8");
  const migration = readFileSync(join(__dirname, "../migrate_security.ts"), "utf8");
  const appendOnly = readFileSync(join(__dirname, "../migrate_fraud.ts"), "utf8");

  for (const [route, key] of [
    ['app.patch("/api/admin/users/:userId/suspend"', "USER_UNSUSPEND"],
    ['app.patch("/api/admin/velocity"', "VELOCITY_LIMITS_UPDATE"],
  ] as const) {
    it(`${route} is under dual control`, () => {
      const at = routes.indexOf(route);
      expect(at, "route not found").toBeGreaterThan(-1);
      const line = routes.slice(at, routes.indexOf("\n", at));
      expect(line).toContain(`dualControl(DUAL_CONTROL_ACTIONS.${key})`);
    });
  }

  it("balance adjustment is OFF dual control for launch, and says so", () => {
    /*
     * `USER_BALANCE_ADJUST` was in the list above. It is out at the product owner's explicit
     * instruction — twice — because the restriction was unusable rather than strict: neither admin
     * account holds `is_finance_admin`, so the role gate answered the uniform 404 ("Error / Not
     * found" in the console), and dual control then needed a second finance-role admin to approve,
     * which no account could be. There was no path through it from the UI.
     *
     * This test is not a rubber stamp. It holds the removal to three conditions:
     *   1. the route is still admin-only,
     *   2. the removal is marked as pre-launch and points at the checklist that restores it,
     *   3. the policy entry survives in `fourEyes.ts`, so restoring is putting middleware back and
     *      nothing else.
     */
    const at = routes.indexOf('app.patch("/api/admin/users/:userId/balance"');
    expect(at, "route not found").toBeGreaterThan(-1);
    const line = routes.slice(at, routes.indexOf("\n", at));
    expect(line).toContain("isAdminMiddleware");
    expect(line).not.toContain("dualControl(");

    const preamble = routes.slice(Math.max(0, at - 2400), at);
    expect(preamble).toMatch(/PRE-LAUNCH/);
    expect(preamble).toMatch(/RESTORE BEFORE GO-LIVE/);
    expect(preamble).toMatch(/go-live-checklist/);
  });

  it("the adjustment is still attributed to the admin who made it", () => {
    // Removing the approval requirement must not remove the record. This is the one control that
    // cannot be restored retrospectively.
    const at = routes.indexOf('app.patch("/api/admin/users/:userId/balance"');
    /*
     * Bounded by the NEXT route declaration rather than by a character count.
     *
     * It was `at + 4200`, which broke the moment the handler grew — the refund-once guard added ~1.8k
     * characters ahead of the audit calls and pushed them outside the window, so the test failed while
     * both audits were present and correct. A magic length measures the wrong thing: what matters is
     * that the audit lines are inside THIS handler, and "up to the next route" says exactly that and
     * cannot drift as the body changes.
     */
    const next = routes.indexOf("\n  app.", at + 10);
    const body = routes.slice(at, next > at ? next : undefined);
    expect(body).toContain('auditLog(req, "BALANCE_CREDIT"');
    expect(body).toContain('auditLog(req, "BALANCE_DEBIT"');
    /*
     * And the refused-duplicate case is audited too. A refused double refund is a real event worth
     * finding later: it says an operator believed a refund was owed when one had already been paid.
     */
    expect(body).toContain('auditLog(req, "BALANCE_CREDIT_REFUSED_DUPLICATE_REFUND"');
  });

  it("the dual-control policy for it survives, so restoring is one line", () => {
    const fourEyes = readFileSync(join(__dirname, "../fourEyes.ts"), "utf8");
    expect(fourEyes).toContain("USER_BALANCE_ADJUST");
  });

  it("claims execution with a conditional UPDATE on the APPROVED state", () => {
    // Not a read-then-write: that is how the same approval gets spent twice.
    const at = routes.indexOf("async claimForExecution");
    const body = routes.slice(at, routes.indexOf("\n    },", at));
    expect(body).toContain('eq(adminPendingActions.state, "APPROVED")');
    expect(body).toContain('state: "EXECUTED"');
  });

  it("exposes a queue, an approve and a reject route", () => {
    expect(routes).toContain('app.get("/api/admin/pending-actions"');
    expect(routes).toContain('app.post("/api/admin/pending-actions/:id/approve"');
    expect(routes).toContain('app.post("/api/admin/pending-actions/:id/reject"');
  });

  it("re-checks the approver against the policy at approval time", () => {
    const at = routes.indexOf('app.post("/api/admin/pending-actions/:id/approve"');
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    expect(body).toContain("canApprove(");
    expect(body).toContain("approverRoleFor(row.actionKey)");
    // A second approver racing the first must not overwrite the decision.
    expect(body).toContain("eq(adminPendingActions.state, row.state)");
  });

  it("creates the table in a migration, not only in a schema push", () => {
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS admin_pending_actions");
    expect(schema).toContain('pgTable("admin_pending_actions"');
  });

  it("is NOT append-only, because its state has to change", () => {
    // The tamper-evident copy is admin_audit_logs, which is.
    expect(appendOnly).not.toContain('"admin_pending_actions"');
    expect(appendOnly).toContain('"admin_audit_logs"');
  });
});


/**
 * Dual control on a deployment with exactly one administrator.
 *
 * ## The defect
 *
 * The owner reported: "I am super admin I debit an account it same another admin
 * have to approve it no that's no right."
 *
 * They were right about the symptom. Dual control means "two people". PulsePay
 * currently has ONE administrator, so there was no second person to ask — the
 * middleware created a draft, answered 202 "needs a second administrator's
 * approval", and the action could never be completed by anyone. Every route behind
 * dual control was effectively dead, and the queue accumulated rows nobody could
 * ever clear.
 *
 * ## Why the fix is not a super-admin exemption
 *
 * Exempting the highest-privilege account would be exactly backwards: that account
 * is the one an attacker wants, and the one whose actions most need a witness. The
 * question asked is "does a second administrator exist at all?" — not "who is
 * asking?". So the control degrades honestly when it cannot function, announces
 * that it did, and resumes enforcing the moment a second admin appears, with no
 * configuration and nothing to remember to switch back on.
 */
describe("dual control with only one administrator", () => {
  function soleHarness(over: { others?: number; actorId?: string } = {}) {
    const created: any[] = [];
    const soleAlerts: any[] = [];
    const store = {
      create: vi.fn(async (input: any) => { created.push(input); return 99; }),
      findById: vi.fn(async () => null),
      claimForExecution: vi.fn(async () => true),
    };
    const middleware = requireDualControl(DUAL_CONTROL_ACTIONS.USER_BALANCE_ADJUST, {
      store,
      actorOf: () => ({ id: over.actorId ?? "solo", email: "solo@example.com" }),
      countEligibleApprovers: async () => over.others ?? 0,
      onSoleAdministrator: (i) => soleAlerts.push(i),
      now: () => NOW,
    });
    return { middleware, store, created, soleAlerts };
  }

  function call(body: any = { amount: "5000", note: "goodwill" }) {
    const res = {
      statusCode: 0,
      body: null as any,
      status(c: number) { this.statusCode = c; return this; },
      json(p: any) { this.body = p; return this; },
    };
    let nexted = false;
    const req = {
      method: "PATCH", path: "/api/admin/users/u1/balance", baseUrl: "",
      params: { userId: "u1" }, body, ip: "203.0.113.7",
    };
    return { req, res, next: () => { nexted = true; }, wasNexted: () => nexted };
  }

  it("REFUSES rather than silently passing when there is nobody else to approve it", async () => {
    /*
     * ── CHANGED DELIBERATELY: the silent bypass is gone. ───────────────────────
     *
     * This used to assert `wasNexted() === true` — the action proceeded, an alert was logged,
     * and the administrator was never told that the second-approver control had just been
     * skipped on their behalf. That is a silent bypass of dual control, and "never silently
     * bypass dual control" is the rule this module exists to serve.
     *
     * The escape hatch still exists, because a platform with one Super Admin must not be
     * locked out of balance adjustments — but using it is now a deliberate, attributable act
     * (see the emergency-override case below). The refusal names exactly what to send, so the
     * console can render a confirmation step instead of guessing.
     */
    const h = soleHarness({ others: 0 });
    const { req, res, next, wasNexted } = call();
    await h.middleware(req as any, res as any, next);
    expect(wasNexted()).toBe(false);
    expect(res.statusCode).toBe(428);
    expect(res.body).toMatchObject({
      code: "DUAL_CONTROL_SOLE_ADMINISTRATOR",
      requires: { emergencyOverride: true },
    });
  });

  it("proceeds when the sole administrator explicitly invokes the emergency override", async () => {
    /*
     * The other half of the same property: the owner must never be locked out. An
     * acknowledged override runs the action — this is what keeps a single-Super-Admin
     * deployment usable, and it is why the refusal above is a 428 rather than a 403.
     */
    const h = soleHarness({ others: 0 });
    const { req, res, next, wasNexted } = call();
    (req as any).body = { ...(req as any).body, emergencyOverride: true };
    await h.middleware(req as any, res as any, next);
    expect(wasNexted()).toBe(true);
    expect(res.statusCode).toBe(0); // never answered — the route ran
  });

  it("distinguishes a refused attempt from an executed override in the alert", async () => {
    /*
     * The two outcomes must be separable in the security feed. A refusal is routine; an
     * executed override is the only circumstance in which a balance adjustment has no
     * witness, and collapsing them into one event would bury the one that matters.
     */
    const refused = soleHarness({ others: 0 });
    const a = call();
    await refused.middleware(a.req as any, a.res as any, a.next);
    expect(refused.soleAlerts[0]).toMatchObject({ overridden: false });

    const overridden = soleHarness({ others: 0 });
    const b = call();
    (b.req as any).body = { ...(b.req as any).body, emergencyOverride: true };
    await overridden.middleware(b.req as any, b.res as any, b.next);
    expect(overridden.soleAlerts[0]).toMatchObject({ overridden: true });
  });

  it("does NOT create a draft nobody could ever approve", async () => {
    // A draft that cannot be approved is worse than no control at all: it silently
    // converts the action into a permanent failure and leaves a row in the queue
    // for ever.
    const h = soleHarness({ others: 0 });
    const { req, res, next } = call();
    await h.middleware(req as any, res as any, next);
    expect(h.created).toHaveLength(0);
    expect(h.store.create).not.toHaveBeenCalled();
  });

  it("announces the bypass loudly rather than proceeding in silence", async () => {
    // The whole safety story here rests on this alert being raised. A dual-control
    // action that executed with one pair of eyes and no record is indistinguishable
    // from the control not existing.
    const h = soleHarness({ others: 0 });
    const { req, res, next } = call();
    await h.middleware(req as any, res as any, next);
    expect(h.soleAlerts).toHaveLength(1);
    expect(h.soleAlerts[0]).toMatchObject({
      actionKey: "USER_BALANCE_ADJUST",
      actorId: "solo",
      ip: "203.0.113.7",
    });
  });

  it("resumes enforcing the moment a second administrator exists", async () => {
    // Self-correcting: no flag to unset, nothing to remember.
    const h = soleHarness({ others: 1 });
    const { req, res, next, wasNexted } = call();
    await h.middleware(req as any, res as any, next);
    expect(wasNexted()).toBe(false);
    expect(res.statusCode).toBe(202);
    expect(res.body.code).toBe("DUAL_CONTROL_REQUIRED");
    expect(h.created).toHaveLength(1);
    expect(h.soleAlerts).toHaveLength(0);
  });

  it("is not a super-admin exemption — a second admin binds the super admin too", async () => {
    // The identity of the actor is never consulted. Only the existence of somebody
    // else. If this ever starts depending on who is asking, the highest-privilege
    // account has become the least supervised one.
    const h = soleHarness({ others: 2, actorId: "super-admin" });
    const { req, res, next, wasNexted } = call();
    await h.middleware(req as any, res as any, next);
    expect(wasNexted()).toBe(false);
    expect(res.statusCode).toBe(202);
  });

  it("still enforces when no counter is supplied at all", async () => {
    // Fail CLOSED on absence. A route wired without `countEligibleApprovers` must
    // keep the old, strict behaviour rather than silently losing the control.
    const created: any[] = [];
    const middleware = requireDualControl(DUAL_CONTROL_ACTIONS.USER_BALANCE_ADJUST, {
      store: {
        create: vi.fn(async (i: any) => { created.push(i); return 99; }),
        findById: async () => null,
        claimForExecution: async () => true,
      } as any,
      actorOf: () => ({ id: "solo" }),
      now: () => NOW,
    });
    const { req, res, next, wasNexted } = call();
    await middleware(req as any, res as any, next);
    expect(wasNexted()).toBe(false);
    expect(res.statusCode).toBe(202);
    expect(created).toHaveLength(1);
  });

  it("checks for an approver before it builds a draft, not after", async () => {
    // Order matters: the count query has to gate draft creation, otherwise the row
    // is written and then abandoned on every sole-admin action.
    const calls: string[] = [];
    const middleware = requireDualControl(DUAL_CONTROL_ACTIONS.USER_BALANCE_ADJUST, {
      store: {
        create: vi.fn(async () => { calls.push("create"); return 99; }),
        findById: async () => null,
        claimForExecution: async () => true,
      } as any,
      actorOf: () => ({ id: "solo" }),
      countEligibleApprovers: async () => { calls.push("count"); return 0; },
      onSoleAdministrator: () => calls.push("alert"),
      now: () => NOW,
    });
    const { req, res, next } = call();
    await middleware(req as any, res as any, next);
    expect(calls).toEqual(["count", "alert"]);
  });
});

describe("the sole-administrator wiring", () => {
  const routes = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");
  const telemetry = readFileSync(join(import.meta.dirname, "..", "securityTelemetry.ts"), "utf8");

  it("wires the approver count into the middleware", () => {
    /*
     * This asserts the WIRING only, deliberately.
     *
     * It used to assert the query's clauses as source text — `ne(users.id, …)`,
     * `eq(users.isAdmin, true)`, `isSuspended` — which was the weakest kind of test
     * in this file: it proved the characters were present, not that the query
     * returns the right number, and it broke the moment the query moved to its own
     * module without anything behaving differently.
     *
     * The query now lives in `../adminApprovers` precisely so it can be EXECUTED,
     * and its behaviour — including the bigint-to-string trap that would have made
     * the whole fix a silent no-op — is covered against a real query planner in
     * `admin-approver-count.db.test.ts`.
     */
    expect(routes).toContain("countEligibleApprovers");
    expect(routes).toContain("countOtherActiveAdmins");
  });

  it("keeps the counting query out of fourEyes, so the policy stays db-free", () => {
    // The whole dual-control policy is testable without a database because
    // fourEyes.ts imports only node:crypto and Express types. Worth protecting.
    const fourEyes = readFileSync(join(import.meta.dirname, "..", "fourEyes.ts"), "utf8");
    expect(fourEyes).not.toContain("@workspace/db");
    expect(fourEyes).not.toMatch(/from\s+"\.\/db"/);
  });

  it("records an EXECUTED override at critical severity, and a refusal below it", () => {
    /*
     * A money-moving admin action that executed unwitnessed is the highest-value line in the
     * security feed, so it must not be filterable as routine — that requirement is unchanged.
     * What changed is which event carries it.
     *
     * `admin_dual_control_sole_administrator` no longer means "it executed": the middleware now
     * refuses unless the override is explicit, so that event records the REFUSAL and is graded
     * medium. The executed override has its own event, and that is the critical one. Leaving
     * both at critical would bury the line that matters underneath the routine one.
     */
    expect(telemetry).toContain("admin_emergency_override");
    expect(telemetry).toContain('admin_emergency_override: "critical"');
    expect(telemetry).toContain("admin_dual_control_sole_administrator");
    expect(telemetry).toContain('admin_dual_control_sole_administrator: "medium"');
  });
});
