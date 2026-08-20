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
 * Fifteen minutes. It was thirty — inherited from the session flag this replaced —
 * and fifteen is what a console with access to customer records and money-moving
 * routes should have: an unattended, unlocked laptop is the threat, and half an hour
 * is a long time for one to sit in an office or a coffee shop.
 *
 * Held inside the signed payload so it cannot be extended by the client — which is
 * what went wrong with the previous implementation, where `/api/admin/session`
 * refreshed the timestamp on every poll and the timeout could therefore never fire.
 */
export const ADMIN_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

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
  /**
   * The client address the cookie was issued to.
   *
   * Part of the signed payload, so it is a property of the credential rather than
   * something compared against a header the caller controls. A cookie replayed from
   * anywhere else does not verify — which is the point: exfiltrating the cookie is no
   * longer enough on its own.
   */
  ip: string;
  /**
   * A hash of the User-Agent, not the string.
   *
   * Hashed because the full string is long, is of no use to anything reading the
   * cookie, and would be one more piece of client detail sitting in a credential.
   * Comparing hashes answers the only question asked of it — "is this the same
   * browser?" — exactly as well.
   */
  uaHash: string;
}

/** The client a cookie is bound to. */
export interface AdminClientBinding {
  ip: string;
  uaHash: string;
}

/**
 * Derive the binding from a request.
 *
 * `req.ip`, deliberately, and NOT the left-most `X-Forwarded-For` entry. The proxy
 * APPENDS to that header rather than replacing it, so its first element is whatever
 * the caller sent — reading it is how an allowlist elsewhere in this codebase ended
 * up spoofable. `req.ip` respects Express's `trust proxy` depth and counts back from
 * the right, so it is the address the proxy actually observed.
 */
export function bindingOf(req: Request): AdminClientBinding {
  const ua = String(req.headers["user-agent"] ?? "");
  return {
    ip: req.ip ?? "",
    uaHash: crypto.createHash("sha256").update(ua).digest("base64url").slice(0, 16),
  };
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
    // Base64url so an IPv6 address's colons cannot collide with the field separator.
    Buffer.from(claim.ip ?? "", "utf8").toString("base64url"),
    claim.uaHash ?? "",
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
  if (parts.length !== 7) return null;
  const [encodedId, verifiedStr, activityStr, encodedIp, uaHash, purpose, providedSig] = parts;
  if (!encodedId || !verifiedStr || !activityStr || !providedSig) return null;
  // The purpose is signed, so a token minted for anything else cannot verify here.
  if (purpose !== "admin-session-cookie") return null;

  const expected = sign(
    [encodedId, verifiedStr, activityStr, encodedIp, uaHash, purpose].join("."),
    key,
  );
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
  let ip: string;
  try {
    userId = Buffer.from(encodedId, "base64url").toString("utf8");
    ip = Buffer.from(encodedIp ?? "", "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!userId) return null;

  return { userId, verifiedAt, lastActivityAt, ip, uaHash: uaHash ?? "" };
}

/**
 * Why a request does not carry a usable admin session.
 *
 * Returned rather than collapsed into `null` so the gate can log WHICH of these
 * happened. "Your session ended because the address changed" is a materially different
 * event from "somebody presented a forged cookie", and an audit trail that cannot tell
 * them apart is much less use during an incident.
 */
export type AdminSessionRejection = "absent" | "invalid" | "ip_changed" | "user_agent_changed";

/**
 * `claim` is present on both variants — null on refusal — so a caller that only needs
 * the claim can read `.claim` without narrowing, while one that needs to log WHY still
 * has `reason`. Without that, the five middlewares would each have to branch on `ok`
 * just to get at a value they immediately null-check anyway.
 */
export type AdminSessionResult =
  | { ok: true; claim: AdminSessionClaim; reason?: undefined }
  | { ok: false; claim: null; reason: AdminSessionRejection };

/**
 * The check every admin route should use: signature, expiry, AND client binding.
 *
 * Binding is enforced here rather than left to each caller because there are five
 * middlewares and a status route reading this cookie, and a control that has to be
 * remembered six times is a control with five chances to be forgotten. `readAdminSession`
 * remains the pure cryptographic half, which is what the unit tests exercise.
 *
 * A changed address or a changed browser terminates the session immediately, as asked.
 * Worth being explicit about the operational consequence: an administrator whose network
 * hands them a new address mid-session — a mobile hotspot, some corporate VPN pools — will
 * be signed out and have to complete two-factor again. That is the intended trade, and it
 * is the reason the console belongs on a static corporate egress or a ZTNA tunnel.
 */
export function readAdminSessionForRequest(
  req: Request,
  now: number = Date.now(),
): AdminSessionResult {
  const value = adminSessionCookieValue(req);
  if (!value) return { ok: false, claim: null, reason: "absent" };

  const claim = readAdminSession(value, now);
  if (!claim) return { ok: false, claim: null, reason: "invalid" };

  const binding = bindingOf(req);
  if (claim.ip !== binding.ip) return { ok: false, claim: null, reason: "ip_changed" };
  if (claim.uaHash !== binding.uaHash) {
    return { ok: false, claim: null, reason: "user_agent_changed" };
  }

  return { ok: true, claim };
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

/**
 * Issue the cookie after a completed admin two-factor step.
 *
 * Takes the request because the cookie is bound to the client that completed the second
 * factor — the address and browser are captured at that moment and never re-derived.
 */
export function setAdminSessionCookie(
  res: Response,
  req: Request,
  userId: string,
  now: number = Date.now(),
): boolean {
  const value = mintAdminSession({
    userId,
    verifiedAt: now,
    lastActivityAt: now,
    ...bindingOf(req),
  });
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
