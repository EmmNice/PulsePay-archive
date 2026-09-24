import crypto from "crypto";

export const ADMIN_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;

export const ADMIN_CHALLENGE_TTL_MS = 10 * 60 * 1000;

type TokenPurpose = "admin-session" | "admin-otp-challenge";

const MIN_SECRET_LENGTH = 16;

function getSecret(): string | null {
  const s = process.env.SESSION_SECRET ?? "";
  return s.length >= MIN_SECRET_LENGTH ? s : null;
}

function sign(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

function mint(userId: string, purpose: TokenPurpose, ttlMs: number, now: number): string | null {
  const secret = getSecret();
  if (!secret || !userId) return null;
  const expiresAt = now + ttlMs;
  const payload = `${Buffer.from(userId, "utf8").toString("base64url")}.${expiresAt}.${purpose}`;
  return `${payload}.${sign(payload, secret)}`;
}

function verify(
  token: string | undefined,
  purpose: TokenPurpose,
  now: number,
): { userId: string; expiresAt: number } | null {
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

  let userId: string;
  try {
    userId = Buffer.from(encodedId, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!userId) return null;

  return { userId, expiresAt };
}

export function issueAdminChallengeToken(userId: string, now: number = Date.now()): string | null {
  return mint(userId, "admin-otp-challenge", ADMIN_CHALLENGE_TTL_MS, now);
}

export function verifyAdminChallengeToken(
  token: string | undefined,
  now: number = Date.now(),
): { userId: string; expiresAt: number } | null {
  return verify(token, "admin-otp-challenge", now);
}

export function issueAdminToken(userId: string, now: number = Date.now()): string | null {
  return mint(userId, "admin-session", ADMIN_TOKEN_TTL_MS, now);
}

export function verifyAdminToken(
  token: string | undefined,
  now: number = Date.now(),
): { userId: string; expiresAt: number } | null {
  return verify(token, "admin-session", now);
}
