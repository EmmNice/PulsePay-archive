import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (relative: string) => readFileSync(join(__dirname, '..', '..', relative), 'utf8');

const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('a separate credential from quick sign-in', () => {
  const src = codeOnly(read('lib/biometricPinAuth.ts'));
  const loginSrc = codeOnly(read('lib/biometricLogin.ts'));

  it('uses its own Keychain key, distinct from the quick sign-in token', () => {
    expect(src).toContain('pulsepay_txn_biometric_token');
    expect(loginSrc).toContain('pulsepay_biometric_token');
    expect(src).not.toContain('"pulsepay_biometric_token"');
  });

  it('hits its own enrolment/authorise endpoints, not the login ones', () => {
    expect(src).toContain('/api/auth/biometric/pin/enroll');
    expect(src).toContain('/api/auth/biometric/pin/authorize');
    expect(src).toContain('/api/auth/biometric/pin/revoke');
    expect(src).not.toContain('/api/auth/biometric/login');
    expect(src).not.toContain('/api/auth/biometric/enroll"');
  });
});

describe('enrolling requires the real PIN, verified server-side', () => {
  const src = codeOnly(read('lib/biometricPinAuth.ts'));

  it('sends the PIN to the server rather than checking it in this module', () => {
    const fn = src.slice(src.indexOf('export async function enrollTxnBiometric'));
    const body = fn.slice(0, fn.indexOf('\nexport '));
    expect(body).toContain('/api/auth/biometric/pin/enroll');
    expect(body).toMatch(/\{\s*deviceId,\s*pin\s*\}/);
    expect(body).not.toMatch(/pin\s*===/);
  });

  it('never leaves a live server credential with no protected local copy', () => {
    const fn = src.slice(src.indexOf('export async function enrollTxnBiometric'));
    const body = fn.slice(0, fn.indexOf('\nexport '));
    expect(body).toContain('if (!stored)');
    expect(body).toContain('/api/auth/biometric/pin/revoke');
  });
});

describe('a failed authorisation forgets the credential', () => {
  const src = codeOnly(read('lib/biometricPinAuth.ts'));

  it('clears the local token on any server refusal, rather than retrying with it', () => {
    const fn = src.slice(src.indexOf('export async function attemptTxnBiometricAuthorization'));
    const body = fn.slice(0, fn.length);
    const catchBlock = body.slice(body.indexOf('} catch'));
    expect(catchBlock).toContain('clearTxnBiometric()');
  });

  it('persists the ROTATED token on success, or clears it if storage fails', () => {
    const fn = src.slice(src.indexOf('export async function attemptTxnBiometricAuthorization'));
    const tryBlock = fn.slice(fn.indexOf('try {'), fn.indexOf('} catch'));
    expect(tryBlock).toContain('storeToken(res.token)');
    expect(tryBlock).toContain('if (!stored) await clearTxnBiometric()');
  });
});

describe('availability checks never touch the secret token', () => {
  const src = codeOnly(read('lib/biometricPinAuth.ts'));

  it('checkTxnBiometricAvailability calls no storage read at all', () => {
    const fn = src.slice(
      src.indexOf('export async function checkTxnBiometricAvailability'),
      src.indexOf('export async function isTxnBiometricEnrolledHere'),
    );
    expect(fn).not.toContain('readToken');
    expect(fn).not.toContain('SecureStore');
  });

  it('isTxnBiometricEnrolledHere reads a plain preference flag, not the Keychain', () => {
    const fn = src.slice(
      src.indexOf('export async function isTxnBiometricEnrolledHere'),
      src.indexOf('export function txnBiometricLabel'),
    );
    expect(fn).toContain('preferenceStore.get');
    expect(fn).not.toContain('SecureStore');
  });

  it('only attemptTxnBiometricAuthorization can raise the OS prompt', () => {
    const callSites = [...src.matchAll(/readToken\(/g)];
    expect(callSites.length).toBe(2);
  });
});

describe('scope is a named, fixed set — mirroring the server', () => {
  const src = codeOnly(read('lib/biometricPinAuth.ts'));

  const SCOPES = [
    'transfer',
    'card_fund',
    'card_withdraw',
    'card_create',
    'card_reveal',
    'card_terminate',
    'voucher_purchase',
    'voucher_reveal',
  ];

  it('carries exactly the server scope set, and no more', () => {
    const union = src.slice(src.indexOf('export type TxnBiometricScope'));
    const declared = union.slice(0, union.indexOf(';'));
    for (const scope of SCOPES) {
      expect(declared, `missing ${scope}`).toContain(`"${scope}"`);
    }
    expect([...declared.matchAll(/"[a-z_]+"/g)]).toHaveLength(SCOPES.length);
  });
});

describe('the four money-out screens send a nonce, never a token, with the debit', () => {
  it('card-detail.tsx sends biometricAuthorization for fund, reveal and terminate', () => {
    const src = codeOnly(read('app/card-detail.tsx'));
    for (const call of ['/fund`', '/reveal`', 'api.delete(`/api/cards/${cardId}`']) {
      const at = src.indexOf(call);
      expect(at, `expected to find a call containing ${call}`).toBeGreaterThan(-1);
      const slice = src.slice(at, at + 300);
      expect(slice, call).toContain('biometricAuthorization');
    }
  });

  it('send-internal.tsx and send-external.tsx send biometricAuthorization on the transfer call', () => {
    for (const file of ['app/send-internal.tsx', 'app/send-external.tsx']) {
      const src = codeOnly(read(file));
      expect(src).toContain('biometricAuthorization');
      expect(src).toContain('biometricScope="transfer"');
      expect(src).toContain('onBiometricAuthorized=');
    }
  });

  it('card funding, reveal and termination are each scoped to their own action, not "transfer"', () => {
    const src = codeOnly(read('app/card-detail.tsx'));
    expect(src).toContain('biometricScope="card_fund"');
    expect(src).toContain('biometricScope="card_reveal"');
    expect(src).toContain('biometricScope="card_terminate"');
    expect(src).not.toContain('biometricScope="transfer"');
  });
});

describe('PinStepUp: biometric-first, PIN always reachable', () => {
  const src = codeOnly(read('components/PinStepUp.tsx'));

  it('renders nothing extra when the feature is unavailable — the keypad is unchanged', () => {
    expect(src).not.toMatch(/biometric\.state === 'unavailable'/);
  });

  it('the PIN pad is rendered unconditionally, never inside a biometric-only branch', () => {
    const padAt = src.indexOf('<PinKeypad');
    expect(padAt).toBeGreaterThan(-1);
    const before = src.slice(Math.max(0, padAt - 400), padAt);
    expect(before.trimEnd().endsWith('null}') || before.includes(') : null}')).toBe(true);
  });

  it('accepts an optional biometricScope, defaulting to no biometric UI at all', () => {
    expect(src).toContain('biometricScope?: TxnBiometricScope');
  });
});
