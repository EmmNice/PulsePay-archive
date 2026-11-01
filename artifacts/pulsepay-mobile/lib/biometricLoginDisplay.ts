export type BiometricKind = "face" | "fingerprint" | "iris" | "unknown";

export type MobileOs = "ios" | "android" | "web" | "windows" | "macos";

export function maskEmailForDisplay(email: string | null | undefined): string {
  const value = (email ?? "").trim();
  if (!value.includes("@")) return value;
  const [local, domain] = value.split("@");
  if (local.length <= 1) return `${local}•••@${domain}`;
  return `${local[0]}•••@${domain}`;
}

export function biometricLabel(kind: BiometricKind, os: MobileOs): string {
  if (kind === "face") return os === "ios" ? "Face ID" : "face unlock";
  if (kind === "fingerprint") return os === "ios" ? "Touch ID" : "fingerprint";
  if (kind === "iris") return "iris unlock";
  return "biometrics";
}


/**
 * Whether the quick sign-in stored on this handset belongs to a different account from
 * the one that just signed in.
 *
 * The biometric token is per device, so after a switch the login screen would offer Face ID for
 * the previous account. A sign-in as anyone else retires it. An empty hint (an enrolment with no
 * email) is not a different account. Emails are compared trimmed and case-insensitively.
 */
export function biometricHintIsForAnotherAccount(
  hint: string | null | undefined,
  signedInEmail: string | null | undefined,
): boolean {
  const stored = (hint ?? "").trim().toLowerCase();
  const current = (signedInEmail ?? "").trim().toLowerCase();
  if (!stored || !current) return false;
  return stored !== current;
}
