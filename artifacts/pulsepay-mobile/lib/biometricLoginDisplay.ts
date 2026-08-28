/**
 * Display helpers for biometric quick sign-in — pure, no platform dependencies.
 *
 * Deliberately imports nothing, for the same reason `lockPolicy.ts` is split from
 * `appLock.ts`: `biometricLogin.ts` needs `react-native` and
 * `expo-secure-store`, and React Native ships Flow-typed source that a plain
 * bundler cannot parse, so anything importing it is untestable outside a native
 * runtime.
 *
 * What lives here is the part a customer reads, and it is worth testing: the
 * masked address is the only confirmation of WHICH account is about to be signed
 * into, which is precisely what matters on a shared or handed-on handset.
 */

export type BiometricKind = "face" | "fingerprint" | "iris" | "unknown";

/** The platform, passed in rather than read, so this module stays pure. */
export type MobileOs = "ios" | "android" | "web" | "windows" | "macos";

/**
 * "a•••@example.com".
 *
 * Enough for somebody to recognise their own address; not enough for a bystander
 * reading over their shoulder to learn it. The domain is kept in full because that
 * is what distinguishes a personal account from a work one at a glance, and it is
 * the least sensitive part.
 */
export function maskEmailForDisplay(email: string | null | undefined): string {
  const value = (email ?? "").trim();
  if (!value.includes("@")) return value;
  const [local, domain] = value.split("@");
  if (local.length <= 1) return `${local}•••@${domain}`;
  return `${local[0]}•••@${domain}`;
}

/**
 * Name the mechanism the OS is about to show.
 *
 * "Sign in with biometrics" next to a Face ID sheet is the kind of mismatch that
 * makes people hesitate over an authentication prompt, so the button uses the
 * platform's own term.
 */
export function biometricLabel(kind: BiometricKind, os: MobileOs): string {
  if (kind === "face") return os === "ios" ? "Face ID" : "face unlock";
  if (kind === "fingerprint") return os === "ios" ? "Touch ID" : "fingerprint";
  if (kind === "iris") return "iris unlock";
  return "biometrics";
}
