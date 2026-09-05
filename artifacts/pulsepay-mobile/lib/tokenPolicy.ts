/**
 * When to refresh, when to retry, and when to give up — as pure functions.
 *
 * Deliberately imports nothing from `lib/api.ts` and nothing from `react-native`.
 * That is not tidiness: this project's Vitest setup cannot parse react-native's
 * Flow-syntax entry point, so a module that touches it is a module that cannot be
 * unit tested (`lib/apiBase.ts` exists for the same reason, and its docblock says so).
 * The decisions in this file are the ones worth testing — the difference between
 * "refresh" and "sign the customer out" is the difference between an invisible
 * background hop and dumping someone at a login screen mid-transfer — so they live
 * where a test can reach them.
 */
/*
 * Relative, not `@/lib/authFailure`.
 *
 * The Vitest setup in this package has no path-alias resolution — every test imports
 * its subject as `../thing` — so a `@/` import here would make this module
 * unloadable in a test, which defeats the reason it was split out in the first place.
 */
import { isStepUpRequired } from './authFailure';

/** A token pair as the app holds it. Expiries are epoch milliseconds. */
export interface TokenPair {
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string;
  refreshTokenExpiresAt: number;
}

/**
 * How long before expiry the access token is refreshed anyway.
 *
 * Sixty seconds. Without a margin, a request that starts 200ms before expiry can
 * arrive after it — the token is checked on the server, not on the handset, and the
 * clocks are not the same clock. The result would be a 401 that a retry then fixes,
 * so nothing breaks; it just means the customer pays for two round trips instead of
 * one, on a slow connection, at random.
 *
 * A minute is also comfortably longer than the 45-second request timeout, so a
 * request that is allowed to start cannot outlive its own credential.
 */
export const PROACTIVE_REFRESH_SKEW_MS = 60_000;

/** Can this pair authorise a request right now? */
export function isAccessTokenUsable(pair: TokenPair | null, now: number = Date.now()): boolean {
  if (!pair?.accessToken) return false;
  return pair.accessTokenExpiresAt > now;
}

/**
 * Should the access token be replaced before sending the next request?
 *
 * True once it is inside the skew window, and true when it has already expired.
 * False when there is no refresh token to do it with — refreshing is not possible
 * then, and reporting "yes" would produce a call that can only fail.
 */
export function shouldRefreshAhead(pair: TokenPair | null, now: number = Date.now()): boolean {
  if (!pair?.refreshToken) return false;
  if (isRefreshTokenExpired(pair, now)) return false;
  if (!pair.accessToken) return true;
  return pair.accessTokenExpiresAt - now <= PROACTIVE_REFRESH_SKEW_MS;
}

/** Is the long-lived half dead? Nothing can be recovered once it is. */
export function isRefreshTokenExpired(pair: TokenPair | null, now: number = Date.now()): boolean {
  if (!pair?.refreshToken) return true;
  // A pair with no recorded refresh expiry is treated as live: the server is the
  // authority on that, and refusing to try would strand a usable credential.
  if (!Number.isFinite(pair.refreshTokenExpiresAt) || pair.refreshTokenExpiresAt <= 0) {
    return false;
  }
  return pair.refreshTokenExpiresAt <= now;
}

/**
 * Should this failure be answered by refreshing and retrying, rather than by
 * signing the customer out?
 *
 * ## The one 401 that must NOT trigger a refresh
 *
 * `requireRecentActivity` on the server answers 401 `STEP_UP_REQUIRED` when a session
 * has been idle five minutes and a payment needs the PIN re-confirmed. The session is
 * fine. The access token is fine. Refreshing would succeed, change nothing, and the
 * retry would be refused identically — a loop that burns the refresh token's rotation
 * chain and never terminates, while the customer watches a spinner instead of the PIN
 * prompt they are being asked for.
 *
 * `lib/authFailure.ts` already encodes this distinction, and the bug it was written
 * for was precisely this class of mistake in the other direction (treating a step-up
 * as a sign-out). Reusing it means there is one place that knows, rather than two that
 * have to agree.
 *
 * Everything that is not a 401 is somebody else's problem: a 403 is an answered
 * request, a 5xx says nothing about the credential, and a transport failure means the
 * request never arrived.
 */
export function shouldAttemptRefresh(
  status: number | null,
  code: string | null,
  hasRefreshToken: boolean,
): boolean {
  if (!hasRefreshToken) return false;
  if (status !== 401) return false;
  return !isStepUpRequired({ status, code });
}

/**
 * Read a token pair out of a `/api/auth/token` or `/api/auth/refresh` response.
 *
 * Returns null unless BOTH tokens are present. A half-parsed pair is worse than no
 * pair: an access token stored without its refresh token would work for fifteen
 * minutes and then sign the customer out with no way to recover, which is exactly the
 * "it logs me out for no reason" report the cookie handling was rewritten to fix.
 */
export function parseTokenPair(body: unknown, now: number = Date.now()): TokenPair | null {
  if (!body || typeof body !== 'object') return null;
  const raw = body as Record<string, unknown>;

  const accessToken = typeof raw.accessToken === 'string' ? raw.accessToken.trim() : '';
  const refreshToken = typeof raw.refreshToken === 'string' ? raw.refreshToken.trim() : '';
  if (!accessToken || !refreshToken) return null;

  return {
    accessToken,
    accessTokenExpiresAt: readExpiry(
      raw.accessTokenExpiresAt,
      raw.accessTokenExpiresInMs,
      now,
      // A pair whose expiry we could not read is treated as expiring immediately, so
      // the next request refreshes rather than trusting a value that is not there.
      0,
    ),
    refreshToken,
    refreshTokenExpiresAt: readExpiry(raw.refreshTokenExpiresAt, undefined, now, 0),
  };
}

/**
 * Prefer the absolute timestamp, fall back to a duration.
 *
 * The server sends both for the access token. The absolute one is authoritative
 * because it is what the signature actually contains; the duration is a convenience
 * for a client whose clock is wrong. Taking the timestamp first means a handset with a
 * correct clock gets the exact answer, and one with a skewed clock still gets a usable
 * one rather than nothing.
 */
function readExpiry(
  isoValue: unknown,
  durationMs: unknown,
  now: number,
  fallback: number,
): number {
  if (typeof isoValue === 'string') {
    const parsed = Date.parse(isoValue);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return now + durationMs;
  }
  return fallback;
}

/** Serialise for storage. One value, so a pair cannot be half-written. */
export function serialiseTokenPair(pair: TokenPair): string {
  return JSON.stringify(pair);
}

/**
 * Read a pair back out of storage.
 *
 * Returns null on anything unexpected rather than throwing. A corrupt or
 * previous-format value must degrade to "no bearer credential, use the cookie",
 * because the alternative is an exception on the path every request takes.
 */
export function deserialiseTokenPair(stored: string | null | undefined): TokenPair | null {
  if (!stored) return null;
  try {
    const parsed = JSON.parse(stored) as Record<string, unknown>;
    const accessToken = typeof parsed.accessToken === 'string' ? parsed.accessToken : '';
    const refreshToken = typeof parsed.refreshToken === 'string' ? parsed.refreshToken : '';
    if (!accessToken || !refreshToken) return null;
    return {
      accessToken,
      accessTokenExpiresAt: Number(parsed.accessTokenExpiresAt) || 0,
      refreshToken,
      refreshTokenExpiresAt: Number(parsed.refreshTokenExpiresAt) || 0,
    };
  } catch {
    return null;
  }
}
