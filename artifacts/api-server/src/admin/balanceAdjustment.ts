/**
 * Who may request a manual balance adjustment, and who may approve one.
 *
 * ## Why this is a separate, pure module
 *
 * Creating money by hand is the highest-risk action in the product. The rules below are the whole
 * control, so they are written as pure functions over plain data: no database, no Express, no clock.
 * That means every branch — including the ones that must never fire — can be asserted directly instead
 * of being inferred from an HTTP response.
 *
 * ## The rules
 *
 * **Four eyes by default.** A request is raised by one authorised administrator and approved by a
 * different one. The requester cannot approve their own request, which is the entire point: it stops a
 * single compromised or dishonest account from moving money on its own say-so.
 *
 * **Super Admin is the final financial authority.** A Super Admin may approve their own request, and may
 * act on any pending request regardless of the normal flow. When that happens it is recorded as an
 * override, naming the rule that was bypassed — an override that is not visibly an override is worse
 * than no control at all, because it looks like a normal approval in the audit trail.
 *
 * **Test actors can rehearse but never execute.** Developers and testers need to walk the whole
 * workflow. They may do so against customers that are themselves test accounts. They may never approve
 * an adjustment against a real customer, and in production they may not approve at all. These two checks
 * sit ABOVE the Super Admin override on purpose: a Super Admin flag on a test account does not buy a way
 * through, because otherwise the safest-sounding account in a sandbox becomes the most dangerous one.
 *
 * **Already-decided is not overridable.** Re-approving an executed adjustment would move the money
 * twice. That is arithmetic, not policy, so no role can override it.
 */

export type AdjustmentDirection = "CREDIT" | "DEBIT";

/**
 * `EXECUTED` means approved AND applied, in one transaction. There is deliberately no APPROVED-but-not-
 * applied state: a window in which an approval exists and the money has not moved is a window in which
 * nobody can say whether the customer was paid.
 */
export type AdjustmentState = "PENDING" | "EXECUTED" | "REJECTED" | "EXPIRED";

export interface AdjustmentActor {
  id: string;
  email?: string | null;
  isAdmin?: boolean | null;
  isSuperAdmin?: boolean | null;
  isFinanceAdmin?: boolean | null;
  /** A developer or tester account. May rehearse the workflow; may never move real money. */
  isTestActor?: boolean | null;
  isSuspended?: boolean | null;
}

export interface AdjustmentRequestView {
  id: number;
  state: AdjustmentState;
  /** The administrator who raised it. Compared against the approver to enforce four eyes. */
  requestedBy: string;
  /** The customer whose balance would move. */
  userId: string;
  expiresAt: Date | string;
}

export type RequestRefusal = "SUSPENDED" | "INSUFFICIENT_ROLE";

export type DecisionRefusal =
  | "SUSPENDED"
  | "INSUFFICIENT_ROLE"
  | "TEST_ACTOR_IN_PRODUCTION"
  | "TEST_ACTOR_REAL_CUSTOMER"
  | "NOT_PENDING"
  | "EXPIRED"
  | "SELF_APPROVAL";

/** Which rule a Super Admin bypassed. Recorded on the row and in the audit trail. */
export type OverrideKind = "SELF_APPROVAL" | "EXPIRED_REQUEST";

export type RequestVerdict = { ok: true } | { ok: false; reason: RequestRefusal };

export type DecisionVerdict =
  | { ok: true; override: false; overrides: [] }
  | { ok: true; override: true; overrides: OverrideKind[] }
  | { ok: false; reason: DecisionRefusal };

/**
 * Final financial authority. Only Super Admin holds it.
 *
 * Kept as its own predicate rather than inlined so that "who can override" has exactly one definition.
 * Finance Admins move money through the normal flow; they do not get to skip the second pair of eyes.
 */
export function hasFinalFinancialAuthority(actor: AdjustmentActor): boolean {
  return !!actor.isSuperAdmin;
}

/** Authorised to take part in adjustments at all: Finance Admin or Super Admin. Not every admin. */
export function isAuthorisedForAdjustments(actor: AdjustmentActor): boolean {
  return !!(actor.isSuperAdmin || actor.isFinanceAdmin);
}

export function canRequestAdjustment(actor: AdjustmentActor): RequestVerdict {
  if (actor.isSuspended) return { ok: false, reason: "SUSPENDED" };
  if (!isAuthorisedForAdjustments(actor)) return { ok: false, reason: "INSUFFICIENT_ROLE" };
  return { ok: true };
}

export interface DecisionContext {
  request: AdjustmentRequestView;
  actor: AdjustmentActor;
  /** Whether the CUSTOMER on the request is itself a test account. */
  customerIsTestAccount: boolean;
  /** True in production. A test actor may not approve here under any circumstances. */
  production: boolean;
  now?: Date;
}

