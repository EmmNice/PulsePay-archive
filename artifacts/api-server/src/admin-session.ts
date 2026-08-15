/**
 * The admin session — a cookie the browser never sends to a consumer route.
 *
 * ## What was wrong
 *
 * There was one session. `connect.sid`, mounted globally at path `/`, carrying both
 * `userId` (who you are) and `adminOtpVerified` / `adminLastActivity` (that you
 * completed admin two-factor). One cookie, one row in `sessions`, sent to every
 * endpoint on the platform.
 *
 * That has three consequences worth stating plainly:
 *
 *   1. **Admin capability travelled with every consumer request.** Anything that
 *      could read or replay the session cookie — on any of ~300 consumer endpoints —
 *      was holding the admin's console access too.
 *
 *   2. **Admin login was consumer login.** The admin panel posts to
 *      `/api/auth/login` and checks `isAdmin` in the browser. So the boundary
 *      between "a customer signed in" and "an administrator signed in" was a
 *      client-side `if`.
 *
 *   3. **Super-admins skipped the second factor entirely** — `isAdminMiddleware`
 *      returned `next()` for them before reaching the OTP check. A super-admin who
 *      signed in at the ordinary customer login form had full `/api/admin/*` access
 *      without ever visiting the admin console.
 *
 * ## What this is
 *
 * A second, independent credential for the admin capability, in its own cookie:
 *
 *     pulse_admin_session   Path=/api/admin; HttpOnly; SameSite; Secure
 *
 * `Path=/api/admin` is the isolation. Browsers scope cookies by path, so this one is
 * simply not attached to `/api/transfers`, `/api/auth/user` or any other consumer
 * route — the admin credential stops existing, from the network's point of view, the
 * moment the request is not an admin request.
 *
 * ## Why a signed cookie rather than a second express-session
 *
 * Two express-session instances both write `req.session`, so the one mounted second
 * wins and the admin handlers would lose the identity they need. Keeping the
 * identity in the user session and the CAPABILITY in this cookie avoids that, needs
 * no second table, and gives a property a second session would not: admin access
 * requires BOTH cookies, and they must name the same person.
 *
 * So:
 *   - consumer logout destroys the user session ⇒ admin access dies with it;
 *   - stealing the consumer session alone is not enough;
 *   - stealing this cookie alone is not enough;
 *   - and this cookie is never sent anywhere a consumer route could see it.
 */
import crypto from "crypto";

import type { Request, Response } from "express";

import { isProduction } from "./env";

export const ADMIN_SESSION_COOKIE = "pulse_admin_session";

/**
 * The path the cookie is scoped to.
 *
 * Every admin API route lives under `/api/admin`, so this is exactly the set of
 * requests that need it — and no others. `/api/admin/session`, which the console
 * polls, is inside it.
 */
export const ADMIN_SESSION_PATH = "/api/admin";

/**
 * How long admin two-factor lasts. Matches the eight-hour window the OTP routes and
 * `admin-token.ts` already enforce, so there is one number rather than three.
 */
export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

/**
 * Inactivity timeout, enforced against the cookie's own last-activity stamp.
 *
 * Thirty minutes, the same as the session flag it replaces. Held inside the signed
 * payload so it cannot be extended by the client — which is what went wrong with the
 * previous implementation, where `/api/admin/session` refreshed the timestamp on
 * every poll and the timeout could therefore never fire.
 */
export const ADMIN_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

const MIN_SECRET_LENGTH = 16;

function secret(): string | null {
  const s = process.env.SESSION_SECRET ?? "";
  return s.length >= MIN_SECRET_LENGTH ? s : null;
}

function sign(payload: string, key: string): string {
  return crypto.createHmac("sha256", key).update(payload).digest("base64url");
}

export interface AdminSessionClaim {
  /** The administrator this cookie was issued to. */
  userId: string;
  /** When two-factor was completed. */
  verifiedAt: number;
  /** When the admin last did something. Advanced by real admin activity only. */
  lastActivityAt: number;
}

/**
 * Mint the cookie value. Returns null when there is no adequately strong secret,
 * which callers must treat as "admin console unavailable", never as success.
 */
