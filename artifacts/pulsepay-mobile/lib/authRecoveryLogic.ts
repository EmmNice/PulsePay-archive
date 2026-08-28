/**
 * Forgot / reset password logic — pure, no React Native imports.
 *
 * The backend uses an EMAILED LINK, not an OTP: POST /api/auth/forgot-password
 * always returns the same response (no account enumeration), and the reset link
 * carries a raw token as `?token=`. On mobile the "forgot password" screen can
 * only collect the email and tell the customer to check it; the reset screen is
 * reached from the emailed deep link and validates the new password the same way
 * the server does (min 8 characters, confirmation must match).
 */

/** A pragmatic email check — mirrors the server's "looks like an email" gate. */
export function isValidEmail(email: string): boolean {
  const e = (email ?? '').trim();
  // Deliberately simple: one @, a dot in the domain, no spaces.
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

export interface ResetPasswordDraft {
  newPassword: string;
  confirmPassword: string;
}

export interface ResetPasswordValidation {
  valid: boolean;
  errors: { newPassword?: string; confirmPassword?: string };
}

/** Server contract: new password ≥ 8 chars; client also checks the confirmation. */
export function validateResetPassword(draft: ResetPasswordDraft): ResetPasswordValidation {
  const errors: ResetPasswordValidation['errors'] = {};
  const next = draft.newPassword ?? '';
  const confirm = draft.confirmPassword ?? '';
  if (next.length < 8) errors.newPassword = 'Password must be at least 8 characters';
  if (confirm !== next) errors.confirmPassword = 'Passwords do not match';
  return { valid: Object.keys(errors).length === 0, errors };
}

/** Normalise a token pulled from a deep link (?token=). Empty string when absent. */
export function normaliseResetToken(token: unknown): string {
  if (typeof token === 'string') return token.trim();
  if (Array.isArray(token) && typeof token[0] === 'string') return token[0].trim();
  return '';
}
