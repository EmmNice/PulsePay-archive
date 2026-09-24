import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";

import { USER_SESSION_COOKIE, resolveSessionSecret } from "./integrations/auth/oidcAuth.js";
import {
  type AccessTokenRejection,
  type VerifiedAccessToken,
  bearerTokenFromHeader,
  verifyAccessToken,
} from "./bearerTokens.js";

export interface BearerRequestState {
  bearerAuth?: VerifiedAccessToken;
  bearerRejection?: AccessTokenRejection;
}

export function signSessionId(sessionId: string, secret: string): string {
  const digest = crypto
    .createHmac("sha256", secret)
    .update(sessionId)
    .digest("base64")
    .replace(/=+$/, "");
  return `s:${sessionId}.${digest}`;
}

export function withSessionCookie(header: string | undefined, cookieValue: string): string {
  const others = (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith(`${USER_SESSION_COOKIE}=`));

  const encoded = encodeURIComponent(cookieValue);
  return [...others, `${USER_SESSION_COOKIE}=${encoded}`].join("; ");
}

export function bearerSessionShim(req: Request, _res: Response, next: NextFunction): void {
  const token = bearerTokenFromHeader(req.headers.authorization);
  if (!token) return next();

  const state = req as Request & BearerRequestState;
  const verification = verifyAccessToken(token);

  if (!verification.ok) {
    if (verification.reason !== "no_secret") {
      state.bearerRejection = verification.reason;
    }
    return next();
  }

  state.bearerAuth = verification.claims;
  req.headers.cookie = withSessionCookie(
    req.headers.cookie,
    signSessionId(verification.claims.sessionId, resolveSessionSecret()),
  );
  next();
}

export function bearerRejectionCode(req: Request): string | null {
  const state = req as Request & BearerRequestState;

  if (state.bearerRejection === "expired") return "ACCESS_TOKEN_EXPIRED";
  if (state.bearerRejection) return "ACCESS_TOKEN_INVALID";

  if (state.bearerAuth) return "SESSION_REVOKED";

  return null;
}

export function isBearerRequest(req: Request): boolean {
  return !!(req as Request & BearerRequestState).bearerAuth;
}

export function respondUnauthorized(req: Request, res: Response): Response {
  const code = bearerRejectionCode(req);
  if (!code) return res.status(401).json({ message: "Unauthorized" });
  return res.status(401).json({ code, message: "Unauthorized" });
}

export function seedRebuiltSession(
  session: Record<string, unknown>,
  input: { userId: string; lastUsedAt: Date | null; clientKind: string | null },
): void {
  session.userId = input.userId;

  if (input.clientKind === "mobile" || input.clientKind === "web") {
    session.clientKind = input.clientKind;
  }

  if (input.lastUsedAt) {
    const last = input.lastUsedAt.getTime();
    session.lastUserActivity = last;
    session.previousActivityAt = last;
  }
}
