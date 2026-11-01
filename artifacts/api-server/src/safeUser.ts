import { resolveDateOfBirth } from "./userDateOfBirth.js";

export const SECRET_USER_FIELDS = [
  "passwordHash",
  // Duress PIN / Emergency Lock (src/security/). The restriction is never sent in the user object:
  // under duress nothing on the screen may change. The lock state comes from GET /api/security/protection.
  "duressPinHash",
  "duressPinSetAt",
  "securityRestriction",
  "securityRestrictedAt",
  "transferPinHash",
  "adminOtpCode",
  "adminOtpExpiresAt",
  "bvnEncrypted",
  "ninEncrypted",
  "dateOfBirthEncrypted",
  "kycIdNumberEncrypted",
  "reactivationOtp",
  "reactivationOtpExpiresAt",
  "reactivationOtpAttempts",
  "passwordAttempts",
  "pinAttempts",
  "boundDeviceId",
  "otpCode",
  "otpExpiresAt",
  "emailOtpCode",
  "deviceVerificationCode",
  "resetToken",
  "resetPasswordToken",
  "resetTokenExpiresAt",
  "faceTemplateEncrypted",
  "faceTemplateObjectKey",
  "knownDeviceHashes",
  "lastDeviceHash",
  "facialVerificationAttempts",
  "biometricTokenHash",
  "biometricTokenDeviceId",
  "txnBiometricTokenHash",
  "txnBiometricTokenDeviceId",
  "webauthnPublicKey",
  "reqSigningSecretEncrypted",
  "reqSigningSecretDeviceId",
  "webauthnCredentialId",
  "webauthnCounter",
] as const;

export const NON_SECRET_SENSITIVE_LOOKING = [
  "forcesPinReset",
  "adminOtpVerifiedAt",
  "referralCode",
  "freeTransferTokens",
  "biometricTokenExpiresAt",
  "biometricTokenIssuedAt",
  "txnBiometricTokenExpiresAt",
  "txnBiometricTokenIssuedAt",
  "pinLastFailedAt",
  "reqSigningSecretIssuedAt",
  "webauthnDeviceLabel",
  "webauthnRegisteredAt",
] as const;

export function toSafeUser<T extends Record<string, any>>(user: T): Record<string, any> {
  if (!user) return user;
  const safe: Record<string, any> = { ...user };
  for (const field of SECRET_USER_FIELDS) delete safe[field];

  safe.hasPin = !!user.transferPinHash;
  safe.pinResetRequired = !!user.forcesPinReset;
  safe.pinReady = !!user.transferPinHash && !user.forcesPinReset;
  safe.hasPassword = !!user.passwordHash;
  safe.bvnOnFile = !!user.bvnEncrypted;
  safe.ninOnFile = !!user.ninEncrypted;
  safe.faceOnFile = !!user.faceTemplateEncrypted;

  if ("dateOfBirthEncrypted" in user || "dateOfBirth" in user) {
    const resolution = resolveDateOfBirth(user);
    if (resolution.status !== "unknown") {
      safe.dateOfBirth = resolution.status === "resolved" ? resolution.value : null;
    }
  }

  return safe;
}
