import crypto from "crypto";

import type { Request, Response } from "express";

import { isProduction } from "../env";

export const STAFF_SESSION_COOKIE = "pulse_staff_session";

export const STAFF_SESSION_PATH = "/api";

export const STAFF_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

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
  staffAccountId: string;
  verifiedAt: number;
  lastActivityAt: number;
  ip: string;
  uaHash: string;
}

export interface StaffClientBinding {
  ip: string;
  uaHash: string;
}

export function bindingOf(req: Request): StaffClientBinding {
  const ua = String(req.headers["user-agent"] ?? "");
  return {
    ip: req.ip ?? "",
    uaHash: crypto.createHash("sha256").update(ua).digest("base64url").slice(0, 16),
  };
}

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
    sameSite: isProduction ? ("none" as const) : ("lax" as const),
    path: STAFF_SESSION_PATH,
  };
}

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
