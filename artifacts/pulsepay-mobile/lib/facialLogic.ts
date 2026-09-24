export interface ErrorLike {
  status?: number;
  code?: string;
  data?: Record<string, unknown>;
}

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
