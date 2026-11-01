import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const store = new Map<string, string>();
vi.mock('../secureStorage', () => ({
  secureStore: {
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => { store.set(k, v); },
    remove: async (k: string) => { store.delete(k); },
  },
}));

const { checkAppPasscode, hasAppPasscode, passcodeProblem, setAppPasscode, resetPasscodeFailures } = await import('../appPasscode');
const gate = fs.readFileSync(path.join(__dirname, '..', '..', 'components', 'AppLockGate.tsx'), 'utf8');

describe('the lock screen never takes the transaction PIN', () => {
  it('opens with the app passcode, biometrics or the password', () => {
    expect(gate).not.toContain('verifyPin');
    expect(gate).toContain('checkAppPasscode(String(user.id), entered)');
    expect(gate).toContain('length={APP_PASSCODE_LENGTH}');
    expect(gate).toContain('Use password instead');
  });
});

describe('the app passcode', () => {
  it('is six digits and refuses the obvious ones', () => {
    expect(passcodeProblem('1234')).toMatch(/6 digits/);
    expect(passcodeProblem('111111')).toMatch(/same digit/);
    expect(passcodeProblem('123456')).toMatch(/straight run/);
    expect(passcodeProblem('482915')).toBeNull();
  });

  it('keeps only a hash, checks it, and stops after five misses until the password is used', async () => {
    store.clear();
    await setAppPasscode('u1', '482915');
    expect([...store.values()].join('')).not.toContain('482915');
    expect(await hasAppPasscode('u1')).toBe(true);
    expect(await hasAppPasscode('someone-else')).toBe(false);
    expect((await checkAppPasscode('u1', '482915')).ok).toBe(true);
    for (let i = 0; i < 4; i++) expect((await checkAppPasscode('u1', '000001')).ok).toBe(false);
    const fifth = await checkAppPasscode('u1', '000001');
    expect(fifth).toEqual({ ok: false, attemptsLeft: 0, disabled: true });
    expect((await checkAppPasscode('u1', '482915')).ok).toBe(false);
    await resetPasscodeFailures();
    expect((await checkAppPasscode('u1', '482915')).ok).toBe(true);
  });
});

describe('signing in is the unlock', () => {
  it('does not lock again straight after a password or biometric sign-in', () => {
    expect(gate).toContain('const sawSignedOut = useRef(false)');
    expect(gate).toMatch(/if \(sawSignedOut\.current\) \{[\s\S]*?void clearBackgroundedAt\(\);[\s\S]*?return;/);
  });
});

describe('passcode, biometrics and password are separate ways in', () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(__dirname, '..', '..', ...p), 'utf8');

  it('waits until it knows whether a passcode is set before choosing what to show', () => {
    expect(gate).toContain('useState<boolean | null>(null)');
    expect(gate).toContain('if (hasPin === null) return;');
    // Every new lock re-reads it, so a passcode set since the last lock is honoured.
    expect(gate).toMatch(/if \(!wasLocked\) \{[\s\S]*?setHasPasscode\(null\);/);
  });

  it('with a passcode, offers only the keypad: no biometric prompt, no password', () => {
    expect(gate).toMatch(/if \(hasPin\) \{\s*\/\/ Passcode only[^\n]*\n\s*setShowPasswordEntry\(false\);/);
    expect(gate).toContain('{showPasswordEntry && !passcodeOnly && (');
    expect(gate).toMatch(/\{!passcodeOnly && hasPin !== null && biometricEnabled && biometricAvailable/);
    expect(gate).toMatch(/\{!passcodeOnly && hasPin !== null && !showPasswordEntry && !busy && \(/);
  });

  it('five wrong passcodes sign out instead of opening a password field', () => {
    const disabled = gate.slice(gate.indexOf('if (result.disabled) {'), gate.indexOf("setError(`Incorrect passcode."));
    expect(disabled).toContain('await logout();');
    expect(disabled).toContain("router.replace('/(auth)/login');");
    expect(disabled).not.toContain('setShowPasswordEntry(true)');
  });

  it('biometrics still fall back to the password', () => {
    const bio = gate.slice(gate.indexOf('const tryBiometric'), gate.indexOf('const submitPin'));
    expect(bio).toContain('setShowPasswordEntry(true);');
  });

  it('setting a passcode switches biometric unlock off, and turning biometrics on removes the passcode', () => {
    const passcodeScreen = read('app', 'app-passcode.tsx');
    expect(passcodeScreen).toMatch(/await setAppPasscode\(userId, code\);\s*\/\/[^\n]*\n\s*if \(biometricEnabled\) await disableBiometric\(\);/);
    const security = read('app', 'security.tsx');
    expect(security).toMatch(/if \(value && passcodeOn\) \{[\s\S]*?await removeAppPasscode\(\);/);
  });
});
