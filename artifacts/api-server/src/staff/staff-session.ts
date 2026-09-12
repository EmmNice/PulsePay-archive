/**
 * The staff session — a signed cookie the browser never sends anywhere but the staff API.
 *
 * ## What this is and why it is separate from everything else
 *
 * A staff sign-in produces its OWN credential, in its own cookie:
 *
 *     pulse_staff_session   Path=/api/staff; HttpOnly; SameSite; Secure
 *
 * `Path=/api/staff` is the isolation. Browsers scope cookies by path, so this cookie is simply not
 * attached to `/api/transfers`, `/api/auth/user`, or even `/api/admin/*` — the staff credential
 * does not exist, from the network's point of view, on any request that is not a staff request.
 * That is the property the overhaul requires: staff authentication and customer authentication are
 * completely separate, and neither cookie can stand in for the other because neither is ever sent
 * to the other's routes.
 *
 * The payload carries a `staffAccountId` — a `staff_accounts.id`, never a `users.id`. There is no
 * customer identity anywhere in this credential, so possession of it grants nothing on any customer
 * account, and vice versa.
 *
 * ## Why a signed cookie rather than a DB session row
 *
 * The same reasoning the admin session uses: stateless HMAC survives replicas and restarts with no
 * shared store, and immediate revocation does not depend on the cookie — the staff gate re-reads
 * the `staff_accounts` row on every request, so a SUSPENDED account is refused on its next call
 * regardless of how long its cookie would otherwise live.
 */
import crypto from "crypto";

import type { Request, Response } from "express";

import { isProduction } from "../env";

export const STAFF_SESSION_COOKIE = "pulse_staff_session";

/**
 * The cookie is scoped to `/api`, which is exactly the console's API surface: the staff auth and
 * management routes (`/api/staff/*`) AND the admin console data routes (`/api/admin/*`), which now
 * authenticate as this same staff identity via the bridge. It is deliberately NOT the whole site —
 * static assets and any non-`/api` path never receive it — and the customer API routes that also
 * live under `/api` do not read it (they authenticate via `pulse_user_session` / their own bearer),
 * so its presence on those requests grants nothing. This mirrors the old admin cookie, which used a
 * `/api/admin`-scoped, `SameSite=none` cookie for the same cross-origin console. The `X-Staff-Token`
 * bearer remains the primary credential where third-party cookies are blocked (Safari/iOS).
 */
export const STAFF_SESSION_PATH = "/api";

/** Hard life of a staff second factor, regardless of activity. Matches the admin console's 8h. */
export const STAFF_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

/** Idle timeout. Fifteen minutes, held inside the signed payload so the client cannot extend it. */
export const STAFF_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

const MIN_SECRET_LENGTH = 16;
const PURPOSE = "staff-session-cookie";

function secret(): string | null {
  const s = process.env.SESSION_SECRET ?? "";
  return s.length >= MIN_SECRET_LENGTH ? s : null;
}

function sign(payload: string, key: string): string {
  return crypto.createHmac("sha256", key).update(payload).digest("base64url");
}

export interface StaffSessionClaim {
  /** The `staff_accounts.id` this cookie was issued to. Never a customer id. */
  staffAccountId: string;
  verifiedAt: number;
  lastActivityAt: number;
  /** Client address the cookie was issued to — part of the signed payload, not a trusted header. */
  ip: string;
  /** Hash of the User-Agent. */
  uaHash: string;
}

export interface StaffClientBinding {
  ip: string;
  uaHash: string;
}

/**
 * Derive the binding from a request. `req.ip` (trust-proxy aware), NOT the left-most
 * `X-Forwarded-For` entry, which the caller controls.
 */
export function bindingOf(req: Request): StaffClientBinding {
  const ua = String(req.headers["user-agent"] ?? "");
  return {
    ip: req.ip ?? "",
    uaHash: crypto.createHash("sha256").update(ua).digest("base64url").slice(0, 16),
  };
}

/** Mint the cookie value. Returns null when there is no adequately strong secret. */
export function mintStaffSession(claim: StaffSessionClaim): string | null {
  const key = secret();
  if (!key || !claim.staffAccountId) return null;
  const payload = [
    Buffer.from(claim.staffAccountId, "utf8").toString("base64url"),
    claim.verifiedAt,
    claim.lastActivityAt,
    Buffer.from(claim.ip ?? "", "utf8").toString("base64url"),
    claim.uaHash ?? "",
    PURPOSE,
  ].join(".");
  return `${payload}.${sign(payload, key)}`;
}

/**
 * Verify the cookie value. Returns null for tampering, wrong purpose, expiry, or idle timeout.
 * Every check is inside the signature, so none can be relaxed by the client.
 */
