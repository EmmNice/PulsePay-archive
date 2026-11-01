import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  fieldError,
  normaliseSignupPhone,
  passwordChecks,
  placeServerError,
  SIGNUP_STEPS,
  stepErrors,
  type SignupDraft,
} from '../signupValidation';

const ok: SignupDraft = {
  firstName: 'Ada',
  middleName: '',
  lastName: "O'Neil-Okafor",
  email: 'ada@example.com',
  phone: '0801 234 5678',
  password: 'kolanut2026',
  confirmPassword: 'kolanut2026',
  termsAccepted: true,
};

describe('phone numbers, the same rule as the server', () => {
  it.each([
    ['08012345678', '08012345678'],
    ['+234 801 234 5678', '08012345678'],
    ['2340 801 234 5678', '08012345678'],
    ['8012345678', '08012345678'],
  ])('%s → %s', (raw, want) => expect(normaliseSignupPhone(raw)).toBe(want));

  it.each(['0801', '06012345678', '12345678901', ''])('rejects %s', (raw) => {
    expect(normaliseSignupPhone(raw)).toBeNull();
  });
});

describe('each step checks only its own fields', () => {
  it('a complete draft passes every step', () => {
    for (let i = 0; i < SIGNUP_STEPS.length; i++) expect(stepErrors(i, ok)).toEqual({});
  });

  it('step one asks for both names, and the middle name is optional', () => {
    const e = stepErrors(0, { ...ok, firstName: ' ', lastName: '' });
    expect(Object.keys(e).sort()).toEqual(['firstName', 'lastName']);
    expect(fieldError('middleName', ok)).toBeUndefined();
    expect(fieldError('firstName', { ...ok, firstName: 'A1' })).toMatch(/letters only/);
  });

  it('step two catches a bad email and a bad phone, nothing else', () => {
    const e = stepErrors(1, { ...ok, email: 'ada@', phone: '0801', password: '' });
    expect(Object.keys(e).sort()).toEqual(['email', 'phone']);
  });

  it('step three needs the password rules, a match and the terms', () => {
    const e = stepErrors(2, { ...ok, password: 'short', confirmPassword: 'other', termsAccepted: false });
    expect(Object.keys(e).sort()).toEqual(['confirmPassword', 'password', 'termsAccepted']);
  });
});

describe('the password checklist', () => {
  it('ticks each server rule as it is met', () => {
    expect(passwordChecks('abc').map((c) => c.met)).toEqual([false, true, false]);
    expect(passwordChecks('abcdefg1').every((c) => c.met)).toBe(true);
    expect(passwordChecks('12345678').map((c) => c.met)).toEqual([true, false, true]);
  });
});

describe('server refusals go back to the field they are about', () => {
  it('an email in use goes to the email field with a way to sign in', () => {
    const placed = placeServerError(undefined, 409, 'An account with this email already exists');
    expect(placed).toMatchObject({ step: 1, field: 'email', emailTaken: true });
  });
  it('a phone the server rejects goes to the phone field', () => {
    expect(placeServerError('PHONE_INVALID', 400, 'bad')).toMatchObject({ step: 1, field: 'phone' });
  });
  it('anything else is shown on the last step', () => {
    expect(placeServerError(undefined, 503, 'Try again')).toEqual({ step: 2, message: 'Try again' });
  });
});

describe('the sign-up screen', () => {
  const screen = fs.readFileSync(path.join(process.cwd(), 'app/(auth)/signup.tsx'), 'utf8');

  it('is three steps with a progress bar and a step count', () => {
    expect(screen).toContain('SIGNUP_STEPS.map');
    expect(screen).toContain('Step {step + 1} of {SIGNUP_STEPS.length}');
    expect(screen).toContain('accessibilityRole="progressbar"');
  });

  it('shows errors under the fields and a live password checklist', () => {
    expect(screen).toContain('error={errors.email}');
    expect(screen).toContain('error={errors.password}');
    expect(screen).toContain('testID="password-checklist"');
  });

  it('gives the phone the hints it needs for autofill and the keyboard', () => {
    expect(screen).toContain('autoComplete="given-name"');
    expect(screen).toContain('autoComplete="family-name"');
    expect(screen).toContain('autoComplete="new-password"');
    expect(screen).toContain('textContentType="newPassword"');
    expect(screen).toContain('returnKeyType="next"');
  });

  it('marks the terms box as a checkbox for screen readers', () => {
    expect(screen).toContain('accessibilityRole="checkbox"');
    expect(screen).toContain('accessibilityState={{ checked: draft.termsAccepted }}');
  });

  it('sends the phone in the shape the server stores', () => {
    expect(screen).toContain('normaliseSignupPhone(draft.phone)');
  });
});

describe('the login screen', () => {
  const screen = fs.readFileSync(path.join(process.cwd(), 'app/(auth)/login.tsx'), 'utf8');

  it('checks the email and password under each field before sending', () => {
    expect(screen).toContain('error={fieldErrors.email}');
    expect(screen).toContain('error={fieldErrors.password}');
    expect(screen).toContain('isPlausibleEmail(email)');
  });

  it('works with password managers and submits from the keyboard', () => {
    expect(screen).toContain('textContentType="username"');
    expect(screen).toContain('textContentType="password"');
    expect(screen).toContain('returnKeyType="go"');
  });
});
