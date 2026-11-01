/**
 * Emergency Lock, unlocked at sign-in (server: security/routes.ts /api/auth/locked/face/*).
 *
 * The login screen keeps the email and password here, in memory only, while the customer does the
 * face check, so the app can finish signing them in the moment the check passes without asking
 * for the password again. Never written to storage; cleared as soon as it is used or abandoned.
 */
let pending: { email: string; password: string } | null = null;

export function holdLockedSignIn(email: string, password: string): void {
  pending = { email, password };
}

export function takeLockedSignIn(): { email: string; password: string } | null {
  const p = pending;
  pending = null;
  return p;
}

export function peekLockedSignIn(): { email: string } | null {
  return pending ? { email: pending.email } : null;
}

export function clearLockedSignIn(): void {
  pending = null;
}

export type LockedFaceOutcome =
  | { kind: 'unlocked'; message: string }
  | { kind: 'pending' }
  | { kind: 'failed'; final: boolean; attemptsLeft: number; message: string }
  | { kind: 'sign_in_again'; message: string }
  | { kind: 'unavailable'; message: string };

/** Turns the confirm call's answer into what the screen should do next. */
export function readLockedFaceReply(status: number, body: Record<string, unknown>): LockedFaceOutcome {
  const message = typeof body.message === 'string' ? body.message : '';
  if (status === 200 && body.unlocked === true) return { kind: 'unlocked', message };
  if (status === 202) return { kind: 'pending' };
  if (status === 401 && (body.code === 'FACE_CHECK_FAILED' || body.code === 'FACE_CHECK_FAILED_FINAL')) {
    return {
      kind: 'failed',
      final: body.code === 'FACE_CHECK_FAILED_FINAL',
      attemptsLeft: typeof body.attemptsLeft === 'number' ? body.attemptsLeft : 0,
      message: message || "We couldn't confirm it was you, so your account stays locked.",
    };
  }
  if (body.code === 'SIGN_IN_AGAIN') return { kind: 'sign_in_again', message: message || 'Please sign in again to continue.' };
  return { kind: 'unavailable', message: message || 'The selfie check is unavailable right now. Please try again shortly.' };
}
