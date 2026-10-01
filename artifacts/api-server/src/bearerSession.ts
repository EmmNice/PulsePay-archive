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

/**
 * The token family a sign-in request carried that belongs to a DIFFERENT account.
 *
 * ## Why a sign-in has to look at this
 *
 * A customer signed out of account A by any path that left the app's bearer pair behind,
 * then created account B and signed in. The login set B's cookie. The next request still
 * carried A's access token, and `bearerSessionShim` above prefers the bearer token, so it
 * replaced B's cookie with A's session — and when that had gone, the client refreshed with
 * A's refresh token and `/api/auth/refresh` rebuilt a session for A. The customer was
 * looking at account A while believing they had signed in to B. That is a real
 * authentication as the wrong account, not a display glitch.
 *
 * The current app discards the old pair before every sign-in, but installs that have not
 * updated still send it. Revoking the family here is what makes the server safe against
 * those: A's refresh token stops working the moment B signs in, so it can never rebuild A.
 *
 * ## Why expiry is ignored, and the signature is not
 *
 * The stale token is usually expired — that is how it got left behind. Expiry is about
 * whether a token may AUTHENTICATE a request, and this does not let it; it only identifies
 * which family to shut down. The signature is still checked in full, so nobody can name a
 * family they never held. Retiring someone's credential is the safe direction to be wrong in.
 *
 * Returns null when there is no bearer token, when it is not ours, or when it belongs to
 * the account that just signed in (a re-login keeps its own family).
 */
export function foreignBearerFamily(
  authorization: unknown,
  signedInUserId: string,
): string | null {
  const token = bearerTokenFromHeader(authorization);
  if (!token || !signedInUserId) return null;
  const verification = verifyAccessToken(token, Number.NEGATIVE_INFINITY);
  if (!verification.ok) return null;
  return verification.claims.userId === signedInUserId ? null : verification.claims.familyId;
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
