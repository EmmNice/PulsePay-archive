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
 * The biometric token is per device, not per account. After a customer switches to a new
 * account, the login screen would keep offering Face ID for the OLD one, labelled with an
 * email that is easy to misread as their own — one tap and they are back in the account
 * they left. So a sign-in as anyone else retires it.
 *
 * An empty hint is not a different account: it is an enrolment that never recorded an
 * email, which the login screen already treats as not enrolled here. Compared without case
 * or surrounding space, because email addresses are.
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
