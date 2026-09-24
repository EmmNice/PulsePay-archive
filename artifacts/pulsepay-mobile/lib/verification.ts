export type VerificationChannel = 'email' | 'phone';

export const CODE_LENGTH = 6;
export const MIN_PHONE_CODE_LENGTH = 4;

export const CODE_TTL_SECONDS = 10 * 60;

export const MAX_CODE_ATTEMPTS = 5;

export interface ErrorLike {
  status?: number;
  code?: string;
  data?: Record<string, unknown>;
}

export function isCodeSubmittable(
  channel: VerificationChannel,
  code: string,
): boolean {
  const digits = code.replace(/\D/g, '');
  if (channel === 'phone') return digits.length >= MIN_PHONE_CODE_LENGTH;
  return digits.length === CODE_LENGTH;
}

export type CodeFailure =
  | 'expired'
  | 'incorrect'
  | 'exhausted'
  | 'already-verified'
  | 'other';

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

export function nextRouteAfterVerification(args: {
  step: 'ACCOUNT' | 'VERIFY' | 'PROFILE' | 'COMPLETE';
  phoneVerificationRequired: boolean;
}): 'phone' | 'profile' | 'home' {
  if (args.phoneVerificationRequired) return 'phone';
  if (args.step === 'PROFILE' || args.step === 'VERIFY') return 'profile';
  return 'home';
}

export function secondsRemaining(
  startedAt: number,
  now: number,
  ttlSeconds: number = CODE_TTL_SECONDS,
): number {
  const elapsed = Math.floor((now - startedAt) / 1000);
  const left = ttlSeconds - elapsed;
  return left > 0 ? left : 0;
}

export function formatCountdown(seconds: number): string {
  const safe = seconds > 0 ? seconds : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
