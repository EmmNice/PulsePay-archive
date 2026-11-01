
import { createHash } from "node:crypto";
import type { Request, Response, NextFunction, RequestHandler } from "express";

export const DUAL_CONTROL_TTL_MS = 24 * 60 * 60 * 1000;

export type PendingActionState = "PENDING" | "APPROVED" | "REJECTED" | "EXECUTED" | "EXPIRED";

export type AdminRiskLevel = "low" | "medium" | "high" | "critical";

function body_isTrue(value: unknown): boolean {
  return value === true || value === "true" || value === 1 || value === "1";
}

export interface DualControlAction {
  key: string;
  label: string;
  targetType?: string;
  risk?: AdminRiskLevel;
  approverRole?: "super" | "finance" | "compliance";
  appliesWhen?: (req: Request) => boolean;
  /**
   * When true, a sole administrator cannot proceed with `emergencyOverride`: the action waits for a
   * second eligible approver to exist. For irreversible actions that are never urgent.
   */
  noEmergencyOverride?: boolean;
}

export function canonicalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalise);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalise(v);
    }
    return out;
  }
  return value;
}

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
  if (!action.approvedBy || action.approvedBy === action.requestedBy) {
    return { ok: false, reason: "self_approved" };
  }
  return { ok: true };
}

export function canApprove(
  action: { requestedBy: string; approverRole?: string | null },
  approver: {
    id: string;
    isSuperAdmin?: boolean | null;
    isFinanceAdmin?: boolean | null;
    isComplianceAdmin?: boolean | null;
  },
): { ok: true } | { ok: false; reason: "self_approval" | "insufficient_role" } {
  if (approver.id === action.requestedBy) return { ok: false, reason: "self_approval" };
  const role = action.approverRole ?? null;
  if (!role || approver.isSuperAdmin) return { ok: true };
  if (role === "finance" && approver.isFinanceAdmin) return { ok: true };
  if (role === "compliance" && approver.isComplianceAdmin) return { ok: true };
  if (role === "super") return { ok: false, reason: "insufficient_role" };
  return { ok: false, reason: "insufficient_role" };
}

export function nextState(
  current: string,
  event: "approve" | "reject" | "execute",
): PendingActionState | null {
  if (current === "PENDING" && event === "approve") return "APPROVED";
  if (current === "PENDING" && event === "reject") return "REJECTED";
  if (current === "APPROVED" && event === "reject") return "REJECTED";
  if (current === "APPROVED" && event === "execute") return "EXECUTED";
  return null;
}

export interface DualControlStore {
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
  claimForExecution(id: number, now: Date): Promise<boolean>;
}

export interface DualControlDeps {
  store: DualControlStore;
  actorOf(req: Request): { id: string; email?: string } | null;
  countEligibleApprovers?(
    actorId: string,
    approverRole?: DualControlAction["approverRole"],
  ): Promise<number>;
  onDrafted?(info: { id: number; actionKey: string; actorId: string; ip?: string }): void;
  onRefused?(info: { actionKey: string; actorId: string; reason: ApprovalRefusal; ip?: string }): void;
  onExecuted?(info: { id: number; actionKey: string; actorId: string; approverId: string }): void;
  onSoleAdministrator?(info: {
    actionKey: string;
    actorId: string;
    approverRole?: DualControlAction["approverRole"];
    ip?: string;
    overridden: boolean;
    reason?: string;
  }): void;
  now?(): Date;
}

export function requireDualControl(action: DualControlAction, deps: DualControlDeps): RequestHandler {
  return async function dualControlMiddleware(req: Request, res: Response, next: NextFunction) {
    if (action.appliesWhen && !action.appliesWhen(req)) return next();

    const now = deps.now?.() ?? new Date();
    const actor = deps.actorOf(req);
    if (!actor) {
      res.status(404).json({ message: "Not found" });
      return;
    }

    if (deps.countEligibleApprovers) {
      const others = await deps.countEligibleApprovers(actor.id, action.approverRole);
      if (others === 0) {
        if (action.noEmergencyOverride) {
          deps.onSoleAdministrator?.({
            actionKey: action.key,
            actorId: actor.id,
            approverRole: action.approverRole,
            ip: req.ip,
            overridden: false,
          });
          res.status(428).json({
            code: "DUAL_CONTROL_SOLE_ADMINISTRATOR",
            message: `${action.label} requires approval from a second administrator, and there is currently no other eligible approver. It cannot be overridden.`,
            action: action.key,
            risk: action.risk ?? "critical",
            overridable: false,
          });
          return;
        }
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

export const DUAL_CONTROL_ACTIONS: Record<string, DualControlAction> = {
  /**
   * HISTORICAL. No route uses this any more.
   *
   * Manual balance adjustment is no longer a dual-controlled PATCH. It is its own request/approval
   * workflow with a Super Admin override, in `admin/balanceAdjustment.ts` and the
   * `balance_adjustment_requests` table — the generic payload blob here could not express supporting
   * evidence, nor join a decision to the ledger entry it produced.
   *
   * The entry is kept because `admin_pending_actions` rows raised under the old mechanism still carry
   * `action_key = 'USER_BALANCE_ADJUST'`, and the pending-actions queue reads this map for their label
   * and approver role. Deleting it would leave historical rows rendering as an unknown action. It is a
   * legend for old records, not a live policy — do not wire it to a route.
   */
  USER_BALANCE_ADJUST: {
    key: "USER_BALANCE_ADJUST",
    label: "Manual balance adjustment (historical)",
    targetType: "user",
    risk: "critical",
    approverRole: "finance",
  },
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
    appliesWhen: (req) => (req.body as any)?.suspend === false || (req.body as any)?.suspend === "false",
  },
  /** Refunding a bill the provider never gave a verdict on. Marking it delivered moves no money. */
  BILL_STUCK_REFUND: {
    key: "BILL_STUCK_REFUND",
    label: "Refunding an unresolved bill payment",
    targetType: "transaction",
    risk: "critical",
    approverRole: "finance",
    appliesWhen: (req) => (req.body as any)?.outcome === "refund",
  },
  /** Irreversible erasure of a closed customer's identity data (Identity Vault). */
  IDENTITY_ERASE: {
    key: "IDENTITY_ERASE",
    label: "Erasing a closed customer's identity data",
    targetType: "user",
    risk: "critical",
    approverRole: "super",
    // Irreversible and never urgent: a sole super admin cannot self-approve it.
    noEmergencyOverride: true,
  },
  VELOCITY_LIMITS_UPDATE: {
    key: "VELOCITY_LIMITS_UPDATE",
    label: "System transaction limit change",
    targetType: "control",
    risk: "critical",
    approverRole: "super",
  },
};


export function approverRoleFor(actionKey: string): DualControlAction["approverRole"] {
  return DUAL_CONTROL_ACTIONS[actionKey]?.approverRole;
}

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
