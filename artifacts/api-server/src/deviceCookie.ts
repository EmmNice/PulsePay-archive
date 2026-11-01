import crypto from "node:crypto";

/*
 * Browser device cookie for new-device detection on WEB sign-in.
 *
 * Recognition hashed the client's device id with the browser/OS family from the User-Agent. In a
 * browser the device id lives in localStorage, so anyone who had the password and copied the
 * victim's User-Agent (and read that one value) passed as a known device. This adds a factor the page
 * itself cannot read or forge: a random id in an HttpOnly, Secure cookie, signed with SESSION_SECRET.
 *
 * Only for browsers. The app is recognised by its own device id, which the server also binds
 * (bound_device_id), and native cookie storage differs per platform.
 */

export const DEVICE_COOKIE = "pp_dev";
const MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;

function secret(): string {
  return process.env.SESSION_SECRET || "";
}

function sign(id: string): string {
  return crypto.createHmac("sha256", `device-cookie:${secret()}`).update(id).digest("base64url").slice(0, 32);
}

export function isAppClient(req: { headers?: Record<string, unknown> }): boolean {
  const v = req.headers?.["x-pulse-client"];
  return typeof v === "string" && /^mobile-/.test(v);
}

function readRaw(req: { headers?: Record<string, unknown> }): string | null {
  const header = req.headers?.cookie;
  if (typeof header !== "string") return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === DEVICE_COOKIE) return decodeURIComponent(rest.join("="));
  }
  return null;
}

/** The verified id in this browser's device cookie, or null if absent or forged. */
export function readDeviceCookie(req: { headers?: Record<string, unknown> }): string | null {
  const raw = readRaw(req);
  if (!raw || !secret()) return null;
  const [id, mac] = raw.split(".");
  if (!id || !mac || !/^[A-Za-z0-9_-]{22,64}$/.test(id)) return null;
  const expected = sign(id);
  if (mac.length !== expected.length) return null;
  return crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected)) ? id : null;
}

/** Make sure this browser has a device cookie; returns its id. */
export function ensureDeviceCookie(req: any, res: any): string | null {
  const existing = readDeviceCookie(req);
  if (existing) return existing;
  if (!secret() || typeof res?.cookie !== "function") return null;
  const id = crypto.randomBytes(18).toString("base64url");
  res.cookie(DEVICE_COOKIE, `${id}.${sign(id)}`, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/auth",
    maxAge: MAX_AGE_MS,
  });
  // Reads later in this same request see the new id.
  req.headers = { ...req.headers, cookie: `${req.headers?.cookie ? `${req.headers.cookie}; ` : ""}${DEVICE_COOKIE}=${id}.${sign(id)}` };
  return id;
}

/**
 * The device identity recognition hashes. App: its own device id, unchanged. Browser: the device id
 * from the page AND the signed cookie, so copying headers and localStorage is not enough.
 */
export function recognitionDeviceId(req: any, res: any, deviceId: string | null): string | null {
  if (isAppClient(req)) return deviceId;
  const cookieId = res ? ensureDeviceCookie(req, res) : readDeviceCookie(req);
  return `${deviceId ?? ""}#web:${cookieId ?? "none"}`;
}
