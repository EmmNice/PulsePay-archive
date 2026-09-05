/**
 * When the app refreshes, when it retries, and when it gives up.
 *
 * `lib/tokenPolicy.ts` holds these decisions as pure functions precisely so they can be
 * tested — `lib/api.ts` and `lib/tokenStore.ts` both import react-native, whose
 * Flow-syntax entry point this project's Vitest cannot parse (the same constraint
 * `lib/apiBase.ts` exists for).
 *
 * The decision that matters most is the one about the step-up 401. The server answers
 * 401 `STEP_UP_REQUIRED` when a session has been idle five minutes and a payment needs
 * the PIN re-confirmed — the session and the token are both fine. Treating that as a
 * dead credential would refresh, succeed, retry, be refused identically, and loop
 * forever while the customer waited for a PIN prompt that never appeared. The same
 * mistake in the other direction is a bug this app has already shipped once; see the
 * docblock on `STEP_UP_REQUIRED_CODE` in ../authFailure.ts.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  PROACTIVE_REFRESH_SKEW_MS,
  type TokenPair,
  deserialiseTokenPair,
  isAccessTokenUsable,
  isRefreshTokenExpired,
  parseTokenPair,
  serialiseTokenPair,
  shouldAttemptRefresh,
  shouldRefreshAhead,
} from '../tokenPolicy';

const NOW = 1_700_000_000_000;

function pair(overrides: Partial<TokenPair> = {}): TokenPair {
  return {
    accessToken: 'access',
    accessTokenExpiresAt: NOW + 15 * 60 * 1000,
    refreshToken: 'refresh',
    refreshTokenExpiresAt: NOW + 30 * 24 * 60 * 60 * 1000,
    ...overrides,
  };
}

describe('isAccessTokenUsable', () => {
  it('accepts a token that has not expired', () => {
    expect(isAccessTokenUsable(pair(), NOW)).toBe(true);
  });

  it('rejects an expired token', () => {
    expect(isAccessTokenUsable(pair({ accessTokenExpiresAt: NOW - 1 }), NOW)).toBe(false);
  });

  it('rejects the absence of a pair', () => {
    expect(isAccessTokenUsable(null, NOW)).toBe(false);
  });

  it('rejects a pair with an empty access token', () => {
    expect(isAccessTokenUsable(pair({ accessToken: '' }), NOW)).toBe(false);
  });
});

describe('shouldRefreshAhead', () => {
  it('leaves a fresh token alone', () => {
    expect(shouldRefreshAhead(pair(), NOW)).toBe(false);
  });

  it('refreshes once the token is inside the skew window', () => {
    /*
     * The margin exists because the token is checked on the SERVER. Without it a
     * request starting 200ms before expiry can arrive after it, and the customer pays
     * for two round trips at random on a slow connection.
     */
    const closeToExpiry = pair({
      accessTokenExpiresAt: NOW + PROACTIVE_REFRESH_SKEW_MS - 1,
    });
    expect(shouldRefreshAhead(closeToExpiry, NOW)).toBe(true);
  });

  it('refreshes a token that has already expired', () => {
    expect(shouldRefreshAhead(pair({ accessTokenExpiresAt: NOW - 1 }), NOW)).toBe(true);
  });

  it('refreshes when there is no access token but a refresh token remains', () => {
    expect(shouldRefreshAhead(pair({ accessToken: '' }), NOW)).toBe(true);
  });

  it('does not try when there is no refresh token to do it with', () => {
    // Reporting "yes" would produce a call that can only fail.
    expect(shouldRefreshAhead(pair({ refreshToken: '', accessTokenExpiresAt: NOW - 1 }), NOW)).toBe(
      false,
    );
  });

  it('does not try when the refresh token itself has expired', () => {
    const dead = pair({ accessTokenExpiresAt: NOW - 1, refreshTokenExpiresAt: NOW - 1 });
    expect(shouldRefreshAhead(dead, NOW)).toBe(false);
  });

  it('does nothing without a pair', () => {
    expect(shouldRefreshAhead(null, NOW)).toBe(false);
  });

  it('uses a margin comfortably longer than the request timeout', () => {
    // So a request that is allowed to start cannot outlive its own credential. The
    // client timeout is 45s (DEFAULT_REQUEST_TIMEOUT_MS in lib/api.ts).
    expect(PROACTIVE_REFRESH_SKEW_MS).toBeGreaterThan(45_000);
  });
});

describe('isRefreshTokenExpired', () => {
  it('is false for a live token', () => {
    expect(isRefreshTokenExpired(pair(), NOW)).toBe(false);
  });

  it('is true at the expiry instant', () => {
    expect(isRefreshTokenExpired(pair({ refreshTokenExpiresAt: NOW }), NOW)).toBe(true);
  });

  it('is true when there is no refresh token', () => {
    expect(isRefreshTokenExpired(pair({ refreshToken: '' }), NOW)).toBe(true);
  });

  it('treats an unrecorded expiry as live rather than stranding a usable credential', () => {
    // The server is the authority on this; refusing to try would throw away a token
    // that might well work.
    expect(isRefreshTokenExpired(pair({ refreshTokenExpiresAt: 0 }), NOW)).toBe(false);
  });
});

