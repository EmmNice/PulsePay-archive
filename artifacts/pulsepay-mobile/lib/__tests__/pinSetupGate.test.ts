// A customer cannot use the app until their transaction PIN is set.
//
// ## What this is defending
//
// Reported by the owner: leave sign-up before choosing a PIN, sign in later, and the app opens as
// normal. No money could move — the server refuses every payment from an account with no PIN — but
// nothing sent the customer back to finish, so they discovered it at the last step of their first
// payment. And setting that first PIN needed only the session, which was the real hole: anyone holding
// an open session on such an account could choose the PIN and then pass the gate meant to stop them.
//
// Mobile now (1) sends every signed-in customer without a usable PIN to set one before anything else,
// and (2) asks for the account password when setting one, matching the server.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { needsPinSetup, PIN_SETUP_REQUIRED_HREF } from '../pinSetupGate';

const read = (rel: string) => readFileSync(join(__dirname, '..', '..', rel), 'utf8');

describe('who must set a PIN first', () => {
  it('a customer with no PIN', () => {
    expect(needsPinSetup({ hasPin: false, pinReady: false })).toBe(true);
  });

  it('a customer whose PIN was cleared by a forced reset', () => {
    // pinReady is false while a reset is pending, even if the old hash is still on file.
    expect(needsPinSetup({ hasPin: true, pinReady: false })).toBe(true);
  });

  it('not a customer whose PIN is ready', () => {
    expect(needsPinSetup({ hasPin: true, pinReady: true })).toBe(false);
  });

  it('falls back to hasPin when an older server sends only that', () => {
    expect(needsPinSetup({ hasPin: false })).toBe(true);
    expect(needsPinSetup({ hasPin: true })).toBe(false);
  });

  it('does not trap anyone when neither field is present, or nobody is signed in', () => {
    // The server still refuses the payment; locking someone out on missing data would be worse.
    expect(needsPinSetup({})).toBe(false);
    expect(needsPinSetup(null)).toBe(false);
    expect(needsPinSetup(undefined)).toBe(false);
  });
});

describe('the gate sits where every route into the app passes', () => {
  const tabs = read('app/(tabs)/_layout.tsx');

  it('the tab layout redirects to PIN setup', () => {
    expect(tabs).toContain('if (needsPinSetup(user)) return <Redirect href={PIN_SETUP_REQUIRED_HREF} />;');
  });

  it('the redirect marks setup as required', () => {
    expect(PIN_SETUP_REQUIRED_HREF).toContain('pin-setup');
    expect(PIN_SETUP_REQUIRED_HREF).toContain('required=1');
  });
});

describe('the setup screen', () => {
  const screen = read('app/(auth)/pin-setup.tsx');

  it('asks for the account password before a first PIN', () => {
    expect(screen).toContain("const firstStep: Step = isChange ? 'current' : 'password';");
    expect(screen).toContain('...(password ? { password } : {})');
  });

  it('handles every refusal the server can give for the password', () => {
    for (const code of ['PASSWORD_REQUIRED', 'WRONG_PASSWORD']) {
      expect(screen, code).toContain(`err.code === '${code}'`);
    }
    // No SSO: there is no emailed-code PIN path and nothing sends the customer to support.
    expect(screen).not.toContain('PIN_SET_EMAIL_CODE_REQUIRED');
    expect(screen).not.toMatch(/[Cc]ontact support/);
  });

  it('keeps a PIN already typed twice when the server asks for the password afterwards', () => {
    expect(screen).toContain('setPendingPin(pinToKeep)');
    expect(screen).toContain('await submit(pin);');
  });

  it('offers sign-out when setup is required, so the customer is never stuck', () => {
    expect(screen).toContain("const isRequired = params.required === '1';");
    expect(screen).toContain('button-pin-setup-sign-out');
    expect(screen).toContain("router.replace('/(auth)/login')");
  });

  it('refreshes the account before leaving, so the gate sees the new PIN and lets them in', () => {
    const submitAt = screen.indexOf("api.post<PinSetResponse>('/api/user/pin/set'");
    const refreshAt = screen.indexOf('await refreshUser();', submitAt);
    const leaveAt = screen.indexOf("pathname: '/(auth)/pin-done'", submitAt);
    expect(refreshAt).toBeGreaterThan(submitAt);
    expect(refreshAt, 'otherwise the gate would loop them straight back here').toBeLessThan(leaveAt);
  });
});
