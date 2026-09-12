/**
 * The bridge that re-points the existing `/api/admin/*` console onto the standalone staff identity.
 *
 * ## Why a bridge rather than a rewrite of every route
 *
 * The admin console has a large surface of route handlers that were written against the old model:
 * they call `getUserId(req)` to learn who the acting administrator is, and the role gates check a
 * flags object shaped like a `users` row (`isSuperAdmin`, `isFinanceAdmin`, …). Rewriting all of
 * them would be a huge, risky change for no behavioural gain.
 *
 * Instead this bridge authenticates the STAFF session and presents it to those handlers in the
 * shape they already expect:
 *
 *   - `req.staff`      the real staff identity (id, staffId, roles, email, …).
 *   - `req.localUser`  `{ id: <staff account id> }`, so `getUserId(req)` returns the staff account
 *                      id — the acting administrator, now a staff identity rather than a customer.
 *   - `req.staffFlags` a `users`-row-shaped boolean projection of the staff roles, so the existing
 *                      role predicates (`u => u.isSuperAdmin || u.isFinanceAdmin`) and
 *                      `hasPermission(u, …)` keep working UNCHANGED, but now sourced from the staff
 *                      account's roles rather than from customer columns.
 *
 * There is no `users` lookup and no customer session anywhere in here. A customer — however they are
 * authenticated on the consumer side — presents no staff session, so `authenticateStaffAdmin`
 * returns null and the console refuses them.
 */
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

/** A `users`-row-shaped view of staff roles, so the legacy role predicates read it unchanged. */
export interface StaffAdminFlags {
  id: string;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  isFinanceAdmin: boolean;
  isComplianceAdmin: boolean;
  isSupportAdmin: boolean;
  isCardAdmin: boolean;
}

export function flagsFromStaffRoles(id: string, roles: readonly StaffRole[]): StaffAdminFlags {
  return {
    id,
    // Any staff role at all means "is an administrator" for the base gate. A bare admin with no
    // sub-role maps to no specific role, exactly as the old bare `isAdmin` did.
    isAdmin: roles.length > 0,
    isSuperAdmin: roles.includes("super_admin"),
    isFinanceAdmin: roles.includes("finance"),
    isComplianceAdmin: roles.includes("compliance"),
    isSupportAdmin: roles.includes("support"),
    // Card administration is expressed through the technical bundle, matching rolesForUser().
    isCardAdmin: roles.includes("technical"),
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

/**
 * Authenticate the acting administrator from their STAFF session, and present it to the legacy
 * console handlers. Returns the identity, or null after having written the refusal response.
 *
 * Idempotent: once `req.staff` is populated (e.g. the base gate already ran), it is reused without
 * a second database read, so mounting both `isAdminMiddleware` and a role gate costs one lookup.
 */
export async function authenticateStaffAdmin(req: Request, res: Response): Promise<StaffIdentity | null> {
  if (req.staff) return req.staff;

  const session = resolveStaffSession(req);
  if (!session) {
    /*
     * No usable staff session. A binding change (address or browser) is reported at high severity
     * because it is not an ordinary timeout, and the cookie is cleared so the console stops
     * retrying a credential that can never work again. Everything else is a routine "not signed
     * in". Both are audited via logSecurityEvent, preserving the telemetry the old gate produced.
     */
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
    // A suspended or removed account presenting a still-valid cookie. Revoke it and audit — this is
    // a real termination, not a drift.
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
  req.staffFlags = flagsFromStaffRoles(identity.id, roles);
  // So getUserId(req) returns the acting staff account id for audit attribution downstream.
  (req as any).localUser = { id: identity.id, staffId: identity.staffId, email: identity.email };

  /*
   * The address changed and the session was honoured anyway (observe mode). Recorded, not refused —
   * carrier NAT reassigns a mobile operator's address constantly. Severity is low for a rotation
   * within the same network and high for a move to a different one, matching the old gate.
   */
  if (session.fromCookie && session.cookieClaim?.ok && session.cookieClaim.ipDrift && session.cookieClaim.claim) {
    const observedIp = req.ip ?? "unknown";
    const issuedIp = session.cookieClaim.claim.ip;
    /*
     * Record at most one row per (session, address). A mobile operator clicking through the console
     * makes dozens of calls from the same rotated address; without this each one wrote an identical
     * row and flooded the alert channel — the exact regression admin-alert-noise guards against.
     */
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

  // Real activity advances the idle window (cookie sessions only; a status poll must not).
  if (session.fromCookie && session.cookieClaim?.ok && session.cookieClaim.claim) {
    touchStaffSessionCookie(res, session.cookieClaim.claim);
  }
  return identity;
}

/** Convenience for logging the acting staff id + client ip together. */
export function actingStaffLabel(req: Request): string {
  return `${req.staff?.staffId ?? "unknown"}@${getClientIp(req)}`;
}