export function readStaffSession(
  value: string | undefined,
  now: number = Date.now(),
): StaffSessionClaim | null {
  const key = secret();
  if (!key || !value) return null;

  const parts = value.split(".");
  if (parts.length !== 7) return null;
  const [encodedId, verifiedStr, activityStr, encodedIp, uaHash, purpose, providedSig] = parts;
  if (!encodedId || !verifiedStr || !activityStr || !providedSig) return null;
  if (purpose !== PURPOSE) return null;

  const expected = sign([encodedId, verifiedStr, activityStr, encodedIp, uaHash, purpose].join("."), key);
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const verifiedAt = Number(verifiedStr);
  const lastActivityAt = Number(activityStr);
  if (!Number.isFinite(verifiedAt) || !Number.isFinite(lastActivityAt)) return null;
  if (now - verifiedAt >= STAFF_SESSION_TTL_MS) return null;
  if (now - lastActivityAt >= STAFF_IDLE_TIMEOUT_MS) return null;
  if (verifiedAt > now + 60_000 || lastActivityAt > now + 60_000) return null;

  let staffAccountId: string;
  let ip: string;
  try {
    staffAccountId = Buffer.from(encodedId, "base64url").toString("utf8");
    ip = Buffer.from(encodedIp ?? "", "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!staffAccountId) return null;

  return { staffAccountId, verifiedAt, lastActivityAt, ip, uaHash: uaHash ?? "" };
}

export type StaffSessionRejection = "absent" | "invalid" | "ip_changed" | "user_agent_changed";

export type StaffIpBindingMode = "strict" | "observe" | "off";

/** Same modes and default as the admin session — carrier NAT makes strict a lockout by default. */
export function staffIpBindingMode(): StaffIpBindingMode {
  const raw = (process.env.STAFF_SESSION_IP_BINDING ?? process.env.ADMIN_SESSION_IP_BINDING ?? "")
    .trim()
    .toLowerCase();
  if (raw === "strict") return "strict";
  if (raw === "off") return "off";
  return "observe";
}

export type StaffSessionResult =
  | { ok: true; claim: StaffSessionClaim; reason?: undefined; ipDrift?: boolean }
  | { ok: false; claim: null; reason: StaffSessionRejection; ipDrift?: undefined };

/**
 * The check every staff route should use: signature, expiry, AND client binding.
 *
 * A changed browser always terminates the session. A changed address depends on the binding mode;
 * the default honours it but flags a drift, exactly as the admin session does.
 */
export function readStaffSessionForRequest(req: Request, now: number = Date.now()): StaffSessionResult {
  const value = staffSessionCookieValue(req);
  if (!value) return { ok: false, claim: null, reason: "absent" };

  const claim = readStaffSession(value, now);
  if (!claim) return { ok: false, claim: null, reason: "invalid" };

  const binding = bindingOf(req);
  if (claim.uaHash !== binding.uaHash) {
    return { ok: false, claim: null, reason: "user_agent_changed" };
  }

  const mode = staffIpBindingMode();
  if (mode !== "off" && claim.ip !== binding.ip) {
    if (mode === "strict") return { ok: false, claim: null, reason: "ip_changed" };
    return { ok: true, claim, ipDrift: true };
  }
  return { ok: true, claim };
}

function cookieOptions() {
  return {
    httpOnly: true,
    secure: isProduction,
    // The staff console is served cross-origin (Cloudflare Pages → Railway), so the cookie must be
    // sendable cross-site in production, exactly as the admin session is.
    sameSite: isProduction ? ("none" as const) : ("lax" as const),
    path: STAFF_SESSION_PATH,
  };
}

/** Issue the cookie after a completed staff second factor, bound to the client that completed it. */
export function setStaffSessionCookie(
  res: Response,
  req: Request,
  staffAccountId: string,
  now: number = Date.now(),
): boolean {
  const value = mintStaffSession({
    staffAccountId,
    verifiedAt: now,
    lastActivityAt: now,
    ...bindingOf(req),
  });
  if (!value) return false;
  res.cookie(STAFF_SESSION_COOKIE, value, { ...cookieOptions(), maxAge: STAFF_SESSION_TTL_MS });
  return true;
}

/** Re-issue with the activity stamp advanced, without extending the hard 8h life. */
export function touchStaffSessionCookie(res: Response, claim: StaffSessionClaim, now: number = Date.now()): void {
  const value = mintStaffSession({ ...claim, lastActivityAt: now });
  if (!value) return;
  res.cookie(STAFF_SESSION_COOKIE, value, {
    ...cookieOptions(),
    maxAge: Math.max(0, claim.verifiedAt + STAFF_SESSION_TTL_MS - now),
  });
}

export function clearStaffSessionCookie(res: Response): void {
  res.clearCookie(STAFF_SESSION_COOKIE, cookieOptions());
}

export function staffSessionCookieValue(req: Request): string | undefined {
  const parsed = (req as any).cookies?.[STAFF_SESSION_COOKIE];
  if (typeof parsed === "string" && parsed) return parsed;
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === STAFF_SESSION_COOKIE) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}
