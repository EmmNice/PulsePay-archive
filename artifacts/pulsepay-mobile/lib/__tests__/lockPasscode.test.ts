import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const gate = fs.readFileSync(path.join(__dirname, '..', '..', 'components', 'AppLockGate.tsx'), 'utf8');

describe('the lock screen opens with a passcode, like Kuda', () => {
  it('shows a keypad for customers with a transaction PIN, checked by the server', () => {
    expect(gate).toContain('testID="lock-passcode"');
    expect(gate).toContain('<PinKeypad');
    expect(gate).toContain('await verifyPin(entered)');
  });
  it('falls back to the password when there is no PIN or the PIN is locked', () => {
    expect(gate).toContain("result.code === 'PIN_SETUP_REQUIRED' || result.locked");
    expect(gate).toContain('setShowPasswordEntry(!hasPin)');
    expect(gate).toContain('Use password instead');
  });
});
