export function isValidEmail(email: string): boolean {
  const e = (email ?? '').trim();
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

export function validateResetPassword(draft: ResetPasswordDraft): ResetPasswordValidation {
  const errors: ResetPasswordValidation['errors'] = {};
  const next = draft.newPassword ?? '';
  const confirm = draft.confirmPassword ?? '';
  if (next.length < 8) errors.newPassword = 'Password must be at least 8 characters';
  if (confirm !== next) errors.confirmPassword = 'Passwords do not match';
  return { valid: Object.keys(errors).length === 0, errors };
}

export function normaliseResetToken(token: unknown): string {
  if (typeof token === 'string') return token.trim();
  if (Array.isArray(token) && typeof token[0] === 'string') return token[0].trim();
  return '';
}
