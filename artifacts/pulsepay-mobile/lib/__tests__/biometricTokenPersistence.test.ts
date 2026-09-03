/**
 * Quick sign-in must not un-enrol itself on the login that uses it.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE BUG
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported from a device: "when I put biometric and log out, when I sign in again it
 * disappears." Traced to token ROTATION. Biometric login reads the stored token (an OS
 * auth prompt), the server consumes it and returns a rotated replacement, and the client
 * must write that replacement back — behind the same `requireAuthentication` keystore gate.
 *
 * On Android that write is a keystore encrypt against the just-authenticated key, and a
 * write issued immediately after the read can fail transiently ("keystore busy"). The old
 * code treated any write failure as un-enrolment: it called `clearBiometricToken()`, so
 * the credential vanished on the very login that used it.
 *
 * `biometricLogin.ts` imports expo-secure-store and react-native, so it cannot run under
 * vitest — asserted against the source, which is this package's convention for native
 * modules (see biometricLoginDisplay.test.ts).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const raw = fs.readFileSync(path.resolve(__dirname, '../biometricLogin.ts'), 'utf8');
// Strip comments before slicing: the function's own docblock names `clearBiometricToken`,
// which would otherwise be found before the actual call and defeat the ordering check.
const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const store = (() => {
  const at = src.indexOf('export async function storeBiometricToken');
  const next = src.indexOf('\nexport ', at + 1);
  return src.slice(at, next > -1 ? next : undefined);
})();

describe('storeBiometricToken resilience', () => {
  it('retries the write before giving up', () => {
    // A loop of two attempts, with a pause between them, is the whole fix.
    expect(store).toMatch(/attempt < 2|attempt \+= 1|for \(let attempt/);
    expect(store).toMatch(/setTimeout/);
  });

  it('only un-enrols after the retry also fails, not on the first failure', () => {
    /*
     * The clear must be gated behind the final attempt. If `clearBiometricToken()` can run
     * on the first failure, the retry is cosmetic and the disappearance survives.
     */
    const clearAt = store.indexOf('clearBiometricToken');
    const firstAttemptGuard = store.indexOf('attempt === 0');
    expect(clearAt).toBeGreaterThan(-1);
    expect(firstAttemptGuard).toBeGreaterThan(-1);
    expect(clearAt).toBeGreaterThan(firstAttemptGuard);
  });

  it('still writes the token behind the OS authentication gate', () => {
    // The retry must not have quietly dropped the security property to dodge the failure.
    expect(store).toMatch(/requireAuthentication:\s*true/);
    expect(store).toMatch(/WHEN_UNLOCKED_THIS_DEVICE_ONLY/);
  });

  it('never stores the token without authentication as a fallback', () => {
    // A token readable without auth is a password-equivalent at rest — worse than no feature.
    expect(store).not.toMatch(/requireAuthentication:\s*false/);
  });
});
