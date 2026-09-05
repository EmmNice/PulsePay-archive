/**
 * The three endpoints mobile bearer auth needs: mint, refresh, revoke.
 *
 * ## Nobody is signed out by this deploy
 *
 * `POST /api/auth/token` is authenticated by the session cookie the app already has.
 * So an existing install, on its next cold start, exchanges the credential it is
 * holding for a token pair — silently, with no password prompt and no interruption.
 * That was a hard requirement and it is the reason this endpoint takes a cookie
 * rather than a password: an auth migration that makes every customer sign in again
 * is indistinguishable, from the customer's side, from an outage.
 *
 * The cookie keeps working afterwards, for both clients, permanently. The web app is
 * never going to hold a bearer token — a JavaScript-readable credential in a browser
 * is strictly worse than a `Secure; HttpOnly; SameSite=None` cookie, and the browser
 * has no problem that needs solving. This exists for the handset only.
 *
 * ## Why refresh is not authenticated
 *
 * It cannot be. Its entire purpose is to be usable when the access token has expired,
 * so requiring a valid access token would make it useless. The refresh token IS the
 * credential, which is why the route is rate limited, why the token is single-use, and
 * why presenting a spent one kills the family (see refreshTokenStore.ts).
 */
import type { Express, Request, Response } from "express";
import { eq } from "drizzle-orm";
import { users } from "@workspace/db";

import { db } from "./db.js";
import { ACCESS_TOKEN_TTL_MS, issueAccessToken } from "./bearerTokens.js";
import {
  bindFamilySession,
  createRefreshFamily,
  destroySessionRow,
  rotateRefreshToken,
  revokeFamiliesForSession,
  revokeFamily,
} from "./refreshTokenStore.js";
import { seedRebuiltSession } from "./bearerSession.js";
import { authLimiter, clientKindFromHeaders, describeSessionDevice } from "./security.js";
import { getClientIp } from "./securityTelemetry.js";

/** Read the handset id the app sends on every request. */
function deviceIdOf(req: Request): string | null {
  const raw = req.headers["x-device-id"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || null;
}

/**
 * Persist the session and report whether it actually stuck.
 *
 * Mirrors `saveSession` in localAuth.ts and exists for the same reason: a 200 that
 * hands out a token naming a session which was never written is a client that believes
 * it is signed in and is not. Better to answer 503 and let it retry.
 */
function saveSession(req: Request): Promise<boolean> {
  return new Promise((resolve) => {
    const session = req.session as unknown as { save?: (cb: (err?: unknown) => void) => void };
    if (typeof session?.save !== "function") return resolve(false);
    const timer = setTimeout(() => resolve(false), 5000);
    session.save((err) => {
      clearTimeout(timer);
      resolve(!err);
    });
  });
}

function regenerateSession(req: Request): Promise<boolean> {
  return new Promise((resolve) => {
    const session = req.session as unknown as {
      regenerate?: (cb: (err?: unknown) => void) => void;
    };
    if (typeof session?.regenerate !== "function") return resolve(false);
    const timer = setTimeout(() => resolve(false), 5000);
    session.regenerate((err) => {
      clearTimeout(timer);
      resolve(!err);
    });
  });
}

/**
 * The account-standing checks a credential must not outrun.
 *
 * A suspended or login-blocked account must not be able to mint a fresh 30-day
 * credential, and must not be able to rotate the one it has. Without this, suspending
 * an account would stop it logging IN while leaving an already-enrolled handset able
 * to refresh indefinitely — the account would be suspended everywhere except on the
 * device that mattered.
 */
async function accountMayHoldCredential(
  userId: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) return { ok: false, message: "Account not found." };
  if (user.isSuspended) return { ok: false, message: "This account is suspended." };
  if ((user as { isLoginBlocked?: boolean }).isLoginBlocked) {
    return { ok: false, message: "Sign-in is blocked for this account." };
  }
  return { ok: true };
}

