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

function apiError(status: number, code?: string) {
  return { status, code, data: code ? { code } : {} };
}

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8').replace(/\r\n/g, '\n');
}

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
    expect(isStepUpRequired(apiError(401, STEP_UP_REQUIRED_CODE))).toBe(true);
  });

  it('also recognises it at 403, which older clients were written against', () => {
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
    const initAuth = authContext.slice(
      authContext.indexOf('const initAuth ='),
      authContext.indexOf('const retrySessionCheck'),
    );
    expect(initAuth).not.toBe('');
    const clearIdx = initAuth.indexOf('await clearSession();');
    const failedIdx = initAuth.indexOf('setSessionCheckFailed(true)');
    expect(clearIdx).toBeGreaterThan(-1);
    expect(failedIdx).toBeGreaterThan(clearIdx);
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
    const retryAt = index.indexOf('sessionCheckFailed && !user');
    const redirectAt = index.indexOf("if (!user) return <Redirect href=\"/(auth)/login\" />");
    expect(retryAt).toBeGreaterThan(-1);
    expect(redirectAt).toBeGreaterThan(-1);
    expect(retryAt).toBeLessThan(redirectAt);
  });

  it('still redirects a genuinely signed-out customer to login', () => {
    expect(index).toContain("if (!user) return <Redirect href=\"/(auth)/login\" />");
  });

  it('does not offer signing in again at all', () => {
    const retry = index.slice(index.indexOf('function ConnectionRetry'));
    expect(retry).not.toBe('');
    expect(retry).not.toContain("router.replace('/(auth)/login')");
    expect(retry).not.toContain('Sign in instead');
    expect(retry).toContain('testID="button-retry-session"');
  });
});
