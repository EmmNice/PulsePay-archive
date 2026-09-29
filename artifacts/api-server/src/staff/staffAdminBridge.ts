import type { Request, Response } from "express";

import { getClientIp, logSecurityEvent } from "../securityTelemetry";
import { sameAdminNetwork } from "../admin-session";
import { shouldRecordAdminIpDrift } from "../admin-session-drift";
import {
  getStaffAccountById,
  staffConsoleAccess,
  toStaffIdentity,
  type StaffIdentity,
} from "./staffAccounts";
import { resolveStaffSession } from "./staffGate";
import { clearStaffSessionCookie, readStaffSessionForRequest, touchStaffSessionCookie } from "./staff-session";
import { normaliseRoles, type StaffRole } from "./staffPermissions";

export interface StaffAdminFlags {
  id: string;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  isFinanceAdmin: boolean;
  isComplianceAdmin: boolean;
  isSupportAdmin: boolean;
  isCardAdmin: boolean;
  /**
   * Not derived from roles — it is a property of the account, not of what it is allowed to do.
   *
   * Carried on the flags so an authorization decision has the whole actor in one object. A check that
   * has to fetch this separately is a check somebody will forget to make.
   */
  isTestActor: boolean;
}

export function flagsFromStaffRoles(
  id: string,
  roles: readonly StaffRole[],
  opts: { isTestActor?: boolean } = {},
): StaffAdminFlags {
  return {
    id,
    isAdmin: roles.length > 0,
    isSuperAdmin: roles.includes("super_admin"),
    isFinanceAdmin: roles.includes("finance"),
    isComplianceAdmin: roles.includes("compliance"),
    isSupportAdmin: roles.includes("support"),
    isCardAdmin: roles.includes("technical"),
    isTestActor: !!opts.isTestActor,
  };
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      staffFlags?: StaffAdminFlags;
    }
  }
}

export async function authenticateStaffAdmin(req: Request, res: Response): Promise<StaffIdentity | null> {
  if (req.staff) return req.staff;

  const session = resolveStaffSession(req);
  if (!session) {
    const cookie = readStaffSessionForRequest(req);
    const bindingChanged = !cookie.ok && (cookie.reason === "ip_changed" || cookie.reason === "user_agent_changed");
    if (bindingChanged) clearStaffSessionCookie(res);
    logSecurityEvent("admin_suspicious", {
      ipAddress: getClientIp(req),
      endpoint: req.path,
      severity: bindingChanged ? "high" : "medium",
      details: bindingChanged
        ? `Staff console session terminated: the client ${cookie.reason === "ip_changed" ? "address" : "browser"} changed mid-session`
        : "Staff console route reached without a valid staff session — not signed in, expired, or idle",
    }).catch(() => {});
    res.status(401).json({
      code: "ADMIN_2FA_REQUIRED",
      message: "Sign in to the staff console to continue.",
    });
    return null;
  }

  let account;
  try {
    account = await getStaffAccountById(session.staffAccountId);
  } catch (err: any) {
    console.error(`[StaffAdminBridge] lookup failed for ${session.staffAccountId}: ${err?.message}`);
    res.status(503).json({ code: "STAFF_UNAVAILABLE", message: "The staff console is temporarily unavailable." });
    return null;
  }

  const access = staffConsoleAccess(account);
  if (!access.ok) {
    clearStaffSessionCookie(res);
    logSecurityEvent("admin_forbidden", {
      userId: session.staffAccountId,
      ipAddress: getClientIp(req),
      endpoint: req.path,
      severity: "high",
      details: `Staff account ${account?.staffId ?? session.staffAccountId} refused at the console: ${access.code}`,
    }).catch(() => {});
    res.status(403).json({ code: access.code, message: access.message });
    return null;
  }

  const identity = toStaffIdentity(account!);
  const roles = normaliseRoles(identity.roles);
  req.staff = identity;
  req.staffFlags = flagsFromStaffRoles(identity.id, roles, { isTestActor: identity.isTestActor });
  (req as any).localUser = { id: identity.id, staffId: identity.staffId, email: identity.email };

  if (session.fromCookie && session.cookieClaim?.ok && session.cookieClaim.ipDrift && session.cookieClaim.claim) {
    const observedIp = req.ip ?? "unknown";
    const issuedIp = session.cookieClaim.claim.ip;
    if (shouldRecordAdminIpDrift(identity.id, session.cookieClaim.claim.verifiedAt, observedIp)) {
      const routine = sameAdminNetwork(issuedIp, observedIp);
      logSecurityEvent("admin_session_ip_drift", {
        userId: identity.id,
        severity: routine ? "low" : "high",
        ipAddress: observedIp,
        endpoint: req.path,
        details: routine
          ? `Staff session presented from ${observedIp}, a different address on the same network as ${issuedIp} — consistent with carrier reassignment. Honoured because binding is not strict.`
          : `Staff session presented from ${observedIp}, on a DIFFERENT network from ${issuedIp}. Not carrier reassignment. Honoured because binding is not strict — set STAFF_SESSION_IP_BINDING=strict to terminate instead.`,
      }).catch(() => {});
    }
  }

  if (session.fromCookie && session.cookieClaim?.ok && session.cookieClaim.claim) {
    touchStaffSessionCookie(res, session.cookieClaim.claim);
  }
  return identity;
}

export function actingStaffLabel(req: Request): string {
  return `${req.staff?.staffId ?? "unknown"}@${getClientIp(req)}`;
}
