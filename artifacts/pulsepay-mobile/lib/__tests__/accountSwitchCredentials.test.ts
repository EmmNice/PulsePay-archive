/*
 * "I created an account and when I log in, my session goes into my old account."
 *
 * The app sends the bearer token alongside the cookie and the server prefers the bearer
 * token. Nothing discarded the previous account's pair before a sign-in, and
 * `enrolBearerTokens` returned early because "a live pair is already held" — so the new
 * account's cookie was overridden on every request and every refresh rebuilt the old
 * account's session. These tests pin each piece of the fix.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const disk = new Map<string, string>();
const gate: { set?: () => Promise<void> } = {};

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('../secureStorage', () => ({
  SECURE_KEYS: { bearerTokens: 'pulsepay_bearer_tokens' },
  secureStore: {
    get: async (k: string) => disk.get(k) ?? null,
    set: async (k: string, v: string) => {
      if (gate.set) await gate.set();
      disk.set(k, v);
    },
    remove: async (k: string) => {
      disk.delete(k);
    },
  },
}));

import {
  clearTokenPair,
  getTokenPair,
  invalidateTokenCache,
  setTokenPair,
  tokenGeneration,
} from '../tokenStore';
import { biometricHintIsForAnotherAccount } from '../biometricLoginDisplay';
import type { TokenPair } from '../tokenPolicy';

const KEY = 'pulsepay_bearer_tokens';
const pair = (who: string): TokenPair => ({
  accessToken: `access-${who}`,
  refreshToken: `refresh-${who}`,
  accessTokenExpiresAt: Date.now() + 15 * 60_000,
  refreshTokenExpiresAt: Date.now() + 30 * 86_400_000,
});

describe('tokenStore: a pair written by a request that started before a clear is dropped', () => {
  beforeEach(async () => {
    gate.set = undefined;
    disk.clear();
    await clearTokenPair();
    invalidateTokenCache();
  });

  it('stores a pair when nothing has cleared it meanwhile', async () => {
    const startedIn = tokenGeneration();
    expect(await setTokenPair(pair('A'), startedIn)).toBe(true);
    expect((await getTokenPair())?.refreshToken).toBe('refresh-A');
    expect(disk.has(KEY)).toBe(true);
  });

  it('refuses a refresh result for the previous account after a sign-in cleared it', async () => {
    const startedIn = tokenGeneration(); // refresh for account A begins
    await clearTokenPair(); // the customer signs in to account B
    expect(await setTokenPair(pair('A'), startedIn)).toBe(false);
    expect(await getTokenPair()).toBeNull();
    expect(disk.has(KEY)).toBe(false);
    invalidateTokenCache();
    expect(await getTokenPair()).toBeNull(); // and not resurrected from disk either
  });

  it('removes the pair again when a clear lands while its write is still in progress', async () => {
    let release!: () => void;
    gate.set = () => new Promise<void>((r) => (release = r));
    const writing = setTokenPair(pair('A'), tokenGeneration());
    await Promise.resolve();
    await clearTokenPair(); // completes its remove before the write lands
    release();
    expect(await writing).toBe(false);
    expect(disk.has(KEY)).toBe(false);
    expect(await getTokenPair()).toBeNull();
  });

  it('every clear moves the generation on', async () => {
    const before = tokenGeneration();
    await clearTokenPair();
    expect(tokenGeneration()).toBe(before + 1);
  });
});

describe('quick sign-in left by another account', () => {
  it('is retired when a different account signs in', () => {
    expect(biometricHintIsForAnotherAccount('old@example.com', 'new@example.com')).toBe(true);
  });

  it('is kept for the same account, regardless of case and spacing', () => {
    expect(biometricHintIsForAnotherAccount(' Old@Example.com ', 'old@example.com')).toBe(false);
  });

  it('is not judged when either side is unknown', () => {
    expect(biometricHintIsForAnotherAccount(null, 'new@example.com')).toBe(false);
    expect(biometricHintIsForAnotherAccount('', 'new@example.com')).toBe(false);
    expect(biometricHintIsForAnotherAccount('old@example.com', undefined)).toBe(false);
  });
});

describe('api.ts: every writer of the pair is generation-guarded', () => {
  const api = readFileSync(join(import.meta.dirname, '..', 'api.ts'), 'utf8');
  const fn = (name: string) => {
    const start = api.indexOf(name);
    return api.slice(start, api.indexOf('\n}\n', start));
  };

  it('refresh records its generation first and writes with it', () => {
    const refresh = fn('async function refreshBearerTokens()');
    expect(refresh.indexOf('tokenGeneration()')).toBeLessThan(refresh.indexOf('getTokenPair()'));
    expect(refresh).toContain('setTokenPair(next, startedIn)');
  });

  it('a refused refresh only discards the pair it was refreshing', () => {
    const refresh = fn('async function refreshBearerTokens()');
    expect(refresh).toContain('tokenGeneration() === startedIn');
  });

  it('enrolment records its generation first and writes with it', () => {
    const enrol = fn('export async function enrolBearerTokens()');
    expect(enrol.indexOf('tokenGeneration()')).toBeLessThan(enrol.indexOf('getTokenPair()'));
    expect(enrol).toContain('setTokenPair(pair, startedIn)');
  });

  it('no unguarded setTokenPair call remains', () => {
    const calls = api.match(/setTokenPair\([^)]*\)/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call, call).toMatch(/, startedIn\)$/);
  });

  it('forgetting the previous account clears locally BEFORE the network revoke, with a bound', () => {
    const forget = fn('export async function forgetPreviousAccountTokens()');
    expect(forget.indexOf('await clearTokenPair()')).toBeGreaterThan(-1);
    expect(forget.indexOf('await clearTokenPair()')).toBeLessThan(forget.indexOf("'/api/auth/revoke'"));
    expect(forget).toContain('timeoutMs: PREVIOUS_ACCOUNT_REVOKE_TIMEOUT_MS');
    expect(forget).toContain('skipAuthRefresh: true');
  });

  it('clearSession drops the pair even if removing the cookie fails', () => {
    const clear = fn('export async function clearSession()');
    expect(clear.indexOf('} catch {')).toBeLessThan(clear.indexOf('await clearTokenPair()'));
  });
});

describe('AuthContext: the previous pair is forgotten before every sign-in request', () => {
  const auth = readFileSync(join(import.meta.dirname, '..', '..', 'context', 'AuthContext.tsx'), 'utf8');

  for (const [name, endpoint] of [
    ['const login = useCallback', "'/api/auth/login'"],
    ['const biometricLogin = useCallback', "'/api/auth/biometric/login'"],
    ['const verifyOtp = useCallback', "'/api/auth/verify-otp'"],
    ['const reactivate = useCallback', "'/api/auth/reactivate'"],
  ] as const) {
    it(`${endpoint}`, () => {
      const start = auth.indexOf(name);
      expect(start).toBeGreaterThan(-1);
      const body = auth.slice(start, auth.indexOf(endpoint, start));
      expect(body).toContain('await forgetPreviousAccountTokens()');
    });
  }

  it('the new account from email verification is enrolled for its own pair', () => {
    const start = auth.indexOf('const verifyOtp = useCallback');
    const body = auth.slice(start, auth.indexOf('const verifyPhone', start));
    expect(body).toContain('enrolBearerTokens()');
  });

  it('password and code sign-ins retire another account’s quick sign-in', () => {
    expect(auth).toContain('forgetBiometricLoginIfForAnotherAccount(signedInEmail)');
    expect(auth).toMatch(/settleAfterSignIn\([^)]*email/);
  });
});

describe('sign-out leaves nothing of the account behind that the next one could use', () => {
  const auth = readFileSync(join(import.meta.dirname, '..', '..', 'context', 'AuthContext.tsx'), 'utf8');
  const logout = auth.slice(auth.indexOf('const logout = useCallback'), auth.indexOf('useEffect(() => {', auth.indexOf('const logout = useCallback')));

  it('drops the session, the token pair, the request-signing key and the cached data', () => {
    expect(logout).toContain('await clearSession();');
    expect(logout).toContain('await clearSigningSecret()');
    expect(logout).toContain('await clearQueryCacheForAuthChange();');
    expect(logout).toContain('setUser(null);');
  });
});

describe('credential writes follow the winning principal epoch', () => {
  it('commits principal before storing account-bound sign-in credentials', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const source = fs.readFileSync(path.resolve(__dirname, '../../context/AuthContext.tsx'), 'utf8');
    const biometric = source.slice(source.indexOf('const biometricLogin'), source.indexOf('const enableBiometricLogin'));
    const login = source.slice(source.indexOf('const login'), source.indexOf('const biometricLogin'));
    const otp = source.slice(source.indexOf('const verifyOtp'), source.indexOf('const verifyPhone'));

    expect(login.indexOf('commitAuthPrincipal(signInEpoch')).toBeLessThan(login.indexOf('persistCredentialsForEpoch'));
    expect(biometric.indexOf('commitAuthPrincipal(signInEpoch')).toBeLessThan(biometric.indexOf('persistCredentialsForEpoch'));
    expect(otp.indexOf('commitAuthPrincipal(signInEpoch')).toBeLessThan(otp.indexOf('enrolBearerTokens'));
    expect(source).toContain('let accountCredentialWrite = Promise.resolve()');
    expect(source).toContain('if (!authCommitIsCurrent(epoch, userId)) return;');
  });
});
