import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const screen = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'pin-change.tsx'), 'utf8');
const menu = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'transaction-pin.tsx'), 'utf8');

describe('changing or resetting the transaction PIN, Kuda-style', () => {
  it('offers change and reset from the Transaction PIN page', () => {
    expect(menu).toContain("route: '/pin-change?mode=change'");
    expect(menu).toContain("route: '/pin-change?mode=reset'");
  });
  it('changes with the current PIN, an email code and an SMS code when SMS is connected', () => {
    expect(screen).toContain('await verifyPin(currentPin)');
    expect(screen).toContain("api.post<ChangeCodes>('/api/pin/change-codes', {})");
    expect(screen).toContain('oldPin: currentPin');
    expect(screen).toContain('codes?.smsRequired');
  });
  it('resets with an emailed code and shows a resend countdown', () => {
    expect(screen).toContain("'/api/pin/reset-request'");
    expect(screen).toContain("'/api/pin/reset-verify', { otp: emailCode, newPin }");
    expect(screen).toContain('Resending in');
    expect(screen).toContain('label="New Pin"');
    expect(screen).toContain('label="Confirm New Pin"');
  });
});
