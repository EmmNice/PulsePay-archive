/**
 * The two halves of the mobile credential: a short access token and a long refresh token.
 *
 * Deliberately pure — no database, no Express, no clock it does not accept as an
 * argument. That is what lets the whole mint-verify-expire sequence be tested without
 * a Postgres instance, which matters because these functions decide who is signed in.
 *
 * ## Why the app needs this at all
 *
 * The native app authenticates today with the same session cookie the browser uses,
 * extracted from `Set-Cookie` by hand and replayed on every request (see the mobile
 * `lib/sessionCookie.ts` for why the platform cookie jar was abandoned). It works, and
 * nothing here breaks it. What it cannot do is expire quickly: a handset that must not
 * ask for a password every day needs a credential measured in weeks, and a
 * weeks-long credential presented on every request is a weeks-long liability if the
 * device is compromised.
 *
 * Splitting it fixes that without costing the customer anything. The value sent on
 * every request lives 15 minutes; the value that can mint a new one lives 30 days, is
 * sent to exactly one endpoint, and is revocable because it is recorded in a table.
 *
 * ## Why the access token is stateless and the refresh token is not
 *
 * The access token is verified on every single request, and a database read per
 * request to answer "is this still valid" would put the session store back in the hot
 * path for no benefit — 15 minutes is short enough that revocation latency is
 * acceptable, and it is bounded by something stronger than this module anyway: the
 * token names an express-session, and destroying that session stops the token working
 * immediately regardless of its signature. So revocation is not actually deferred by
 * 15 minutes; see refreshTokenStore.ts, which destroys the session when it revokes a
 * family.
 *
 * The refresh token is the opposite: presented rarely, catastrophic if copied, and the
 * only thing that can resurrect access after the 15 minutes are up. That one is a row.
 *
 * ## Format
 *
 * HMAC-SHA256 over a dotted payload, keyed with SESSION_SECRET, exactly as
 * `admin-token.ts` does it — same reasoning, same properties:
 *
 *   - Expiry is INSIDE the signed payload, so a client cannot extend it.
 *   - The purpose string is signed, so a token minted for one audience cannot verify
 *     as another. An admin bearer token and a customer access token are both
 *     `Authorization: Bearer` values keyed with the same secret; without a signed
 *     purpose, one would verify as the other.
 *   - Signature comparison is timing-safe.
 *   - Minting refuses to run with a missing or weak secret rather than issuing tokens
 *     an attacker could forge.
 *
 * Not a JWT, because a JWT would add a parser, an algorithm-negotiation field and a
 * dependency in order to express exactly these five values. The repo already made this
 * call once in admin-token.ts and there is no reason for two answers.
 */
import crypto from "crypto";

/**
 * How long an access token is good for.
 *
 * Fifteen minutes. Short enough that a leaked one is a narrow window, long enough
 * that a normal session does not spend its time refreshing. The mobile client
 * refreshes proactively before this elapses, so the customer never waits on a
 * round trip caused by it — see the mobile `lib/tokenPolicy.ts`.
 */
export const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;

/**
 * How long a refresh token is good for.
 *
 * Thirty days, matching `ABSOLUTE_SESSION_LIFETIME_MS` and the mobile idle window in
 * security.ts. Matching them is the point: three different limits on "how long may a
 * handset stay signed in" would mean the tightest accidental one decides, which is
 * the bug the 30-day cookie TTL in oidcAuth.ts was fixing.
 *
 * Note this is the lifetime of a TOKEN, not of a family. Each rotation issues a fresh
 * 30-day token, so an app in daily use stays signed in indefinitely, and one left
 * alone for a month does not. That is the intended behaviour and it is bounded from
 * above by the absolute session lifetime regardless.
 */
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 32 bytes of CSPRNG output — the same size as every other credential in this repo. */
const TOKEN_BYTES = 32;

/** Minimum secret length we are willing to sign with. Matches admin-token.ts. */
const MIN_SECRET_LENGTH = 16;

/**
 * Bound into the signature so this token cannot be presented where another is
 * expected. The admin tokens use `admin-session` / `admin-otp-challenge`; this is a
 * third, disjoint value.
 */
const ACCESS_TOKEN_PURPOSE = "mobile-access";

/** Version prefix, so a future format change is detectable rather than ambiguous. */
const ACCESS_TOKEN_VERSION = "v1";

function getSecret(): string | null {
  const s = process.env.SESSION_SECRET ?? "";
  return s.length >= MIN_SECRET_LENGTH ? s : null;
}

function sign(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

const b64u = (value: string): string => Buffer.from(value, "utf8").toString("base64url");

function fromB64u(value: string): string | null {
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    return decoded || null;
  } catch {
    return null;
  }
}

/** What an access token asserts. */
export interface AccessTokenClaims {
  userId: string;
  /** The express-session this token speaks for. */
  sessionId: string;
  /** The refresh-token family that minted it, so a family revocation is traceable. */
  familyId: string;
}

