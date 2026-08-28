import { describe, expect, it } from 'vitest';
import {
  classifyCodeFailure,
  formatCountdown,
  isCodeSubmittable,
  nextRouteAfterVerification,
  secondsRemaining,
} from '../verification';

describe('code length by channel', () => {
  it('requires exactly 6 digits on the email channel', () => {
    expect(isCodeSubmittable('email', '123456')).toBe(true);
    expect(isCodeSubmittable('email', '12345')).toBe(false);
    expect(isCodeSubmittable('email', '1234')).toBe(false);
  });

  /*
   * The phone channel must accept 4 digits. When no SMS provider is configured the
   * server issues a 4-digit sandbox code, so a box that insists on 6 can never be
   * satisfied and the mandatory phone step becomes impassable.
   */
  it('accepts a 4-digit sandbox code on the phone channel', () => {
    expect(isCodeSubmittable('phone', '1234')).toBe(true);
    expect(isCodeSubmittable('phone', '123456')).toBe(true);
    expect(isCodeSubmittable('phone', '123')).toBe(false);
  });

  it('ignores non-digits when measuring length', () => {
    expect(isCodeSubmittable('email', '12 34-56')).toBe(true);
    expect(isCodeSubmittable('phone', 'ab12cd34')).toBe(true);
  });
});

describe('failure classification across both channels', () => {
  /*
   * The two endpoints disagree on vocabulary: verify-otp remaps NO_CODE and
   * EXPIRED to OTP_EXPIRED, verify-phone returns them raw. Both must be understood
   * or an expired phone code is reported as an unknown error.
   */
  it('treats every flavour of "no live code" as expired', () => {
    for (const code of ['OTP_EXPIRED', 'EXPIRED', 'NO_CODE']) {
      expect(classifyCodeFailure({ code }).failure, code).toBe('expired');
    }
  });

  it('separates a wrong code from a burnt one', () => {
    const wrong = classifyCodeFailure({
      code: 'INCORRECT',
      data: { attemptsLeft: 3 },
    });
    expect(wrong.failure).toBe('incorrect');
    expect(wrong.attemptsLeft).toBe(3);

    expect(classifyCodeFailure({ code: 'TOO_MANY_ATTEMPTS' }).failure).toBe(
      'exhausted',
    );
  });

  it('treats already-verified as something to route past, not an error', () => {
    expect(classifyCodeFailure({ code: 'ALREADY_VERIFIED' }).failure).toBe(
      'already-verified',
    );
  });

  it('reads the code from a nested data object', () => {
    expect(classifyCodeFailure({ data: { code: 'OTP_EXPIRED' } }).failure).toBe(
      'expired',
    );
  });

  it('falls back to other for anything unrecognised', () => {
    expect(classifyCodeFailure({ status: 500 }).failure).toBe('other');
    expect(classifyCodeFailure(null).failure).toBe('other');
  });
});

describe('routing after a verification step', () => {
  /*
   * The old screen went straight to the dashboard after the email code. Because
   * phone verification is mandatory server-side, the customer arrived at a
   * working-looking home screen where every action failed with
   * VERIFY_CONTACTS_FIRST.
   */
  it('goes to the phone step whenever the server still requires it', () => {
    expect(
      nextRouteAfterVerification({ step: 'VERIFY', phoneVerificationRequired: true }),
    ).toBe('phone');
    // Even if the step already advanced, an outstanding phone comes first.
    expect(
      nextRouteAfterVerification({ step: 'PROFILE', phoneVerificationRequired: true }),
    ).toBe('phone');
  });

  it('goes to the profile form when contacts are done but the profile is not', () => {
    expect(
      nextRouteAfterVerification({ step: 'PROFILE', phoneVerificationRequired: false }),
    ).toBe('profile');
  });

  it('only goes home when the server says onboarding is complete', () => {
    expect(
      nextRouteAfterVerification({ step: 'COMPLETE', phoneVerificationRequired: false }),
    ).toBe('home');
  });
});

describe('countdown', () => {
  const start = 1_000_000;

  it('counts down from the full ten-minute TTL', () => {
    expect(secondsRemaining(start, start)).toBe(600);
    expect(secondsRemaining(start, start + 60_000)).toBe(540);
  });

  it('floors at zero rather than going negative', () => {
    expect(secondsRemaining(start, start + 700_000)).toBe(0);
  });

  it('formats as minutes and padded seconds', () => {
    expect(formatCountdown(600)).toBe('10:00');
    expect(formatCountdown(59)).toBe('0:59');
    expect(formatCountdown(9)).toBe('0:09');
    expect(formatCountdown(0)).toBe('0:00');
    expect(formatCountdown(-5)).toBe('0:00');
  });
});