export function registerBearerAuthRoutes(app: Express): void {
  /**
   * Exchange a live cookie session for a token pair.
   *
   * Deliberately does NOT require the transaction PIN or a re-authentication. It
   * grants no capability the caller does not already have — whoever holds a valid
   * session can already do everything this token will let them do. Gating it would
   * only mean the app could not migrate without prompting.
   */
  app.post("/api/auth/token", authLimiter, async (req: Request, res: Response) => {
    const session = req.session as unknown as { userId?: string; id?: string };
    const userId = session?.userId;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const standing = await accountMayHoldCredential(userId);
    if (!standing.ok) {
      return res.status(403).json({ message: standing.message });
    }

    const sessionId = (req.session as unknown as { id?: string })?.id;
    if (!sessionId) {
      return res.status(503).json({ message: "Session unavailable. Please try again." });
    }

    try {
      const family = await createRefreshFamily({
        userId,
        sessionId,
        deviceId: deviceIdOf(req),
        clientKind: clientKindFromHeaders(req.headers),
        deviceInfo: describeSessionDevice(req.headers),
        ipAddress: getClientIp(req),
      });

      const access = issueAccessToken({ userId, sessionId, familyId: family.familyId });
      if (!access) {
        /*
         * No adequately strong SESSION_SECRET. Revoke the family we just created
         * rather than leaving a refresh token that can never be exchanged for
         * anything, and tell the client bearer auth is unavailable so it carries on
         * with the cookie.
         */
        await revokeFamily(family.familyId, "access_token_unavailable");
        return res.status(503).json({
          code: "BEARER_UNAVAILABLE",
          message: "Token authentication is not available on this deployment.",
        });
      }

      return res.json({
        accessToken: access.token,
        accessTokenExpiresAt: new Date(access.expiresAt).toISOString(),
        accessTokenExpiresInMs: ACCESS_TOKEN_TTL_MS,
        refreshToken: family.token,
        refreshTokenExpiresAt: family.expiresAt.toISOString(),
      });
    } catch (err) {
      console.error("[BearerAuth] could not mint a token pair", err);
      /*
       * 503 and not 500, and the code says why: the app must read this as "keep using
       * the cookie", never as "the credential is bad". The most likely cause is the
       * refresh_tokens migration not having run, which is explicitly a degraded
       * feature rather than a broken session.
       */
      return res.status(503).json({
        code: "BEARER_UNAVAILABLE",
        message: "Token authentication is not available right now.",
      });
    }
  });

  /**
   * Rotate a refresh token and mint the next access token.
   *
   * Every failure answers 401 with `SESSION_REVOKED` and no detail about which of the
   * five rejection reasons applied. The reasons matter for the audit trail, not for
   * the client: it can do exactly one thing about any of them, which is to send the
   * customer to sign in. Reporting "replayed" versus "unknown" would tell whoever is
   * holding a stolen token which of the two they are.
   */
  app.post("/api/auth/refresh", authLimiter, async (req: Request, res: Response) => {
    const presented = (req.body as { refreshToken?: unknown })?.refreshToken;
    if (typeof presented !== "string" || !presented.trim()) {
      return res.status(400).json({ message: "A refresh token is required." });
    }

    let rotation;
    try {
      rotation = await rotateRefreshToken({
        presentedToken: presented,
        deviceId: deviceIdOf(req),
        ipAddress: getClientIp(req),
      });
    } catch (err) {
      console.error("[BearerAuth] rotation failed", err);
      // 503, so a database blip does not sign anybody out. The token is untouched.
      return res.status(503).json({ message: "Could not refresh right now. Please try again." });
    }

    if (!rotation.ok) {
      console.warn(`[BearerAuth] refresh refused: ${rotation.reason}`);
      return res.status(401).json({
        code: "SESSION_REVOKED",
        message: "Your session has ended. Please sign in again.",
      });
    }

    const standing = await accountMayHoldCredential(rotation.userId);
    if (!standing.ok) {
      await revokeFamily(rotation.familyId, "account_standing");
      return res.status(403).json({ message: standing.message });
    }

    /*
     * Reuse the session when this request already carries a live one for the same
     * user — the app still sends its cookie, so in the ordinary case the session is
     * right here and rebuilding it would throw away `stepUpVerifiedAt` and any grant
     * in flight for no reason.
     *
     * Otherwise build one, seeded from the family's last known activity so the
     * step-up clock is not reset. See `seedRebuiltSession`.
     */
    const current = req.session as unknown as { userId?: string; id?: string };
    const reusable = !!current?.id && current.userId === rotation.userId;

    if (!reusable) {
      const regenerated = await regenerateSession(req);
      if (!regenerated) {
        return res.status(503).json({ message: "Session unavailable. Please try again." });
      }
      seedRebuiltSession(req.session as unknown as Record<string, unknown>, {
        userId: rotation.userId,
        lastUsedAt: rotation.lastUsedAt,
        clientKind: rotation.clientKind,
      });
      if (!(await saveSession(req))) {
        return res.status(503).json({ message: "Session unavailable. Please try again." });
      }
    }

    const sessionId = (req.session as unknown as { id?: string })?.id;
    if (!sessionId) {
      return res.status(503).json({ message: "Session unavailable. Please try again." });
    }

    const access = issueAccessToken({
      userId: rotation.userId,
      sessionId,
      familyId: rotation.familyId,
    });
    if (!access) {
      return res.status(503).json({
        code: "BEARER_UNAVAILABLE",
        message: "Token authentication is not available on this deployment.",
      });
    }

    // Point the family at whatever session it now speaks for, so revoking the family
    // later destroys the right row.
    try {
      await bindFamilySession(rotation.familyId, sessionId);
      if (
        !reusable &&
        rotation.previousSessionId &&
        rotation.previousSessionId !== sessionId
      ) {
        // The session the retired token named is now unreachable. Drop it rather than
        // leaving it to age out of the store on its own.
        await destroySessionRow(rotation.previousSessionId);
      }
    } catch (err) {
      console.warn("[BearerAuth] could not rebind family session", err);
    }

    return res.json({
      accessToken: access.token,
      accessTokenExpiresAt: new Date(access.expiresAt).toISOString(),
      accessTokenExpiresInMs: ACCESS_TOKEN_TTL_MS,
      refreshToken: rotation.token,
      refreshTokenExpiresAt: rotation.expiresAt.toISOString(),
    });
  });

  /**
   * Hand a credential back.
   *
   * Unauthenticated on purpose, and it accepts the refresh token in the body: a client
   * that wants to discard a credential must always be able to, including when the
   * access token has already expired. Requiring authentication to revoke would mean
   * the app could not clean up in exactly the state where cleaning up matters most.
   *
   * Answers 200 whatever happens. A revoke endpoint that reported "no such token"
   * would be an oracle for testing whether a stolen token is live, and the caller has
   * nothing to do differently either way.
   */
  app.post("/api/auth/revoke", authLimiter, async (req: Request, res: Response) => {
    const presented = (req.body as { refreshToken?: unknown })?.refreshToken;

    try {
      if (typeof presented === "string" && presented.trim()) {
        const rotation = await rotateRefreshToken({ presentedToken: presented });
        /*
         * Rotating to revoke looks indirect, and it is deliberate: it is the one
         * operation that atomically identifies the family behind a token we have only
         * as a digest. On success we revoke the family it named; on `replayed` the
         * rotation has already revoked it.
         */
        if (rotation.ok) {
          await revokeFamily(rotation.familyId, "client_revoked");
        } else if (rotation.familyId) {
          await revokeFamily(rotation.familyId, "client_revoked");
        }
      } else {
        const sessionId = (req.session as unknown as { id?: string })?.id;
        if (sessionId) await revokeFamiliesForSession(sessionId, "client_revoked");
      }
    } catch (err) {
      console.warn("[BearerAuth] revoke failed", err);
    }

    return res.json({ success: true });
  });
}
