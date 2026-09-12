/**
 * Two remaining ways the app asked for a password it did not need.
 *
 * `authFailure.ts` already established the rule that only a 401 may destroy a stored
 * credential, and `initAuth` already honoured it. Both of these slipped past that work
 * because neither is about destroying the credential.
 *
 * ## 1. A step-up 401 was read as a session rejection
 *
 * `requireRecentActivity` guards every money-out route and answers **401** with
 * `STEP_UP_REQUIRED` once a session has been idle five minutes. It deliberately leaves the
 * session intact — it means "prove it is still you", not "you are signed out".
 *
 * `authFailure.ts` reasoned about this correctly and then keyed on the wrong status. Its
 * docblock listed "a step-up requirement" among the things a **403** conveys, and
 * `AuthContext` checked `err.status === 403 && err.data.code === 'STEP_UP_REQUIRED'`. The
 * server sends 401. So:
 *
 *   · the biometric-enrolment branch never ran, and enrolling after five minutes idle
 *     reported a bare `'refused'` — the screen said enrolment had failed instead of asking
 *     for the password that would have completed it;
 *   · `shouldClearStoredSession` returned true for it, because it tested status alone. Only
 *     latent today, since its one caller runs against `/api/auth/me` which has no step-up
 *     gate — but any future call site funnelling errors through it would turn a
 *     five-minute idle into a full sign-out.
 *
 * ## 2. "We could not ask" still rendered a login form
 *
 * `initAuth` keeps the cookie on a transport failure or a 5xx, which fixed the destructive
 * half. But `app/index.tsx` routed on `user`, and `user` is null either way, so a 502 during
 * a deploy or a launch with no signal still put the customer on the sign-in screen with a
 * valid session in the Keystore. `initAuth`'s own comment conceded it: "The customer sees
 * the sign-in screen for this launch."
 *
 * From the customer's side that IS being signed out, and it is the surviving half of the
 * "it logs me out sometimes" report. Worse, signing in again is not harmless: every login
 * runs `bindDeviceAndKillOtherSessions`, so recovering from a network blip by signing in
 * evicts their other device.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  isSessionRejected,
  isStepUpRequired,
  shouldClearStoredSession,
  isTransportFailure,
  STEP_UP_REQUIRED_CODE,
} from '../authFailure';

/** `ApiError` mirrors `data.code` onto `.code` — see lib/api.ts. Both are set here. */
function apiError(status: number, code?: string) {
  return { status, code, data: code ? { code } : {} };
}

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8').replace(/\r\n/g, '\n');
}

/** Comments stripped, so an assertion cannot pass against the prose explaining the fix. */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('a step-up is not a sign-out', () => {
  it('does not treat the step-up 401 as a session rejection', () => {
    expect(isSessionRejected(apiError(401, STEP_UP_REQUIRED_CODE))).toBe(false);
  });

  it('does not discard the stored session for it', () => {
    expect(shouldClearStoredSession(apiError(401, STEP_UP_REQUIRED_CODE))).toBe(false);
  });

  it('still treats every other 401 as a rejection', () => {
    expect(isSessionRejected(apiError(401))).toBe(true);
    expect(isSessionRejected(apiError(401, 'SESSION_EXPIRED'))).toBe(true);
    expect(isSessionRejected(apiError(401, 'SESSION_IDLE_EXPIRED'))).toBe(true);
    expect(shouldClearStoredSession(apiError(401))).toBe(true);
  });

  it('recognises the step-up at the status the server actually sends', () => {
    // 401 is what security.ts::requireRecentActivity answers with.
    expect(isStepUpRequired(apiError(401, STEP_UP_REQUIRED_CODE))).toBe(true);
  });

  it('also recognises it at 403, which older clients were written against', () => {
    // Keyed on the code, so the two can never disagree again.
    expect(isStepUpRequired(apiError(403, STEP_UP_REQUIRED_CODE))).toBe(true);
  });

  it('does not mistake other refusals for a step-up', () => {
    expect(isStepUpRequired(apiError(403, 'ACCOUNT_SUSPENDED'))).toBe(false);
    expect(isStepUpRequired(apiError(403))).toBe(false);
    expect(isStepUpRequired(apiError(401))).toBe(false);
    expect(isStepUpRequired(apiError(500, STEP_UP_REQUIRED_CODE))).toBe(false);
    expect(isStepUpRequired(null)).toBe(false);
  });

  it('leaves the transport verdict alone', () => {
    expect(isTransportFailure(apiError(401, STEP_UP_REQUIRED_CODE))).toBe(false);
    expect(isTransportFailure(new Error('Network request failed'))).toBe(true);
  });

  it('AuthContext keys the enrolment branch on the code, not a hard-coded 403', () => {
    const authContext = codeOnly(read('context/AuthContext.tsx'));
    expect(authContext).toContain('isStepUpRequired(err)');
    // The bug: a literal 403 test for this code.
    expect(authContext).not.toMatch(/status === 403 && .*STEP_UP_REQUIRED/);
  });
});

