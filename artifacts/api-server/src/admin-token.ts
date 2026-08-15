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

/**
 * How long an admin has to complete the OTP step after entering their password.
 *
 * Deliberately short: this token is proof of the FIRST factor only, and its whole
 * job is to carry that proof across the two requests the OTP step takes.
 */
export const ADMIN_CHALLENGE_TTL_MS = 10 * 60 * 1000;

/**
 * Token purposes, bound into the signature.
 *
 * Without this, one token type could be presented where the other was expected —
 * a challenge token proving only "this person knew the password" would be
 * accepted as an admin bearer token proving "this person completed 2FA". The
 * purpose string is part of the signed payload, so a token minted for one purpose
 * cannot verify as the other.
 */
type TokenPurpose = "admin-session" | "admin-otp-challenge";

/** Minimum secret length we are willing to sign with. */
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

/**
 * Mint proof that someone has just passed the admin PASSWORD check.
 *
 * ## Why this exists
 *
 * `POST /api/admin/otp/send` and `POST /api/admin/otp/verify` resolved the caller
 * as `getUserId(req) || req.body?.userId || req.headers["x-user-id"]`, commented
 * "safe because we verify the user is an admin via DB lookup below". The DB lookup
 * establishes that the named account IS an admin — it establishes nothing about
 * the caller. So the password step was skippable entirely: anyone knowing an
 * admin's user id could trigger an OTP to that admin's mailbox and then guess the
 * six digits, and on success `otp/verify` minted an 8-hour admin bearer token.
 *
 * Two-factor authentication where the first factor is optional is one-factor
 * authentication, and the remaining factor was a 6-digit number the attacker
 * could re-request on demand — each new OTP resetting the 5-attempt counter.
 *
 * This token is issued only by the password login path and required by both OTP
 * routes, which restores the ordering: password, then OTP.
 */
export function issueAdminChallengeToken(userId: string, now: number = Date.now()): string | null {
  return mint(userId, "admin-otp-challenge", ADMIN_CHALLENGE_TTL_MS, now);
}

/** Verify proof of the password step. Returns null if absent, wrong or expired. */
export function verifyAdminChallengeToken(
  token: string | undefined,
  now: number = Date.now(),
): { userId: string; expiresAt: number } | null {
  return verify(token, "admin-otp-challenge", now);
}

/**
 * Mint a token for an admin who has just completed OTP verification.
 * Returns null when no adequately strong SESSION_SECRET is configured — callers
 * must treat that as "cross-origin admin access unavailable", never as success.
 */
export function issueAdminToken(userId: string, now: number = Date.now()): string | null {
  return mint(userId, "admin-session", ADMIN_TOKEN_TTL_MS, now);
}

/**
 * Verify a token and return the user ID it was issued for.
 * Returns null for any tampering, expiry, malformed input, or missing secret.
 */
export function verifyAdminToken(
  token: string | undefined,
  now: number = Date.now(),
): { userId: string; expiresAt: number } | null {
  return verify(token, "admin-session", now);
}
