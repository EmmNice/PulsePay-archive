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
    expect(shouldAttemptRefresh(401, 'STEP_UP_REQUIRED', true)).toBe(false);
  });

  it('does not refresh on a 403 — that is an answered request', () => {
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

describe('api.ts wiring', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'api.ts'), 'utf8');

  it('sends the access token as a bearer header', () => {
    expect(src).toContain("headers['Authorization'] = `Bearer ${accessToken}`");
  });

  it('keeps sending the cookie alongside it', () => {
    expect(src).toContain("headers['Cookie'] = session");
  });

  it('single-flights the refresh through one shared promise', () => {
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
    expect(src).toContain('skipAuthRefresh: true');
    expect(src).toContain('if (!options.skipAuthRefresh)');
  });

  it('reuses the original idempotency key on the retry', () => {
    expect(src).toContain('{ ...options, skipAuthRefresh: true }');
  });

  it('discards the refresh token only when the server has rejected it', () => {
    // …and only if no sign-in has replaced the pair while the refresh was in flight.
    expect(src).toMatch(
      /if \(\(response\.status === 401 \|\| response\.status === 403\) && tokenGeneration\(\) === startedIn\) \{\s*await clearTokenPair\(\)/,
    );
  });

  it('drops the bearer pair whenever the cookie is dropped', () => {
    const clearSession = src.slice(
      src.indexOf('export async function clearSession'),
      src.indexOf('let refreshPromise'),
    );
    expect(clearSession).toContain('clearTokenPair()');
  });

  it('exchanges a live cookie for tokens rather than asking for a password', () => {
    const start = src.indexOf('export async function enrolBearerTokens');
    const enrol = src.slice(start, src.indexOf('\n}\n', start));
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
    const clear = src.slice(src.indexOf('export async function clearTokenPair'));
    expect(clear).toContain('SECURE_KEYS.bearerTokens');
    expect(clear).not.toContain('deviceId');
    expect(clear).not.toContain('clear()');
  });

  it('degrades to no-bearer rather than throwing on the path every request takes', () => {
    expect(src).toContain('cache = null');
  });
});
