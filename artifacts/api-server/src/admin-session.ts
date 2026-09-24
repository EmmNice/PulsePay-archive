import crypto from "crypto";

import type { Request, Response } from "express";

import { isProduction } from "./env";

export const ADMIN_SESSION_COOKIE = "pulse_admin_session";

export const ADMIN_SESSION_PATH = "/api/admin";

export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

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
  userId: string;
  verifiedAt: number;
  lastActivityAt: number;
  ip: string;
  uaHash: string;
}

export interface AdminClientBinding {
  ip: string;
  uaHash: string;
}

export function bindingOf(req: Request): AdminClientBinding {
  const ua = String(req.headers["user-agent"] ?? "");
  return {
    ip: req.ip ?? "",
    uaHash: crypto.createHash("sha256").update(ua).digest("base64url").slice(0, 16),
  };
}

export function mintAdminSession(claim: AdminSessionClaim): string | null {
  const key = secret();
  if (!key || !claim.userId) return null;
  const payload = [
    Buffer.from(claim.userId, "utf8").toString("base64url"),
    claim.verifiedAt,
    claim.lastActivityAt,
    Buffer.from(claim.ip ?? "", "utf8").toString("base64url"),
    claim.uaHash ?? "",
    "admin-session-cookie",
  ].join(".");
  return `${payload}.${sign(payload, key)}`;
}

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

  if (now - verifiedAt >= ADMIN_SESSION_TTL_MS) return null;
  if (now - lastActivityAt >= ADMIN_IDLE_TIMEOUT_MS) return null;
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

export type AdminIpBindingMode = "strict" | "observe" | "off";

export function adminIpBindingMode(): AdminIpBindingMode {
  const raw = (process.env.ADMIN_SESSION_IP_BINDING ?? "").trim().toLowerCase();
  if (raw === "strict") return "strict";
  if (raw === "off") return "off";
  return "observe";
}

export type AdminSessionRejection = "absent" | "invalid" | "ip_changed" | "user_agent_changed";

function normaliseIp(ip: string): string {
  const s = String(ip ?? "").trim().toLowerCase();
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return mapped ? mapped[1] : s;
}

export function sameAdminNetwork(a: string, b: string): boolean {
  const left = normaliseIp(a);
  const right = normaliseIp(b);
  if (!left || !right) return false;
  if (left === right) return true;

  const leftIsV4 = left.includes(".");
  const rightIsV4 = right.includes(".");
  if (leftIsV4 !== rightIsV4) return false;

  if (leftIsV4) {
    const l = left.split(".");
    const r = right.split(".");
    if (l.length !== 4 || r.length !== 4) return false;
    return l[0] === r[0] && l[1] === r[1];
  }

  const hextets = (v: string): string[] => {
    const [head] = v.split("%");
    if (!head.includes("::")) return head.split(":");
    const [before, after] = head.split("::");
    const b = before ? before.split(":") : [];
    const a2 = after ? after.split(":") : [];
    const fill = Array(Math.max(0, 8 - b.length - a2.length)).fill("0");
    return [...b, ...fill, ...a2];
  };
  const l = hextets(left);
  const r = hextets(right);
  if (l.length < 2 || r.length < 2) return false;
  const strip = (h: string) => h.replace(/^0+/, "") || "0";
  return strip(l[0]) === strip(r[0]) && strip(l[1]) === strip(r[1]);
}

export type AdminSessionResult =
  | { ok: true; claim: AdminSessionClaim; reason?: undefined; ipDrift?: boolean }
  | { ok: false; claim: null; reason: AdminSessionRejection; ipDrift?: undefined };

export function readAdminSessionForRequest(
  req: Request,
  now: number = Date.now(),
): AdminSessionResult {
  const value = adminSessionCookieValue(req);
  if (!value) return { ok: false, claim: null, reason: "absent" };

  const claim = readAdminSession(value, now);
  if (!claim) return { ok: false, claim: null, reason: "invalid" };

  const binding = bindingOf(req);

  if (claim.uaHash !== binding.uaHash) {
    return { ok: false, claim: null, reason: "user_agent_changed" };
  }

  const mode = adminIpBindingMode();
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
    path: ADMIN_SESSION_PATH,
  };
}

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

export function touchAdminSessionCookie(res: Response, claim: AdminSessionClaim, now: number = Date.now()): void {
  const value = mintAdminSession({ ...claim, lastActivityAt: now });
  if (!value) return;
  res.cookie(ADMIN_SESSION_COOKIE, value, {
    ...cookieOptions(),
    maxAge: Math.max(0, claim.verifiedAt + ADMIN_SESSION_TTL_MS - now),
  });
}

export function clearAdminSessionCookie(res: Response): void {
  res.clearCookie(ADMIN_SESSION_COOKIE, cookieOptions());
}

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
