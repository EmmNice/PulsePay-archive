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
    expect(body).toContain('if (started) {');
    /*
     * And the screen is told only inside that same success branch. Announcing a reset that did not
     * happen would blank a conversation that is still open on the server — the opposite defect.
     */
    const success = body.slice(body.indexOf('if (started) {'));
    expect(success).toContain('notifyFinThreadReset()');
    expect(success.indexOf('input.invalidate()')).toBeLessThan(
      success.indexOf('notifyFinThreadReset()'),
    );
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


/* ── The trigger the customer actually described ───────────────────────────────── */

describe('the phone lock expiring is what starts a new conversation', () => {
  const gate = read('components', 'AppLockGate.tsx');
  const auth = read('context', 'AuthContext.tsx');

  /*
   * Reported, third time, unambiguously:
   *
   *   "you know how you set 1 minutes 5 minutes and the rest for your phone to lock — so when the
   *    time expires and you login again, if you open Fin it should open a new chat session instead
   *    of coming into the old one"
   *
   * Both earlier attempts aimed at the wrong event. Session expiry never happens here: the session
   * is `rolling: true` with a 7-day maxAge and this gate is a privacy overlay that leaves the cookie
   * valid. A fixed 30-minute absence rule was no better — it cannot know the customer set their lock
   * to 5 minutes, so for them it never fired at all.
   *
   * Hanging it off the LOCK honours whatever delay they chose in Settings, which is the only value
   * that can possibly be right.
   */
  it('marks the flag when the lock engages, not when it lifts', () => {
    /*
     * Marked at engage so the intent survives the app being killed while locked — the flag is
     * persisted, so the next launch spends it even though no unlock ever happened in that process.
     */
    const at = gate.indexOf('const engageLock = useCallback(');
    expect(at).toBeGreaterThan(-1);
    const body = gate.slice(at, gate.indexOf('}, []);', at));
    expect(body).toContain('markFinNeedsFreshThread()');
  });

  it('marks once per lock, not once per foreground event', () => {
    /*
     * `engageLock` runs on every return to foreground — including the ones the biometric prompt
     * itself causes, since iOS reports `inactive` while a system dialog is up. Without the guard the
     * flag would be rewritten repeatedly while the customer is still standing at the unlock screen.
     */
    const at = gate.indexOf('const engageLock = useCallback(');
    const body = gate.slice(at, gate.indexOf('}, []);', at));
    expect(body).toContain('if (!markedFreshThread.current)');
    expect(body).toContain('markedFreshThread.current = true');
  });

  it('re-arms on unlock, so the SECOND lock also starts a new conversation', () => {
    // Without this only the first lock of a process would ever reset the thread.
    const at = gate.indexOf('const finishUnlock = useCallback(');
    const body = gate.slice(at, gate.indexOf('}, [resetFinThread]);', at));
    expect(body).toContain('markedFreshThread.current = false');
  });

  it('spends the flag on unlock, through the one shared implementation', () => {
    const at = gate.indexOf('const finishUnlock = useCallback(');
    const body = gate.slice(at, gate.indexOf('}, [resetFinThread]);', at));
    expect(body).toContain('void resetFinThread();');
    // Provided by AuthContext, because closing the thread needs the api client and the query cache.
    expect(auth).toContain('resetFinThread: () => Promise<void>;');
    expect(auth).toContain('resetFinThread,');
  });

  it('covers both unlock routes, since one of them is the only one on some hardware', () => {
    /*
     * Biometrics and the password both land in `finishUnlock`, which is why the reset lives there
     * rather than in either branch. A device with nothing enrolled only ever uses the password path.
     */
    expect(gate).toMatch(/if \(outcome\.unlocked\) \{\s*await finishUnlock\(\);/);
    const pw = gate.indexOf('const submitPassword');
    expect(pw).toBeGreaterThan(-1);
    expect(gate.slice(pw, pw + 900)).toContain('finishUnlock()');
  });
});

/* ── Making the reset visible on screen ────────────────────────────────────────── */

describe('the Fin screen clears when the thread is reset', () => {
  const fin = read('app', '(tabs)', 'fin.tsx');
  const reset = read('lib', 'finThreadReset.ts');

  /*
   * THE REASON THIS BUG SURVIVED TWO FIXES.
   *
   * The reset worked both times: the server thread was closed and the conversation query was
   * invalidated. Nothing changed on screen, because the screen does not render from the query — it
   * copies it into local state once, behind a latch:
   *
   *     if (hydrated.current || !savedQ.data) return;
   *
   * The latch is correct (a reply landing mid-flight must not be overwritten by a refetch), but Fin
   * is a TAB and stays mounted for the life of the app. So `hydrated.current` was still true and
   * `messages` still held yesterday's turns. The refetched empty thread hit the early return and the
   * old conversation stayed exactly where it was.
   */
  it('is told about the reset, because a query invalidation cannot reach local state', () => {
    expect(reset).toContain('export function onFinThreadReset');
    expect(reset).toContain('export function notifyFinThreadReset');
    expect(fin).toContain('onFinThreadReset(');
  });

  it('clears the messages AND drops the hydration latch', () => {
    /*
     * Both, or nothing happens. Clearing `messages` while `hydrated.current` stays true would blank
     * the screen and then refuse to load the new thread into it.
     */
    const at = fin.indexOf('onFinThreadReset(');
    const body = fin.slice(at, fin.indexOf('});', at));
    expect(body).toContain('setMessages([])');
    expect(body).toContain('hydrated.current = false');
  });

  it('is announced only after the server has confirmed the close', () => {
    /*
     * Announcing an unconfirmed reset would blank a conversation that is still open — a worse defect
     * than the one being fixed, because it destroys something the customer can see.
     */
    const at = reset.indexOf('export async function resetFinThreadIfFlagged');
    const body = reset.slice(at);
    const success = body.slice(body.indexOf('if (started) {'));
    expect(success).toContain('notifyFinThreadReset()');
    // Not before the post resolved.
    expect(body.indexOf('input.post()')).toBeLessThan(body.indexOf('notifyFinThreadReset()'));
  });

  it('cannot let a listener break an unlock or a sign-in', () => {
    const at = reset.indexOf('export function notifyFinThreadReset');
    const body = reset.slice(at, reset.indexOf('\n}', at));
    expect(body).toContain('try {');
    expect(body).toContain('catch {');
  });
});
