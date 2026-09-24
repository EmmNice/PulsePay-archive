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
