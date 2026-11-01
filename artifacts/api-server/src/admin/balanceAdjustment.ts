/**
 * Who may request a manual balance adjustment, and who may approve one.
 *
 * Pure functions with no database, Express or clock, so every branch can be tested directly.
 * Approval needs a second administrator. A Super Admin may self-approve or approve an expired
 * request, recorded as an override naming the bypassed rule. Test actors may only act on test
 * customers and never in production, and this is checked before any override. A request that is
 * no longer pending cannot be approved by anyone.
 */

export type AdjustmentDirection = "CREDIT" | "DEBIT";

/**
 * `EXECUTED` means approved and applied in one transaction. There is no approved-but-unapplied
 * state, so it is always clear whether the customer was paid.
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
 * Final financial authority, held only by Super Admin. The single definition of who can override.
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
 * Check order matters: absolute prohibitions come first so no later allowance can bypass them.
 */
export function decideApproval(ctx: DecisionContext): DecisionVerdict {
  const { request, actor, customerIsTestAccount, production } = ctx;
  const now = ctx.now ?? new Date();

  if (actor.isSuspended) return { ok: false, reason: "SUSPENDED" };
  if (!isAuthorisedForAdjustments(actor)) return { ok: false, reason: "INSUFFICIENT_ROLE" };

  /*
   * Checked before the override so a test account with the Super Admin flag cannot bypass it.
   */
  if (actor.isTestActor && production) return { ok: false, reason: "TEST_ACTOR_IN_PRODUCTION" };
  if (actor.isTestActor && !customerIsTestAccount) {
    return { ok: false, reason: "TEST_ACTOR_REAL_CUSTOMER" };
  }

  // Approving twice would move the money twice, so no role overrides this.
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
 * Unlike approval, the requester may reject their own request, since that moves no money. The role
 * and test-actor limits still apply.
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
