/**
 * Signed, short-lived staff tokens for cross-origin staff API access.
 *
 * The staff console is served from a different origin than the API (Cloudflare Pages → Railway),
 * and Safari/iOS block third-party cookies, so the session cookie does not always arrive. A signed
 * bearer token carries the credential where the cookie cannot.
 *
 * Two purposes, both bound into the signature so one cannot be presented where the other is
 * expected:
 *
 *   staff-otp-challenge — proof of the PASSWORD step only, 10 minutes, carries the login across the
 *                         two requests the second-factor step takes.
 *   staff-session       — proof that the SECOND factor completed, 8 hours, presented as the
 *                         `X-Staff-Token` header on cross-origin staff calls.
 *
 * Everything is keyed on a `staff_accounts.id`, never a `users.id`: a customer token could never be
 * mistaken for a staff token, because the purpose strings differ and the secrets are checked
 * against the staff routes only. Holding a valid token is necessary but never sufficient — the
 * staff gate re-checks the account's status and roles in the database, so suspension takes effect
 * immediately.
 */
import crypto from "crypto";

export const STAFF_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;
export const STAFF_CHALLENGE_TTL_MS = 10 * 60 * 1000;

type TokenPurpose = "staff-session" | "staff-otp-challenge";

const MIN_SECRET_LENGTH = 16;

function getSecret(): string | null {
  const s = process.env.SESSION_SECRET ?? "";
  return s.length >= MIN_SECRET_LENGTH ? s : null;
}

function sign(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

function mint(staffAccountId: string, purpose: TokenPurpose, ttlMs: number, now: number): string | null {
  const secret = getSecret();
  if (!secret || !staffAccountId) return null;
  const expiresAt = now + ttlMs;
  const payload = `${Buffer.from(staffAccountId, "utf8").toString("base64url")}.${expiresAt}.${purpose}`;
  return `${payload}.${sign(payload, secret)}`;
}

function verify(
  token: string | undefined,
  purpose: TokenPurpose,
  now: number,
): { staffAccountId: string; expiresAt: number } | null {
  const secret = getSecret();
  if (!secret || !token) return null;

  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [encodedId, expiryStr, tokenPurpose, providedSig] = parts;
  if (!encodedId || !expiryStr || !tokenPurpose || !providedSig) return null;
  if (tokenPurpose !== purpose) return null;

  const expected = sign(`${encodedId}.${expiryStr}.${tokenPurpose}`, secret);
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const expiresAt = Number(expiryStr);
  if (!Number.isFinite(expiresAt) || now >= expiresAt) return null;

  let staffAccountId: string;
  try {
    staffAccountId = Buffer.from(encodedId, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!staffAccountId) return null;

  return { staffAccountId, expiresAt };
}

/** Mint proof that a staff member has just passed the password check. */
export function issueStaffChallengeToken(staffAccountId: string, now: number = Date.now()): string | null {
  return mint(staffAccountId, "staff-otp-challenge", STAFF_CHALLENGE_TTL_MS, now);
}

/** Verify proof of the password step. */
export function verifyStaffChallengeToken(
  token: string | undefined,
  now: number = Date.now(),
): { staffAccountId: string; expiresAt: number } | null {
  return verify(token, "staff-otp-challenge", now);
}

/** Mint a session token for a staff member who has just completed the second factor. */
export function issueStaffToken(staffAccountId: string, now: number = Date.now()): string | null {
  return mint(staffAccountId, "staff-session", STAFF_TOKEN_TTL_MS, now);
}

/** Verify a session token and return the staff account id it was issued for. */
export function verifyStaffToken(
  token: string | undefined,
  now: number = Date.now(),
): { staffAccountId: string; expiresAt: number } | null {
  return verify(token, "staff-session", now);
}
