/**
 * Rules for the contact-verification codes, kept free of React Native imports so
 * they are unit-testable.
 *
 * The email and phone channels look interchangeable and are not, in ways that
 * break the screen if flattened:
 *
 *  • Length differs. Real codes on both channels are 6 digits, but when no SMS
 *    provider is configured the server issues a 4-digit sandbox code. A box hard
 *    coded to 6 can never be satisfied on the phone channel in that setup.
 *  • Error vocabulary differs. `verify-otp` remaps `NO_CODE` and `EXPIRED` to
 *    `OTP_EXPIRED` for backwards compatibility; `verify-phone` returns the raw
 *    codes. A client that only recognises `OTP_EXPIRED` silently mishandles an
 *    expired phone code.
 */

export type VerificationChannel = 'email' | 'phone';

/** Codes are 6 digits, except the 4-digit sandbox code on the phone channel. */
export const CODE_LENGTH = 6;
export const MIN_PHONE_CODE_LENGTH = 4;

/** The server's code TTL. Mirrored so the countdown matches reality. */
export const CODE_TTL_SECONDS = 10 * 60;

/** Wrong guesses the server allows per code before it is dead. */
export const MAX_CODE_ATTEMPTS = 5;

export interface ErrorLike {
  status?: number;
  code?: string;
  data?: Record<string, unknown>;
}

/**
 * Whether the entered code is long enough to submit on this channel.
 *
 * Phone accepts 4 because of the sandbox code; email is always exactly 6.
 */
export function isCodeSubmittable(
  channel: VerificationChannel,
  code: string,
): boolean {
  const digits = code.replace(/\D/g, '');
  if (channel === 'phone') return digits.length >= MIN_PHONE_CODE_LENGTH;
  return digits.length === CODE_LENGTH;
}

export type CodeFailure =
  /** No live code exists — they need to request a new one. */
  | 'expired'
  /** Wrong digits, and attempts remain. */
  | 'incorrect'
  /** The code is burnt after too many wrong guesses. */
  | 'exhausted'
  /** Already verified; send them onward rather than showing an error. */
  | 'already-verified'
  /** Something else — show the server's message. */
  | 'other';

/**
 * Classify a verification failure across BOTH channels.
 *
 * The union of both vocabularies is handled deliberately, rather than one branch
 * per channel, because the same screen serves both and the consequence of a
 * mismatch is the customer being told to keep retyping a code that can never work.
 */
export function classifyCodeFailure(error: ErrorLike | null | undefined): {
  failure: CodeFailure;
  attemptsLeft?: number;
} {
  if (!error) return { failure: 'other' };

  const data = error.data ?? {};
  const code = error.code ?? (typeof data.code === 'string' ? data.code : undefined);
  const attemptsLeft =
    typeof data.attemptsLeft === 'number' ? data.attemptsLeft : undefined;

  switch (code) {
    // OTP_EXPIRED is the email channel's remap of both EXPIRED and NO_CODE.
    case 'OTP_EXPIRED':
    case 'EXPIRED':
    case 'NO_CODE':
      return { failure: 'expired' };
    case 'TOO_MANY_ATTEMPTS':
      return { failure: 'exhausted' };
    case 'INCORRECT':
    case 'INVALID_OTP':
      return { failure: 'incorrect', attemptsLeft };
    case 'ALREADY_VERIFIED':
      return { failure: 'already-verified' };
    default:
      return { failure: 'other', attemptsLeft };
  }
}

/**
 * Which onboarding destination follows a completed verification step.
 *
 * Centralised because the old screen jumped straight to the dashboard after the
 * email code, ignoring that phone verification is mandatory. The customer landed
 * on a working-looking home screen and then hit 409 VERIFY_CONTACTS_FIRST on
 * everything they tried.
 */
export function nextRouteAfterVerification(args: {
  step: 'ACCOUNT' | 'VERIFY' | 'PROFILE' | 'COMPLETE';
  phoneVerificationRequired: boolean;
}): 'phone' | 'profile' | 'home' {
  if (args.phoneVerificationRequired) return 'phone';
  if (args.step === 'PROFILE' || args.step === 'VERIFY') return 'profile';
  return 'home';
}

/** Seconds left on a countdown that started `startedAt` and runs for `ttl`. */
export function secondsRemaining(
  startedAt: number,
  now: number,
  ttlSeconds: number = CODE_TTL_SECONDS,
): number {
  const elapsed = Math.floor((now - startedAt) / 1000);
  const left = ttlSeconds - elapsed;
  return left > 0 ? left : 0;
}

/** `9:59` style label for a countdown. */
export function formatCountdown(seconds: number): string {
  const safe = seconds > 0 ? seconds : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
