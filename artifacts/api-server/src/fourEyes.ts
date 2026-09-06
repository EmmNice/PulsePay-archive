/**
 * Dual control ("four eyes") for the admin actions that cannot be undone.
 *
 * ── The problem ─────────────────────────────────────────────────────────────────
 *
 * Every other control added so far answers "is this really an administrator?".
 * Dual control answers a different question: "is one administrator enough?". For
 * crediting a wallet, lifting a suspension, or raising the system-wide transfer
 * limits, the answer is no — a single compromised or dishonest admin account is
 * otherwise a complete loss, and the audit trail only tells you afterwards.
 *
 * ── The shape of the enforcement ────────────────────────────────────────────────
 *
 * A middleware, not a rewrite of each handler. `requireDualControl(key)` sits on the
 * route after the role gate:
 *
 *   first call   → no approval token, so the request is NOT executed. The body is
 *                  recorded as a draft and the caller gets 202 with its id.
 *   second call  → carries `approvalId` for a draft that ANOTHER admin approved and
 *                  whose fingerprint matches this exact body, so it proceeds.
 *
 * Putting it in the handlers instead would mean 4 copies of the state machine today
 * and a 5th written from memory next month. Putting it in the middleware also means
 * the handler is reached only when the action is authorised, so no handler has to
 * remember to check.
 *
 * ── Why the payload is fingerprinted ───────────────────────────────────────────
 *
 * An approval must license one specific action. If the token were merely "draft 41 was
 * approved", the drafter could then send draft 41's id with a different amount and the
 * approval would cover it. The fingerprint is over the canonical body plus the method
 * and path, so changing anything — the amount, the target user, the route — invalidates
 * it and produces a fresh draft instead.
 *
 * ── Why execution is single-use and claimed before the handler runs ────────────
 *
 * The draft is moved APPROVED → EXECUTED by a conditional UPDATE that only matches
 * while it is still APPROVED, and that happens BEFORE the handler runs. Two concurrent
 * replays therefore cannot both proceed: exactly one claims the row.
 *
 * The cost is that a handler which then fails burns the approval, and the pair must
 * draft again. That is the right trade for money: the alternative — marking it executed
 * only on success — leaves a window in which the same approval can be spent twice, and
 * a duplicate credit is far worse than a repeated approval.
 *
 * ── What is deliberately NOT under dual control ────────────────────────────────
 *
 * The kill switches in bank_controls. Those exist to stop something that is going
 * wrong right now, and requiring a second pair of eyes to switch off a leaking feature
 * would turn a safety control into an outage. They are audited instead.
 */

import { createHash } from "node:crypto";
import type { Request, Response, NextFunction, RequestHandler } from "express";

/** How long a draft, approved or not, remains spendable. */
export const DUAL_CONTROL_TTL_MS = 24 * 60 * 60 * 1000;

export type PendingActionState = "PENDING" | "APPROVED" | "REJECTED" | "EXECUTED" | "EXPIRED";

/**
 * How much a privileged action can cost if it is wrong or malicious.
 *
 * The point of grading rather than treating every admin action the same is stated at the top
 * of this file: dual control on everything is dual control on nothing. The grade decides what
 * the platform ASKS FOR, and each level is strictly additive:
 *
 *   low       — an authorised action. Proceeds. Captured by the standard admin audit trail.
 *   medium    — proceeds, and emits its own security event beyond the audit row.
 *   high      — requires EXPLICIT confirmation in the request (`confirm: true`), so a
 *               destructive action cannot be triggered by a mis-click or a replayed form.
 *   critical  — requires a second authorised administrator when one exists, and an explicit,
 *               audited `emergencyOverride` when one does not.
 *
 * `critical` is the only level that involves a second person, which is what keeps the control
 * meaningful; everything below it is about making the actor's intent unambiguous and the record
 * complete.
 */
export type AdminRiskLevel = "low" | "medium" | "high" | "critical";

