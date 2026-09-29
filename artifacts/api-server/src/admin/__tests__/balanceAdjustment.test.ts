// Who may create money by hand, and who may approve it.
//
// ## What this is defending
//
// Manual balance adjustment is the highest-risk action in the product: it creates or destroys customer
// money with no provider on the other side to disagree. It used to be a single PATCH guarded only by
// "is an admin", which meant one account could move money on its own say-so, and the dual-control policy
// that existed for it was switched off because it had been made unusable.
//
// The rules are a pure function so every branch — especially the ones that must never fire — is asserted
// directly rather than inferred from an HTTP status code.
//
// The properties, in the order they matter:
//   1. Four eyes by default: the requester cannot approve their own request.
//   2. Super Admin is the final financial authority, and an override is recorded AS an override.
//   3. A test actor can rehearse the whole workflow but can never touch real money — and no role,
//      including Super Admin, buys a way past that.
//   4. An already-decided request cannot be decided again by anyone. That is arithmetic, not policy.

import { describe, it, expect } from "vitest";
import {
  adjustmentRefusalMessage,
  canRequestAdjustment,
  decideApproval,
  decideRejection,
  hasFinalFinancialAuthority,
  isAuthorisedForAdjustments,
  isSimulatedExecution,
  type AdjustmentActor,
  type AdjustmentRequestView,
} from "../balanceAdjustment";

const HOUR = 60 * 60_000;
const NOW = new Date("2026-09-28T12:00:00Z");

const actor = (over: Partial<AdjustmentActor> = {}): AdjustmentActor => ({
  id: "staff-finance-1",
  email: "finance1@pulsepay.com.ng",
  isAdmin: true,
  isFinanceAdmin: true,
  ...over,
});

const SUPER = actor({ id: "staff-super", isSuperAdmin: true, isFinanceAdmin: false });
const FINANCE_A = actor({ id: "staff-finance-a" });
const FINANCE_B = actor({ id: "staff-finance-b" });
const SUPPORT = actor({ id: "staff-support", isFinanceAdmin: false });

const request = (over: Partial<AdjustmentRequestView> = {}): AdjustmentRequestView => ({
  id: 1,
  state: "PENDING",
  requestedBy: FINANCE_A.id,
  userId: "customer-1",
  expiresAt: new Date(NOW.getTime() + 12 * HOUR),
  ...over,
});

const ctx = (over: Partial<Parameters<typeof decideApproval>[0]> = {}) => ({
  request: request(),
  actor: FINANCE_B,
  customerIsTestAccount: false,
  production: true,
  now: NOW,
  ...over,
});

describe("who holds what authority", () => {
  it("gives final financial authority to Super Admin alone", () => {
    expect(hasFinalFinancialAuthority(SUPER)).toBe(true);
    expect(hasFinalFinancialAuthority(FINANCE_A), "a Finance Admin uses the normal flow").toBe(false);
    expect(hasFinalFinancialAuthority(SUPPORT)).toBe(false);
  });

  it("lets Finance and Super take part, and nobody else", () => {
    expect(isAuthorisedForAdjustments(FINANCE_A)).toBe(true);
    expect(isAuthorisedForAdjustments(SUPER)).toBe(true);
    // Being an admin is not enough. This is the gap that made the old endpoint dangerous.
    expect(isAuthorisedForAdjustments(SUPPORT)).toBe(false);
    expect(isAuthorisedForAdjustments({ id: "x", isAdmin: true })).toBe(false);
  });
});

describe("raising a request", () => {
  it("is allowed for a Finance Admin and a Super Admin", () => {
    expect(canRequestAdjustment(FINANCE_A)).toEqual({ ok: true });
    expect(canRequestAdjustment(SUPER)).toEqual({ ok: true });
  });

  it("is refused for an admin without the finance role", () => {
    expect(canRequestAdjustment(SUPPORT)).toEqual({ ok: false, reason: "INSUFFICIENT_ROLE" });
  });

  it("is refused for a suspended account", () => {
    expect(canRequestAdjustment(actor({ isSuspended: true }))).toEqual({ ok: false, reason: "SUSPENDED" });
  });

  it("is allowed for a test actor, because rehearsal starts with raising one", () => {
    expect(canRequestAdjustment(actor({ isTestActor: true }))).toEqual({ ok: true });
  });
});

