/**
 * Strip every secret-bearing field from a user row before it leaves the server.
 *
 * WHY THIS EXISTS
 * Sanitisation used to be a `const { passwordHash: _, ...safeUser } = user`
 * destructure copy-pasted at ten call sites. Each one stripped the password hash
 * and nothing else, so every other secret on the row shipped to the client — most
 * seriously `admin_otp_code`, the six-digit SECOND FACTOR for admin access. It was
 * returned by POST /api/auth/login and GET /api/auth/user, which handed the OTP to
 * anyone who already had the password and reduced admin 2FA to decoration.
 *
 * A denylist in one place is auditable; ten partial denylists are not. Anything
 * secret added to the users table must be added here.
 *
 * The client is given boolean presence flags instead of values, so UI that needs
 * to know "does this user have a PIN" keeps working without seeing the material.
 */

export const SECRET_USER_FIELDS = [
  "passwordHash",
  "transferPinHash",
  // Admin second factor — never send the code or its expiry to a client.
  "adminOtpCode",
  "adminOtpExpiresAt",
  // Encrypted identity numbers. Ciphertext, but there is no reason for a browser
  // to hold either. ninEncrypted was missing from this list while bvnEncrypted was
  // present, so the NIN ciphertext shipped on every login response — found by
  // reading an actual response body rather than by reading this file.
  "bvnEncrypted",
  "ninEncrypted",
  /*
   * Tier 2 now accepts a driver's licence, voter's card or passport as well as a
   * NIN, so the submitted document number has its own column. It is ciphertext,
   * and for the same reason as the two above there is no reason for a browser to
   * hold it. `kycIdType` (the numeric 1–4 code) is NOT secret — the customer chose
   * it and the UI needs to show which document is on file.
   */
  "kycIdNumberEncrypted",
  /*
   * Device-reactivation OTP.
   *
   * This is the same bug as adminOtpCode described above, in a second factor added
   * later: the code required to bind a NEW DEVICE to an account was returned by
   * every endpoint that serialised a user. Anyone holding a session could read the
   * code that exists to prove they hold the device, which reduces the
   * new-device check to decoration.
   *
   * The attempt counter goes too — it tells an attacker how much budget is left.
   */
  "reactivationOtp",
  "reactivationOtpExpiresAt",
  "reactivationOtpAttempts",
  /*
   * Lockout budget counters.
   *
   * These are the same disclosure that `attemptsLeft` was removed from the login
   * response for: they tell whoever holds the session how many attempts remain
   * before lockout. Broadcasting the number on every user fetch undoes that fix
   * under a different name.
   *
   * Nothing in the UI reads either. The PIN flow gets its remaining count from
   * POST /api/pin/verify, which is scoped to an actual verification attempt rather
   * than attached to every serialisation of the customer.
   */
  "passwordAttempts",
  "pinAttempts",
  // Device fingerprint. Not a credential, but nothing in the UI needs it and it
  // identifies the customer's hardware.
  "boundDeviceId",
  // Signup / device / reset one-time codes. Some of these are not columns today;
  // they are listed so that adding one cannot leak it by default.
  "otpCode",
  "otpExpiresAt",
  "emailOtpCode",
  "deviceVerificationCode",
  "resetToken",
  "resetPasswordToken",
  "resetTokenExpiresAt",
] as const;

/**
 * Columns that LOOK sensitive by name but are safe to send, with the reason.
 *
 * This exists so the guard test below can be exhaustive. A denylist is only as
 * good as someone remembering to extend it — which is precisely how ninEncrypted
 * and reactivationOtp were missed — so the test asserts that every users column
 * matching /hash|encrypted|otp|token|secret|pin|device/ is either denied above or
 * named here on purpose.
 */
export const NON_SECRET_SENSITIVE_LOOKING = [
  // Presence/behaviour flags the UI legitimately renders.
  "forcesPinReset",
  "adminOtpVerifiedAt",
  // The customer's own referral code — meant to be shared.
  "referralCode",
  // A count of free-transfer tokens, shown in the transfer flow.
  "freeTransferTokens",
] as const;

export function toSafeUser<T extends Record<string, any>>(user: T): Record<string, any> {
  if (!user) return user;
  const safe: Record<string, any> = { ...user };
  for (const field of SECRET_USER_FIELDS) delete safe[field];

  // Presence flags: what the UI actually needs, without the secret itself.
  safe.hasPin = !!user.transferPinHash;
  // `pinReady` is the flag the payment flows must gate on: a hash exists AND the
  // customer is not being forced through a reset. It is derived here rather than
  // in a single route because it used to be emitted by GET /api/auth/user alone.
  // POST /api/auth/login returns this sanitiser's output, the web app primes the
  // ["/api/auth/user"] cache with that response, and the cache is fresh for five
  // minutes — so for five minutes after every login `pinReady` was `undefined`.
  // Transfer.tsx gates on it, so a customer who already had a PIN was told to
  // create one, and the create then failed OLD_PIN_REQUIRED because the modal had
  // been told there was no existing PIN. Deriving both flags in one place is what
  // makes "does this user have a usable PIN" a single question with one answer.
  safe.pinReady = !!user.transferPinHash && !user.forcesPinReset;
  safe.hasPassword = !!user.passwordHash;
  safe.bvnOnFile = !!user.bvnEncrypted;
  // Symmetry with bvnOnFile: the UI needs to know a NIN is held without seeing it.
  safe.ninOnFile = !!user.ninEncrypted;
  return safe;
}
