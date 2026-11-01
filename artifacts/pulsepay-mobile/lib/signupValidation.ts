/*
 * Sign-up rules, checked on the phone so the customer hears about a problem next to the field it is
 * in, before anything is sent. They mirror the server (api-server/src/localAuth.ts: the signup
 * route, normalizeNgPhone, isPlausibleEmail), which checks everything again.
 */

export interface SignupDraft {
  firstName: string;
  middleName: string;
  lastName: string;
  email: string;
  phone: string;
  password: string;
  confirmPassword: string;
  termsAccepted: boolean;
}

export type SignupField = keyof SignupDraft;
export type SignupErrors = Partial<Record<SignupField, string>>;

/** The three screens of sign-up, and the fields each one owns. */
export const SIGNUP_STEPS: ReadonlyArray<{ title: string; subtitle: string; fields: readonly SignupField[] }> = [
  { title: 'Your name', subtitle: 'Use the name on your BVN or ID, so we can verify you later.', fields: ['firstName', 'middleName', 'lastName'] },
  { title: 'How we reach you', subtitle: "We'll send a code to your email to confirm it's you.", fields: ['email', 'phone'] },
  { title: 'Secure your account', subtitle: 'Choose a password you don\u2019t use anywhere else.', fields: ['password', 'confirmPassword', 'termsAccepted'] },
];

/** Same rule as the server: a Nigerian mobile number in any of the usual shapes. */
export function normaliseSignupPhone(raw: string): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (/^0[789]\d{9}$/.test(digits)) return digits;
  if (/^2340[789]\d{9}$/.test(digits)) return digits.slice(3);
  if (/^234[789]\d{9}$/.test(digits)) return `0${digits.slice(3)}`;
  if (/^[789]\d{9}$/.test(digits)) return `0${digits}`;
  return null;
}

export function isPlausibleEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email ?? '').trim());
}

export interface PasswordCheck {
  key: 'length' | 'letter' | 'number';
  label: string;
  met: boolean;
}

/** The live checklist under the password field. All three are what the server requires. */
export function passwordChecks(password: string): PasswordCheck[] {
  return [
    { key: 'length', label: 'At least 8 characters', met: password.length >= 8 },
    { key: 'letter', label: 'A letter', met: /[a-zA-Z]/.test(password) },
    { key: 'number', label: 'A number', met: /[0-9]/.test(password) },
  ];
}

const NAME_PATTERN = /^[\p{L}][\p{L}' .-]*$/u;

function nameError(value: string, label: string, required: boolean): string | undefined {
  const v = value.trim();
  if (!v) return required ? `Enter your ${label}.` : undefined;
  if (v.length < 2) return `Your ${label} looks too short.`;
  if (v.length > 50) return `Your ${label} is too long.`;
  if (!NAME_PATTERN.test(v)) return `Use letters only in your ${label}.`;
  return undefined;
}

export function fieldError(field: SignupField, d: SignupDraft): string | undefined {
  switch (field) {
    case 'firstName':
      return nameError(d.firstName, 'first name', true);
    case 'middleName':
      return nameError(d.middleName, 'middle name', false);
    case 'lastName':
      return nameError(d.lastName, 'last name', true);
    case 'email':
      if (!d.email.trim()) return 'Enter your email address.';
      return isPlausibleEmail(d.email) ? undefined : 'Enter a valid email address, like ada@example.com.';
    case 'phone':
      if (!d.phone.trim()) return 'Enter your phone number.';
      return normaliseSignupPhone(d.phone) ? undefined : 'Enter a Nigerian mobile number, like 0801 234 5678.';
    case 'password':
      if (!d.password) return 'Choose a password.';
      return passwordChecks(d.password).every((c) => c.met)
        ? undefined
        : 'Use at least 8 characters, with a letter and a number.';
    case 'confirmPassword':
      if (!d.confirmPassword) return 'Enter your password again.';
      return d.confirmPassword === d.password ? undefined : "Those passwords don't match.";
    case 'termsAccepted':
      return d.termsAccepted ? undefined : 'Accept the Terms and Privacy Policy to continue.';
  }
}

/** Errors for one step. An empty object means the step can move on. */
export function stepErrors(step: number, d: SignupDraft): SignupErrors {
  const errors: SignupErrors = {};
  for (const f of SIGNUP_STEPS[step]?.fields ?? []) {
    const e = fieldError(f, d);
    if (e) errors[f] = e;
  }
  return errors;
}

/**
 * Where a server refusal belongs. A known field problem goes back to that field and its step, so the
 * customer is not left reading a banner on the wrong screen.
 */
export function placeServerError(
  code: string | undefined,
  status: number | undefined,
  message: string,
): { step: number; field?: SignupField; message: string; emailTaken?: boolean } {
  if (code === 'EMAIL_INVALID') return { step: 1, field: 'email', message };
  if (code === 'PHONE_INVALID') return { step: 1, field: 'phone', message };
  if (code === 'TERMS_NOT_ACCEPTED') return { step: 2, field: 'termsAccepted', message };
  if (status === 409 && /email/i.test(message)) {
    return { step: 1, field: 'email', message: 'An account already uses this email. Sign in instead.', emailTaken: true };
  }
  if (/password/i.test(message) && status === 400) return { step: 2, field: 'password', message };
  return { step: 2, message };
}
