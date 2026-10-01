/*
 * "I stopped during registration, left, and was still able to open the app."
 *
 * Pins: where an unfinished customer is sent, in what order, from every way into the app; that
 * the screens resume rather than restart; and that typed-but-unsubmitted details survive.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('../secureStorage', () => ({ secureStore: { get: vi.fn(), set: vi.fn(), remove: vi.fn() } }));

import {
  mustLeaveForRegistration,
  normaliseOnboardingStep,
  registrationHref,
  registrationStop,
} from '../registrationGate';
import { DRAFT_MAX_AGE_MS, mergeDraft, readDraft, serialiseDraft } from '../onboardingDraft';

const done = { isVerified: true, onboardingStep: 'COMPLETE', pinReady: true, hasPin: true };
const read = (...parts: string[]) => readFileSync(join(import.meta.dirname, '..', '..', ...parts), 'utf8');

describe('registrationStop: where an unfinished customer resumes', () => {
  it('lets a fully registered customer in', () => {
    expect(registrationStop(done)).toBeNull();
  });

  it('email code first', () => {
    expect(registrationStop({ ...done, isVerified: false, onboardingStep: 'VERIFY' })).toBe('email');
  });

  it('the reported case: email verified, left at the phone code', () => {
    expect(registrationStop({ ...done, onboardingStep: 'VERIFY', pinReady: false, hasPin: false })).toBe('phone');
  });

  it('then the "About you" details — before the PIN, the order sign-up runs', () => {
    expect(registrationStop({ ...done, onboardingStep: 'PROFILE', pinReady: false, hasPin: false })).toBe('profile');
    expect(registrationStop({ ...done, onboardingStep: 'PERSONAL' })).toBe('profile');
    expect(registrationStop({ ...done, onboardingStep: 'ADDRESS' })).toBe('profile');
  });

  it('then the PIN', () => {
    expect(registrationStop({ ...done, pinReady: false, hasPin: false })).toBe('pin');
  });

  it('does not trap anyone on a response that carries no step at all', () => {
    expect(registrationStop({ pinReady: true })).toBeNull();
    expect(registrationStop(null)).toBeNull();
  });

  it('normalises legacy steps like the server', () => {
    expect(normaliseOnboardingStep('ADDRESS')).toBe('PROFILE');
    expect(normaliseOnboardingStep('nonsense')).toBe('ACCOUNT');
  });
});

describe('registrationHref', () => {
  it('resumes the code screens with a fresh code', () => {
    expect(registrationHref('phone', 'a@b.co')).toEqual({
      pathname: '/(auth)/otp',
      params: { email: 'a@b.co', channel: 'phone', resume: '1' },
    });
    expect(registrationHref('profile', 'a@b.co')).toBe('/onboarding/profile');
    expect(registrationHref('pin', 'a@b.co')).toBe('/(auth)/pin-setup?required=1');
  });
});

describe('mustLeaveForRegistration: no route into the app is left open', () => {
  it('sends an unfinished customer away from the tabs and any deep-linked screen', () => {
    for (const segment of ['(tabs)', 'send-external', 'transactions', 'card-detail', 'settings', 'kyc']) {
      expect(mustLeaveForRegistration('phone', segment), segment).toBe(true);
    }
  });

  it('leaves them on the registration screens and help', () => {
    for (const segment of ['(auth)', 'onboarding', 'support']) {
      expect(mustLeaveForRegistration('profile', segment), segment).toBe(false);
    }
  });

  it('BVN is not part of registration: the Verify screens are closed until registration is done', () => {
    for (const stop of ['email', 'phone', 'profile', 'pin'] as const) {
      expect(mustLeaveForRegistration(stop, 'kyc'), stop).toBe(true);
    }
  });

  it('does nothing once registration is complete', () => {
    expect(mustLeaveForRegistration(null, '(tabs)')).toBe(false);
  });
});

describe('the gate is wired into every way into the app', () => {
  it('cold start redirects to the stop, not the tabs', () => {
    const index = read('app', 'index.tsx');
    expect(index.indexOf('registrationStop(user)')).toBeLessThan(index.indexOf('<Redirect href="/(tabs)" />'));
  });

  it('the root layout watches every route', () => {
    expect(read('app', '_layout.tsx')).toContain('useRegistrationGate();');
    expect(read('hooks', 'useRegistrationGate.ts')).toContain('mustLeaveForRegistration(stop, first)');
  });

  it('the tabs send unfinished registration back before asking for the PIN', () => {
    const tabs = read('app', '(tabs)', '_layout.tsx');
    expect(tabs.indexOf('registrationHref(stop, user.email)')).toBeLessThan(tabs.indexOf('needsPinSetup(user)) return'));
  });

  it('the code screen sends a fresh code when resuming, and offers "finish later" instead of a dead back button', () => {
    const otp = read('app', '(auth)', 'otp.tsx');
    expect(otp).toContain("params.resume !== '1'");
    expect(otp).toContain('void handleResend();');
    expect(otp).toContain('Finish later?');
    expect(otp).toContain('await logout();');
  });

  it('the details screen sends a customer who still owes a code to that code', () => {
    const profile = read('app', 'onboarding', 'profile.tsx');
    expect(profile).toContain("step === 'ACCOUNT' || step === 'VERIFY'");
    expect(profile).toContain("registrationHref(emailVerified ? 'phone' : 'email'");
  });

  it('the details screen refreshes the user before moving on, or the gate would bounce them back', () => {
    const profile = read('app', 'onboarding', 'profile.tsx');
    const success = profile.slice(profile.indexOf('onSuccess: async'));
    expect(success.indexOf('await refreshUser()')).toBeLessThan(success.indexOf("router.replace('/(tabs)')"));
  });

  it('registration ends at "About you" — it never sends the customer into BVN', () => {
    const profile = read('app', 'onboarding', 'profile.tsx');
    const success = profile.slice(profile.indexOf('onSuccess: async'), profile.indexOf('onError:', profile.indexOf('onSuccess: async')));
    expect(success).not.toContain('/kyc');
    expect(success).not.toContain("pathname: '/onboarding/account'");
    expect(profile).not.toContain('Step 3 of 4');
    expect(read('app', 'onboarding', 'account.tsx')).not.toContain('Step 4 of 4');
  });

  it('no quick sign-in offer in the middle of registration', () => {
    expect(read('app', '(auth)', 'login.tsx')).toContain('if (!result.registrationPending) await offerQuickSignIn();');
  });
});

describe('typed details survive a lost connection or a closed app', () => {
  const now = 1_800_000_000_000;

  it('round-trips for the same account', () => {
    const raw = serialiseDraft('u1', { dateOfBirth: '2003-12-02', street: '5 Allen Avenue', state: 'Delta' }, now);
    expect(readDraft(raw, 'u1', now)).toEqual({ dateOfBirth: '2003-12-02', street: '5 Allen Avenue', state: 'Delta' });
  });

  it('is never offered to a different account on the same phone', () => {
    const raw = serialiseDraft('u1', { street: '5 Allen Avenue' }, now);
    expect(readDraft(raw, 'u2', now)).toBeNull();
  });

  it('expires, and survives corruption without throwing', () => {
    const raw = serialiseDraft('u1', { street: 'x' }, now);
    expect(readDraft(raw, 'u1', now + DRAFT_MAX_AGE_MS + 1)).toBeNull();
    expect(readDraft('{not json', 'u1', now)).toBeNull();
  });

  it('never overrides what the server already has', () => {
    const merged = mergeDraft(
      { dateOfBirth: '2000-01-01', street: '', state: 'Lagos', lga: '' },
      { dateOfBirth: '2003-12-02', street: '5 Allen Avenue', state: 'Delta', lga: 'Burutu' },
    );
    expect(merged.dateOfBirth).toBe('2000-01-01');
    expect(merged.street).toBe('5 Allen Avenue');
    expect(merged.state).toBe('Lagos');
    // Burutu is in Delta, not Lagos — it is dropped rather than paired with the wrong state.
    expect(merged.lga).toBeUndefined();
  });

  it('is kept in the secure store, not AsyncStorage', () => {
    const src = read('lib', 'onboardingDraft.ts');
    expect(src).toContain("from './secureStorage'");
    expect(src).not.toMatch(/import[^;]*async-storage/);
  });
});
