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

const SECRET_USER_FIELDS = [
  "passwordHash",
  "transferPinHash",
  // Admin second factor — never send the code or its expiry to a client.
  "adminOtpCode",
  "adminOtpExpiresAt",
  // Encrypted BVN. Ciphertext, but there is no reason for a browser to hold it.
  "bvnEncrypted",
  // Signup / device / reset one-time codes, if present on the row.
  "otpCode",
  "otpExpiresAt",
  "emailOtpCode",
  "deviceVerificationCode",
  "resetToken",
  "resetPasswordToken",
  "resetTokenExpiresAt",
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
  return safe;
}