describe('a failed session check is not a sign-out either', () => {
  const authContext = codeOnly(read('context/AuthContext.tsx'));
  const index = codeOnly(read('app/index.tsx'));

  it('initAuth records that the check failed, rather than only keeping the cookie', () => {
    expect(authContext).toContain('setSessionCheckFailed(true)');
  });

  it('does not record a failure when the server genuinely rejected the session', () => {
    /*
     * A real 401 clears the cookie and must NOT set the flag — otherwise a signed-out
     * customer is offered "try again" forever instead of the login form they need.
     * Asserted by shape: the true-branch belongs to the else of shouldClearStoredSession.
     */
    const initAuth = authContext.slice(
      authContext.indexOf('const initAuth ='),
      authContext.indexOf('const retrySessionCheck'),
    );
    expect(initAuth).not.toBe('');
    const clearIdx = initAuth.indexOf('await clearSession();');
    const failedIdx = initAuth.indexOf('setSessionCheckFailed(true)');
    expect(clearIdx).toBeGreaterThan(-1);
    expect(failedIdx).toBeGreaterThan(clearIdx);
    // The clear branch resets the flag rather than leaving a stale true on it.
    expect(initAuth).toContain('setSessionCheckFailed(false)');
  });

  it('clears the flag on a successful check', () => {
    const initAuth = authContext.slice(
      authContext.indexOf('const initAuth ='),
      authContext.indexOf('} catch (err) {', authContext.indexOf('const initAuth =')),
    );
    expect(initAuth).toContain('setUser(me)');
    expect(initAuth).toContain('setSessionCheckFailed(false)');
  });

  it('exposes the flag and a retry on the context', () => {
    expect(authContext).toContain('sessionCheckFailed');
    expect(authContext).toContain('retrySessionCheck');
  });

  it('index.tsx offers a retry instead of the login screen', () => {
    expect(index).toContain('sessionCheckFailed && !user');
    expect(index).toContain('retrySessionCheck');
  });

  it('checks the retry case BEFORE the signed-out redirect', () => {
    /*
     * Both conditions are true at once — `user` is null in either case — so order is the
     * whole behaviour. With the redirect first, the retry branch is dead code and the bug
     * is exactly as it was.
     */
    const retryAt = index.indexOf('sessionCheckFailed && !user');
    const redirectAt = index.indexOf("if (!user) return <Redirect href=\"/(auth)/login\" />");
    expect(retryAt).toBeGreaterThan(-1);
    expect(redirectAt).toBeGreaterThan(-1);
    expect(retryAt).toBeLessThan(redirectAt);
  });

  it('still redirects a genuinely signed-out customer to login', () => {
    // The flag must not have swallowed the ordinary case.
    expect(index).toContain("if (!user) return <Redirect href=\"/(auth)/login\" />");
  });

  it('does not offer signing in again at all', () => {
    /*
     * ── This used to assert the link was merely SECONDARY. It is now gone. ─────
     *
     * The old assertion required `router.replace('/(auth)/login')` to appear AFTER the retry button,
     * on the argument that signing in is destructive here — `bindDeviceAndKillOtherSessions` evicts
     * the customer's other device on every login — so it should be the quiet control rather than the
     * loud one.
     *
     * Correct about the destructiveness and too generous about the remedy. Demoting a destructive
     * action still leaves it on screen, and this screen is shown to somebody whose signal dipped: the
     * quiet option was "throw away a working session and sign your other device out".
     *
     * Removing it is safe by construction, and that is the load-bearing part. `initAuth` diverts a
     * genuine 401 to `/(auth)/login` BEFORE it sets `sessionCheckFailed` — asserted in this same
     * file, above — so no failure that reaches `ConnectionRetry` needs re-authentication. Every one
     * of them has an intact credential that could not be verified.
     *
     * The ordinary signed-out redirect is unaffected and is asserted separately, immediately above.
     */
    const retry = index.slice(index.indexOf('function ConnectionRetry'));
    expect(retry).not.toBe('');
    expect(retry).not.toContain("router.replace('/(auth)/login')");
    expect(retry).not.toContain('Sign in instead');
    // ...and the retry, which is the only primary action left, is still there.
    expect(retry).toContain('testID="button-retry-session"');
  });
});