/** Truthy in the shapes a JSON body and a form post can both produce. */
function body_isTrue(value: unknown): boolean {
  return value === true || value === "true" || value === 1 || value === "1";
}

export interface DualControlAction {
  /** Stable identifier, e.g. USER_BALANCE_ADJUST. */
  key: string;
  /** Shown to the approving admin. Must describe the risk, not the endpoint. */
  label: string;
  targetType?: string;
  /**
   * How costly this action is if wrong. Everything in `DUAL_CONTROL_ACTIONS` is `critical` by
   * definition — it is in this table because it needs a second pair of eyes. The field is
   * carried so the refusal payload and the audit record can state the grade rather than
   * leaving the caller to infer it.
   */
  risk?: AdminRiskLevel;
  /** Which role may approve. Undefined means any admin other than the requester. */
  approverRole?: "super" | "finance" | "compliance";
  /**
   * Restrict dual control to the risky direction of a two-way route. Returning false
   * lets the request through untouched.
   */
  appliesWhen?: (req: Request) => boolean;
}

/**
 * Canonical JSON: object keys sorted at every depth.
 *
 * `{a:1,b:2}` and `{b:2,a:1}` are the same instruction and must produce the same
 * fingerprint, or an approval would be invalidated by nothing more than a change in
 * property order — different browsers, different serialisers, same intent.
 */
export function canonicalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalise);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      // `undefined` and a missing key are the same instruction; JSON.stringify drops
      // one and keeps the other, so they are normalised here.
      if (v !== undefined) out[key] = canonicalise(v);
    }
    return out;
  }
  return value;
}

/**
 * The identity of an action: what is being done, to what, with which values.
 *
 * The approval token field is excluded — the second request necessarily contains it and
 * the first necessarily does not, so including it would guarantee a mismatch.
 */
