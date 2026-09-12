/**
 * The staff console gate — the one place staff authorization is decided.
 *
 * ## What it guarantees
 *
 *   - A request reaches a staff route ONLY with a valid staff session (the `pulse_staff_session`
 *     cookie) or a valid `X-Staff-Token` bearer. A customer session, a customer bearer, or an admin
 *     cookie carry nothing this gate accepts — they are different credentials with different
 *     purposes and are never sent to `/api/staff` in the first place. That is what stops a customer
 *     (however they are authenticated) from reaching the staff console.
 *   - The staff account is re-read from the database on EVERY request, so a suspension takes effect
 *     on the next call rather than on the next login.
 *   - Permissions come only from the account's `roles` array. There is no customer row in the
 *     decision and no privilege flag to inherit.
 *
 * `req.staff` is populated for downstream handlers. It is the ONLY identity a staff route should
 * read — deliberately not `req.user` / `getUserId`, which belong to the customer world.
 */
import type { NextFunction, Request, Response } from "express";

import { getClientIp } from "../securityTelemetry";
import {
  getStaffAccountById,
  staffConsoleAccess,
  toStaffIdentity,
  type StaffIdentity,
} from "./staffAccounts";
import { readStaffSessionForRequest, touchStaffSessionCookie, clearStaffSessionCookie } from "./staff-session";
import { verifyStaffToken, verifyStaffChallengeToken } from "./staff-token";
import { normaliseRoles, staffHasPermission, type StaffPermission } from "./staffPermissions";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      staff?: StaffIdentity;
    }
  }
}

/** The `X-Staff-Token` bearer, for cross-origin calls where the cookie is dropped (Safari/iOS). */
function staffBearer(req: Request): string | undefined {
  const header = req.headers["x-staff-token"];
  if (typeof header === "string" && header.trim()) return header.trim();
  return undefined;
}

/**
 * Resolve the staff account id proven by a COMPLETED second factor.
 *
 * Session cookie first (advances the idle window when present), then the signed session bearer.
 * Returns the id plus whether it came from the cookie (so the caller can touch it).
 */
export function resolveStaffSession(
  req: Request,
): { staffAccountId: string; fromCookie: boolean; cookieClaim?: ReturnType<typeof readStaffSessionForRequest> } | null {
  const cookie = readStaffSessionForRequest(req);
  if (cookie.ok && cookie.claim) {
    return { staffAccountId: cookie.claim.staffAccountId, fromCookie: true, cookieClaim: cookie };
  }
  const token = verifyStaffToken(staffBearer(req));
  if (token) return { staffAccountId: token.staffAccountId, fromCookie: false };
  return null;
}

/**
 * Resolve the subject of a second-factor STEP — the password factor already proven, the 2FA not yet.
 *
 * A completed session (cookie or bearer) counts, and so does the short-lived challenge token minted
 * at password login. Never a raw id from the body: that is the hole the admin OTP routes had.
 */
export function resolveStaffAuthSubject(req: Request): string | null {
  const session = resolveStaffSession(req);
  if (session) return session.staffAccountId;
  const header = (req.headers["x-staff-challenge"] as string | undefined)?.trim();
  const body = typeof (req.body as any)?.challengeToken === "string" ? (req.body as any).challengeToken.trim() : undefined;
  const claim = verifyStaffChallengeToken(header || body);
  return claim?.staffAccountId ?? null;
}

/**
 * The base gate. Establishes a valid staff session, an ACTIVE account, and populates `req.staff`.
 *
 * Refuses with a code the console can act on. There is no customer surface to disguise here (the
 * cookie path already means only staff requests arrive), so the codes are explicit rather than a
 * uniform 404.
 */
export async function staffGate(req: Request, res: Response, next: NextFunction): Promise<void> {
  const session = resolveStaffSession(req);
  if (!session) {
    // Distinguish "session ended by binding change" so the console clears its stale cookie.
    const cookie = readStaffSessionForRequest(req);
    if (!cookie.ok && (cookie.reason === "ip_changed" || cookie.reason === "user_agent_changed")) {
      clearStaffSessionCookie(res);
    }
    res.status(401).json({
      code: "STAFF_AUTH_REQUIRED",
      message: "Sign in to the staff console to continue.",
    });
    return;
  }

  let account;
  try {
    account = await getStaffAccountById(session.staffAccountId);
  } catch (err: any) {
    console.error(`[StaffGate] account lookup failed for ${session.staffAccountId}: ${err?.message}`);
    res.status(503).json({ code: "STAFF_UNAVAILABLE", message: "The staff console is temporarily unavailable." });
    return;
  }

  const access = staffConsoleAccess(account);
  if (!access.ok) {
    // A suspended/removed account: kill the cookie so the browser stops retrying.
    clearStaffSessionCookie(res);
    console.warn(
      `[StaffGate] refused ${session.staffAccountId} at ${req.path} from ${getClientIp(req)}: ${access.code}`,
    );
    res.status(403).json({ code: access.code, message: access.message });
    return;
  }

  req.staff = toStaffIdentity(account!);

  // Real activity advances the idle window (cookie sessions only; a status poll must not).
  if (session.fromCookie && session.cookieClaim?.ok && session.cookieClaim.claim) {
    touchStaffSessionCookie(res, session.cookieClaim.claim);
  }
  next();
}

/**
 * Authorise by PERMISSION. Mount after `staffGate`.
 *
 * Reads `req.staff.roles` — the single source of authorization — and refuses if the permission is
 * not held. A super-admin holds everything by virtue of the role table.
 */
export function requireStaffPermission(permission: StaffPermission) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const roles = normaliseRoles(req.staff?.roles);
    if (!req.staff || !staffHasPermission(roles, permission)) {
      console.warn(
        `[StaffGate] ${req.staff?.staffId ?? "unknown"} lacks ${permission} for ${req.path}`,
      );
      res.status(403).json({ code: "STAFF_FORBIDDEN", message: "You do not have permission for this action." });
      return;
    }
    next();
  };
}
