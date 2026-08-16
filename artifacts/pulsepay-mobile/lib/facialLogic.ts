/**
 * Facial verification decisions, free of React Native imports so they are testable.
 *
 * Same reason as `lib/kycLogic.ts`: `lib/facial.ts` imports the API client, which
 * imports `react-native`, whose published source is Flow-typed and cannot be parsed by
 * the test runner's transform. Anything importing it becomes untestable.
 */

export interface ErrorLike {
  status?: number;
  code?: string;
  data?: Record<string, unknown>;
}

/**
 * How the server can refuse a facial unlock.
 *
 * `blocked` is separate from `failed` because the remedy differs: a failure means try
 * again in better light, a block means the attempt budget is spent and nothing will work
 * until the window passes. Offering "try again" against a block wastes the customer's
 * time on something that cannot succeed — and this is the screen a locked-out customer
 * reaches when they are already frustrated.
 *
 * `not-required` is a success in disguise: the flag they came to clear is already clear.
 */
export type FacialFailure = 'failed' | 'blocked' | 'not-required' | 'other';

export function classifyFacialFailure(error: ErrorLike | null | undefined): {
  failure: FacialFailure;
  attemptsLeft?: number;
  blockedUntil?: string;
} {
  if (!error) return { failure: 'other' };

  const data = error.data ?? {};
  const code = error.code ?? (typeof data.code === 'string' ? data.code : undefined);

  const attemptsLeft =
    typeof data.attemptsLeft === 'number' ? data.attemptsLeft : undefined;
  const blockedUntil =
    typeof data.blockedUntil === 'string' ? data.blockedUntil : undefined;

  switch (code) {
    case 'FACIAL_VERIFICATION_FAILED':
      return { failure: 'failed', attemptsLeft };
    case 'FACIAL_VERIFICATION_BLOCKED':
      return { failure: 'blocked', blockedUntil };
    case 'FACIAL_VERIFICATION_NOT_REQUIRED':
      return { failure: 'not-required' };
    default:
      return { failure: 'other', attemptsLeft };
  }
}
