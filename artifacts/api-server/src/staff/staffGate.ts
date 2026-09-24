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

function staffBearer(req: Request): string | undefined {
  const header = req.headers["x-staff-token"];
  if (typeof header === "string" && header.trim()) return header.trim();
  return undefined;
}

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

export function resolveStaffAuthSubject(req: Request): string | null {
  const session = resolveStaffSession(req);
  if (session) return session.staffAccountId;
  const header = (req.headers["x-staff-challenge"] as string | undefined)?.trim();
  const body = typeof (req.body as any)?.challengeToken === "string" ? (req.body as any).challengeToken.trim() : undefined;
  const claim = verifyStaffChallengeToken(header || body);
  return claim?.staffAccountId ?? null;
}

export async function staffGate(req: Request, res: Response, next: NextFunction): Promise<void> {
  const session = resolveStaffSession(req);
  if (!session) {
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
    clearStaffSessionCookie(res);
    console.warn(
      `[StaffGate] refused ${session.staffAccountId} at ${req.path} from ${getClientIp(req)}: ${access.code}`,
    );
    res.status(403).json({ code: access.code, message: access.message });
    return;
  }

  req.staff = toStaffIdentity(account!);

  if (session.fromCookie && session.cookieClaim?.ok && session.cookieClaim.claim) {
    touchStaffSessionCookie(res, session.cookieClaim.claim);
  }
  next();
}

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