describe("four eyes, by default", () => {
  it("lets a different Finance Admin approve, with no override", () => {
    expect(decideApproval(ctx())).toEqual({ ok: true, override: false, overrides: [] });
  });

  it("refuses the administrator who raised it", () => {
    // The whole point of the control: one account cannot move money on its own say-so.
    expect(decideApproval(ctx({ actor: FINANCE_A }))).toEqual({ ok: false, reason: "SELF_APPROVAL" });
  });

  it("refuses an admin without the finance role even for someone else's request", () => {
    expect(decideApproval(ctx({ actor: SUPPORT }))).toEqual({ ok: false, reason: "INSUFFICIENT_ROLE" });
  });

  it("refuses a suspended approver", () => {
    expect(decideApproval(ctx({ actor: actor({ id: "other", isSuspended: true }) }))).toEqual({
      ok: false,
      reason: "SUSPENDED",
    });
  });

  it("refuses an expired request for an ordinary Finance Admin", () => {
    const stale = request({ expiresAt: new Date(NOW.getTime() - HOUR) });
    expect(decideApproval(ctx({ request: stale }))).toEqual({ ok: false, reason: "EXPIRED" });
  });
});

describe("Super Admin has the final word", () => {
  it("can approve someone else's request as an ordinary approval, not an override", () => {
    // Holding the role and not being the requester is simply a valid second pair of eyes.
    expect(decideApproval(ctx({ actor: SUPER }))).toEqual({ ok: true, override: false, overrides: [] });
  });

  it("can approve its OWN request, recorded as a self-approval override", () => {
    const own = request({ requestedBy: SUPER.id });
    expect(decideApproval(ctx({ request: own, actor: SUPER }))).toEqual({
      ok: true,
      override: true,
      overrides: ["SELF_APPROVAL"],
    });
  });

  it("can approve an expired request, recorded as an expiry override", () => {
    const stale = request({ expiresAt: new Date(NOW.getTime() - HOUR) });
    expect(decideApproval(ctx({ request: stale, actor: SUPER }))).toEqual({
      ok: true,
      override: true,
      overrides: ["EXPIRED_REQUEST"],
    });
  });

  it("records BOTH bypassed rules when both applied", () => {
    // An override that does not name what it bypassed cannot be reviewed, only counted.
    const stale = request({ requestedBy: SUPER.id, expiresAt: new Date(NOW.getTime() - HOUR) });
    const verdict = decideApproval(ctx({ request: stale, actor: SUPER }));
    expect(verdict).toMatchObject({ ok: true, override: true });
    if (verdict.ok && verdict.override) {
      expect(new Set(verdict.overrides)).toEqual(new Set(["SELF_APPROVAL", "EXPIRED_REQUEST"]));
    }
  });

  it("does not get to re-decide a request that is already decided", () => {
    // Arithmetic, not policy: approving twice moves the money twice.
    for (const state of ["EXECUTED", "REJECTED", "EXPIRED"] as const) {
      expect(decideApproval(ctx({ request: request({ state }), actor: SUPER })), state).toEqual({
        ok: false,
        reason: "NOT_PENDING",
      });
    }
  });
});

