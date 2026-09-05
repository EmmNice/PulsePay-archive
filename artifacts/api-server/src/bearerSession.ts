/**
 * Making `Authorization: Bearer` produce a REAL express-session.
 *
 * ## The trap this design exists to avoid
 *
 * The obvious way to add bearer auth is to verify the token in the auth middleware,
 * set `req.localUser`, and call `next()`. That is wrong here, and quietly so.
 *
 * Almost every control that protects money on this server reads `req.session`:
 *
 *   - `requireRecentActivity` (security.ts) — the five-minute step-up. Its first line
 *     is `if (!sess?.userId) return next();`
 *   - `inactivityCheck` (security.ts) — the idle window. Same guard.
 *   - `enforceAbsoluteSessionLifetime` (sessionLifetime.ts) — the 30-day cap.
 *   - `idempotent()` (idempotency.ts) — reads the identity, and returns `next()` when
 *     it cannot find one.
 *   - `issueTxnBiometricGrant` / `consumeTxnBiometricGrant` (biometricPin.ts) and
 *     `issueWebauthnGrant` / `consumeWebauthnGrant` (webauthn.ts) — every payment
 *     authorisation grant is stored ON the session.
 *   - `stepUpVerifiedAt`, written by the PIN gate.
 *
 * Every one of those FAILS OPEN when there is no session. So a bearer path that sets
 * only `req.localUser` would delete the step-up requirement and idempotency
 * protection from every money-out route on mobile — and it would do it silently, with
 * the entire existing test suite still green, because the tests that pin those gates
 * assert middleware ORDER in the route table rather than behaviour under a second
 * auth mode. That is the worst possible shape for a security regression: invisible in
 * review, invisible in CI, live in production.
 *
 * ## What this does instead
 *
 * The access token names an express-session (`sessionId` in its signed claims). This
 * middleware verifies the token and then presents that session id to
 * `express-session` the only way it accepts one — as a correctly signed cookie value
 * on `req.headers.cookie`. From there the session middleware does all the real work:
 * it loads the row from the same Postgres store, gives us a genuine `req.session`
 * with `save()`, `destroy()` and `regenerate()`, and re-issues it on the way out.
 *
 * The consequence is that NOTHING downstream needs to know bearer auth exists. Every
 * gate above keeps working, unchanged and unweakened, because there is a real session
 * for it to read. No control had to be re-implemented for a second auth mode, which
 * is the only way to satisfy "tests proving neither path can weaken the other" —
 * there is only one path after this point.
 *
 * ## Why rewriting the cookie header is legitimate here
 *
 * `legacySessionCookieShim` in admin-isolation.ts already does exactly this, for the
 * cookie rename, and its docblock sets out the reasoning. The precedent matters
 * because the alternative reading — "this forges a credential" — has it backwards.
 * The header is only written AFTER an HMAC signature over the session id has been
 * verified with the server's own secret. That is the same proof express-session itself
 * requires from a browser; the value simply arrived in a different header.
 *
 * Two properties keep it narrow:
 *
 *   - It cannot invent a session. If the named session does not exist in the store,
 *     express-session creates an empty one, `req.session.userId` is undefined, and
 *     the request is refused by the ordinary auth middleware. Fails closed.
 *   - It cannot elevate one. The session id comes from inside the signed payload, so
 *     a client cannot name a session it was not issued.
 *
 * ## Why an invalid token does not 401 here
 *
 * It would be a regression. The app in customers' hands today authenticates with the
 * cookie, and during the rollout it sends both. Refusing a request because the bearer
 * half had aged would break a request the cookie could have served. So a rejected
 * token is recorded on the request and the ordinary auth middleware decides: if the
 * cookie authenticates, the request proceeds exactly as it does today; if nothing
 * does, the 401 carries the token's rejection reason so the client knows to refresh
 * rather than to sign the customer out.
 */
import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";

import { USER_SESSION_COOKIE, resolveSessionSecret } from "./integrations/auth/oidcAuth.js";
import {
  type AccessTokenRejection,
  type VerifiedAccessToken,
  bearerTokenFromHeader,
  verifyAccessToken,
} from "./bearerTokens.js";

/** What this middleware records on the request, for the auth middleware to read. */
export interface BearerRequestState {
  /** Set when a token verified. The session it names may still be absent. */
  bearerAuth?: VerifiedAccessToken;
  /** Set when a token was presented and refused. */
  bearerRejection?: AccessTokenRejection;
}

/**
 * Sign a session id the way `cookie-signature` does, which is what express-session
 * uses and therefore what it will accept.
 *
 * Implemented here rather than imported because `cookie-signature` is a transitive
 * dependency of express-session and pnpm's strict layout does not make it resolvable
 * from this package. Adding it as a direct dependency would work, but it would also
 * mean two packages could disagree about the version that signs our session cookies.
 *
 * The algorithm is three lines and has not changed in the library's lifetime, but
 * "has not changed" is not a guarantee, so it is not relied upon: a test mounts the
 * REAL express-session with a memory store and asserts that a session seeded there is
 * hydrated from a cookie produced by this function. If the upstream format ever
 * changes, that test fails rather than mobile auth quietly breaking.
 */
export function signSessionId(sessionId: string, secret: string): string {
  const digest = crypto
    .createHmac("sha256", secret)
    .update(sessionId)
    .digest("base64")
    .replace(/=+$/, "");
  return `s:${sessionId}.${digest}`;
}

