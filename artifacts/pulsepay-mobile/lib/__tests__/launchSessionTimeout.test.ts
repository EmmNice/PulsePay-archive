/**
 * The launch screen must never go blank for tens of seconds.
 *
 * ## The defect, as a chain
 *
 *   1. `AuthProvider` mounts with `isLoading: true`.
 *   2. `initAuth` awaits `GET /api/auth/me`, bounded only by `DEFAULT_REQUEST_TIMEOUT_MS` (45s).
 *   3. `LaunchReveal` covers the window, but `shouldHandOff` releases at
 *      `LAUNCH_AUTH_WAIT_CEILING_MS` (4s) whether auth resolved or not — and that ceiling may not
 *      be raised, `launchSequence.test.ts` pins it `> launchDurationMs('full')` and `<= 5000`.
 *   4. So `app/index.tsx`'s `isLoading` branch showed through for the difference: ~41 seconds of a
 *      flat, wordless canvas, with `ActivityIndicator` forbidden in that file.
 *   5. And pressing "Try again" set `isLoading` back to true, unmounting `ConnectionRetry` into
 *      that same blank canvas — so its own `'Trying…'` label was never seen and each retry was
 *      another blank wait.
 *
 * Three fixes, one per `describe` below. Two are pure constants and one is source text — the
 * screens cannot be imported here because this project's Vitest setup cannot parse
 * `react-native`'s Flow entry point, which is the same reason `apiTimeouts.ts` is its own module.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  BILL_REQUEST_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  LAUNCH_SESSION_CHECK_TIMEOUT_MS,
} from '../apiTimeouts';
import { LAUNCH_AUTH_WAIT_CEILING_MS, launchDurationMs } from '../launchSequence';
import { retryButtonLabel } from '../retryBackoff';

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8').replace(/\r\n/g, '\n');
}

/** Comments stripped, so an assertion cannot pass against the prose explaining the fix. */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('(a) the cold-start session check is bounded', () => {
  it('is far below the ordinary request budget', () => {
    /*
     * The whole point. On the 45s default, `isLoading` could outlive the reveal's hand-off by ~41s
     * and every one of those seconds was a blank screen.
     */
    expect(LAUNCH_SESSION_CHECK_TIMEOUT_MS).toBeLessThan(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(LAUNCH_SESSION_CHECK_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
  });

  it('is still generous for a slow connection', () => {
    /*
     * DNS + TLS + round trip on a congested Nigerian 3G cell runs 3-6s. A budget below that would
     * convert ordinary bad signal into a retry screen on every launch, which is a worse defect than
     * the one being fixed.
     */
    expect(LAUNCH_SESSION_CHECK_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
  });

  it('sits ABOVE the reveal ceiling, so the reveal still owns the brand moment', () => {
    /*
     * Ordering is the behaviour. If this were BELOW the ceiling, the check would abort while the
     * animation was still playing and a customer would be dropped onto a retry screen mid-reveal.
     * Above it, the reveal hands off first and the app's own state takes over — which is what
     * `shouldHandOff` was designed for.
     */
    expect(LAUNCH_SESSION_CHECK_TIMEOUT_MS).toBeGreaterThan(LAUNCH_AUTH_WAIT_CEILING_MS);
  });

  it('pins the whole ordering in one place', () => {
    const chain = [
      launchDurationMs('full'),
      LAUNCH_AUTH_WAIT_CEILING_MS,
      LAUNCH_SESSION_CHECK_TIMEOUT_MS,
      DEFAULT_REQUEST_TIMEOUT_MS,
      BILL_REQUEST_TIMEOUT_MS,
    ];
    expect([...chain].sort((a, b) => a - b)).toEqual(chain);
  });

  it('bounds the worst-case blank-then-silent window to a few seconds', () => {
    /*
     * The number the fix is actually measured by. The reveal gives up at the ceiling; the canvas
     * discloses itself `LAUNCH_WAIT_DISCLOSE_MS` after it mounts. Everything after that point is a
     * screen with words on it, not a blank one.
     */
    const disclose = Number(
      /LAUNCH_WAIT_DISCLOSE_MS = (\d+)/.exec(read('app/index.tsx'))?.[1] ?? NaN,
    );
    expect(Number.isFinite(disclose)).toBe(true);
    // Was ~41_000. The canvas is now wordless for at most the disclosure delay.
    expect(disclose).toBeLessThanOrEqual(2_500);
  });

  it('initAuth actually uses it on /api/auth/me', () => {
    const authContext = codeOnly(read('context/AuthContext.tsx'));
    const initAuth = authContext.slice(
      authContext.indexOf('const initAuth ='),
      authContext.indexOf('const retrySessionCheck'),
    );
    expect(initAuth).not.toBe('');
    expect(initAuth).toContain('/api/auth/me');
    expect(initAuth).toContain('LAUNCH_SESSION_CHECK_TIMEOUT_MS');
  });

  it('leaves every other read on the default budget', () => {
    // A tightened session check must not become a tightened everything.
    const authContext = codeOnly(read('context/AuthContext.tsx'));
    const uses = authContext.match(/LAUNCH_SESSION_CHECK_TIMEOUT_MS/g) ?? [];
    // Once in the import, once at the call site.
    expect(uses.length).toBe(2);
  });
});

describe('(b) the waiting canvas discloses itself instead of staying blank', () => {
  const index = codeOnly(read('app/index.tsx'));

  it('still has no spinner of any kind', () => {
    /*
     * The hard constraint from launchWiring.test.ts, restated here because it is the rule this fix
     * was most tempted to break. The reveal exists to remove the spinner-on-empty-canvas; putting
     * one back at the moment the reveal gives up would restore the defect it was built to fix.
     */
    expect(index).not.toContain('ActivityIndicator');
    expect(index).not.toContain('ProgressBar');
  });

  it('keeps the flat launch-coloured canvas as the fast path', () => {
    expect(index).toContain('backgroundColor: colors.background');
  });

  it('gates the disclosure behind a timer, so a normal launch shows only the canvas', () => {
    /*
     * Text rendered outright would flash underneath the reveal's dissolve on EVERY launch — a
     * regression for everybody in order to help the few on bad signal.
     */
    expect(index).toContain('LAUNCH_WAIT_DISCLOSE_MS');
    expect(index).toContain('setTimeout');
    expect(index).toContain('clearTimeout');
  });

  it('says something once the grace period is up', () => {
    expect(index).toMatch(/Still connecting/);
  });

  it('does not claim to know whose fault it is yet', () => {
    /*
     * At this point the probes have not run — `ConnectionRetry` owns that. Telling somebody with
     * perfect signal to check their connection is the mistake that screen already had to unlearn.
     */
    expect(index.slice(index.indexOf('function LaunchWait'), index.indexOf('function ConnectionRetry')))
      .not.toMatch(/check your (internet|connection)/i);
  });
});

describe('(c) the retry no longer re-enters the blank branch', () => {
  const authContext = codeOnly(read('context/AuthContext.tsx'));
  const retry = authContext.slice(
    authContext.indexOf('const retrySessionCheck'),
    authContext.indexOf('const refreshUser'),
  );

  it('found the function', () => {
    expect(retry).not.toBe('');
    expect(retry).toContain('initAuth()');
  });

  it('does NOT flip isLoading back to true', () => {
    /*
     * This is the bug. `setIsLoading(true)` sent index.tsx back into its `isLoading` branch, which
     * unmounted `ConnectionRetry` — so its own `'Trying…'` label was never seen and every retry was
     * another wordless wait.
     */
    expect(retry).not.toContain('setIsLoading(true)');
  });

  it('does NOT clear sessionCheckFailed before the outcome is known', () => {
    /*
     * Worse than the blank canvas. Flag false + user still null falls through index.tsx to
     * `<Redirect href="/(auth)/login" />` — a password form mid-retry, which is exactly what the
     * flag exists to prevent.
     */
    expect(retry).not.toContain('setSessionCheckFailed(false)');
    expect(retry).not.toContain('setSessionCheckFailed(true)');
  });

  it('relies on initAuth, which sets both flags on every outcome', () => {
    const initAuth = authContext.slice(
      authContext.indexOf('const initAuth ='),
      authContext.indexOf('const retrySessionCheck'),
    );
    expect(initAuth).toContain('setSessionCheckFailed(false)'); // success, and the real-401 branch
    expect(initAuth).toContain('setSessionCheckFailed(true)'); // transport failure / 5xx
    expect(initAuth).toContain('setIsLoading(false)'); // the finally
  });

  it('ConnectionRetry still owns its own retrying state and label', () => {
    /*
     * The reason (c) is safe: the third state the old comment worried about already exists, one
     * level down, and it can only be seen if the component stays mounted.
     *
     * ── The label moved, and this assertion moved with it ─────────────────────
     *
     * The literal `'Trying…'` used to be in this file. It now lives in `retryButtonLabel`
     * (lib/retryBackoff.ts) along with the backoff countdown label, because the button acquired a
     * third state — disabled with a countdown — after a failed retry, and a schedule written inline
     * in a React Native screen cannot be tested at all in this suite.
     *
     * The PROPERTY is unchanged and is what is asserted: the component still tracks `retrying`
     * itself, and the label it renders still says so in words. Checked by calling the helper rather
     * than by matching a string in the screen, which is strictly stronger — a screen that imported
     * the helper and then ignored `retrying` would have passed the old assertion.
     */
    const index = codeOnly(read('app/index.tsx'));
    const component = index.slice(index.indexOf('function ConnectionRetry'));
    expect(component).toContain('setRetrying(true)');
    expect(component).toContain('retryButtonLabel({ retrying, waitSeconds })');
    expect(retryButtonLabel({ retrying: true, waitSeconds: 0 })).toBe('Trying…');
  });
});
