/**
 * A dead session ends at a sign-in prompt, from EVERY screen — not just Home.
 *
 * ## The defect
 *
 * There were three ways a dead session could be discovered and only two did anything.
 * A cold start redirected to login; a session that died while the app lock was up was
 * caught by the unlock. A plain mid-session 401 did nothing at all: `lib/api.ts`
 * refreshed once, retried once, then threw.
 *
 * That is the case a customer actually meets. Background the app on Bills, session
 * expires, come back, tap something — a red error on a screen that no longer works, no
 * sign-in prompt, and no way out but killing the app. Every subsequent tap failed the same
 * way, because nothing ever concluded the session was gone.
 *
 * ## Why this file walks every screen
 *
 * The owner asked for exactly this: "make sure the app lock and session-expiry behavior
 * are tested across all screens, not just the Home screen." The reason it matters is that
 * the old behaviour was NOT screen-specific in an obvious way — it was screen-specific by
 * accident. Whether you recovered depended on whether the screen you happened to be on
 * did its own `/api/auth/me` check on mount. Home did. Bills did not.
 *
 * So the assertion is about the mechanism, not a list: expiry is handled ABOVE every
 * screen, so no screen can opt out, and no screen has to opt in.
 */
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

/* ── The notifier ──────────────────────────────────────────────────────────────── */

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
    /*
     * Load-bearing. A returning customer's screen fires several queries at once — wallet,
     * transactions, cards, notifications — and when the session is dead they all 401
     * within milliseconds. Without the latch that is five logouts and five
     * `router.replace` calls into a router still settling the previous one.
     */
    let calls = 0;
    onSessionExpired(() => (calls += 1));
    for (let i = 0; i < 8; i += 1) notifySessionExpired();
    expect(calls).toBe(1);
  });

  it('re-arms on a new sign-in, or the next expiry is ignored forever', () => {
    /*
     * The bug the latch would otherwise introduce: a customer who signed back in would be
     * immune to the NEXT expiry for the lifetime of the process, and would be back to the
     * stranded-screen behaviour this replaced.
     */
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
    /*
     * This runs inside the failing request's error path. A listener that throws must not
     * propagate back into it — that request has its own error to report — and must not stop
     * the other listeners.
     */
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

/* ── Where it is reported from ─────────────────────────────────────────────────── */

describe('the transport reports a dead session', () => {
  const api = code('lib', 'api.ts');

  it('announces expiry from the one place every request passes through', () => {
    expect(api).toContain('notifySessionExpired()');
  });

  it('announces only after the refresh-and-retry has been given its chance', () => {
    /*
     * A 401 that a token refresh would have fixed is not an expiry. Announcing before the
     * retry would sign out every customer whose bearer token merely aged out.
     */
    const at = api.indexOf('notifySessionExpired()');
    const refreshAt = api.indexOf('skipAuthRefresh');
    expect(refreshAt).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(refreshAt);
  });

  it('does not treat a step-up 401 as an expiry', () => {
    /*
     * `STEP_UP_REQUIRED` means "confirm your PIN", not "your session is gone". Signing a
     * customer out there would happen in the middle of paying for something.
     */
    const at = api.indexOf('notifySessionExpired()');
    const guard = api.slice(Math.max(0, at - 400), at);
    expect(guard).toContain('isSessionRejected');
  });

  it('still throws, so the screen that asked also learns about it', () => {
    // The announcement is a side effect, not a replacement for the error.
    const at = api.indexOf('notifySessionExpired()');
    expect(api.slice(at, at + 200)).toMatch(/throw failure/);
  });
});

/* ── Where it is handled: above every screen ───────────────────────────────────── */

describe('expiry is handled above every screen, so none can miss it', () => {
  const auth = code('context', 'AuthContext.tsx');

  it('AuthContext subscribes', () => {
    expect(auth).toContain('onSessionExpired(');
  });

  it('signs out, then navigates — in that order', () => {
    /*
     * Order matters: the login screen must not render against a half-signed-in state, and
     * no persisted cache may be left holding the previous customer's balances.
     */
    const at = auth.indexOf('onSessionExpired(');
    const handler = auth.slice(at, at + 900);
    expect(handler).toContain('await logout()');
    expect(handler).toContain("router.replace('/(auth)/login')");
    expect(handler.indexOf('await logout()')).toBeLessThan(
      handler.indexOf("router.replace('/(auth)/login')"),
    );
  });

  it('navigates even if signing out fails', () => {
    /*
     * In a `finally`. A logout that throws must not strand the customer on the screen the
     * expiry was discovered on — that is the entire defect.
     */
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
    /*
     * The mechanism that makes "every screen" true without listing screens. `AuthProvider`
     * wraps the navigator, so a screen cannot opt out and does not have to opt in.
     */
    const layout = code('app', '_layout.tsx');
    expect(layout).toContain('<AuthProvider>');
    /*
     * Asserted on the JSX TREE, not on where the strings happen to fall in the file. The
     * navigator is declared in its own component above the provider, so a naive
     * indexOf comparison reads backwards — which is what the first version of this did.
     * What matters is that the provider wraps whatever renders the routes.
     */
    const open = layout.indexOf('<AuthProvider>');
    const close = layout.indexOf('</AuthProvider>');
    expect(open).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(open);
    expect(layout.slice(open, close)).toMatch(/<AppLockGate|RootLayoutNav|<Stack/);
  });

  it('no screen carries its own expiry handling', () => {
    /*
     * If one did, the behaviour would be screen-specific again — which is precisely how
     * Home recovered and Bills did not.
     */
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

/* ── The app lock is a separate machine, and must stay one ─────────────────────── */

describe('the app lock is untouched by any of this', () => {
  it('the lock still measures only what the customer chose', () => {
    /*
     * The owner was explicit: the app-lock preference is theirs — Immediately, 5 minutes,
     * 30 minutes — and must not be forced. Nothing here changes the policy, and this
     * asserts the default and the mode list are still the customer's to pick from.
     */
    const policy = code('lib', 'lockPolicy.ts');
    expect(policy).toContain('DEFAULT_LOCK_MODE');
    // Quote-style agnostic: the file uses double quotes, and which quotes it uses is not
    // the property under test.
    for (const mode of ['immediately', '5min', '30min', 'never']) {
      expect(policy, `LOCK_MODES should still offer ${mode}`).toContain(mode);
    }
  });

  it('the lock knows nothing about session expiry, and vice versa', () => {
    /*
     * Two machines, two jobs. The lock protects an authenticated session on an unattended
     * phone; expiry handling reacts to the server refusing one. Coupling them would mean a
     * customer's convenience setting could change what happens when their session dies.
     */
    const expiry = code('lib', 'sessionExpiry.ts');
    for (const term of ['lockMode', 'lockPolicy', 'backgroundedAt', 'suppressAppLock']) {
      expect(expiry, `sessionExpiry must not consult ${term}`).not.toContain(term);
    }
    const policy = code('lib', 'lockPolicy.ts');
    expect(policy).not.toContain('sessionExpiry');
  });

  it('an unlock still keeps the customer where they were', () => {
    /*
     * Deliberately unchanged, and worth pinning now that expiry DOES navigate. An ordinary
     * unlock is not an expiry: the session is alive and the customer is mid-task, so the
     * lock renders over the app rather than instead of it. Only a genuine expiry moves them.
     */
    const gate = code('components', 'AppLockGate.tsx');
    const at = gate.indexOf('const finishUnlock');
    expect(at).toBeGreaterThan(-1);
    /*
     * Bounded by the callback's own dependency array — a slice to the next `};` runs on past it
     * into the neighbouring handlers, which DO navigate.
     *
     * That terminator is `}, [resetFinThread]);` now, not `}, []);`: unlocking spends a pending Fin
     * reset, because the customer's own lock timeout expiring and their authenticating again is the
     * event a fresh conversation was actually asked for. Finding the end of the function by its
     * exact dependency list is brittle by nature, so it is asserted rather than assumed — if it
     * changes again this fails loudly instead of silently widening the slice and passing.
     */
    const end = gate.indexOf('}, [resetFinThread]);', at);
    expect(end, 'finishUnlock must still be the callback this test thinks it is').toBeGreaterThan(at);
    const body = gate.slice(at, end);
    expect(body).not.toContain('router.');
    // The reset is fire-and-forget: an unlock must never wait on the assistant.
    expect(body).toContain('void resetFinThread();');
  });
});

/* ── Fin starts fresh ─────────────────────────────────────────────────────────── */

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
    /*
     * The hole that kept this bug alive through a fix that looked complete.
     *
     * `onSessionExpired` fires on a 401 observed while the app is running. The report is
     * "after many minutes and hour out from the app" — nobody is collecting 401s then. The
     * session lapses server-side unobserved, the process is gone, and the expiry surfaces as
     * a rejected `/api/auth/me` on the next launch. That branch cleared the credential and
     * marked nothing, so the most common expiry of all was the one that left no flag, and
     * every sign-in path afterwards correctly consumed a flag that was never set.
     *
     * Asserted inside the `shouldClearStoredSession` true-branch specifically. Anywhere else
     * in `initAuth` would be wrong: the else-branch is "we could not ask" — a deploy, a dead
     * network — where the session is very likely still alive and resetting Fin would throw
     * away a conversation the customer is in the middle of.
     */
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
    /*
     * It cannot be done at the moment of expiry: the conversation lives on the server and
     * the session is exactly what has stopped being accepted, so the call would 401.
     */
    /*
     * The reset now lives in `resetFinThreadIfFlagged` (lib/finThreadReset.ts) rather than inline
     * here, because a sign-in is no longer the only thing that can spend the flag — a long absence
     * with a live session has no sign-in at all. See lib/__tests__/finAbsenceReset.test.ts.
     */
    expect(auth).toContain('resetFinThreadIfFlagged({');
    expect(auth).toContain("/api/ai/fin/conversation/new");
  });

  it('does not let a failed reset break signing in', () => {
    // A stale assistant thread is a nicety. A sign-in that fails because the AI service is
    // down is not.
    /*
     * The catch is `.catch(() => false)` now rather than `.catch(() => {})`, because the result is
     * used: a successful reset also drops the cached thread, and a failed one must not. The
     * property under test is unchanged.
     */
    /*
     * Now asserted where the reset lives. `resetFinThreadIfFlagged` owns the catch; its own tests
     * in finAbsenceReset.test.ts prove the failure is contained and the cache is not dropped.
     */
    const reset = code('lib', 'finThreadReset.ts');
    const at = reset.indexOf('export async function resetFinThreadIfFlagged');
    expect(reset.slice(at)).toMatch(/\.catch\(\(\) => false\)/);
  });

  it('settles up on EVERY sign-in path, not just the password one', () => {
    /*
     * The reported bug: "FIN is still showing last conversations… after session expired and I put
     * new password or biometric I should see new chat session instead of old ones."
     *
     * The flag was consumed only inside `login` — the password path. `biometricLogin` had neither
     * the flag consumption nor the latch reset, so quick sign-in (the path most people use) always
     * replayed the old thread. It also left the expiry latch closed, which swallowed the NEXT
     * expiry entirely: no logout, no redirect, and no flag set for the time after that.
     *
     * Asserted as "one helper, called from every completion" rather than "the string appears
     * somewhere", because the previous tests passed throughout — they only ever proved ONE path
     * did it, which is exactly how this shipped.
     */
    expect(auth).toContain('const settleAfterSignIn = useCallback(');

    /*
     * FOUR, not "at least three".
     *
     * The previous bound was `>= 3`, and that is precisely how the next hole shipped: the
     * helper's own docblock names four sign-in paths — password, biometric, OTP challenge and
     * device reactivation — and `reactivate` was the one that never called it. A lower bound
     * that stops one short of the documented number cannot fail on the case it is meant to
     * catch, so it is now an equality against the paths that actually exist.
     *
     * If a fifth way to complete a sign-in is added, this test is supposed to fail. Raising
     * the number is the reminder to call the helper from it.
     */
    const calls = [...auth.matchAll(/settleAfterSignIn\(\);/g)];
    expect(
      calls.length,
      'every sign-in completion must settle up: password, biometric, OTP and reactivation',
    ).toBe(4);

    // Named individually, so a count that stays right while a call moves to the wrong
    // function still fails. Each slice is the body from the declaration to the dependency
    // array that closes its useCallback.
    for (const fn of [
      'const login = useCallback(',
      'const biometricLogin = useCallback(',
      'const verifyOtp = useCallback(',
      'const reactivate = useCallback(',
    ]) {
      const start = auth.indexOf(fn);
      expect(start, fn).toBeGreaterThan(-1);
      const body = auth.slice(start, auth.indexOf('}, [', start));
      expect(body, `${fn} must settle up on success`).toContain('settleAfterSignIn();');
    }

    // Both halves live inside the helper, so no path can have one without the other.
    const helper = auth.slice(auth.indexOf('const settleAfterSignIn = useCallback('));
    const body = helper.slice(0, helper.indexOf('const login = useCallback('));
    expect(body).toContain('resetSessionExpiryLatch()');
    // The reset itself is one call now — see the note on `resetFinThread`.
    expect(body).toContain('resetFinThread()');
  });

  it('drops the cached thread once the server has closed it', () => {
    /*
     * Without this the reset can lose a race it appears to have won: the Fin screen fetches
     * `['ai','fin','conversation']` on mount, so a customer who opens Fin immediately can have
     * that GET in flight when the POST lands, and still see the old turns.
     *
     * Invalidated only on success — after a failed reset it would refetch the thread that is
     * still open and change nothing.
     */
    /*
     * Asserted in `resetFinThreadIfFlagged`, which both the sign-in path and the absence path go
     * through, so neither can get this ordering wrong independently.
     */
    const reset = code('lib', 'finThreadReset.ts');
    const at = reset.indexOf('export async function resetFinThreadIfFlagged');
    const body = reset.slice(at);
    expect(body.indexOf('input.post()')).toBeLessThan(body.indexOf('input.invalidate()'));
    expect(body).toContain('if (started) {');
    // And the sign-in side still names the cache key it drops.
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
    /*
     * `sessionExpiry.ts` is imported by `lib/api.ts`, which runs where no component is
     * mounted. The first version of this put the AsyncStorage-backed flag in the same
     * module and it could not even be loaded by a unit test — a good early warning that
     * the transport had acquired a platform dependency it should not have.
     */
    const expiry = code('lib', 'sessionExpiry.ts');
    expect(expiry).not.toContain('secureStorage');
    expect(expiry).not.toContain('AsyncStorage');
    expect(expiry).not.toMatch(/^import /m);
  });
});
