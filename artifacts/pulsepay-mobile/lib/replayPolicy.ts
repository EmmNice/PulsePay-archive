export const NON_REPLAYABLE_PATHS: readonly string[] = [
  '/api/auth/biometric/pin/authorize',
  '/api/auth/biometric/login',
  '/api/auth/webauthn/authorize/verify',
  '/api/auth/refresh',
  '/api/auth/token',
];

export function isReplayable(path: string): boolean {
  const withoutQuery = (path ?? '').split('?')[0];
  return !NON_REPLAYABLE_PATHS.includes(withoutQuery);
}

export const SESSION_LEVEL_REJECTION_CODES = [
  'ACCESS_TOKEN_EXPIRED',
  'ACCESS_TOKEN_INVALID',
  'SESSION_REVOKED',
  'SESSION_IDLE_EXPIRED',
] as const;

export function isSessionLevelRejection(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return (
    typeof code === 'string' &&
    (SESSION_LEVEL_REJECTION_CODES as readonly string[]).includes(code)
  );
}