describe('shouldAttemptRefresh', () => {
  it('refreshes on a plain 401', () => {
    expect(shouldAttemptRefresh(401, null, true)).toBe(true);
  });

  it('refreshes on a 401 the server has labelled as a dead session', () => {
    expect(shouldAttemptRefresh(401, 'SESSION_REVOKED', true)).toBe(true);
    expect(shouldAttemptRefresh(401, 'ACCESS_TOKEN_EXPIRED', true)).toBe(true);
    expect(shouldAttemptRefresh(401, 'ACCESS_TOKEN_INVALID', true)).toBe(true);
  });

  it('does NOT refresh on the step-up 401 — this is the important one', () => {
    /*
     * The session is fine and the token is fine. The customer is being asked for their
     * PIN. Refreshing would loop forever and the PIN prompt would never be shown.
     */
    expect(shouldAttemptRefresh(401, 'STEP_UP_REQUIRED', true)).toBe(false);
  });

  it('does not refresh on a 403 — that is an answered request', () => {
    // A suspended account, a missing KYC tier. Nothing to do with the credential.
    expect(shouldAttemptRefresh(403, null, true)).toBe(false);
  });

  it('does not refresh on a server error or a rate limit', () => {
    expect(shouldAttemptRefresh(500, null, true)).toBe(false);
    expect(shouldAttemptRefresh(503, null, true)).toBe(false);
    expect(shouldAttemptRefresh(429, null, true)).toBe(false);
  });

  it('does not refresh on a transport failure, where the request never arrived', () => {
    expect(shouldAttemptRefresh(null, null, true)).toBe(false);
  });

  it('does not refresh without a refresh token', () => {
    expect(shouldAttemptRefresh(401, null, false)).toBe(false);
  });
});

describe('parseTokenPair', () => {
  it('reads a full response', () => {
    const result = parseTokenPair(
      {
        accessToken: 'a',
        accessTokenExpiresAt: new Date(NOW + 900_000).toISOString(),
        accessTokenExpiresInMs: 900_000,
        refreshToken: 'r',
        refreshTokenExpiresAt: new Date(NOW + 2_592_000_000).toISOString(),
      },
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accessToken).toBe('a');
    expect(result!.refreshToken).toBe('r');
    expect(result!.accessTokenExpiresAt).toBe(NOW + 900_000);
  });

  it('prefers the absolute timestamp over the duration', () => {
    // The timestamp is what the signature actually contains.
    const result = parseTokenPair(
      {
        accessToken: 'a',
        accessTokenExpiresAt: new Date(NOW + 100).toISOString(),
        accessTokenExpiresInMs: 999_999,
        refreshToken: 'r',
      },
      NOW,
    );
    expect(result!.accessTokenExpiresAt).toBe(NOW + 100);
  });

  it('falls back to the duration when the timestamp is unusable', () => {
    // A handset with a skewed clock still gets a workable answer rather than none.
    const result = parseTokenPair(
      {
        accessToken: 'a',
        accessTokenExpiresAt: 'not-a-date',
        accessTokenExpiresInMs: 900_000,
        refreshToken: 'r',
      },
      NOW,
    );
    expect(result!.accessTokenExpiresAt).toBe(NOW + 900_000);
  });

  it('refuses a half pair — an access token with no refresh token', () => {
    /*
     * Storing this would work for fifteen minutes and then sign the customer out with
     * nothing to recover from, which is the "it logs me out for no reason" report.
     */
    expect(parseTokenPair({ accessToken: 'a' }, NOW)).toBeNull();
    expect(parseTokenPair({ refreshToken: 'r' }, NOW)).toBeNull();
  });

  it('refuses junk without throwing', () => {
    for (const junk of [null, undefined, 'string', 42, [], {}]) {
      expect(() => parseTokenPair(junk, NOW)).not.toThrow();
      expect(parseTokenPair(junk, NOW)).toBeNull();
    }
  });

  it('treats an unreadable access expiry as immediately stale', () => {
    // So the next request refreshes rather than trusting a value that is not there.
    const result = parseTokenPair({ accessToken: 'a', refreshToken: 'r' }, NOW);
    expect(result!.accessTokenExpiresAt).toBe(0);
    expect(shouldRefreshAhead(result, NOW)).toBe(true);
  });
});

describe('storage round trip', () => {
  it('survives serialise and deserialise unchanged', () => {
    const original = pair();
    expect(deserialiseTokenPair(serialiseTokenPair(original))).toEqual(original);
  });

  it('returns null for absent, empty or corrupt storage', () => {
    // Must degrade to "no bearer credential, use the cookie" — never throw on the path
    // every request takes.
    expect(deserialiseTokenPair(null)).toBeNull();
    expect(deserialiseTokenPair(undefined)).toBeNull();
    expect(deserialiseTokenPair('')).toBeNull();
    expect(deserialiseTokenPair('{not json')).toBeNull();
    expect(deserialiseTokenPair('{}')).toBeNull();
  });

  it('returns null for a stored half pair', () => {
    expect(deserialiseTokenPair(JSON.stringify({ accessToken: 'a' }))).toBeNull();
  });

  it('is one value, so a pair cannot be half-written by a killed process', () => {
    const serialised = serialiseTokenPair(pair());
    const parsed = JSON.parse(serialised);
    expect(parsed.accessToken).toBeTruthy();
    expect(parsed.refreshToken).toBeTruthy();
  });
});