export function mintAdminSession(claim: AdminSessionClaim): string | null {
  const key = secret();
  if (!key || !claim.userId) return null;
  const payload = [
    Buffer.from(claim.userId, "utf8").toString("base64url"),
    claim.verifiedAt,
    claim.lastActivityAt,
    "admin-session-cookie",
  ].join(".");
  return `${payload}.${sign(payload, key)}`;
}

/**
 * Verify the cookie value.
 *
 * Returns null for tampering, a wrong purpose, an expired two-factor window, or an
 * idle timeout. Every check is inside the signature, so none of them can be relaxed
 * by the client.
 */
export function readAdminSession(
  value: string | undefined,
  now: number = Date.now(),
): AdminSessionClaim | null {
  const key = secret();
  if (!key || !value) return null;

  const parts = value.split(".");
  if (parts.length !== 5) return null;
  const [encodedId, verifiedStr, activityStr, purpose, providedSig] = parts;
  if (!encodedId || !verifiedStr || !activityStr || !providedSig) return null;
  // The purpose is signed, so a token minted for anything else cannot verify here.
  if (purpose !== "admin-session-cookie") return null;

  const expected = sign([encodedId, verifiedStr, activityStr, purpose].join("."), key);
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const verifiedAt = Number(verifiedStr);
  const lastActivityAt = Number(activityStr);
  if (!Number.isFinite(verifiedAt) || !Number.isFinite(lastActivityAt)) return null;

  // Two-factor has a hard life, regardless of activity.
  if (now - verifiedAt >= ADMIN_SESSION_TTL_MS) return null;
  // And an idle console expires even inside that window.
  if (now - lastActivityAt >= ADMIN_IDLE_TIMEOUT_MS) return null;
  // A stamp in the future is a tampered or clock-skewed cookie, not activity.
  if (verifiedAt > now + 60_000 || lastActivityAt > now + 60_000) return null;

  let userId: string;
  try {
    userId = Buffer.from(encodedId, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!userId) return null;

  return { userId, verifiedAt, lastActivityAt };
}

/** Cookie attributes. Shared by set and clear so they cannot drift apart. */
function cookieOptions() {
  return {
    httpOnly: true,
    secure: isProduction,
    // The admin console is served cross-origin (Vercel → Railway) in production, so
    // the cookie has to be sendable cross-site there, exactly as the user session is.
    sameSite: isProduction ? ("none" as const) : ("lax" as const),
    path: ADMIN_SESSION_PATH,
  };
}

/** Issue the cookie after a completed admin two-factor step. */
export function setAdminSessionCookie(res: Response, userId: string, now: number = Date.now()): boolean {
  const value = mintAdminSession({ userId, verifiedAt: now, lastActivityAt: now });
  if (!value) return false;
  res.cookie(ADMIN_SESSION_COOKIE, value, { ...cookieOptions(), maxAge: ADMIN_SESSION_TTL_MS });
  return true;
}

/**
 * Re-issue the cookie with the activity stamp moved forward.
 *
 * Called only when an administrator actually does something — never from a status
 * poll. The two-factor timestamp is carried through unchanged, so activity extends
 * the idle window but can never extend the eight-hour life.
 */
export function touchAdminSessionCookie(res: Response, claim: AdminSessionClaim, now: number = Date.now()): void {
  const value = mintAdminSession({ ...claim, lastActivityAt: now });
  if (!value) return;
  res.cookie(ADMIN_SESSION_COOKIE, value, {
    ...cookieOptions(),
    // Expire with the two-factor window, not 8h from now.
    maxAge: Math.max(0, claim.verifiedAt + ADMIN_SESSION_TTL_MS - now),
  });
}

/** Remove it. Attributes must match the ones it was set with or the browser keeps it. */
export function clearAdminSessionCookie(res: Response): void {
  res.clearCookie(ADMIN_SESSION_COOKIE, cookieOptions());
}

/** Read the raw cookie off a request, with or without cookie-parser having run. */
export function adminSessionCookieValue(req: Request): string | undefined {
  const parsed = (req as any).cookies?.[ADMIN_SESSION_COOKIE];
  if (typeof parsed === "string" && parsed) return parsed;
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === ADMIN_SESSION_COOKIE) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}
