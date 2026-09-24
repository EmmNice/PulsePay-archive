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

export function issueStaffChallengeToken(staffAccountId: string, now: number = Date.now()): string | null {
  return mint(staffAccountId, "staff-otp-challenge", STAFF_CHALLENGE_TTL_MS, now);
}

export function verifyStaffChallengeToken(
  token: string | undefined,
  now: number = Date.now(),
): { staffAccountId: string; expiresAt: number } | null {
  return verify(token, "staff-otp-challenge", now);
}

export function issueStaffToken(staffAccountId: string, now: number = Date.now()): string | null {
  return mint(staffAccountId, "staff-session", STAFF_TOKEN_TTL_MS, now);
}

export function verifyStaffToken(
  token: string | undefined,
  now: number = Date.now(),
): { staffAccountId: string; expiresAt: number } | null {
  return verify(token, "staff-session", now);
}
