// A transaction PIN is created at the customer's first transaction, not during registration.
// Shared transaction confirmation components detect that no usable PIN exists and offer setup
// before money can move; the server remains the authoritative final gate.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { needsPinSetup } from '../pinSetupGate';

const read = (rel: string) => readFileSync(join(__dirname, '..', '..', rel), 'utf8');

describe('who needs a transaction PIN', () => {
  it('recognises a customer with no PIN', () => {
    expect(needsPinSetup({ hasPin: false, pinReady: false })).toBe(true);
  });

  it('recognises a forced reset even while the old hash remains', () => {
    expect(needsPinSetup({ hasPin: true, pinReady: false })).toBe(true);
  });

  it('accepts a ready PIN and supports older API responses', () => {
    expect(needsPinSetup({ hasPin: true, pinReady: true })).toBe(false);
    expect(needsPinSetup({ hasPin: false })).toBe(true);
    expect(needsPinSetup({ hasPin: true })).toBe(false);
  });

  it('does not trap anyone when PIN state is absent', () => {
    expect(needsPinSetup({})).toBe(false);
    expect(needsPinSetup(null)).toBe(false);
  });
});

describe('setup appears at transaction intent, not registration', () => {
  const tabs = read('app/(tabs)/_layout.tsx');
  const checkout = read('components/CheckoutSheet.tsx');
  const stepUp = read('components/PinStepUp.tsx');

  it('allows a registered customer into the app without a PIN', () => {
    expect(tabs).not.toContain('needsPinSetup');
    expect(tabs).not.toContain('pin-setup');
  });

  it('hands the first CheckoutSheet transaction to PIN setup', () => {
    expect(checkout).toContain('if (needsPinSetup(user))');
    expect(checkout).toContain("pathname: '/(auth)/pin-setup'");
    expect(checkout).toContain("returnToTransaction: '1'");
    expect(checkout.indexOf('needsPinSetup(user)')).toBeLessThan(checkout.indexOf("setMode('pin')"));
  });

  it('shows setup before PinStepUp mounts biometric authorisation', () => {
    expect(stepUp).toContain('if (!needsPinSetup(user)) return <ReadyPinStepUp');
    expect(stepUp).toContain('Create your transaction PIN');
    expect(stepUp).toContain("pathname: '/(auth)/pin-setup'");
    expect(stepUp).toContain("returnToTransaction: '1'");
  });
  it('returns to the pending transaction after setup instead of discarding it', () => {
    const setup = read('app/(auth)/pin-setup.tsx');
    const done = read('app/(auth)/pin-done.tsx');
    expect(setup).toContain("returnToTransaction: params.returnToTransaction === '1' ? '1' : '0'");
    expect(done).toContain("returnToTransaction ? router.back() : router.replace('/(tabs)')");
    expect(done).toContain('Continue transaction');
  });
});

describe('the setup screen', () => {
  const screen = read('app/(auth)/pin-setup.tsx');

  it('asks for the account password before a first PIN', () => {
    expect(screen).toContain("const firstStep: Step = isReset ? 'resetCode' : isChange ? 'current' : 'password';");
    expect(screen).toContain('...(password ? { password } : {})');
  });

  it('handles password refusals and preserves a confirmed PIN when proof is requested', () => {
    expect(screen).toContain("err.code === 'PASSWORD_REQUIRED'");
    expect(screen).toContain("err.code === 'WRONG_PASSWORD'");
    expect(screen).toContain('setPendingPin(pinToKeep)');
  });

  it('refreshes PIN state before leaving setup', () => {
    const submitAt = screen.indexOf("api.post<PinSetResponse>('/api/user/pin/set'");
    const refreshAt = screen.indexOf('await refreshUser();', submitAt);
    const leaveAt = screen.indexOf("pathname: '/(auth)/pin-done'", submitAt);
    expect(refreshAt).toBeGreaterThan(submitAt);
    expect(refreshAt).toBeLessThan(leaveAt);
  });
});

describe('changing or resetting the PIN proves it is the customer', () => {
  const pinScreen = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'app', '(auth)', 'pin-setup.tsx'), 'utf8');
  it('asks for an email code and an SMS code to change the PIN', () => {
    expect(pinScreen).toContain("api.post<ChangeCodes>('/api/pin/change-codes', {})");
    expect(pinScreen).toContain('oldPin: currentPin, emailCode');
    expect(pinScreen).toContain('codes?.smsRequired');
  });
  it('resets a forgotten PIN with an emailed code', () => {
    expect(pinScreen).toContain("api.post<{ maskedEmail?: string }>('/api/pin/reset-request', {})");
    expect(pinScreen).toContain("'/api/pin/reset-verify', { otp: emailCode, newPin: pin }");
  });
});
