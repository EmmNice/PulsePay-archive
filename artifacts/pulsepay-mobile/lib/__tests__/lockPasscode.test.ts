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
