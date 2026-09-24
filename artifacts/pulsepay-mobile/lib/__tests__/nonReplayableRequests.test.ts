import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { isReplayable, isSessionLevelRejection } from '../replayPolicy';

describe('isReplayable', () => {
  it('refuses to replay the biometric payment authorisation', () => {
    expect(isReplayable('/api/auth/biometric/pin/authorize')).toBe(false);
  });

  it('refuses to replay every other single-use credential redemption', () => {
    expect(isReplayable('/api/auth/biometric/login')).toBe(false);
    expect(isReplayable('/api/auth/webauthn/authorize/verify')).toBe(false);
    expect(isReplayable('/api/auth/refresh')).toBe(false);
    expect(isReplayable('/api/auth/token')).toBe(false);
  });

  it('still replays money requests, which carry an idempotency key', () => {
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
    const block = api.slice(api.indexOf('if (shouldAttemptRefresh('), api.indexOf('throw errorFrom(response.status'));
    expect(block.indexOf('await refreshBearerTokens()')).toBeLessThan(block.indexOf('isReplayable(path)'));
  });
});

describe('a session-level 401 no longer destroys the biometric enrolment', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'biometricPinAuth.ts'), 'utf8');

  it('distinguishes a session rejection from a credential refusal', () => {
    expect(src).toContain('isSessionLevelRejection(err)');
    for (const code of ['ACCESS_TOKEN_EXPIRED', 'ACCESS_TOKEN_INVALID', 'SESSION_REVOKED']) {
      expect(src, code).toContain(code);
    }
  });

  it('returns without clearing when the refusal was about the session', () => {
    const guard = src.slice(src.indexOf('if (isSessionLevelRejection(err))'));
    const clearAt = guard.indexOf('clearTxnBiometric()');
    const returnAt = guard.indexOf('return { ok: false');
    expect(returnAt).toBeLessThan(clearAt);
  });

  it('still un-enrols on an unrecognised refusal', () => {
    expect(src).toContain('await clearTxnBiometric();');
  });
});

describe('the server persists the grant before returning the nonce', () => {
  const localAuth = readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'api-server', 'src', 'localAuth.ts'),
    'utf8',
  );
  const start = localAuth.indexOf('app.post("/api/auth/biometric/pin/authorize"');
  const route = localAuth.slice(start, localAuth.indexOf('app.post("/api/auth/biometric/pin/revoke"', start));

  it('saves the session after minting the grant', () => {
    expect(route).toContain('issueTxnBiometricGrant(');
    expect(route).toContain('const grantSaved = await saveSession(req)');
  });

  it('saves BEFORE responding, not after', () => {
    expect(route.indexOf('const grantSaved = await saveSession(req)')).toBeLessThan(
      route.indexOf('res.json({'),
    );
  });

  it('answers 503 rather than a nonce whose grant was never stored', () => {
    expect(route).toContain('503');
  });
});
