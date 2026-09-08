/**
 * Fin starts a new conversation after a long ABSENCE, not only after a session expiry.
 *
 * ## Why the expiry-only fix did not fix the report
 *
 * The report was: "when my session expires like I login passwords or biometric it should open new
 * chat instead of coming in with old chat" — after roughly five hours away.
 *
 * Except no session expired. Two facts from the code make that certain:
 *
 *   1. The customer session is `rolling: true` with a **7-day** maxAge (api-server's
 *      sessionLifetime.ts). Five hours is nowhere near it.
 *   2. The app lock describes itself as "a privacy gate over an already-authenticated session ...
 *      the session cookie stays valid while locked" (lib/appLock.ts). It is explicitly not an
 *      authorisation boundary and it does not end a session.
 *
 * So the fingerprint prompt on return was the LOCK, not a re-login. Nothing in the sign-out path
 * ran, no flag was marked, and no sign-in happened that could have spent one — so Fin kept the
 * thread, correctly and uselessly.
 *
 * The customer cannot tell a lock screen from a re-login. The trigger therefore has to be the
 * thing they actually experience: the gap.
 *
 * ## Why the wiring half is asserted by reading source
 *
 * `finThreadReset.ts` reaches `secureStorage` and therefore `react-native`, whose Flow-typed
 * source a plain bundler cannot parse — so it cannot be imported here at all. The pure rule was
 * split into `finThreadPolicy.ts` for exactly that reason (the same split as
 * lockPolicy.ts/appLock.ts) and is tested directly below. The parts that must live next to
 * storage and AppState are asserted by shape, which is also what the previous bug needed: the
 * logic was never wrong, the wiring was incomplete.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  FIN_FRESH_THREAD_AFTER_MS,
  shouldStartFreshThreadAfterAbsence,
} from '../finThreadPolicy';

const MOBILE = path.resolve(__dirname, '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(MOBILE, ...p), 'utf8');

describe('shouldStartFreshThreadAfterAbsence', () => {
  const now = 1_800_000_000_000;

  it('starts fresh after the threshold', () => {
    // The reported case: hours away.
    expect(shouldStartFreshThreadAfterAbsence(now - 5 * 60 * 60_000, now)).toBe(true);
    // And exactly at the boundary.
    expect(shouldStartFreshThreadAfterAbsence(now - FIN_FRESH_THREAD_AFTER_MS, now)).toBe(true);
  });

  it('leaves a short trip alone', () => {
    /*
     * The failure that costs more than a stale thread: discarding a conversation somebody stepped
     * out of the middle of. Checking a text, taking a call, switching apps to copy a meter number
     * — all of these are the SAME conversation.
     */
    expect(shouldStartFreshThreadAfterAbsence(now - 1_000, now)).toBe(false);
    expect(shouldStartFreshThreadAfterAbsence(now - 60_000, now)).toBe(false);
    expect(shouldStartFreshThreadAfterAbsence(now - (FIN_FRESH_THREAD_AFTER_MS - 1), now)).toBe(
      false,
    );
  });

  it('is thirty minutes, matching "many minutes and hour out from the app"', () => {
    expect(FIN_FRESH_THREAD_AFTER_MS).toBe(30 * 60_000);
  });

  it('treats an unproven absence as no absence', () => {
    /*
     * Absence must be proven, not assumed. A missing stamp means we do not know how long they were
     * away, and a device whose clock moved backwards while suspended would otherwise produce a
     * negative gap. Neither is grounds for throwing a conversation away.
     */
    expect(shouldStartFreshThreadAfterAbsence(null, now)).toBe(false);
    expect(shouldStartFreshThreadAfterAbsence(NaN, now)).toBe(false);
    expect(shouldStartFreshThreadAfterAbsence(now + 60_000, now)).toBe(false);
  });
});

