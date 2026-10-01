import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  __resetSessionExpiry,
  notifySessionExpired,
  onSessionExpired,
  resetSessionExpiryLatch,
  sessionExpiryAnnounced,
} from '../sessionExpiry';

const MOBILE = path.resolve(__dirname, '..', '..');

function code(...rel: string[]): string {
  return fs
    .readFileSync(path.join(MOBILE, ...rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

describe('notifySessionExpired', () => {
  beforeEach(() => __resetSessionExpiry());

  it('tells every subscriber', () => {
    let a = 0;
    let b = 0;
    onSessionExpired(() => (a += 1));
    onSessionExpired(() => (b += 1));
    notifySessionExpired();
    expect([a, b]).toEqual([1, 1]);
  });

  it('fires ONCE however many requests discover the expiry', () => {
    let calls = 0;
    onSessionExpired(() => (calls += 1));
    for (let i = 0; i < 8; i += 1) notifySessionExpired();
    expect(calls).toBe(1);
  });

  it('re-arms on a new sign-in, or the next expiry is ignored forever', () => {
    let calls = 0;
    onSessionExpired(() => (calls += 1));
    notifySessionExpired();
    expect(sessionExpiryAnnounced()).toBe(true);

    resetSessionExpiryLatch();
    expect(sessionExpiryAnnounced()).toBe(false);
    notifySessionExpired();
    expect(calls).toBe(2);
  });

  it('survives a subscriber that throws', () => {
    let reached = false;
    onSessionExpired(() => {
      throw new Error('boom');
    });
    onSessionExpired(() => (reached = true));
    expect(() => notifySessionExpired()).not.toThrow();
    expect(reached).toBe(true);
  });

  it('stops calling a listener that unsubscribed', () => {
    let calls = 0;
    const off = onSessionExpired(() => (calls += 1));
    off();
    notifySessionExpired();
    expect(calls).toBe(0);
  });
});

describe('the transport reports a dead session', () => {
  const api = code('lib', 'api.ts');

  it('announces expiry from the one place every request passes through', () => {
    expect(api).toContain('notifySessionExpired()');
  });

  it('announces only after the refresh-and-retry has been given its chance', () => {
    const at = api.indexOf('notifySessionExpired()');
    const refreshAt = api.indexOf('skipAuthRefresh');
    expect(refreshAt).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(refreshAt);
  });

  it('does not treat a step-up 401 as an expiry', () => {
    const at = api.indexOf('notifySessionExpired()');
    const guard = api.slice(Math.max(0, at - 400), at);
    expect(guard).toContain('isSessionRejected');
  });

  it('still throws, so the screen that asked also learns about it', () => {
    const at = api.indexOf('notifySessionExpired()');
    expect(api.slice(at, at + 200)).toMatch(/throw failure/);
  });
});

describe('expiry is handled above every screen, so none can miss it', () => {
  const auth = code('context', 'AuthContext.tsx');

  it('AuthContext subscribes', () => {
    expect(auth).toContain('onSessionExpired(');
  });

  it('signs out, then navigates — in that order', () => {
    const at = auth.indexOf('onSessionExpired(');
    const handler = auth.slice(at, at + 900);
    expect(handler).toContain('await logout()');
    expect(handler).toContain("router.replace('/(auth)/login')");
    expect(handler.indexOf('await logout()')).toBeLessThan(
      handler.indexOf("router.replace('/(auth)/login')"),
    );
  });

  it('navigates even if signing out fails', () => {
    const at = auth.indexOf('onSessionExpired(');
    expect(auth.slice(at, at + 900)).toMatch(/finally \{[\s\S]*router\.replace/);
  });

  it('replaces rather than pushes, so the dead screen cannot be reached again', () => {
    expect(auth).not.toMatch(/router\.push\('\/\(auth\)\/login'\)/);
  });

  it('re-arms the latch on a successful sign-in', () => {
    expect(auth).toContain('resetSessionExpiryLatch()');
  });

  it('is mounted for the whole app, not per screen', () => {
    const layout = code('app', '_layout.tsx');
    expect(layout).toContain('<AuthProvider>');
    const open = layout.indexOf('<AuthProvider>');
    const close = layout.indexOf('</AuthProvider>');
    expect(open).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(open);
    expect(layout.slice(open, close)).toMatch(/<AppLockGate|RootLayoutNav|<Stack/);
  });

  it('no screen carries its own expiry handling', () => {
    function walk(dir: string): string[] {
      return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) return e.name === '__tests__' ? [] : walk(full);
        return e.isFile() && e.name.endsWith('.tsx') ? [full] : [];
      });
    }
    const offenders = walk(path.join(MOBILE, 'app'))
      .filter((f) => /notifySessionExpired|onSessionExpired/.test(code(path.relative(MOBILE, f))))
      .map((f) => path.relative(MOBILE, f));
    expect(offenders, `${offenders.join(', ')} handles session expiry locally`).toEqual([]);
  });
});

describe('the app lock is untouched by any of this', () => {
  it('the lock still measures only what the customer chose', () => {
    const policy = code('lib', 'lockPolicy.ts');
    expect(policy).toContain('DEFAULT_LOCK_MODE');
    // The modes are a shared security rule now (@workspace/app-lock); mobile re-exports them.
    expect(policy).toContain("from '@workspace/app-lock'");
    const shared = fs.readFileSync(
      path.join(__dirname, '../../../../lib/app-lock/src/index.ts'),
      'utf8',
    );
    for (const mode of ['immediately', '5min', '30min', 'never']) {
      expect(shared, `LOCK_MODES should still offer ${mode}`).toContain(mode);
    }
  });

  it('the lock knows nothing about session expiry, and vice versa', () => {
    const expiry = code('lib', 'sessionExpiry.ts');
    for (const term of ['lockMode', 'lockPolicy', 'backgroundedAt', 'suppressAppLock']) {
      expect(expiry, `sessionExpiry must not consult ${term}`).not.toContain(term);
    }
    const policy = code('lib', 'lockPolicy.ts');
    expect(policy).not.toContain('sessionExpiry');
  });

  it('an unlock still keeps the customer where they were', () => {
    const gate = code('components', 'AppLockGate.tsx');
    const at = gate.indexOf('const finishUnlock');
    expect(at).toBeGreaterThan(-1);
    const end = gate.indexOf('}, [resetFinThread]);', at);
    expect(end, 'finishUnlock must still be the callback this test thinks it is').toBeGreaterThan(at);
    const body = gate.slice(at, end);
    expect(body).not.toContain('router.');
    expect(body).toContain('void resetFinThread();');
  });
});

describe('Fin comes back with a new conversation, not the old one', () => {
  const auth = code('context', 'AuthContext.tsx');

  it('marks the flag at expiry, after the logout that would wipe it', () => {
    const at = auth.indexOf('onSessionExpired(');
    const handler = auth.slice(at, at + 900);
    expect(handler).toContain('markFinNeedsFreshThread()');
    expect(handler.indexOf('await logout()')).toBeLessThan(
      handler.indexOf('markFinNeedsFreshThread()'),
    );
  });

  it('marks the flag when the session is found dead at COLD START, not only in-app', () => {
    const at = auth.indexOf('if (shouldClearStoredSession(err))');
    expect(at).toBeGreaterThan(-1);
    const trueBranch = auth.slice(at, auth.indexOf('} else {', at));
    expect(trueBranch).toContain('await clearSession()');
    expect(
      trueBranch,
      'a session found dead at launch is still an expiry: Fin must start fresh',
    ).toContain('markFinNeedsFreshThread()');
  });

  it('resets the thread on the far side of the next sign-in', () => {
    expect(auth).toContain('resetFinThreadIfFlagged({');
    expect(auth).toContain("/api/ai/fin/conversation/new");
  });

  it('does not let a failed reset break signing in', () => {
    const reset = code('lib', 'finThreadReset.ts');
    const at = reset.indexOf('export async function resetFinThreadIfFlagged');
    expect(reset.slice(at)).toMatch(/\.catch\(\(\) => false\)/);
  });

  it('settles up on EVERY sign-in path, not just the password one', () => {
    expect(auth).toContain('const settleAfterSignIn = useCallback(');

    // Called with the signed-in email on the password, OTP and reactivation paths (it retires
    // another account's quick sign-in), and bare on the biometric one.
    const calls = [...auth.matchAll(/^\s*settleAfterSignIn\(.*\);$/gm)];
    expect(
      calls.length,
      'every sign-in completion must settle up: password, biometric, OTP and reactivation',
    ).toBe(4);

    for (const fn of [
      'const login = useCallback(',
      'const biometricLogin = useCallback(',
      'const verifyOtp = useCallback(',
      'const reactivate = useCallback(',
    ]) {
      const start = auth.indexOf(fn);
      expect(start, fn).toBeGreaterThan(-1);
      const body = auth.slice(start, auth.indexOf('}, [', start));
      expect(body, `${fn} must settle up on success`).toMatch(/settleAfterSignIn\(.*\);/);
    }

    const helper = auth.slice(auth.indexOf('const settleAfterSignIn = useCallback('));
    const body = helper.slice(0, helper.indexOf('const login = useCallback('));
    expect(body).toContain('resetSessionExpiryLatch()');
    expect(body).toContain('resetFinThread()');
  });

  it('drops the cached thread once the server has closed it', () => {
    const reset = code('lib', 'finThreadReset.ts');
    const at = reset.indexOf('export async function resetFinThreadIfFlagged');
    const body = reset.slice(at);
    expect(body.indexOf('input.post()')).toBeLessThan(body.indexOf('input.invalidate()'));
    expect(body).toContain('if (started) {');
    expect(auth).toContain("queryKey: ['ai', 'fin', 'conversation']");
  });

  it('biometric sign-in settles up too — the path the bug was on', () => {
    const bio = auth.slice(auth.indexOf('const biometricLogin = useCallback('));
    const body = bio.slice(0, bio.indexOf('}, [settleAfterSignIn]);') + 40);
    expect(body).toContain('settleAfterSignIn();');
  });

  it('clears the flag before acting on it, so a failure cannot loop', () => {
    const reset = code('lib', 'finThreadReset.ts');
    const at = reset.indexOf('export async function consumeFinFreshThreadFlag');
    const body = reset.slice(at, reset.indexOf('\n}', at));
    expect(body.indexOf('preferenceStore.remove')).toBeLessThan(body.lastIndexOf('return true'));
  });

  it('keeps the reporting path free of storage, so it can be loaded anywhere', () => {
    const expiry = code('lib', 'sessionExpiry.ts');
    expect(expiry).not.toContain('secureStorage');
    expect(expiry).not.toContain('AsyncStorage');
    expect(expiry).not.toMatch(/^import /m);
  });
});
