/*
 * Sign-up rules for the web form. Same as the mobile app (pulsepay-mobile/lib/signupValidation.ts)
 * and the server (api-server/src/localAuth.ts), which checks everything again.
 */

/** A Nigerian mobile number in any of the usual shapes, as the server stores it. */
export function normaliseSignupPhone(raw: string): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (/^0[789]\d{9}$/.test(digits)) return digits;
  if (/^2340[789]\d{9}$/.test(digits)) return digits.slice(3);
  if (/^234[789]\d{9}$/.test(digits)) return `0${digits.slice(3)}`;
  if (/^[789]\d{9}$/.test(digits)) return `0${digits}`;
  return null;
}

export function isPlausibleEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email ?? "").trim());
}

export const NAME_PATTERN = /^[\p{L}][\p{L}' .-]*$/u;

export function passwordChecks(password: string): { key: string; label: string; met: boolean }[] {
  return [
    { key: "length", label: "At least 8 characters", met: password.length >= 8 },
    { key: "letter", label: "A letter", met: /[a-zA-Z]/.test(password) },
    { key: "number", label: "A number", met: /[0-9]/.test(password) },
  ];
}

export type SignupFieldName = "email" | "phone" | "password" | "termsAccepted";

/** Which field a server refusal belongs to, so it shows next to that field. */
export function fieldForServerError(
  code: string | undefined,
  status: number | undefined,
  message: string,
): { field: SignupFieldName; message: string; emailTaken?: boolean } | null {
  if (code === "EMAIL_INVALID") return { field: "email", message };
  if (code === "PHONE_INVALID") return { field: "phone", message };
  if (code === "TERMS_NOT_ACCEPTED") return { field: "termsAccepted", message };
  if (status === 409 && /email/i.test(message)) {
    return { field: "email", message: "An account already uses this email.", emailTaken: true };
  }
  if (status === 400 && /password/i.test(message)) return { field: "password", message };
  return null;
}
