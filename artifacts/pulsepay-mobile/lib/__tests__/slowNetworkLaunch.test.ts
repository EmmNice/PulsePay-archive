import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), 'utf8');

const secure = new Map<string, string>();
vi.mock('@/lib/secureStorage', () => ({
  SECURE_KEYS: { rememberedUser: 'pulsepay_remembered_user' },
  secureStore: {
    get: async (k: string) => secure.get(k) ?? null,
    set: async (k: string, v: string) => void secure.set(k, v),
    remove: async (k: string) => void secure.delete(k),
  },
}));

const remembered = await import('../rememberedUser');
const { classify, sessionRecoveryBodyFor, sessionRecoveryIconFor } = await import('../diagnosticsLogic');

const user = { id: 'u-1', firstName: 'Ada', lastName: 'Obi', email: 'ada@example.com' } as never;

describe('remembering who is signed in, for slow launches', () => {
  it('reads back what was saved', async () => {
    await remembered.rememberUser(user, 1_000);
    await expect(remembered.readRememberedUser(2_000)).resolves.toMatchObject({ id: 'u-1', firstName: 'Ada' });
  });

  it('is gone once forgotten', async () => {
    await remembered.forgetRememberedUser();
    await expect(remembered.readRememberedUser()).resolves.toBeNull();
  });

  it('ignores a copy that is too old, from the future, or malformed', () => {
    const now = Date.now();
    const at = (savedAt: number) => JSON.stringify({ v: 1, savedAt, user });
    expect(remembered.parseRememberedUser(at(now - remembered.REMEMBERED_USER_MAX_AGE_MS - 1), now)).toBeNull();
    expect(remembered.parseRememberedUser(at(now + 10 * 60_000), now)).toBeNull();
    expect(remembered.parseRememberedUser('{not json', now)).toBeNull();
    expect(remembered.parseRememberedUser(JSON.stringify({ v: 1, savedAt: now, user: {} }), now)).toBeNull();
    expect(remembered.parseRememberedUser(JSON.stringify({ v: 2, savedAt: now, user }), now)).toBeNull();
    expect(remembered.parseRememberedUser(at(now - 1000), now)).toMatchObject({ id: 'u-1' });
  });

  it('tells a slow answer from a quick one, and never throws', async () => {
    vi.useFakeTimers();
    const slow = new Promise(() => {});
    const quickFail = Promise.reject(new Error('Network request failed'));
    const a = remembered.settlesWithin(slow, 3000);
    const b = remembered.settlesWithin(quickFail, 3000);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(a).resolves.toBe(false);
    await expect(b).resolves.toBe(true);
    vi.useRealTimers();
  });

  it('opens within a few seconds rather than after the full session-check limit', () => {
    expect(remembered.REMEMBERED_LAUNCH_WAIT_MS).toBeLessThanOrEqual(4000);
  });
});

describe('the launch uses the remembered profile on a slow or failing network', () => {
  const auth = read('context', 'AuthContext.tsx');
  const init = auth.slice(auth.indexOf('const initAuth = async'), auth.indexOf('const retrySessionCheck'));

  it('opens from it when the session check is slow', () => {
    expect(init).toMatch(/if \(remembered && !\(await settlesWithin\(sessionCheck, REMEMBERED_LAUNCH_WAIT_MS\)\)\)/);
    expect(init).toContain('void confirmSessionInBackground(sessionCheck, startedEpoch, String(remembered.id));');
  });

  it('opens from it when the network fails outright, but never when the session was rejected', () => {
    const rejected = init.indexOf('if (shouldClearStoredSession(err))');
    const fallback = init.indexOf('} else if (remembered && (await openFromRememberedUser(remembered, startedEpoch)))');
    expect(rejected).toBeGreaterThan(-1);
    expect(fallback).toBeGreaterThan(rejected);
  });

  it('signs out when the background check finds the session rejected', () => {
    const bg = auth.slice(auth.indexOf('const confirmSessionInBackground'), auth.indexOf('const initAuth = async'));
    expect(bg).toMatch(/if \(shouldClearStoredSession\(failure\)\) \{\s*notifySessionExpired\(\);/);
    expect(bg).toContain('BACKGROUND_SESSION_RETRY_MS[attempt]');
  });

  it('is removed with the session on every sign-out', () => {
    const api = read('lib', 'api.ts');
    const clear = api.slice(api.indexOf('export async function clearSession'), api.indexOf('export async function clearSession') + 1500);
    expect(clear).toContain('SECURE_KEYS.rememberedUser');
    expect(read('lib', 'secureStorage.ts')).toMatch(/clearCustomerSession[\s\S]*SECURE_KEYS\.rememberedUser/);
  });

  it('is kept in secure storage, not plain app storage', () => {
    const src = read('lib', 'rememberedUser.ts');
    expect(src).toContain('secureStore.set(SECURE_KEYS.rememberedUser');
    expect(src).not.toContain('preferenceStore');
  });
});

describe('the connection screen on a slow network', () => {
  const timedOut = { label: 'PulsePay API', url: 'x', isOurs: true, outcome: { ok: false as const, ms: 15000, errorName: 'AbortError', errorMessage: 'Aborted' } };
  const google = { label: 'Internet reference', url: 'y', isOurs: false, outcome: { ok: true as const, status: 204, ms: 900 } };

  it('calls a timeout slow, not blocked', () => {
    expect(classify([timedOut, google])).toBe('slow');
    expect(sessionRecoveryBodyFor('slow')).toMatch(/slow/i);
    expect(sessionRecoveryBodyFor('slow')).not.toMatch(/switching between Wi-Fi/i);
    expect(sessionRecoveryIconFor('slow')).toBe('wifi');
  });

  it('runs the checks side by side with a 2G-friendly time limit', () => {
    const src = read('lib', 'diagnostics.ts');
    expect(src).toContain('Promise.all(PROBE_TARGETS.map((target) => probe(target)))');
    expect(src).toContain('const PROBE_TIMEOUT_MS = 15_000;');
  });

  it('retries by itself', () => {
    const index = read('app', 'index.tsx');
    const screen = index.slice(index.indexOf('function ConnectionRetry'));
    expect(screen).toContain('void attemptRef.current()');
  });
});