export function fingerprintAction(input: {
  actionKey: string;
  method: string;
  path: string;
  body: unknown;
}): string {
  const body = { ...(input.body as Record<string, unknown> | null ?? {}) };
  delete body.approvalId;
  delete body.dualControlReason;
  const canonical = JSON.stringify({
    actionKey: input.actionKey,
    method: input.method.toUpperCase(),
    path: input.path,
    body: canonicalise(body),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export interface StoredAction {
  id: number;
  actionKey: string;
  fingerprint: string;
  state: string;
  requestedBy: string;
  approvedBy: string | null;
  expiresAt: Date | string;
}

export type ApprovalRefusal =
  | "not_found"
  | "wrong_action"
  | "payload_changed"
  | "not_approved"
  | "already_used"
  | "rejected"
  | "expired"
  | "self_approved";

/**
 * Is this stored draft a licence to run THIS request, right now?
 *
 * Pure, and separated from the database work so every refusal reason can be tested
 * directly. Each reason is distinct because "why was this refused?" is the first
 * question during an incident, and a single boolean cannot answer it.
 */
export function evaluateApproval(
  action: StoredAction | null | undefined,
  expected: { actionKey: string; fingerprint: string; requesterId: string },
  now: Date = new Date(),
): { ok: true } | { ok: false; reason: ApprovalRefusal } {
  if (!action) return { ok: false, reason: "not_found" };
  if (action.actionKey !== expected.actionKey) return { ok: false, reason: "wrong_action" };
  if (action.fingerprint !== expected.fingerprint) return { ok: false, reason: "payload_changed" };
  if (action.state === "EXECUTED") return { ok: false, reason: "already_used" };
  if (action.state === "REJECTED") return { ok: false, reason: "rejected" };
  if (action.state === "EXPIRED") return { ok: false, reason: "expired" };
  if (action.state !== "APPROVED") return { ok: false, reason: "not_approved" };
  const expiry = action.expiresAt instanceof Date ? action.expiresAt : new Date(action.expiresAt);
  if (expiry.getTime() <= now.getTime()) return { ok: false, reason: "expired" };
  /*
   * The whole point, checked again at execution rather than trusted from approval
   * time: two people, not one person twice. A privilege change between approval and
   * execution cannot turn a self-approval into a valid one.
   */
  if (!action.approvedBy || action.approvedBy === action.requestedBy) {
    return { ok: false, reason: "self_approved" };
  }
  return { ok: true };
}

/** Whether this admin may approve, given the action's required role. */
export function canApprove(
  action: { requestedBy: string; approverRole?: string | null },
  approver: {
    id: string;
    isSuperAdmin?: boolean | null;
    isFinanceAdmin?: boolean | null;
    isComplianceAdmin?: boolean | null;
  },
): { ok: true } | { ok: false; reason: "self_approval" | "insufficient_role" } {
  // Not even a super-admin may approve their own draft. A control that the most
  // privileged account can satisfy alone is not dual control.
  if (approver.id === action.requestedBy) return { ok: false, reason: "self_approval" };
  const role = action.approverRole ?? null;
  if (!role || approver.isSuperAdmin) return { ok: true };
  if (role === "finance" && approver.isFinanceAdmin) return { ok: true };
  if (role === "compliance" && approver.isComplianceAdmin) return { ok: true };
  if (role === "super") return { ok: false, reason: "insufficient_role" };
  return { ok: false, reason: "insufficient_role" };
}

/** State transitions permitted on a draft. Anything absent here is refused. */
export function nextState(
  current: string,
  event: "approve" | "reject" | "execute",
): PendingActionState | null {
  if (current === "PENDING" && event === "approve") return "APPROVED";
  if (current === "PENDING" && event === "reject") return "REJECTED";
  // An approved draft can still be withdrawn, right up until it is spent.
  if (current === "APPROVED" && event === "reject") return "REJECTED";
  if (current === "APPROVED" && event === "execute") return "EXECUTED";
  return null;
}

export interface DualControlStore {
  /** Insert a draft and return its id. */
  create(input: {
    actionKey: string;
    method: string;
    path: string;
    targetType?: string;
    targetId?: string;
    payload: string;
    fingerprint: string;
    reason?: string;
    requestedBy: string;
    requestedByEmail?: string;
    expiresAt: Date;
    requestIp?: string;
  }): Promise<number>;
  findById(id: number): Promise<StoredAction | null>;
  /**
   * Move APPROVED → EXECUTED, returning false if the row was not in that state.
   * MUST be a single conditional UPDATE: this is what makes an approval single-use
   * under concurrency.
   */
  claimForExecution(id: number, now: Date): Promise<boolean>;
}

export interface DualControlDeps {
  store: DualControlStore;
  actorOf(req: Request): { id: string; email?: string } | null;
  /**
   * How many OTHER administrators could approve this, given the role it demands.
   * Optional; when absent, dual control always applies.
   *
   * ## Why this exists
   *
   * Dual control means "two people". On a deployment with exactly one administrator there
   * is no second person, so the control does not protect anything — it just makes the
   * action impossible. The operator drafts a balance adjustment, sees "needs a second
   * administrator's approval", and there is nobody to ask. The feature is dead, and the
   * ordinary response to a dead safety feature is to rip it out.
   *
   * So the control degrades honestly instead: with no eligible approver it permits the
   * action and says so, loudly, through `onSoleAdministrator`. The moment a second
   * eligible administrator exists it resumes enforcing, with no configuration and
   * nothing to remember to turn back on.
   *
   * ## Why `approverRole` is passed, and why omitting it was a real outage
   *
   * "Eligible" has to mean the same thing here as it does in `canApprove`, or the two
   * disagree and the disagreement is a deadlock. This implementation was originally
   * asked "is there anybody else at all?" — so on a deployment whose only other admin
   * held no role flags, it answered 1, dual control applied, and then `canApprove`
   * refused that sole candidate for `insufficient_role`. The draft could never be
   * approved by anybody. Manual balance adjustment was not restricted, it was
   * impossible, and it failed by silently queueing.
   *
   * The question is therefore "is there anybody who could actually approve THIS?".
   *
   * This is still deliberately NOT a super-admin exemption. Exempting the
   * highest-privilege account would be exactly backwards — that account is the one an
   * attacker wants, and the one whose actions most need a witness. A super admin with
   * one finance-admin colleague is bound by this control exactly as before; what
   * changed is only that a colleague who *cannot* approve no longer counts as one who
   * can.
   */
  countEligibleApprovers?(
    actorId: string,
    approverRole?: DualControlAction["approverRole"],
  ): Promise<number>;
  onDrafted?(info: { id: number; actionKey: string; actorId: string; ip?: string }): void;
  onRefused?(info: { actionKey: string; actorId: string; reason: ApprovalRefusal; ip?: string }): void;
  onExecuted?(info: { id: number; actionKey: string; actorId: string; approverId: string }): void;
  /**
   * Raised when the action proceeded because no second administrator could have
   * approved it. `approverRole` is included because "there is no second admin" and
   * "no admin holds Finance Admin" are different operational problems with different
   * fixes, and the audit trail should say which one it was.
   */
  onSoleAdministrator?(info: {
    actionKey: string;
    actorId: string;
    approverRole?: DualControlAction["approverRole"];
    ip?: string;
    /**
     * Whether the administrator actually invoked the emergency override.
     *
     * Both outcomes are reported, and the distinction is the whole value of the signal:
     * `false` is "somebody attempted a critical action with no second approver and was
     * refused", `true` is "a critical action proceeded on one person's authority". The first
     * is routine and expected; the second is the one that must be reviewable afterwards.
     */
    overridden: boolean;
    /** Operator-supplied justification, when the request carried one. */
    reason?: string;
  }): void;
  now?(): Date;
}

/**
 * Route middleware enforcing dual control for one action.
 *
 * Mount AFTER the admin gate and role middleware: a draft should only ever be created
 * by somebody who could have performed the action alone before this existed.
 */
export function requireDualControl(action: DualControlAction, deps: DualControlDeps): RequestHandler {
  /*
   * Annotated as RequestHandler rather than left to inference: without it Express
   * resolves a different overload for every route this is mounted on, and the handlers
   * downstream see req.params widened to string | string[].
   */
  return async function dualControlMiddleware(req: Request, res: Response, next: NextFunction) {
    /*
     * Some routes are only risky in one direction. `PATCH /users/:id/suspend` both
     * suspends and lifts a suspension; suspending protects the customer and must stay
     * immediate, while LIFTING one is the action an attacker wants. `appliesWhen` lets a
     * single route be half-controlled rather than forcing it to be split in two.
     */
    if (action.appliesWhen && !action.appliesWhen(req)) return next();

    const now = deps.now?.() ?? new Date();
    const actor = deps.actorOf(req);
    if (!actor) {
      // Should be unreachable behind the admin gate; refuse rather than assume.
      res.status(404).json({ message: "Not found" });
      return;
    }

    /*
     * Is there anybody who could actually approve this?
     *
     * Checked before a draft is created, because creating one that nobody can ever approve
     * is worse than not having the control: it silently converts the action into a
     * permanent failure, and leaves a row in the queue for ever. That is not
     * hypothetical — it is what happened here, three times, before `approverRole` was
     * passed through.
     *
     * The check is "could anybody else approve THIS", not "who is asking" — see
     * `countEligibleApprovers`. One eligible peer means the control applies to both of
     * them, super-admin included.
     */
    if (deps.countEligibleApprovers) {
      const others = await deps.countEligibleApprovers(actor.id, action.approverRole);
      if (others === 0) {
        /*
         * ── SOLE ADMINISTRATOR: an EXPLICIT emergency override, not a silent bypass ──
         *
         * This used to call `onSoleAdministrator` and then `next()` unconditionally: the
         * action proceeded, a CRITICAL event was logged, and the administrator was never
         * told that the second-approver control had just been skipped on their behalf. That
         * is a silent bypass of dual control, and "never silently bypass dual control" is
         * the one rule this whole module exists to serve.
         *
         * The platform genuinely has one Super Admin, so REFUSING outright would lock the
         * owner out of balance adjustments, unsuspensions and limit changes — which is why
         * the bypass existed. The fix is not to remove the escape hatch but to make using it
         * a deliberate act: the request must carry `emergencyOverride: true`, and doing so
         * produces its own audit event naming the control that was skipped.
         *
         * So the outcomes are now: no override → 428 explaining exactly what to send;
         * override → proceeds, loudly and attributably. The moment a second eligible
         * approver exists this branch stops being reached at all and ordinary dual control
         * resumes with no code change.
         */
        const overrideRequested =
          body_isTrue((req.body as Record<string, unknown> | undefined)?.emergencyOverride);

        if (!overrideRequested) {
          deps.onSoleAdministrator?.({
            actionKey: action.key,
            actorId: actor.id,
            approverRole: action.approverRole,
            ip: req.ip,
            overridden: false,
          });
          res.status(428).json({
            code: "DUAL_CONTROL_SOLE_ADMINISTRATOR",
            message:
              `${action.label} normally requires approval from a second administrator, and there ` +
              `is currently no other eligible approver. To proceed on your own authority, resend ` +
              `this request with "emergencyOverride": true. The override is recorded against your ` +
              `account.`,
            action: action.key,
            risk: action.risk ?? "critical",
            requires: { emergencyOverride: true },
          });
          return;
        }

        deps.onSoleAdministrator?.({
          actionKey: action.key,
          actorId: actor.id,
          approverRole: action.approverRole,
          ip: req.ip,
          overridden: true,
          reason:
            typeof (req.body as any)?.dualControlReason === "string"
              ? (req.body as any).dualControlReason
              : undefined,
        });
        return next();
      }
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const fingerprint = fingerprintAction({
      actionKey: action.key,
      method: req.method,
      // originalUrl carries the query string, which can change behaviour; the path as
      // Express matched it is what identifies the target.
      path: req.baseUrl ? `${req.baseUrl}${req.path}` : req.path,
      body,
    });

    const rawApprovalId = body.approvalId;
    if (rawApprovalId === undefined || rawApprovalId === null || rawApprovalId === "") {
      const expiresAt = new Date(now.getTime() + DUAL_CONTROL_TTL_MS);
      const id = await deps.store.create({
        actionKey: action.key,
        method: req.method.toUpperCase(),
        path: req.baseUrl ? `${req.baseUrl}${req.path}` : req.path,
        targetType: action.targetType,
        targetId: typeof req.params?.userId === "string" ? req.params.userId : undefined,
        payload: JSON.stringify(canonicalise(stripControlFields(body))),
        fingerprint,
        reason: typeof body.dualControlReason === "string" ? body.dualControlReason : undefined,
        requestedBy: actor.id,
        requestedByEmail: actor.email,
        expiresAt,
        requestIp: req.ip,
      });
      deps.onDrafted?.({ id, actionKey: action.key, actorId: actor.id, ip: req.ip });
      /*
       * 202, not 200. The console must not be able to mistake "recorded for approval"
       * for "done" — that confusion is how an operator ends up believing a customer has
       * been credited when nothing has happened yet.
       */
      res.status(202).json({
        code: "DUAL_CONTROL_REQUIRED",
        approvalId: id,
        action: action.key,
        label: action.label,
        message: `${action.label} needs a second administrator's approval before it takes effect.`,
        expiresAt: expiresAt.toISOString(),
      });
      return;
    }

    const approvalId = Number(rawApprovalId);
    if (!Number.isInteger(approvalId) || approvalId <= 0) {
      res.status(400).json({ code: "DUAL_CONTROL_INVALID", message: "Invalid approval reference." });
      return;
    }

    const stored = await deps.store.findById(approvalId);
    const verdict = evaluateApproval(stored, {
      actionKey: action.key,
      fingerprint,
      requesterId: actor.id,
    }, now);

    if (!verdict.ok) {
      deps.onRefused?.({ actionKey: action.key, actorId: actor.id, reason: verdict.reason, ip: req.ip });
      res.status(verdict.reason === "not_found" ? 404 : 409).json({
        code: "DUAL_CONTROL_NOT_APPROVED",
        reason: verdict.reason,
        message: refusalMessage(verdict.reason),
      });
      return;
    }

    // Claim it BEFORE running the handler, so a concurrent replay cannot also proceed.
    const claimed = await deps.store.claimForExecution(approvalId, now);
    if (!claimed) {
      deps.onRefused?.({ actionKey: action.key, actorId: actor.id, reason: "already_used", ip: req.ip });
      res.status(409).json({
        code: "DUAL_CONTROL_NOT_APPROVED",
        reason: "already_used",
        message: refusalMessage("already_used"),
      });
      return;
    }

    deps.onExecuted?.({
      id: approvalId,
      actionKey: action.key,
      actorId: actor.id,
      approverId: stored!.approvedBy!,
    });
    next();
  };
}

/**
 * The policy: which actions need four eyes, and who may provide the second pair.
 *
 * One table rather than arguments spread across route registrations, because the
 * approval endpoint has to reach the same answer as the middleware did. If the required
 * role were passed in at the mount and re-derived by hand at approval time, the two
 * would drift and the weaker of them would win.
 *
 * Deliberately narrow. Dual control on everything is dual control on nothing: staff
 * learn to rubber-stamp, and the review becomes a click. These three are the actions
 * that create money, restore access, or raise the ceiling on both.
 */
export const DUAL_CONTROL_ACTIONS: Record<string, DualControlAction> = {
  USER_BALANCE_ADJUST: {
    key: "USER_BALANCE_ADJUST",
    label: "Manual balance adjustment",
    targetType: "user",
    risk: "critical",
    approverRole: "finance",
  },
  /**
   * Lifting Post No Debit.
   *
   * Same asymmetry as USER_UNSUSPEND and for the same reason: applying PND protects the
   * customer and must be immediate, because it is applied at the moment somebody believes
   * money is being stolen. Lifting it is the action an attacker — or a compromised admin
   * account — actually needs, so only that direction requires a second pair of eyes.
   *
   * `compliance` rather than `finance`: PND is applied on a fraud report, a court order or
   * an investigation, and the person who can judge whether that has been resolved is a
   * compliance officer, not a treasury approver.
   */
  USER_PND_LIFT: {
    key: "USER_PND_LIFT",
    label: "Lifting a Post No Debit restriction",
    targetType: "user",
    risk: "critical",
    approverRole: "compliance",
    appliesWhen: (req) => (req.body as any)?.restricted === false || (req.body as any)?.restricted === "false",
  },
  USER_UNSUSPEND: {
    key: "USER_UNSUSPEND",
    label: "Lifting an account suspension",
    targetType: "user",
    risk: "critical",
    // Suspending stays immediate: it protects the customer. Lifting one is the action
    // an attacker needs, so only that direction is controlled.
    appliesWhen: (req) => (req.body as any)?.suspend === false || (req.body as any)?.suspend === "false",
  },
  VELOCITY_LIMITS_UPDATE: {
    key: "VELOCITY_LIMITS_UPDATE",
    label: "System transaction limit change",
    targetType: "control",
    risk: "critical",
    approverRole: "super",
  },
};

/**
 * HIGH-risk actions: explicit confirmation, but no second approver.
 *
 * These change production financial configuration or provider routing. They are dangerous
 * enough that a mis-click or a replayed form must not be sufficient, but putting them under
 * dual control would — on a platform with one Super Admin — mean every one of them needed an
 * emergency override, which is how an override stops being exceptional and becomes the way
 * things are done.
 *
 * So they sit one level down: the request must say `confirm: true`, which cannot happen by
 * accident, and the action is recorded with its grade. Promoting any of these to `critical`
 * later is a one-line move into `DUAL_CONTROL_ACTIONS` — the architecture already supports the
 * second approver, which is the requirement.
 */
export const HIGH_RISK_ACTIONS: Record<string, { label: string; risk: AdminRiskLevel }> = {
  FEE_CONFIG_UPDATE: { label: "Fee configuration change", risk: "high" },
  PROVIDER_ROUTING_UPDATE: { label: "Payment provider routing change", risk: "high" },
  SETTLEMENT_CONFIG_UPDATE: { label: "Settlement configuration change", risk: "high" },
  SECURITY_CONFIG_UPDATE: { label: "Security configuration change", risk: "high" },
  ADMIN_ROLE_GRANT: { label: "Granting or revoking administrator roles", risk: "high" },
  CARD_TERMINATE: { label: "Terminating a customer card", risk: "high" },
  TRANSACTION_STATUS_OVERRIDE: { label: "Manually changing a transaction status", risk: "high" },
};

/**
 * Express middleware: a HIGH-risk action must be confirmed explicitly.
 *
 * Refuses with 428 Precondition Required and names what to send, so the client can render a
 * confirmation step rather than guessing. Deliberately NOT a typed-phrase challenge: a phrase
 * an operator must retype is copied and pasted within a week, and the value here is that the
 * intent is unambiguous and recorded, not that it was tedious.
 */
export function requireExplicitConfirmation(actionKey: keyof typeof HIGH_RISK_ACTIONS): RequestHandler {
  return function confirmationMiddleware(req: Request, res: Response, next: NextFunction) {
    const spec = HIGH_RISK_ACTIONS[actionKey];
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body_isTrue(body.confirm)) return next();
    res.status(428).json({
      code: "CONFIRMATION_REQUIRED",
      message:
        `${spec?.label ?? actionKey} is a high-risk change. Resend this request with ` +
        `"confirm": true to proceed.`,
      action: actionKey,
      risk: spec?.risk ?? "high",
      requires: { confirm: true },
    });
  };
}

/** The grade of any registered action, for audit records and refusal payloads. */
export function riskLevelFor(actionKey: string): AdminRiskLevel {
  if (DUAL_CONTROL_ACTIONS[actionKey]) return DUAL_CONTROL_ACTIONS[actionKey].risk ?? "critical";
  return HIGH_RISK_ACTIONS[actionKey]?.risk ?? "low";
}

/** The role required to approve a stored draft, resolved from the policy above. */
export function approverRoleFor(actionKey: string): DualControlAction["approverRole"] {
  return DUAL_CONTROL_ACTIONS[actionKey]?.approverRole;
}

/** The approval plumbing is not part of the action being approved. */
function stripControlFields(body: Record<string, unknown>): Record<string, unknown> {
  const out = { ...body };
  delete out.approvalId;
  return out;
}

export function refusalMessage(reason: ApprovalRefusal): string {
  switch (reason) {
    case "not_found":
      return "That approval does not exist.";
    case "wrong_action":
      return "That approval was raised for a different kind of action.";
    case "payload_changed":
      return "The details changed since this was approved. Submit it again for a fresh approval.";
    case "not_approved":
      return "This is still waiting for a second administrator's approval.";
    case "already_used":
      return "That approval has already been used.";
    case "rejected":
      return "That request was rejected.";
    case "expired":
      return "That approval has expired. Submit the action again.";
    case "self_approved":
      return "An action cannot be approved by the administrator who requested it.";
  }
}
