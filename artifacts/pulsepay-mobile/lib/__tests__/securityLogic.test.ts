import { describe, expect, it } from 'vitest';
import {
  deviceIconName,
  deviceName,
  partitionSessions,
  securityPosture,
  validatePasswordChange,
  type SessionRow,
} from '../securityLogic';

const session = (over: Partial<SessionRow>): SessionRow => ({
  id: 1,
  deviceInfo: null,
  ipAddress: null,
  lastActive: null,
  createdAt: null,
  isCurrent: false,
  ...over,
});

describe('deviceName', () => {
  it('combines browser and OS when both are present', () => {
    expect(deviceName('Mozilla/5.0 (iPhone) Safari/604')).toBe('Safari on iPhone');
    expect(deviceName('Mozilla/5.0 (Windows NT) Chrome/120')).toBe('Chrome on Windows');
  });
  it('falls back to a single known part', () => {
    expect(deviceName('Android 14 something')).toBe('Android');
  });
  it('never invents a name', () => {
    expect(deviceName(null)).toBe('Unknown device');
    expect(deviceName('totally opaque agent')).toBe('Unknown device');
  });
});

describe('deviceIconName', () => {
  it('picks a phone, desktop or generic icon', () => {
    expect(deviceIconName('iPhone Safari')).toBe('smartphone');
    expect(deviceIconName('Android')).toBe('smartphone');
    expect(deviceIconName('Macintosh')).toBe('monitor');
    expect(deviceIconName('Windows')).toBe('monitor');
    expect(deviceIconName(null)).toBe('hard-drive');
  });
});

describe('partitionSessions', () => {
  it('separates the current session from the others', () => {
    const { current, others } = partitionSessions([
      session({ id: 1, isCurrent: true }),
      session({ id: 2 }),
      session({ id: 3 }),
    ]);
    expect(current?.id).toBe(1);
    expect(others.map((s) => s.id)).toEqual([2, 3]);
  });
  it('handles no current session', () => {
    const { current, others } = partitionSessions([session({ id: 2 }), session({ id: 3 })]);
    expect(current).toBeNull();
    expect(others).toHaveLength(2);
  });
});

describe('validatePasswordChange', () => {
  it('requires current password and an 8-char new password', () => {
    const v = validatePasswordChange({ currentPassword: '', newPassword: 'short', confirmPassword: 'short' });
    expect(v.valid).toBe(false);
    expect(v.errors.currentPassword).toBeDefined();
    expect(v.errors.newPassword).toBeDefined();
  });
  it('rejects reusing the current password', () => {
    const v = validatePasswordChange({ currentPassword: 'samepass1', newPassword: 'samepass1', confirmPassword: 'samepass1' });
    expect(v.errors.newPassword).toBeDefined();
  });
  it('requires the confirmation to match', () => {
    const v = validatePasswordChange({ currentPassword: 'old', newPassword: 'newpass12', confirmPassword: 'different' });
    expect(v.errors.confirmPassword).toBeDefined();
  });
  it('passes a well-formed change', () => {
    expect(validatePasswordChange({ currentPassword: 'oldpass12', newPassword: 'newpass34', confirmPassword: 'newpass34' }).valid).toBe(true);
  });
});

describe('securityPosture', () => {
  it('is secure only with a PIN and a verified tier', () => {
    expect(securityPosture(true, 1).secure).toBe(true);
    expect(securityPosture(true, 0).secure).toBe(false);
    expect(securityPosture(false, 2).secure).toBe(false);
  });
  it('prioritises the missing-PIN message', () => {
    expect(securityPosture(false, 2).message).toMatch(/transfer PIN/i);
    expect(securityPosture(true, 0).message).toMatch(/identity/i);
  });
});