describe('the reset can be spent without a sign-in', () => {
  const reset = read('lib', 'finThreadReset.ts');
  const auth = read('context', 'AuthContext.tsx');

  it('is a function of its own, not buried inside the sign-in path', () => {
    /*
     * THE SECOND HALF OF THE BUG. While the reset lived inline in `settleAfterSignIn`, a sign-in
     * was the only thing that could ever spend a pending flag. After a long absence with a live
     * session there is no sign-in — the lock lifts and the customer is straight back on the Fin
     * tab — so a flag marked by an absence would have sat unspent for ever while the old thread
     * rendered on top of it.
     */
    expect(reset).toContain('export async function resetFinThreadIfFlagged');
    expect(auth).toContain('const resetFinThread = useCallback(');
    // Both callers go through the one implementation.
    expect(auth).toContain('void resetFinThread();');
    expect(auth).toContain('await resetFinThread();');
  });

  it('drops the cached thread only after the server has closed it', () => {
    /*
     * The race this ordering closes: the Fin screen fetches ['ai','fin','conversation'] on mount,
     * so a customer who taps Fin immediately can have that GET in flight while the POST lands.
     * Invalidating after a FAILED close would refetch the same old thread and look like success.
     */
    const at = reset.indexOf('export async function resetFinThreadIfFlagged');
    const body = reset.slice(at);
    expect(body.indexOf('input.post()')).toBeLessThan(body.indexOf('input.invalidate()'));
    expect(body).toContain('if (started) await input.invalidate()');
  });

  it('spends the flag before doing the work, so a failure cannot re-fire for ever', () => {
    const at = reset.indexOf('export async function resetFinThreadIfFlagged');
    const body = reset.slice(at, reset.indexOf('return started;', at));
    expect(body.indexOf('consumeFinFreshThreadFlag()')).toBeLessThan(body.indexOf('input.post()'));
  });

  it('cannot throw into a sign-in or a foreground transition', () => {
    // A stale thread is a nicety. A sign-in that fails because the AI service is down is not.
    const at = reset.indexOf('export async function resetFinThreadIfFlagged');
    expect(reset.slice(at)).toMatch(/\.catch\(\(\) => false\)/);
  });
});

describe('every way back into the app measures the absence', () => {
  const auth = read('context', 'AuthContext.tsx');

  it('stamps the departure when the app leaves the foreground', () => {
    /*
     * Written on `inactive` as well as `background`, because iOS reports `inactive` for a genuine
     * departure too and missing the stamp would mean measuring nothing. A spurious `inactive` is
     * harmless: the threshold is thirty minutes, so a blip cannot cross it.
     */
    const at = auth.indexOf("AppState.addEventListener('change'");
    expect(at).toBeGreaterThan(-1);
    const listener = auth.slice(at, auth.indexOf('return () => sub.remove();', at));
    expect(listener).toContain("next === 'background' || next === 'inactive'");
    expect(listener).toContain('markFinAwaySince()');
  });

  it('checks the gap when the app returns to the foreground', () => {
    const at = auth.indexOf("AppState.addEventListener('change'");
    const listener = auth.slice(at, auth.indexOf('return () => sub.remove();', at));
    expect(listener).toContain("next === 'active'");
    expect(listener).toContain('resetFinThreadAfterAbsence()');
  });

  it('checks the gap at cold start too, where no foreground event is coming', () => {
    /*
     * The process was killed, so there is no `active` transition and nothing subscribed to hear
     * one. The departure stamp is persisted precisely so it outlives the process, and initAuth is
     * where it gets read on the live-session path.
     */
    const at = auth.indexOf('const initAuth = async');
    const body = auth.slice(at, auth.indexOf('const retrySessionCheck', at));
    expect(body).toContain('resetFinThreadAfterAbsence()');
  });

  it('reads the gap from its OWN stamp, not the app lock\u2019s', () => {
    /*
     * `backgroundedAt` belongs to the lock, which CLEARS it as soon as it has decided whether to
     * lock — reading it here would be a race against that clear. Worse, it would tie the
     * assistant's behaviour to whether a lock is configured at all, so a customer with the lock
     * switched off would silently never get a fresh thread.
     */
    const store = read('lib', 'secureStorage.ts');
    expect(store).toContain('finAwaySince:');
    expect(auth).toContain('consumeFinAwaySince()');
    expect(auth).not.toContain('readBackgroundedAt');
  });

  it('marks the flag and spends it in one go, since there may be no later sign-in', () => {
    const at = auth.indexOf('const resetFinThreadAfterAbsence = useCallback(');
    const body = auth.slice(at, auth.indexOf('}, [resetFinThread]);', at));
    expect(body).toContain('shouldStartFreshThreadAfterAbsence(awaySince)');
    expect(body.indexOf('markFinNeedsFreshThread()')).toBeLessThan(
      body.indexOf('resetFinThread()'),
    );
  });
});