/**
 * The client wiring, asserted from source.
 *
 * `lib/api.ts` and `lib/tokenStore.ts` both import react-native, so they cannot be
 * loaded here — the same constraint `biometricPinAuth.test.ts` and `appLock.test.ts`
 * work around, and by the same technique. What is pinned is the small set of properties
 * whose absence would be silent: a refresh loop that never terminates, a retry that
 * mints a fresh idempotency key, or a credential left behind at sign-out.
 */
describe('api.ts wiring', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'api.ts'), 'utf8');

  it('sends the access token as a bearer header', () => {
    expect(src).toContain("headers['Authorization'] = `Bearer ${accessToken}`");
  });

  it('keeps sending the cookie alongside it', () => {
    /*
     * Both, deliberately. An install that has not enrolled, a deployment that cannot
     * issue tokens, and a token that has just aged out all keep working with no special
     * case — and the server side can be rolled back without stranding an app that has
     * already stored a pair.
     */
    expect(src).toContain("headers['Cookie'] = session");
  });

  it('single-flights the refresh through one shared promise', () => {
    /*
     * Refresh tokens ROTATE, and presenting an already-rotated one is treated by the
     * server as a replay, which revokes the whole family. So five concurrent 401s each
     * starting their own refresh would have one succeed and the rest arrive holding a
     * retired token — and the app would sign itself out at precisely the moment it was
     * trying to stay signed in.
     */
    expect(src).toContain('let refreshPromise: Promise<boolean> | null = null');
    expect(src).toContain('if (refreshPromise) return refreshPromise');
  });

  it('clears the in-flight promise on settle, so one failure is not cached forever', () => {
    expect(src).toMatch(/\.finally\(\(\) => \{[\s\S]*refreshPromise = null;[\s\S]*\}\)/);
  });

  it('decides whether to refresh through the tested policy, not an inline status check', () => {
    expect(src).toContain('shouldAttemptRefresh(');
    expect(src).toContain('shouldRefreshAhead(');
  });

  it('never lets a refresh trigger another refresh', () => {
    // The auth endpoints themselves and the retry all set the flag; without it,
    // /api/auth/refresh answering 401 would call itself until the stack ran out.
    expect(src).toContain('skipAuthRefresh: true');
    expect(src).toContain('if (!options.skipAuthRefresh)');
  });

  it('reuses the original idempotency key on the retry', () => {
    /*
     * This path exists to re-send money-moving requests. Re-sending one with a fresh
     * key is how a customer gets charged twice, so the retry must spread the ORIGINAL
     * options rather than building new ones.
     */
    expect(src).toContain('{ ...options, skipAuthRefresh: true }');
  });

  it('discards the refresh token only when the server has rejected it', () => {
    // Not on 503, not on 429, not on a transport failure — throwing away a working
    // credential because of a deploy is the bug ../authFailure.ts was written to stop.
    expect(src).toMatch(/if \(response\.status === 401 \|\| response\.status === 403\) \{\s*await clearTokenPair\(\)/);
  });

  it('drops the bearer pair whenever the cookie is dropped', () => {
    const clearSession = src.slice(
      src.indexOf('export async function clearSession'),
      src.indexOf('let refreshPromise'),
    );
    expect(clearSession).toContain('clearTokenPair()');
  });

  it('exchanges a live cookie for tokens rather than asking for a password', () => {
    // This is what migrates an existing install with nobody signed out.
    const enrol = src.slice(src.indexOf('export async function enrolBearerTokens'));
    expect(enrol).toContain("'/api/auth/token'");
    expect(enrol).not.toContain('password');
  });
});

describe('tokenStore.ts wiring', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'tokenStore.ts'), 'utf8');

  it('stores the pair in hardware-backed storage, never AsyncStorage directly', () => {
    expect(src).toContain('secureStore');
    expect(src).not.toContain('AsyncStorage');
  });

  it('stores both halves under one key, so a killed process cannot half-write a pair', () => {
    expect(src).toContain('SECURE_KEYS.bearerTokens');
  });

  it('recovers without clearing app data', () => {
    /*
     * `clearTokenPair` removes ONE key. It must not reach for the device id, the
     * request-signing secret, or anything else — "sign in again" turning into "your app
     * has been reset" is a failure this project has already inflicted once.
     */
    const clear = src.slice(src.indexOf('export async function clearTokenPair'));
    expect(clear).toContain('SECURE_KEYS.bearerTokens');
    expect(clear).not.toContain('deviceId');
    expect(clear).not.toContain('clear()');
  });

  it('degrades to no-bearer rather than throwing on the path every request takes', () => {
    expect(src).toContain('cache = null');
  });
});
