/**
 * Signed, short-lived admin tokens for cross-origin admin API access.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * The admin portal can be served from a different origin than the API (Vercel →
 * Railway). Safari/iOS block third-party cookies outright, so the session cookie
 * does not arrive and admin requests fail.
 *
 * The previous workaround trusted a plain `X-User-ID` request header as proof of
 * identity. That is not proof of anything: a user ID is an identifier, not a
 * secret. It appears in API responses, and the platform's own admin ID is
 * configured as an env var. Anyone who learned or guessed an admin's ID could
 * read /api/admin/users, /api/admin/transactions and /api/admin/stats — the full
 * customer list with balances and KYC state — with a single curl and no
 * credentials, for as long as that admin's OTP window was open.
 *
 * A bearer token fixes this properly: the client must present something only the
 * server could have produced.
 *
 * Design notes:
 *   - HMAC-SHA256 over `userId.expiry`, keyed with SESSION_SECRET. Stateless, so
 *     it survives container restarts without a shared store.
 *   - Expiry is INSIDE the signed payload, so a client cannot extend it.
 *   - Signature comparison is timing-safe.
 *   - Minting refuses to run with a missing or weak secret, rather than issuing
 *     tokens an attacker could forge.
 *   - Holding a valid token is necessary but NOT sufficient: the caller still
 *     re-checks admin flags and the OTP freshness window in the database, so
 *     revoking admin rights takes effect immediately.
 */
import crypto from "crypto";

/** Matches the 8-hour admin OTP verification window enforced by the routes. */
export const ADMIN_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;

/** Minimum secret length we are willing to sign with. */
const MIN_SECRET_LENGTH = 16;

function getSecret(): string | null {
  const s = process.env.SESSION_SECRET ?? "";
  return s.length >= MIN_SECRET_LENGTH ? s : null;
}

function sign(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

/**
 * Mint a token for an admin who has just completed OTP verification.
 * Returns null when no adequately strong SESSION_SECRET is configured — callers
 * must treat that as "cross-origin admin access unavailable", never as success.
 */
export function issueAdminToken(userId: string, now: number = Date.now()): string | null {
  const secret = getSecret();
  if (!secret || !userId) return null;
  const expiresAt = now + ADMIN_TOKEN_TTL_MS;
  const payload = `${Buffer.from(userId, "utf8").toString("base64url")}.${expiresAt}`;
  return `${payload}.${sign(payload, secret)}`;
}

/**
 * Verify a token and return the user ID it was issued for.
 * Returns null for any tampering, expiry, malformed input, or missing secret.
 */
export function verifyAdminToken(
  token: string | undefined,
  now: number = Date.now(),
): { userId: string; expiresAt: number } | null {
  const secret = getSecret();
  if (!secret || !token) return null;

  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [encodedId, expiryStr, providedSig] = parts;
  if (!encodedId || !expiryStr || !providedSig) return null;

  const expected = sign(`${encodedId}.${expiryStr}`, secret);
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expected, "utf8");
  // timingSafeEqual throws on length mismatch, so compare lengths first.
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
