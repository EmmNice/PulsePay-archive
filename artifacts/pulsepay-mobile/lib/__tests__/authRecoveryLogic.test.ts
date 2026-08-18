import { describe, expect, it } from 'vitest';
import {
  isValidEmail,
  normaliseResetToken,
  validateResetPassword,
} from '../authRecoveryLogic';

describe('isValidEmail', () => {
  it('accepts well-formed addresses', () => {
    expect(isValidEmail('ada@pulsepay.com.ng')).toBe(true);
    expect(isValidEmail('  a.b@x.co  ')).toBe(true);
  });
  it('rejects malformed ones', () => {
    for (const bad of ['', 'nope', 'a@b', 'a b@c.com', '@x.com', 'a@.com']) {
      expect(isValidEmail(bad), bad).toBe(false);
    }
  });
});

describe('validateResetPassword', () => {
  it('requires at least 8 characters', () => {
    const v = validateResetPassword({ newPassword: 'short', confirmPassword: 'short' });
    expect(v.valid).toBe(false);
    expect(v.errors.newPassword).toBeDefined();
  });
  it('requires the confirmation to match', () => {
    const v = validateResetPassword({ newPassword: 'longenough1', confirmPassword: 'different1' });
    expect(v.errors.confirmPassword).toBeDefined();
  });
  it('passes a valid, matching password', () => {
    expect(validateResetPassword({ newPassword: 'longenough1', confirmPassword: 'longenough1' }).valid).toBe(true);
  });
});

describe('normaliseResetToken', () => {
  it('trims a string token', () => {
    expect(normaliseResetToken('  abc123 ')).toBe('abc123');
  });
  it('takes the first element of an array (expo-router repeats)', () => {
    expect(normaliseResetToken(['tok', 'other'])).toBe('tok');
  });
  it('returns empty for missing/invalid input', () => {
    expect(normaliseResetToken(undefined)).toBe('');
    expect(normaliseResetToken(null)).toBe('');
    expect(normaliseResetToken(123)).toBe('');
  });
});
