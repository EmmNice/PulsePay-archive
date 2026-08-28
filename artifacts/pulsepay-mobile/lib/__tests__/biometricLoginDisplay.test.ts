/**
 * The pure display helpers for biometric quick sign-in.
 *
 * They live in their own module precisely so this file can exist:
 * `lib/biometricLogin.ts` needs `expo-secure-store` and `react-native`, and React
 * Native ships Flow-typed source a plain bundler cannot parse — the same
 * constraint that split `lockPolicy.ts` out of `appLock.ts`.
 *
 * What is tested here is the part a customer reads, and it matters: the masked
 * address is the only confirmation of WHICH account is about to be signed into.
 */
import { describe, expect, it } from 'vitest';
import { biometricLabel, maskEmailForDisplay } from '../biometricLoginDisplay';

describe('maskEmailForDisplay', () => {
  it('keeps the first character and the whole domain', () => {
    /*
     * Enough to recognise your own address, not enough for a bystander to learn
     * somebody's email off a lock screen. The domain stays because that is what
     * distinguishes a personal account from a work one at a glance.
     */
    expect(maskEmailForDisplay('adebayo@example.com')).toBe('a•••@example.com');
  });

  it('handles a single-character local part without revealing it twice', () => {
    expect(maskEmailForDisplay('a@example.com')).toBe('a•••@example.com');
  });

  it('returns non-addresses unchanged rather than mangling them', () => {
    // Defensive: the hint is written from whatever the server called `email`.
    expect(maskEmailForDisplay('not-an-email')).toBe('not-an-email');
    expect(maskEmailForDisplay('')).toBe('');
  });

  it('treats null and undefined as empty', () => {
    expect(maskEmailForDisplay(null)).toBe('');
    expect(maskEmailForDisplay(undefined)).toBe('');
  });

  it('trims surrounding whitespace', () => {
    expect(maskEmailForDisplay('  adebayo@example.com  ')).toBe('a•••@example.com');
  });

  it('never returns the full local part', () => {
    const masked = maskEmailForDisplay('verylongaddress@example.com');
    expect(masked).not.toContain('verylongaddress');
  });
});

describe('biometricLabel', () => {
  /*
   * The button has to name what the customer will actually be shown by the OS.
   * "Sign in with biometrics" next to a Face ID sheet is the kind of mismatch that
   * makes people hesitate over an authentication prompt.
   */
  it('uses Apple’s names on iOS', () => {
    expect(biometricLabel('face', 'ios')).toBe('Face ID');
    expect(biometricLabel('fingerprint', 'ios')).toBe('Touch ID');
  });

  it('uses generic names on Android, which has no single brand', () => {
    expect(biometricLabel('face', 'android')).toBe('face unlock');
    expect(biometricLabel('fingerprint', 'android')).toBe('fingerprint');
  });

  it('names iris the same on both platforms', () => {
    expect(biometricLabel('iris', 'ios')).toBe('iris unlock');
    expect(biometricLabel('iris', 'android')).toBe('iris unlock');
  });

  it('falls back to a generic term when the OS does not say which', () => {
    expect(biometricLabel('unknown', 'ios')).toBe('biometrics');
    expect(biometricLabel('unknown', 'android')).toBe('biometrics');
  });

  it('never returns an empty string', () => {
    for (const kind of ['face', 'fingerprint', 'iris', 'unknown'] as const) {
      for (const os of ['ios', 'android'] as const) {
        expect(biometricLabel(kind, os).length).toBeGreaterThan(0);
      }
    }
  });
});