export interface VerifiedAccessToken extends AccessTokenClaims {
  expiresAt: number;
}

/**
 * Mint an access token.
 *
 * Returns null when no adequately strong SESSION_SECRET is configured. Callers must
 * treat that as "bearer authentication unavailable" and fall back to the cookie —
 * never as success, and never by minting something unsigned.
 */
export function issueAccessToken(
  claims: AccessTokenClaims,
  now: number = Date.now(),
): { token: string; expiresAt: number } | null {
  const secret = getSecret();
  if (!secret) return null;
  const { userId, sessionId, familyId } = claims;
  if (!userId || !sessionId || !familyId) return null;

  const expiresAt = now + ACCESS_TOKEN_TTL_MS;
  const payload = [
    ACCESS_TOKEN_VERSION,
    b64u(userId),
    b64u(sessionId),
    b64u(familyId),
    String(expiresAt),
    ACCESS_TOKEN_PURPOSE,
  ].join(".");
  return { token: `${payload}.${sign(payload, secret)}`, expiresAt };
}

/**
 * Why an access token was not accepted.
 *
 * `expired` is separated from `invalid` because the two mean different things to a
 * client: an expired token should be refreshed, a malformed or wrongly-signed one
 * should not (there is nothing to recover — it was never ours). Reporting both as one
 * code would either send clients into a pointless refresh loop or teach them to sign
 * the customer out on a token that had merely aged.
 */
export type AccessTokenRejection = "absent" | "malformed" | "bad_signature" | "expired" | "no_secret";

export type AccessTokenVerification =
  | { ok: true; claims: VerifiedAccessToken }
  | { ok: false; reason: AccessTokenRejection };

/** Verify an access token. Returns the reason on failure; never throws. */
export function verifyAccessToken(
  token: string | undefined | null,
  now: number = Date.now(),
): AccessTokenVerification {
  const secret = getSecret();
  if (!secret) return { ok: false, reason: "no_secret" };
  if (!token) return { ok: false, reason: "absent" };

  const parts = token.split(".");
  if (parts.length !== 7) return { ok: false, reason: "malformed" };
  const [version, encodedUser, encodedSession, encodedFamily, expiryStr, purpose, providedSig] = parts;

  if (version !== ACCESS_TOKEN_VERSION) return { ok: false, reason: "malformed" };
  if (purpose !== ACCESS_TOKEN_PURPOSE) return { ok: false, reason: "malformed" };
  if (!encodedUser || !encodedSession || !encodedFamily || !expiryStr || !providedSig) {
    return { ok: false, reason: "malformed" };
  }

  /*
   * Signature first, expiry second.
   *
   * The expiry is attacker-supplied until the signature has been checked, so
   * reading it first would mean deciding "expired" versus "invalid" on the basis of
   * an unauthenticated number — and `expired` is the answer that tells a client to
   * go and refresh. Checking the signature first means only tokens we actually
   * minted can ever be reported as expired.
   */
  const expected = sign(
    [version, encodedUser, encodedSession, encodedFamily, expiryStr, purpose].join("."),
    secret,
  );
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: "bad_signature" };
  }

  const expiresAt = Number(expiryStr);
  if (!Number.isFinite(expiresAt)) return { ok: false, reason: "malformed" };
  if (now >= expiresAt) return { ok: false, reason: "expired" };

  const userId = fromB64u(encodedUser);
  const sessionId = fromB64u(encodedSession);
  const familyId = fromB64u(encodedFamily);
  if (!userId || !sessionId || !familyId) return { ok: false, reason: "malformed" };

  return { ok: true, claims: { userId, sessionId, familyId, expiresAt } };
}

/**
 * Pull the token out of an `Authorization` header.
 *
 * Strict about the scheme: `Basic` is what the 9PSB webhooks use on this same server
 * (see `verifyPsbBasicAuth` in security.ts), so matching loosely here would have this
 * module inspecting credentials that belong to somebody else. Case-insensitive on the
 * scheme name only, because RFC 7235 says the scheme is case-insensitive and some
 * HTTP stacks normalise it.
 */
export function bearerTokenFromHeader(header: unknown): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return null;
  const match = /^Bearer[ ]+(\S+)$/i.exec(raw.trim());
  return match?.[1] ?? null;
}

/** A new refresh token. Returned once, stored only as a digest. */
export function generateRefreshToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString("base64url");
}

/** A new family id. Not a secret — it is an identifier, and it is never presented. */
export function generateFamilyId(): string {
  return crypto.randomBytes(16).toString("hex");
}

/**
 * SHA-256 hex of a refresh token.
 *
 * Unsalted and unstretched, deliberately, and for the same reason the biometric
 * sign-in token is: this is 32 bytes of CSPRNG output, not a password. There is no
 * dictionary to attack and no cheaper preimage than brute-forcing 256 bits, so a KDF
 * would add a per-request cost to the refresh path and buy nothing. The property that
 * matters — a database dump authenticates nobody — is already delivered.
 */
export function hashRefreshToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}