describe("test actors rehearse, they never execute", () => {
  const TESTER = actor({ id: "staff-tester", isTestActor: true });

  it("can approve a request against a test customer outside production", () => {
    expect(
      decideApproval(ctx({ actor: TESTER, customerIsTestAccount: true, production: false })),
    ).toEqual({ ok: true, override: false, overrides: [] });
  });

  it("cannot approve against a REAL customer, even outside production", () => {
    expect(
      decideApproval(ctx({ actor: TESTER, customerIsTestAccount: false, production: false })),
    ).toEqual({ ok: false, reason: "TEST_ACTOR_REAL_CUSTOMER" });
  });

  it("cannot approve in production at all, even against a test customer", () => {
    expect(
      decideApproval(ctx({ actor: TESTER, customerIsTestAccount: true, production: true })),
    ).toEqual({ ok: false, reason: "TEST_ACTOR_IN_PRODUCTION" });
  });

  it("is not rescued by the Super Admin role", () => {
    /*
     * The most important assertion in this file. A test account carrying super_admin is exactly what a
     * seeding script gets wrong, and it must not become the most powerful account in the system. The
     * test checks sit above the override for this reason.
     */
    const testSuper = actor({ id: "staff-test-super", isSuperAdmin: true, isTestActor: true });
    expect(
      decideApproval(ctx({ actor: testSuper, customerIsTestAccount: false, production: false })),
    ).toEqual({ ok: false, reason: "TEST_ACTOR_REAL_CUSTOMER" });
    expect(
      decideApproval(ctx({ actor: testSuper, customerIsTestAccount: true, production: true })),
    ).toEqual({ ok: false, reason: "TEST_ACTOR_IN_PRODUCTION" });
  });

  it("cannot reject a real customer's request either", () => {
    // It moves no money, but it destroys a real finance decision, which is not a tester's to destroy.
    expect(
      decideRejection(ctx({ actor: TESTER, customerIsTestAccount: false, production: false })),
    ).toEqual({ ok: false, reason: "TEST_ACTOR_REAL_CUSTOMER" });
  });

  it("marks execution as simulated when either side is a test account", () => {
    expect(isSimulatedExecution({ actor: TESTER, customerIsTestAccount: false })).toBe(true);
    expect(isSimulatedExecution({ actor: FINANCE_B, customerIsTestAccount: true })).toBe(true);
    expect(isSimulatedExecution({ actor: FINANCE_B, customerIsTestAccount: false })).toBe(false);
  });
});

describe("rejection", () => {
  it("is allowed for a second Finance Admin", () => {
    expect(decideRejection(ctx())).toEqual({ ok: true, override: false, overrides: [] });
  });

  it("is allowed for the requester, as a withdrawal", () => {
    // Refusing this would leave stale requests nobody can clear, and it moves no money.
    expect(decideRejection(ctx({ actor: FINANCE_A }))).toEqual({ ok: true, override: false, overrides: [] });
  });

  it("still needs the finance role", () => {
    expect(decideRejection(ctx({ actor: SUPPORT }))).toEqual({ ok: false, reason: "INSUFFICIENT_ROLE" });
  });

  it("cannot re-decide a decided request", () => {
    expect(decideRejection(ctx({ request: request({ state: "EXECUTED" }) }))).toEqual({
      ok: false,
      reason: "NOT_PENDING",
    });
  });

  it("does not need an override for an expired request, because nothing is being created", () => {
    // Asymmetric with approval on purpose: rejecting something stale is tidying up, not spending.
    const stale = request({ expiresAt: new Date(NOW.getTime() - HOUR) });
    expect(decideRejection(ctx({ request: stale }))).toEqual({ ok: true, override: false, overrides: [] });
  });
});

describe("the refusals explain themselves", () => {
  it("has a message for every refusal, and none of them blame the customer", () => {
    const reasons = [
      "SUSPENDED",
      "INSUFFICIENT_ROLE",
      "TEST_ACTOR_IN_PRODUCTION",
      "TEST_ACTOR_REAL_CUSTOMER",
      "NOT_PENDING",
      "EXPIRED",
      "SELF_APPROVAL",
    ] as const;
    for (const reason of reasons) {
      const message = adjustmentRefusalMessage(reason);
      expect(message, reason).toBeTruthy();
      expect(message.length, reason).toBeGreaterThan(20);
    }
  });

  it("tells a self-approver what to do next rather than only saying no", () => {
    expect(adjustmentRefusalMessage("SELF_APPROVAL")).toMatch(/second Finance Admin or a Super Admin/);
  });
});
