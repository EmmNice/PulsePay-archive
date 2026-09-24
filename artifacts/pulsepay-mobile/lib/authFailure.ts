export interface FailureLike {
  status?: unknown;
  code?: unknown;
}

function statusOf(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const status = (err as FailureLike).status;
  return typeof status === 'number' && Number.isFinite(status) ? status : null;
}

function codeOf(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as FailureLike).code;
  return typeof code === 'string' && code ? code : null;
}

export const SESSION_ENDED_CODES = [
  'SESSION_EXPIRED',
  'SESSION_IDLE_EXPIRED',
  'SESSION_REVOKED',
] as const;

export const STEP_UP_REQUIRED_CODE = 'STEP_UP_REQUIRED';

export function isSessionRejected(err: unknown): boolean {
  if (statusOf(err) !== 401) return false;
  return codeOf(err) !== STEP_UP_REQUIRED_CODE;
}

export function isStepUpRequired(err: unknown): boolean {
  const status = statusOf(err);
  return (status === 401 || status === 403) && codeOf(err) === STEP_UP_REQUIRED_CODE;
}

export function shouldClearStoredSession(err: unknown): boolean {
  return isSessionRejected(err);
}

export function isTransportFailure(err: unknown): boolean {
  return statusOf(err) === null;
}

export function shouldForgetBiometricCredential(err: unknown): boolean {
  const status = statusOf(err);
  if (status === null) return false;
  return status === 401 || status === 403;
}

export function shouldForgetBiometricCredentialForStatus(status: number): boolean {
  return status === 401 || status === 403;
}

export function transientFailureMessage(err: unknown): string {
  if (isTransportFailure(err)) {
    return 'We could not reach PulsePay. Check your connection and try again.';
  }
  const status = statusOf(err);
  if (status === 429) return 'Too many attempts. Wait a moment and try again.';
  return 'PulsePay is having a problem right now. Please try again shortly.';
}

export function sessionEndedCode(err: unknown): string | null {
  if (!isSessionRejected(err)) return null;
  const code = codeOf(err);
  return code && (SESSION_ENDED_CODES as readonly string[]).includes(code) ? code : null;
}
