/**
 * Requests that must never be sent twice for one user action.
 *
 * ## The bug
 *
 * Biometric payment authorisation stopped working on every bill and every transfer. The
 * chain was:
 *
 *   1. `POST /api/auth/biometric/pin/authorize` redeems a single-use device token and
 *      returns its ROTATED replacement in the same response.
 *   2. It answers **401** on any refusal.
 *   3. The bearer-auth retry added in #326 replayed any 401 — refresh, then send again.
 *
 * So the first attempt spent the token, the retry arrived carrying a value the server had
 * already retired, and that second refusal was indistinguishable from "this credential is
 * revoked" — so the client called `clearTxnBiometric()` and un-enrolled the device. The
 * customer passed Face ID, the payment was refused, and afterwards the Face ID button
 * stopped appearing at all.
 *
 * Money endpoints are safe to replay because they carry an idempotency key. A rotating
 * credential cannot be given one — the value changing on every use IS the mechanism — so
 * the only correct answer is not to replay it.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { isReplayable, isSessionLevelRejection } from '../replayPolicy';

describe('isReplayable', () => {
  it('refuses to replay the biometric payment authorisation', () => {
    // The endpoint that broke. It rotates the token it redeems.
    expect(isReplayable('/api/auth/biometric/pin/authorize')).toBe(false);
  });

  it('refuses to replay every other single-use credential redemption', () => {
    expect(isReplayable('/api/auth/biometric/login')).toBe(false);
    expect(isReplayable('/api/auth/webauthn/authorize/verify')).toBe(false);
    // Presenting a spent refresh token revokes the entire family — the worst possible
    // outcome of a retry.
    expect(isReplayable('/api/auth/refresh')).toBe(false);
    expect(isReplayable('/api/auth/token')).toBe(false);
  });

  it('still replays money requests, which carry an idempotency key', () => {
    /*
     * These are the requests the retry exists for. Removing the retry from them would
     * reintroduce the problem it was added to solve — a payment failing on a stale access
     * token when a refresh would have fixed it.
     */
    for (const path of [
      '/api/cable/pay',
      '/api/electricity/pay',
      '/api/airtime/topup',
      '/api/data/topup',
      '/api/transactions/send',
    ]) {
      expect(isReplayable(path), path).toBe(true);
    }
  });

  it('still replays ordinary reads', () => {
    expect(isReplayable('/api/wallet')).toBe(true);
    expect(isReplayable('/api/auth/me')).toBe(true);
    expect(isReplayable('/api/bills/catalogue?kind=cable')).toBe(true);
  });

  it('ignores a query string, so one cannot smuggle a request past the check', () => {
    expect(isReplayable('/api/auth/biometric/pin/authorize?retry=1')).toBe(false);
    expect(isReplayable('/api/auth/refresh?x=y')).toBe(false);
  });
});

describe('isSessionLevelRejection', () => {
  it('recognises a session/token rejection', () => {
    for (const code of ['ACCESS_TOKEN_EXPIRED', 'ACCESS_TOKEN_INVALID', 'SESSION_REVOKED']) {
      expect(isSessionLevelRejection({ status: 401, code }), code).toBe(true);
    }
  });

  it('does NOT treat a credential refusal as one', () => {
    // A bare 401 with no code is the server refusing the credential presented. That still
    // un-enrols — the conservative direction.
    expect(isSessionLevelRejection({ status: 401 })).toBe(false);
    expect(isSessionLevelRejection({ status: 401, code: 'WRONG_PIN' })).toBe(false);
  });

  it('survives junk without throwing', () => {
    for (const junk of [null, undefined, 'nope', 42, []]) {
      expect(() => isSessionLevelRejection(junk)).not.toThrow();
      expect(isSessionLevelRejection(junk)).toBe(false);
    }
  });
});

describe('the retry is gated on it', () => {
  const api = readFileSync(join(import.meta.dirname, '..', 'api.ts'), 'utf8');

  it('checks isReplayable before re-sending', () => {
    expect(api).toContain('if (refreshed && isReplayable(path))');
  });

  it('still refreshes even when it will not retry', () => {
    /*
     * The refresh is still worth doing: it repairs the access token so the NEXT request
     * works. Only the replay is unsafe. Ordering matters — `refreshBearerTokens()` is
     * called before the replayability check, not inside it.
     */
    const block = api.slice(api.indexOf('if (shouldAttemptRefresh('), api.indexOf('throw errorFrom(response.status'));
    expect(block.indexOf('await refreshBearerTokens()')).toBeLessThan(block.indexOf('isReplayable(path)'));
  });
});

describe('a session-level 401 no longer destroys the biometric enrolment', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'biometricPinAuth.ts'), 'utf8');

  it('distinguishes a session rejection from a credential refusal', () => {
    /*
     * A 401 carrying `ACCESS_TOKEN_EXPIRED` says nothing about the biometric credential.
     * Treating it as a revocation un-enrols the device for a transient auth problem, and
     * the customer is never told why Face ID switched itself off.
     */
    expect(src).toContain('isSessionLevelRejection(err)');
    for (const code of ['ACCESS_TOKEN_EXPIRED', 'ACCESS_TOKEN_INVALID', 'SESSION_REVOKED']) {
      expect(src, code).toContain(code);
    }
  });

  it('returns without clearing when the refusal was about the session', () => {
    const guard = src.slice(src.indexOf('if (isSessionLevelRejection(err))'));
    const clearAt = guard.indexOf('clearTxnBiometric()');
    const returnAt = guard.indexOf('return { ok: false');
    // The early return must come BEFORE the clear, or the guard does nothing.
    expect(returnAt).toBeLessThan(clearAt);
  });

  it('still un-enrols on an unrecognised refusal', () => {
    // Conservative direction: only the named session codes are spared. Anything else is
    // still treated as a dead credential, exactly as before.
    expect(src).toContain('await clearTxnBiometric();');
  });
});

describe('the server persists the grant before returning the nonce', () => {
  const localAuth = readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'api-server', 'src', 'localAuth.ts'),
    'utf8',
  );
  /*
   * The whole handler, not up to the log call — `res.json` comes AFTER
   * `logSecurityEvent`, so slicing at the log excluded the response and the ordering
   * assertion below compared against -1.
   */
  const start = localAuth.indexOf('app.post("/api/auth/biometric/pin/authorize"');
  const route = localAuth.slice(start, localAuth.indexOf('app.post("/api/auth/biometric/pin/revoke"', start));

  it('saves the session after minting the grant', () => {
    /*
     * The grant lives on the session and the session is written to Postgres. Returning the
     * nonce first and letting express-session flush afterwards is a race the client is well
     * placed to win — it fires the debit immediately, and a debit that loads the session
     * before the write lands finds no grant and refuses the payment.
     */
    expect(route).toContain('issueTxnBiometricGrant(');
    expect(route).toContain('const grantSaved = await saveSession(req)');
  });

  it('saves BEFORE responding, not after', () => {
    expect(route.indexOf('const grantSaved = await saveSession(req)')).toBeLessThan(
      route.indexOf('res.json({'),
    );
  });

  it('answers 503 rather than a nonce whose grant was never stored', () => {
    // A nonce with no grant behind it is a promise the next request cannot keep.
    expect(route).toContain('503');
  });
});
