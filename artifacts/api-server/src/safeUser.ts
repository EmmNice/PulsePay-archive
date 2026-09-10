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
 *
 * The one import is deliberate and deliberately narrow: `userDateOfBirth` depends on
 * `piiCrypto`, which depends on `node:crypto` and nothing else. This module must stay
 * free of anything that reaches `./db`, because constructing the connection pool at
 * import time would make the sanitiser — and its guard test, which reads this file —
 * require DATABASE_URL.
 */
import { resolveDateOfBirth } from "./userDateOfBirth.js";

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
   * The date-of-birth ciphertext. The customer's own date of birth is still returned
   * to them — `toSafeUser` decrypts it back onto `dateOfBirth` below — but the
   * ciphertext itself has no business on a client, for the same reason as the two
   * above.
   */
  "dateOfBirthEncrypted",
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
  /*
   * Reference face artifact.
   *
   * The most sensitive column added to this table. It is a photograph of the
   * customer's face, held because a third party attested it matches their identity
   * record — it is biometric data, and the only code with any business reading it
   * is FacialVerificationService, which decrypts it in memory for one comparison.
   * The object key goes too: it names a durable location, and a key that reaches a
   * browser is a key that can end up in a log, a screenshot or a bug report.
   */
  "faceTemplateEncrypted",
  "faceTemplateObjectKey",
  /*
   * Device recognition hashes.
   *
   * Disclosing the set of hashes an account already trusts is handing an attacker
   * the answer to the step-up check: the hash is computed from values the client
   * controls or can imitate, so knowing the target value is most of the work of
   * reproducing it. Same reasoning as boundDeviceId above, which is already denied.
   */
  "knownDeviceHashes",
  "lastDeviceHash",
  /*
   * Facial-check budget counter, denied for exactly the reason passwordAttempts and
   * pinAttempts are: it tells whoever holds the session how many attempts remain.
   * The verification endpoint returns the count for the attempt it just spent.
   */
  "facialVerificationAttempts",
  /*
   * Biometric quick sign-in credential (see biometricAuth.ts).
   *
   * `biometricTokenHash` is the stored form of a credential that stands in for the
   * PASSWORD, so it is denied for the same reason `passwordHash` is. The hash
   * cannot be reversed, but a client has no business holding it and it is the
   * lookup key for redemption — leaking it would let anyone who could also learn
   * the device id probe for the account it belongs to.
   *
   * `biometricTokenDeviceId` is denied alongside `boundDeviceId` above: it
   * identifies the customer's hardware, and disclosing which device id a token
   * expects hands over half of what redemption checks.
   *
   * The two TIMESTAMPS are not listed and are safe to send. The settings screen
   * legitimately shows when quick sign-in expires, and there is a dedicated
   * /api/auth/biometric/status endpoint precisely so the UI does not have to infer
   * enrolment from the presence of a secret.
   */
  "biometricTokenHash",
  "biometricTokenDeviceId",
  /*
   * Biometric authorisation of the TRANSACTION PIN (see biometricPin.ts).
   *
   * Denied harder than the sign-in pair above, if anything. `txnBiometricTokenHash`
   * is the stored form of a credential that stands in for the transaction PIN, so
   * it belongs in the same category as `transferPinHash` — it is the money-out
   * gate. It is also the LOOKUP KEY for redemption: `redeemTxnBiometricToken`
   * finds the account by this exact digest, so disclosing it hands over one of the
   * two things redemption checks.
   *
   * `txnBiometricTokenDeviceId` is the other one. Together they are everything the
   * authorise endpoint verifies apart from the token's pre-image, and there is no
   * screen that needs either.
   */
  "txnBiometricTokenHash",
  "txnBiometricTokenDeviceId",
  /*
   * WebAuthn public key (see webauthn.ts).
   *
   * Not a secret in the traditional sense — a public key is meant to be
   * public — but there is no legitimate reason a client needs it back from
   * the server: verification happens server-side against the stored copy, and
   * shipping it to the browser would be the raw material for a spoofed
   * assertion in a client sophisticated enough to fabricate one. Denied for
   * the same reason `boundDeviceId` and the device-id columns above are: it
   * is an input to a security decision, not a display value.
   */
  "webauthnPublicKey",
  /*
   * HMAC request-signing secret (see requestSigning.ts).
   *
   * `reqSigningSecretEncrypted` is the AES-256-GCM ciphertext of the actual
   * shared secret used to verify a signed request — denied for the strongest
   * possible reason: unlike a hash, this ciphertext DECRYPTS back to the
   * credential itself. It has to be denied even though it is not the bare
   * secret, because the encryption key it is decryptable with lives on the
   * server and the client has no business being handed the ciphertext to hold
   * onto either.
   *
   * `reqSigningSecretDeviceId` is denied alongside `boundDeviceId` and the two
   * biometric device-id columns above: it is half of what `verifySignedRequest`
   * checks, and disclosing it would tell a caller which device id a signature
   * is expected to come from.
   */
  "reqSigningSecretEncrypted",
  "reqSigningSecretDeviceId",
  /*
   * WebAuthn credential id (see webauthn.ts).
   *
   * The lookup key `verifyAuthenticationResponse` uses to find which stored
   * credential an assertion claims to be from. Disclosing it does not hand
   * over the private key — that never leaves the authenticator — but it is
   * half of what identifies the credential, and a client has no legitimate
   * need to read it back.
   */
  "webauthnCredentialId",
  /*
   * Signature counter — an input to clone detection, not a display value.
   * Disclosing it would tell a would-be forger what counter value their
   * fabricated assertion needs to exceed.
   */
  "webauthnCounter",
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
  /*
   * Biometric quick sign-in TIMESTAMPS — safe, unlike the hash and device id,
   * which are denied above.
   *
   * Neither is a credential or an input to one. They say when quick sign-in was
   * set up and when it lapses, which is what a settings screen has to show a
   * customer about a credential on their own device. Knowing that an expiry
   * exists does not help redeem anything: redemption needs the token and the
   * matching device id, and both are denied.
   */
  "biometricTokenExpiresAt",
  "biometricTokenIssuedAt",
  /*
   * Biometric PIN-authorisation TIMESTAMPS — safe, for the same reason the sign-in
   * pair above is: neither is a credential nor an input to one.
   *
   * The expiry in particular has to be showable. This credential lapses in 30 days
   * and the customer is then asked for their PIN again with no warning unless the
   * security screen can say when that happens. Knowing the date helps redeem
   * nothing: redemption needs the token and the matching device id, both denied.
   */
  "txnBiometricTokenExpiresAt",
  "txnBiometricTokenIssuedAt",
  /*
   * WHEN the last wrong transaction PIN was entered — safe, and worth showing.
   *
   * A timestamp, not a credential and not an input to one. It says nothing about what the PIN is; it
   * says when somebody last got it wrong.
   *
   * Deliberately on the ALLOWED side rather than denied, because it is the missing half of an
   * explanation. `pinAttempts` itself is stripped (it is a live security counter), and the effect was
   * that a customer locked out of money-out could be told "too many incorrect PIN attempts" with no
   * way to see WHEN any of them happened. That is exactly the confusion behind the reported lockout:
   * the four-attempt budget is shared by about fifteen endpoints including ones that move no money —
   * opening the Cards tab, setting a card PIN — so the attempts a customer remembers are a subset of
   * the attempts counted. A date they can look at is how "I never got my transfer PIN wrong" stops
   * being an argument and becomes something checkable.
   *
   * It is also the anchor of the rolling 24-hour window, so surfacing it lets a client say when the
   * budget refreshes rather than leaving the customer to guess. See `PIN_ATTEMPT_WINDOW_MS`.
   */
  "pinLastFailedAt",
  /*
   * When the current request-signing secret was issued. Safe for the same
   * reason the biometric issuedAt timestamps above are: it says WHEN, not
   * WHAT — knowing that a secret exists and when it was minted helps redeem
   * nothing, since redemption needs the secret itself (denied above) and the
   * matching device id (denied above).
   */
  "reqSigningSecretIssuedAt",
  /*
   * WebAuthn metadata — safe, for the same reason the biometric timestamp
   * pair above is. A registration date and a device label ("Windows Hello",
   * "Chrome profile") are exactly what a security settings screen has to show
   * about a credential the customer registered; neither helps forge an
   * assertion, which needs the private key that never left the authenticator.
   */
  "webauthnDeviceLabel",
  "webauthnRegisteredAt",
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
  /*
   * Whether a reference face is held, without the image.
   *
   * The Security Centre needs this to say whether face verification is available as
   * a recovery method, which is the difference between offering a customer a way
   * back into a locked account and offering them a dead end.
   */
  safe.faceOnFile = !!user.faceTemplateEncrypted;

  /*
   * Put the customer's own date of birth back, decrypted.
   *
   * `users.date_of_birth` is now ciphertext in `date_of_birth_encrypted` (see the
   * column comments in lib/db auth.ts). Without this, every screen that shows a
   * customer their own date of birth — the profile page on both clients, and the
   * "request a correction" form that pre-fills from it — would read null and display
   * "Not provided" for every customer who has one. The apps are already shipped and
   * read `user.dateOfBirth`, so the compatibility has to be on this side.
   *
   * This is the right place for it precisely because it is the only place: fourteen
   * call sites serialise a user, and resolving it at each of them is the copy-pasted
   * partial sanitisation that this module was created to replace.
   *
   * Only touched when at least one of the two columns was actually projected. A
   * narrow select that omits both must be left alone — overwriting `dateOfBirth`
   * with null there would invent a fact the row never carried, which is the
   * absent-property-as-absent-value bug documented in userDateOfBirth.ts.
   */
  if ("dateOfBirthEncrypted" in user || "dateOfBirth" in user) {
    const resolution = resolveDateOfBirth(user);
    if (resolution.status !== "unknown") {
      safe.dateOfBirth = resolution.status === "resolved" ? resolution.value : null;
    }
  }

  return safe;
}
