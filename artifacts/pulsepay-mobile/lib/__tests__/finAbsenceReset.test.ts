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
    expect(shouldStartFreshThreadAfterAbsence(now - 5 * 60 * 60_000, now)).toBe(true);
    expect(shouldStartFreshThreadAfterAbsence(now - FIN_FRESH_THREAD_AFTER_MS, now)).toBe(true);
  });

  it('leaves a short trip alone', () => {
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
    expect(shouldStartFreshThreadAfterAbsence(null, now)).toBe(false);
    expect(shouldStartFreshThreadAfterAbsence(NaN, now)).toBe(false);
    expect(shouldStartFreshThreadAfterAbsence(now + 60_000, now)).toBe(false);
  });
});

describe('the reset can be spent without a sign-in', () => {
  const reset = read('lib', 'finThreadReset.ts');
  const auth = read('context', 'AuthContext.tsx');

  it('is a function of its own, not buried inside the sign-in path', () => {
    expect(reset).toContain('export async function resetFinThreadIfFlagged');
    expect(auth).toContain('const resetFinThread = useCallback(');
    expect(auth).toContain('void resetFinThread();');
    expect(auth).toContain('await resetFinThread();');
  });

  it('drops the cached thread only after the server has closed it', () => {
    const at = reset.indexOf('export async function resetFinThreadIfFlagged');
    const body = reset.slice(at);
    expect(body.indexOf('input.post()')).toBeLessThan(body.indexOf('input.invalidate()'));
    expect(body).toContain('if (started) {');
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
    const at = reset.indexOf('export async function resetFinThreadIfFlagged');
    expect(reset.slice(at)).toMatch(/\.catch\(\(\) => false\)/);
  });
});

describe('every way back into the app measures the absence', () => {
  const auth = read('context', 'AuthContext.tsx');

  it('stamps the departure when the app leaves the foreground', () => {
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
    const at = auth.indexOf('const initAuth = async');
    const body = auth.slice(at, auth.indexOf('const retrySessionCheck', at));
    expect(body).toContain('resetFinThreadAfterAbsence()');
  });

  it('reads the gap from its OWN stamp, not the app lock\u2019s', () => {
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

describe('the phone lock expiring is what starts a new conversation', () => {
  const gate = read('components', 'AppLockGate.tsx');
  const auth = read('context', 'AuthContext.tsx');

  it('marks the flag when the lock engages, not when it lifts', () => {
    const at = gate.indexOf('const engageLock = useCallback(');
    expect(at).toBeGreaterThan(-1);
    const body = gate.slice(at, gate.indexOf('}, []);', at));
    expect(body).toContain('markFinNeedsFreshThread()');
  });

  it('marks once per lock, not once per foreground event', () => {
    const at = gate.indexOf('const engageLock = useCallback(');
    const body = gate.slice(at, gate.indexOf('}, []);', at));
    expect(body).toContain('if (!markedFreshThread.current)');
    expect(body).toContain('markedFreshThread.current = true');
  });

  it('re-arms on unlock, so the SECOND lock also starts a new conversation', () => {
    const at = gate.indexOf('const finishUnlock = useCallback(');
    const body = gate.slice(at, gate.indexOf('}, [resetFinThread]);', at));
    expect(body).toContain('markedFreshThread.current = false');
  });

  it('spends the flag on unlock, through the one shared implementation', () => {
    const at = gate.indexOf('const finishUnlock = useCallback(');
    const body = gate.slice(at, gate.indexOf('}, [resetFinThread]);', at));
    expect(body).toContain('void resetFinThread();');
    expect(auth).toContain('resetFinThread: () => Promise<void>;');
    expect(auth).toContain('resetFinThread,');
  });

  it('covers both unlock routes, since one of them is the only one on some hardware', () => {
    expect(gate).toMatch(/if \(outcome\.unlocked\) \{\s*await finishUnlock\(\);/);
    const pw = gate.indexOf('const submitPassword');
    expect(pw).toBeGreaterThan(-1);
    expect(gate.slice(pw, pw + 900)).toContain('finishUnlock()');
  });
});

describe('the Fin screen clears when the thread is reset', () => {
  const fin = read('app', '(tabs)', 'fin.tsx');
  const reset = read('lib', 'finThreadReset.ts');

  it('is told about the reset, because a query invalidation cannot reach local state', () => {
    expect(reset).toContain('export function onFinThreadReset');
    expect(reset).toContain('export function notifyFinThreadReset');
    expect(fin).toContain('onFinThreadReset(');
  });

  it('clears the messages AND drops the hydration latch', () => {
    const at = fin.indexOf('onFinThreadReset(');
    const body = fin.slice(at, fin.indexOf('});', at));
    expect(body).toContain('setMessages([])');
    expect(body).toContain('hydrated.current = false');
  });

  it('is announced only after the server has confirmed the close', () => {
    const at = reset.indexOf('export async function resetFinThreadIfFlagged');
    const body = reset.slice(at);
    const success = body.slice(body.indexOf('if (started) {'));
    expect(success).toContain('notifyFinThreadReset()');
    expect(body.indexOf('input.post()')).toBeLessThan(body.indexOf('notifyFinThreadReset()'));
  });

  it('cannot let a listener break an unlock or a sign-in', () => {
    const at = reset.indexOf('export function notifyFinThreadReset');
    const body = reset.slice(at, reset.indexOf('\n}', at));
    expect(body).toContain('try {');
    expect(body).toContain('catch {');
  });
});
