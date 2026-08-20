/**
 * Two credential-destroying bugs live here:
 *
 *   - a cold start with no network signed the customer out, because `initAuth`
 *     cleared the session from a bare `catch`;
 *   - a 429 or a 500 on the biometric login route deleted the stored token, so
 *     quick sign-in silently un-enrolled itself and never worked again.
 *
 * Both reduce to one question — has the server actually refused this credential? —
 * so that is what is tested.
 */
import { describe, expect, it } from 'vitest';

import {
  isSessionRejected,
  isTransportFailure,
  sessionEndedCode,
  shouldClearStoredSession,
  shouldForgetBiometricCredential,
  shouldForgetBiometricCredentialForStatus,
  transientFailureMessage,
} from '../authFailure';

/** Stands in for `ApiError`, which carries `status` and `code`. */
const apiError = (status: number, code?: string) => ({ status, code, message: 'x' });

describe('deciding whether the session is really gone', () => {
  it('treats a 401 as a rejected session', () => {
    expect(isSessionRejected(apiError(401))).toBe(true);
    expect(shouldClearStoredSession(apiError(401, 'SESSION_IDLE_EXPIRED'))).toBe(true);
  });

  it('keeps the session when the request never got an answer', () => {
    // The cold-start-on-the-underground case. A thrown TypeError from fetch has no
    // status at all, and the old bare catch treated it as a sign-out.
    expect(shouldClearStoredSession(new TypeError('Network request failed'))).toBe(false);
    expect(shouldClearStoredSession(undefined)).toBe(false);
    expect(shouldClearStoredSession(null)).toBe(false);
    expect(shouldClearStoredSession('boom')).toBe(false);
  });

  it('keeps the session when the server broke', () => {
    for (const status of [500, 502, 503, 504]) {
      expect(shouldClearStoredSession(apiError(status)), `${status}`).toBe(false);
    }
  });

  it('keeps the session when we are merely rate limited', () => {
    expect(shouldClearStoredSession(apiError(429))).toBe(false);
  });

  it('keeps the session on a 403, which is about permission and not identity', () => {
    // A suspension, a KYC tier or a step-up requirement. Dropping the customer at
    // the login screen for any of these would be wrong — they ARE signed in.
    expect(shouldClearStoredSession(apiError(403, 'ACCOUNT_SUSPENDED'))).toBe(false);
    expect(shouldClearStoredSession(apiError(403, 'STEP_UP_REQUIRED'))).toBe(false);
  });

  it('recognises a transport failure, and only that', () => {
    expect(isTransportFailure(new Error('offline'))).toBe(true);
    expect(isTransportFailure(apiError(500))).toBe(false);
  });
});

describe('deciding whether to forget the biometric credential', () => {
  it('forgets it when the server refuses it', () => {
    // Single-use and rotated on redemption: a refusal means this copy is spent or
    // was revoked by a credential change.
    expect(shouldForgetBiometricCredential(apiError(401))).toBe(true);
    expect(shouldForgetBiometricCredential(apiError(403))).toBe(true);
    expect(shouldForgetBiometricCredentialForStatus(401)).toBe(true);
    expect(shouldForgetBiometricCredentialForStatus(403)).toBe(true);
  });

  it('keeps it through a rate limit', () => {
    // The route is behind the auth limiter. Un-enrolling a device for trying twice
    // is the reported "biometric stopped working" bug.
    expect(shouldForgetBiometricCredential(apiError(429))).toBe(false);
    expect(shouldForgetBiometricCredentialForStatus(429)).toBe(false);
  });

  it('keeps it through a server fault or a deploy', () => {
    for (const status of [500, 502, 503, 504]) {
      expect(shouldForgetBiometricCredential(apiError(status)), `${status}`).toBe(false);
      expect(shouldForgetBiometricCredentialForStatus(status), `${status}`).toBe(false);
    }
  });

  it('keeps it when the request never arrived', () => {
    expect(shouldForgetBiometricCredential(new TypeError('Network request failed'))).toBe(false);
  });

  it('keeps it on a timeout or an early answer', () => {
    expect(shouldForgetBiometricCredentialForStatus(408)).toBe(false);
    expect(shouldForgetBiometricCredentialForStatus(425)).toBe(false);
  });
});

describe('explaining a failure that was not the customer’s fault', () => {
  it('names the connection when there was no answer', () => {
    expect(transientFailureMessage(new Error('offline'))).toContain('connection');
  });

  it('names the wait when rate limited', () => {
    expect(transientFailureMessage({ status: 429 })).toContain('Wait');
  });

  it('blames itself, not the customer, for a 5xx', () => {
    const message = transientFailureMessage({ status: 503 });
    expect(message).toContain('PulsePay');
    expect(message).not.toContain('sign in');
  });
});

describe('naming why a session ended', () => {
  it('reports a recognised code', () => {
    expect(sessionEndedCode({ status: 401, code: 'SESSION_IDLE_EXPIRED' })).toBe('SESSION_IDLE_EXPIRED');
    expect(sessionEndedCode({ status: 401, code: 'SESSION_EXPIRED' })).toBe('SESSION_EXPIRED');
  });

  it('reports nothing for an unrecognised code or a non-401', () => {
    expect(sessionEndedCode({ status: 401, code: 'WHATEVER' })).toBeNull();
    expect(sessionEndedCode({ status: 500, code: 'SESSION_EXPIRED' })).toBeNull();
  });
});
