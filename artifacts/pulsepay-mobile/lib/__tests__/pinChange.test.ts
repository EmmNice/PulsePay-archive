import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
const screen = read('app/pin-change.tsx');

describe('the transaction PIN is reset in one flow, like Kuda', () => {
  it('lets the customer choose SMS or email for the code', () => {
    expect(screen).toContain("'/api/pin/reset-options'");
    expect(screen).toContain("label: 'Send via SMS'");
    expect(screen).toContain("label: 'Send via Email'");
    expect(screen).toContain("api.post<{ masked?: string }>('/api/pin/reset-request', { via: how })");
  });
  it('then takes the code, the new PIN and a confirmation, and saves with the chosen channel', () => {
    expect(screen).toContain('label="Verification Code"');
    expect(screen).toContain('Resending in');
    expect(screen).toContain('label="New Pin"');
    expect(screen).toContain('label="Confirm New Pin"');
    expect(screen).toContain("'/api/pin/reset-verify', { otp: code, newPin, via }");
  });
  it('is the only PIN flow Security opens', () => {
    expect(read('app/security.tsx')).toContain("router.push(hasPin ? '/pin-change' : '/(auth)/pin-setup')");
    expect(fs.existsSync(path.join(__dirname, '..', '..', 'app', 'transaction-pin.tsx'))).toBe(false);
  });
});