/**
 * Replace (or add) the customer session cookie in a Cookie header.
 *
 * Existing cookies are preserved — the request may legitimately carry others,
 * including the admin capability cookie — but any existing `pulse_user_session` is
 * dropped rather than appended alongside. Two values for one cookie name is
 * ambiguous, and which one wins would then depend on the parser rather than on a
 * decision made here. The bearer token is the credential that was verified, so it is
 * the one that survives.
 */
export function withSessionCookie(header: string | undefined, cookieValue: string): string {
  const others = (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith(`${USER_SESSION_COOKIE}=`));

  const encoded = encodeURIComponent(cookieValue);
  return [...others, `${USER_SESSION_COOKIE}=${encoded}`].join("; ");
}

/**
 * Convert a verified bearer token into a session cookie, before the session
 * middleware runs.
 *
 * MOUNT ORDER MATTERS: this must run before `getSession()` (installed by `setupAuth`)
 * and it does — it is mounted in app.ts alongside `legacySessionCookieShim`, and
 * `setupAuth` is called later, from `registerRoutes`. Mounted after the session
 * middleware it would do nothing at all, because the session would already have been
 * resolved from whatever cookie was or was not present.
 */
export function bearerSessionShim(req: Request, _res: Response, next: NextFunction): void {
  const token = bearerTokenFromHeader(req.headers.authorization);
  if (!token) return next();

  const state = req as Request & BearerRequestState;
  const verification = verifyAccessToken(token);

  if (!verification.ok) {
    /*
     * `no_secret` is not the client's fault and must not be reported as a credential
     * problem: it means this deployment cannot verify bearer tokens at all, so the
     * honest thing is to leave the request exactly as it arrived and let the cookie
     * serve it. Recording it as a rejection would tell a perfectly good app to
     * discard a perfectly good token.
     */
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
 * The response code for a request whose bearer token was refused and which nothing
 * else could authenticate.
 *
 * Returned to the client so it can tell "go and refresh" apart from "you are signed
 * out". Getting that distinction wrong in either direction is a real bug the mobile
 * client has already been burned by once — see the docblock on
 * `STEP_UP_REQUIRED_CODE` in the app's lib/authFailure.ts, where treating a
 * re-confirmation as a sign-out was the defect.
 */
export function bearerRejectionCode(req: Request): string | null {
  const state = req as Request & BearerRequestState;

  if (state.bearerRejection === "expired") return "ACCESS_TOKEN_EXPIRED";
  if (state.bearerRejection) return "ACCESS_TOKEN_INVALID";

  /*
   * A token that verified, naming a session that is not there. The signature was
   * ours, so this is not an attack — it is a session that was evicted, expired or
   * revoked while the token was still inside its 15 minutes. The refresh token may
   * well still be good, and refreshing rebuilds the session, so the client is told
   * the session is gone rather than that its token is bad.
   */
  if (state.bearerAuth) return "SESSION_REVOKED";

  return null;
}

/** Whether this request was authenticated by a bearer token rather than a cookie. */
export function isBearerRequest(req: Request): boolean {
  return !!(req as Request & BearerRequestState).bearerAuth;
}

/**
 * The 401 for a request nothing could authenticate.
 *
 * Byte-identical to the previous `{ message: "Unauthorized" }` when no bearer token
 * was involved, which is what keeps the cookie path exactly as it was: a browser
 * request that fails auth gets the same response it has always got, and no client
 * that reads the body has to change.
 *
 * When a bearer token WAS presented and refused, the reason is added as a `code`. The
 * app needs it to choose between refreshing and signing out, and choosing wrong is
 * expensive in both directions — a needless sign-out loses the customer's place, and a
 * refresh loop on a dead credential never terminates.
 */
export function respondUnauthorized(req: Request, res: Response): Response {
  const code = bearerRejectionCode(req);
  if (!code) return res.status(401).json({ message: "Unauthorized" });
  return res.status(401).json({ code, message: "Unauthorized" });
}

/**
 * Seed a freshly built session so the step-up clock is not reset by a refresh.
 *
 * ## Why this is necessary
 *
 * `requireRecentActivity` treats a session with no `previousActivityAt` as brand new
 * and lets it through, on the correct grounds that "the login that made it IS the
 * authentication". A refresh is not a login. If a rebuilt session arrived with no
 * activity history, then a handset that had been idle overnight could refresh
 * silently in the background and take its next payment straight past the step-up —
 * turning the refresh mechanism into a way to launder staleness.
 *
 * So the last known activity time for the family is carried across, and the idle
 * clock continues from where the previous session left it. A customer who has been
 * away is asked to confirm, exactly as they would have been without bearer auth.
 *
 * `clientKind` is pinned here too. `inactivityCheck` stamps it from the
 * `X-Pulse-Client` header on the session's first authenticated request and then
 * ignores the header forever, which is what stops a stolen credential awarding
 * itself the longer window. Setting it at refresh time keeps that property: the value
 * comes from the family record, which was written when the family was minted.
 */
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
    /*
     * Both stamps, because `inactivityCheck` runs before `requireRecentActivity` and
     * derives the one it reads from the one written here:
     *   previousActivityAt = lastUserActivity ?? now
     * Seeding only `previousActivityAt` would therefore be overwritten on the very
     * next request and the continuity would be lost after one hop.
     */
    session.lastUserActivity = last;
    session.previousActivityAt = last;
  }
}