function expired(request: AdjustmentRequestView, now: Date): boolean {
  const at = request.expiresAt instanceof Date ? request.expiresAt : new Date(request.expiresAt);
  return at.getTime() <= now.getTime();
}

/**
 * May this actor approve and execute this request, and is it an override?
 *
 * Check order is the security design, not tidiness. The absolute prohibitions come first so that no
 * later allowance can reach past them.
 */
export function decideApproval(ctx: DecisionContext): DecisionVerdict {
  const { request, actor, customerIsTestAccount, production } = ctx;
  const now = ctx.now ?? new Date();

  if (actor.isSuspended) return { ok: false, reason: "SUSPENDED" };
  if (!isAuthorisedForAdjustments(actor)) return { ok: false, reason: "INSUFFICIENT_ROLE" };

  /*
   * Above the override on purpose. A test actor holding the Super Admin flag is exactly the account an
   * attacker — or an honest mistake in a seeding script — would reach for, so the test rules are not
   * something any role can buy past.
   */
  if (actor.isTestActor && production) return { ok: false, reason: "TEST_ACTOR_IN_PRODUCTION" };
  if (actor.isTestActor && !customerIsTestAccount) {
    return { ok: false, reason: "TEST_ACTOR_REAL_CUSTOMER" };
  }

  // Not policy but arithmetic: approving twice would move the money twice. No role overrides this.
  if (request.state !== "PENDING") return { ok: false, reason: "NOT_PENDING" };

  const overrides: OverrideKind[] = [];
  const superAdmin = hasFinalFinancialAuthority(actor);

  if (expired(request, now)) {
    if (!superAdmin) return { ok: false, reason: "EXPIRED" };
    overrides.push("EXPIRED_REQUEST");
  }

  if (actor.id === request.requestedBy) {
    if (!superAdmin) return { ok: false, reason: "SELF_APPROVAL" };
    overrides.push("SELF_APPROVAL");
  }

  if (overrides.length > 0) return { ok: true, override: true, overrides };
  return { ok: true, override: false, overrides: [] };
}

/**
 * May this actor reject the request?
 *
 * Deliberately more permissive than approval in one respect: the requester may reject their own request.
 * That is a withdrawal, it moves no money, and forbidding it would leave stale requests that nobody is
 * able to clear. It is still recorded, and it still requires the role.
 *
 * Test-actor limits still apply. A tester rejecting a real customer's pending adjustment moves no money
 * either, but it does destroy a real finance decision, and that is not theirs to destroy.
 */
export function decideRejection(ctx: DecisionContext): DecisionVerdict {
  const { request, actor, customerIsTestAccount, production } = ctx;

  if (actor.isSuspended) return { ok: false, reason: "SUSPENDED" };
  if (!isAuthorisedForAdjustments(actor)) return { ok: false, reason: "INSUFFICIENT_ROLE" };
  if (actor.isTestActor && production) return { ok: false, reason: "TEST_ACTOR_IN_PRODUCTION" };
  if (actor.isTestActor && !customerIsTestAccount) {
    return { ok: false, reason: "TEST_ACTOR_REAL_CUSTOMER" };
  }
  if (request.state !== "PENDING") return { ok: false, reason: "NOT_PENDING" };

  return { ok: true, override: false, overrides: [] };
}

/** Whether the adjustment should move real money, or be recorded as a rehearsal that moved none. */
export function isSimulatedExecution(ctx: {
  actor: AdjustmentActor;
  customerIsTestAccount: boolean;
}): boolean {
  return !!ctx.actor.isTestActor || ctx.customerIsTestAccount;
}

export function adjustmentRefusalMessage(reason: DecisionRefusal | RequestRefusal): string {
  switch (reason) {
    case "SUSPENDED":
      return "Your administrator account is suspended.";
    case "INSUFFICIENT_ROLE":
      return "Manual balance adjustments require the Finance Admin or Super Admin role.";
    case "TEST_ACTOR_IN_PRODUCTION":
      return "Test accounts cannot approve balance adjustments in production.";
    case "TEST_ACTOR_REAL_CUSTOMER":
      return "Test accounts can only adjust the balance of other test accounts.";
    case "NOT_PENDING":
      return "That request has already been decided.";
    case "EXPIRED":
      return "That request has expired. Raise it again, or ask a Super Admin to override.";
    case "SELF_APPROVAL":
      return (
        "You raised this request, so you cannot approve it. A second Finance Admin or a Super Admin " +
        "must approve it."
      );
  }
}
