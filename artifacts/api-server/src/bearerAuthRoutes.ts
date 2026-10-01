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

function deviceIdOf(req: Request): string | null {
  const raw = req.headers["x-device-id"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || null;
}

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
      return res.status(503).json({
        code: "BEARER_UNAVAILABLE",
        message: "Token authentication is not available right now.",
      });
    }
  });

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

    const current = req.session as unknown as { userId?: string; id?: string };

    /*
     * The request is already signed in as SOMEONE ELSE. Refuse; do not rebuild.
     *
     * This is the second half of the account mix-up described at `foreignBearerFamily`
     * (bearerSession.ts). A handset signed in to account B while still holding account A's
     * refresh token. Without this check the refresh below found B's session "not
     * reusable", regenerated it — destroying B's sign-in — and seeded a fresh session for
     * A, whose cookie the app then stored. The customer was moved back into A without
     * typing anything.
     *
     * Cookie and token pair are always minted for the same account (`/api/auth/token`
     * exchanges the cookie's own session), so a mismatch only ever means a leftover from a
     * previous account. The leftover family is revoked and B's session is left alone; the
     * app discards the pair on this 401 and carries on as B on its cookie.
     */
    if (current?.userId && current.userId !== rotation.userId) {
      await revokeFamily(rotation.familyId, "other_account_signed_in").catch((err) => {
        console.warn("[BearerAuth] could not revoke a leftover family", err);
      });
      return res.status(401).json({
        code: "SESSION_REVOKED",
        message: "Your session has ended. Please sign in again.",
      });
    }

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

    try {
      await bindFamilySession(rotation.familyId, sessionId);
      if (
        !reusable &&
        rotation.previousSessionId &&
        rotation.previousSessionId !== sessionId
      ) {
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

  app.post("/api/auth/revoke", authLimiter, async (req: Request, res: Response) => {
    const presented = (req.body as { refreshToken?: unknown })?.refreshToken;

    try {
      if (typeof presented === "string" && presented.trim()) {
        const rotation = await rotateRefreshToken({ presentedToken: presented });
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
