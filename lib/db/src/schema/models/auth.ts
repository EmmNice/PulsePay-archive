import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, numeric, pgTable, text, timestamp, varchar } from "drizzle-orm/pg-core";

export const sessions = pgTable(
  "sessions",
  {
    sid: varchar("sid").primaryKey(),
    sess: jsonb("sess").notNull(),
    expire: timestamp("expire").notNull(),
  },
  (table) => [index("IDX_session_expire").on(table.expire)]
);

export const users = pgTable("users", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  email: varchar("email").unique(),
  firstName: varchar("first_name"),
  lastName: varchar("last_name"),
  middleName: varchar("middle_name"),
  profileImageUrl: varchar("profile_image_url"),
  phone: varchar("phone"),
  passwordHash: varchar("password_hash"),
  authProvider: varchar("auth_provider").default("local").notNull(),
  isAdmin: boolean("is_admin").default(false).notNull(),
  isSuperAdmin: boolean("is_super_admin").default(false).notNull(),
  isFinanceAdmin: boolean("is_finance_admin").default(false).notNull(),
  isSupportAdmin: boolean("is_support_admin").default(false).notNull(),
  isCardAdmin: boolean("is_card_admin").default(false).notNull(),
  // KYC/AML reviewer. Kept separate from finance so that reading a customer's identity
  // documents does not also grant moving that customer's money.
  isComplianceAdmin: boolean("is_compliance_admin").default(false).notNull(),
  /**
   * A developer, tester or demo account, not a real customer.
   *
   * The balance-adjustment workflow lets a test actor adjust only test customers and approve nothing
   * in production. Environment flags cannot tell people apart, so this is per user. These checks sit
   * above the Super Admin override; see `admin/balanceAdjustment.ts`.
   */
  isTestActor: boolean("is_test_actor").default(false).notNull(),
  isSuspended: boolean("is_suspended").default(false).notNull(),
  adminOtpVerifiedAt: timestamp("admin_otp_verified_at"),
  adminOtpCode: varchar("admin_otp_code"),
  adminOtpExpiresAt: timestamp("admin_otp_expires_at"),
  suspendedReason: text("suspended_reason"),
  canBuyAirtime: boolean("can_buy_airtime").default(true).notNull(),
  canBuyData: boolean("can_buy_data").default(true).notNull(),
  canPayElectricity: boolean("can_pay_electricity").default(true).notNull(),
  canPayCableTV: boolean("can_pay_cable_tv").default(true).notNull(),
  canFundWallet: boolean("can_fund_wallet").default(true).notNull(),
  canUseWallet: boolean("can_use_wallet").default(true).notNull(),
  restrictionReason: text("restriction_reason"),
  // KYC / identity verification
  kycTier: integer("kyc_tier").default(0).notNull(), // 0=Basic 1=BVN 2=NIN 3=Address verified
  bvnVerified: boolean("bvn_verified").default(false).notNull(),
  ninVerified: boolean("nin_verified").default(false).notNull(),
  /**
   * Legacy plaintext date of birth. Do not read this column directly and never write it.
   *
   * The value now lives in `dateOfBirthEncrypted`. This column is kept only so rows written before
   * the migration stay readable (`readDateOfBirth()` in api-server/src/userDateOfBirth.ts falls back
   * to it), and the migration nulls it as it encrypts. Drop it once no row has a value.
   */
  dateOfBirth: varchar("date_of_birth"), // YYYY-MM-DD, legacy, see dateOfBirthEncrypted
  /**
   * The customer's date of birth (YYYY-MM-DD), AES-256-GCM encrypted with `KYC_ENCRYPTION_KEY`,
   * the same scheme and key as `bvnEncrypted` and `ninEncrypted`.
   *
   * Always read through `readDateOfBirth()` / `resolveDateOfBirth()`. A narrow select that omits this
   * column would read as "no date of birth" and send the customer back into onboarding, and a decrypt
   * failure (rotated key) must stay distinguishable from a missing value. The resolver reports both as
   * `unknown`, and `date-of-birth-encryption.test.ts` fails on such a projection.
   */
  dateOfBirthEncrypted: text("date_of_birth_encrypted"),
  // 9PSB open_wallet (§3) rejects wallet creation without a gender code (0=Male, 1=Female).
  // Stored as the label and converted at the provider boundary. Sourced from the BVN/NIN record
  // 9PSB returns on identity verification, with a customer-supplied value only as fallback.
  gender: varchar("gender"),             // "male" | "female"
  /**
   * Where `dateOfBirth` came from: "SELF" (typed at onboarding) or "BVN" (returned by the
   * identity provider).
   *
   * The bank's record is authoritative: a BVN-sourced date always overwrites a self-entered one,
   * and a self-entered one never overwrites a BVN-sourced one, so a mistyped year cannot break the
   * BVN match on later provider calls.
   */
  dateOfBirthSource: varchar("date_of_birth_source"), // null | SELF | BVN
  // §3 sends placeOfBirth alongside gender. Optional for the customer, but kept
  // so a value obtained once is not re-requested on a provisioning retry.
  placeOfBirth: varchar("place_of_birth"),
  /**
   * The composed single-line address, which 9PSB `open_wallet` takes and `provisionPsbWallet` reads.
   * Derived from the structured columns below by `formatNigerianAddress()`; not authoritative.
   */
  address: text("address"),
  /**
   * Structured residential address, collected during onboarding.
   *
   * Nigeria is assumed, so there is no country column. `state` and `lga` are validated server-side
   * against @workspace/nigeria, including that the LGA belongs to the chosen state.
   */
  streetAddress: text("street_address"),
  city: varchar("city"),
  state: varchar("state"),
  lga: varchar("lga"),
  /**
   * Postcode. Collected only because the USD card issuer requires one.
   *
   * 9PSB has no postcode field, but Swerv's customer KYC rejects a submission without one. Not
   * validated against a code table: NIPOST codes are rarely used, `@workspace/nigeria` has no
   * postcode data and the issuer does not check the value, so it is stored as given.
   */
  postalCode: varchar("postal_code"),
  /**
   * Where the postcode came from. `'USER_ENTERED'` | `'ADMIN_SET'` | null for legacy rows.
   *
   * The postcode goes to a licensed card issuer as KYC data, so it must not be derived from the
   * state. A real NIPOST code for the wrong area looks verified, whereas a blank is visibly missing.
   * Any backfill has to declare its source here. There is no `'DERIVED'` value; adding one needs
   * discussion.
   */
  postalCodeSource: varchar("postal_code_source"),
  // Encrypted PII (AES-256-GCM, see server/kyc.ts encryptPii/decryptPii)
  bvnEncrypted: text("bvn_encrypted"),   // encrypted BVN, never log in plain text
  ninEncrypted: text("nin_encrypted"),   // encrypted NIN, never log in plain text
  /*
   * ID document submitted for the Tier 2 upgrade, as a 9PSB WaaS v3.1 §6a numeric code:
   *
   *   1 – National ID (NIN)   2 – Driver's Licence
   *   3 – Voter's Card        4 – International Passport
   */
  kycIdType: text("kyc_id_type"),
  /** Encrypted ID number for the submitted document. Never log in plain text. */
  kycIdNumberEncrypted: text("kyc_id_number_encrypted"),
  // KYC pipeline statuses
  // Identity-verification state from the KYC provider (9PSB identity API). Formerly monnify_status.
  identityStatus: varchar("identity_status"), // null | PENDING | VERIFIED | FAILED | SIMULATED
  /**
   * When `identity_status` last became PENDING, i.e. when a Tier 2 upgrade was submitted.
   *
   * The reconciler uses this rather than `updated_at`, which unrelated updates touch (resetting the
   * 30-minute webhook cutoff and the 72-hour stale alert) and which is nullable, so a
   * `updated_at < cutoff` filter never matches NULL rows. Written only when the upgrade is submitted
   * and cleared only when it concludes.
   */
  identityPendingSince: timestamp("identity_pending_since"),
  /*
   * allawee_status / allawee_customer_id are dropped from the model but not from the database.
   * Card-issuer identity and KYC status live in `provider_customers`, keyed (user_id, provider);
   * read that rather than any legacy mirror.
   */
  kycRejectionReason: text("kyc_rejection_reason"), // why KYC was rejected
  // Tier 3 address document review
  kycStatus: varchar("kyc_status"),         // null | PENDING_REVIEW | APPROVED | REJECTED
  kycDocPath: text("kyc_doc_path"),         // server-side filename of uploaded proof-of-address
  kycReviewedBy: text("kyc_reviewed_by"),   // admin user ID who approved/rejected
  kycReviewedAt: timestamp("kyc_reviewed_at"), // timestamp of admin review

  /*
   * Premium VIP: the only per-user limit override.
   *
   * Other limits are per tier (`TIER_LIMITS` in `limits.ts`) or global (`card_settings`), and the
   * other per-user controls only lower limits. `max_daily_transfer_ngn` in `bank_controls` is global
   * and not read on the money path, so it cannot do this. Null means no grant; the tier table applies.
   */
  /** Approved daily ceiling in naira. Clamped to `REGULATORY_TIER_CEILINGS[3]` on grant. */
  premiumVipDailyNgn: numeric("premium_vip_daily_ngn", { precision: 14, scale: 2 }),
  /** Approved per-transaction ceiling in naira. Same clamp. */
  premiumVipPerTxnNgn: numeric("premium_vip_per_txn_ngn", { precision: 14, scale: 2 }),
  /**
   * Waives the maximum-balance ceiling entirely.
   *
   * A boolean, not a large number: the credit path checks `Number.isFinite(cap)`, so uncapped means
   * no limit, and a value like 999,999,999 would become a real ceiling indistinguishable from a high
   * grant.
   */
  premiumVipBalanceUncapped: boolean("premium_vip_balance_uncapped").default(false).notNull(),
  premiumVipGrantedAt: timestamp("premium_vip_granted_at"),
  premiumVipGrantedBy: text("premium_vip_granted_by"),
  // Provisioned virtual-account / wallet reference (one per user), from 9PSB open_wallet.
  // Formerly monnify_account_reference.
  walletAccountReference: varchar("wallet_account_reference"),
  // Why the last wallet-provisioning attempt failed, or null when it succeeded.
  // Provisioning runs detached from the request, so this is how the customer and support see the blocker.
  walletProvisioningError: text("wallet_provisioning_error"),
  // Transfer PIN security (bcrypt-hashed, 4-digit)
  transferPinHash: varchar("transfer_pin_hash"),
  pinAttempts: integer("pin_attempts").default(0).notNull(),
  /**
   * When the most recent wrong transaction PIN was entered.
   *
   * Makes the four PIN attempts a rolling 24-hour budget rather than a lifetime one. About fifteen
   * endpoints share the budget, including ones that move no money (opening the Cards tab, setting a
   * card PIN), so old mistypes would otherwise add up to a lockout. See `PIN_ATTEMPT_WINDOW_MS` in
   * `pin.ts`. NULL means no recent failures.
   */
  pinLastFailedAt: timestamp("pin_last_failed_at"),
  accountLockedUntil: timestamp("account_locked_until"),
  isManuallyLocked: boolean("is_manually_locked").default(false).notNull(),
  forcesPinReset: boolean("forces_pin_reset").default(false).notNull(),
  // Login brute-force protection
  passwordAttempts: integer("password_attempts").default(0).notNull(),
  /**
   * When a login block lapses on its own.
   *
   * Turns the block into a cooling-off period, which slows online brute force while letting the
   * owner back in without a support ticket. NULL means blocked indefinitely, which is reserved for a
   * deliberate administrative block.
   */
  loginBlockedUntil: timestamp("login_blocked_until"),

  // Account deletion lifecycle (see src/accountLifecycle.ts).
  //
  // A licensed institution must keep financial records, and a transfer row pair is shared with the
  // counterparty, so deletion restricts and then retains rather than erasing:
  //   ACTIVE               normal
  //   DELETION_REQUESTED   requested, inside the cancellation window
  //   RESTRICTED           access withdrawn, contact details erased, financial
  //                        and KYC records retained
  //   ELIGIBLE_FOR_ERASURE retention period has expired; erasure is now
  //                        permitted but still requires a deliberate act
  deletionState: varchar("deletion_state").default("ACTIVE").notNull(),
  deletionRequestedAt: timestamp("deletion_requested_at"),
  /** When the cancellation window closes and restriction is applied. */
  deletionEffectiveAt: timestamp("deletion_effective_at"),
  /**
   * Earliest date erasure is permitted.
   *
   * NULL means not yet determined and is treated as indefinite retention, so an unconfigured
   * policy never erases regulated records.
   */
  retentionUntil: timestamp("retention_until"),
  deletionReason: text("deletion_reason"),
  /** Set only when personal data has actually been erased. */
  erasedAt: timestamp("erased_at"),
  isLoginBlocked: boolean("is_login_blocked").default(false).notNull(),
  // Referral & token system
  referralCode: varchar("referral_code"),          // unique 8-char code e.g. "PP7X9K2M"
  referredBy: varchar("referred_by"),              // referral code used at signup
  freeTransferTokens: integer("free_transfer_tokens").default(0).notNull(), // waives transfer markup
  // CBN One-Account-One-Device enforcement
  boundDeviceId: text("bound_device_id"),                        // fingerprint of the one allowed device
  accountState: varchar("account_state").default("ACTIVE").notNull(), // ACTIVE | PENDING_REACTIVATION
  reactivationLimitUntil: timestamp("reactivation_limit_until"), // CBN 24-hour ₦20k cap expires at this time
  /** Why the reduced limit applies: NEW_DEVICE or PHONE_CHANGE (CBN ₦20,000 for 24 hours). */
  restrictedLimitReason: text("restricted_limit_reason"),
  reactivationOtp: text("reactivation_otp"),                     // bcrypt-hashed 6-digit OTP
  reactivationOtpExpiresAt: timestamp("reactivation_otp_expires_at"),
  reactivationOtpAttempts: integer("reactivation_otp_attempts").default(0).notNull(), // brute-force counter

  // Device recognition (see src/deviceFingerprint.ts).
  //
  // Separate from the CBN one-device rule in `boundDeviceId`: these record whether a device and
  // network have been seen before, and an unknown one triggers a step-up rather than the ₦20k cap.
  // The stored value is a server-computed hash (user agent + accept-language + the client's own id),
  // never the client-supplied id alone.
  /** JSON array of recent device hashes the customer has verified. */
  knownDeviceHashes: text("known_device_hashes"),
  /** Hash of the device on the most recent successful login. */
  lastDeviceHash: text("last_device_hash"),
  /**
   * IP of the most recent successful login, and its /24 (IPv4) or /48 (IPv6).
   *
   * The prefix is what gets compared, so a customer on mobile data is not stepped up on every login.
   */
  lastLoginIp: text("last_login_ip"),
  lastLoginIpPrefix: text("last_login_ip_prefix"),
  lastLoginAt: timestamp("last_login_at"),

  // Money-out restrictions. Read by limits.evaluateSpend with the KYC tier ceilings and the CBN
  // reactivation cap, so every debit path honours them through one function.
  /**
   * Outgoing transfers are held until this time after a PIN reset, password change or phone number
   * change. This breaks the usual takeover sequence (change a credential, then move the money) while
   * leaving everything reversible usable, so it applies every time rather than on a risk score.
   */
  transferHoldUntil: timestamp("transfer_hold_until"),
  /** Why the hold was applied, for the message the customer sees. */
  transferHoldReason: text("transfer_hold_reason"),

  // Post No Debit (see src/pnd.ts)
  /**
   * When an administrator applied Post No Debit. NULL means not restricted.
   *
   * PND lets the account receive but not pay out, and lasts until a human lifts it. It does not reuse
   * `isManuallyLocked`, because `setTransferPin()` and `lockAccount()` in pin.ts clear that flag and
   * both are reachable by the customer. There is no general `users.status` column; restriction is
   * spread across many columns. A timestamp, so the flag and its time cannot disagree.
   */
  pndRestrictedAt: timestamp("pnd_restricted_at"),
  /** Why PND was applied. Shown to the customer, so it must be safe to disclose. */
  pndReason: text("pnd_reason"),
  /** The admin who applied it. Required for the compliance trail. */
  pndAppliedBy: text("pnd_applied_by"),

  // Customer security restriction: Duress PIN / Emergency Lock (api-server/src/security/)
  /**
   * `DURESS` (silent: entered the duress PIN) or `EMERGENCY_LOCK` (the customer locked the account).
   * While set, every money-out and sensitive change is refused; inbound money is credited normally.
   * Cleared only by a completed recovery (security/recovery.ts), never by time or a PIN reset,
   * unlike `isManuallyLocked`.
   */
  securityRestriction: text("security_restriction"),
  securityRestrictedAt: timestamp("security_restricted_at"),
  /** bcrypt hash of the customer's duress PIN. Never equal to the transaction PIN. */
  duressPinHash: text("duress_pin_hash"),
  duressPinSetAt: timestamp("duress_pin_set_at"),

  // Facial verification (see src/biometrics/)
  /**
   * Reference face artifact, AES-256-GCM encrypted with KYC_ENCRYPTION_KEY.
   *
   * 9PSB's FACIAL response returns no face template or image URL, only identity fields and
   * `validated: true`. So the baseline is the selfie from the check 9PSB validated. A template
   * could be stored here later without a schema change.
   */
  faceTemplateEncrypted: text("face_template_encrypted"),
  /** Durable object key for the baseline image, when one was stored. */
  faceTemplateObjectKey: text("face_template_object_key"),
  /** Which system attested the baseline: `9PSB` | `MANUAL_REVIEW`. */
  faceTemplateSource: varchar("face_template_source"),
  faceTemplateCapturedAt: timestamp("face_template_captured_at"),
  /**
   * Set when a lockout expires: the password alone no longer restores access.
   *
   * Not cleared when the lockout timer runs out, only by a successful facial check.
   */
  requiresFacialVerification: boolean("requires_facial_verification").default(false).notNull(),
  facialVerifiedAt: timestamp("facial_verified_at"),

  // Biometric quick sign-in (see src/biometricAuth.ts).
  //
  // A device-bound refresh credential released by Face ID or a fingerprint. A local biometric
  // success is only a client-side boolean, so a real credential verifiable here is needed. The raw
  // password is never stored (`lib/secureStorage.ts`); this token is bound to one device, rotated on
  // every use and revocable on its own. One token per user, since the CBN one-device rule allows
  // only one bound device.
  /**
   * SHA-256 of the trust token. Never the token itself.
   *
   * Plain SHA-256 rather than bcrypt is fine because the token is 32 random bytes from a CSPRNG;
   * there is no dictionary to attack. Passwords need bcrypt because humans choose them.
   */
  biometricTokenHash: text("biometric_token_hash"),
  /**
   * The device this token is valid from. A token presented from any other device
   * is refused even if the hash matches, so exfiltrating the value alone is not
   * enough.
   */
  biometricTokenDeviceId: text("biometric_token_device_id"),
  /** Hard expiry. A quick-login credential must not outlive the customer's memory of enrolling it. */
  biometricTokenExpiresAt: timestamp("biometric_token_expires_at"),
  /** When the current token was issued. Every use rotates it. */
  biometricTokenIssuedAt: timestamp("biometric_token_issued_at"),
  // Biometric authorisation for the transaction PIN (see api-server/src/biometricPin.ts).
  //
  // A separate credential from the sign-in token. The sign-in token stands in for the password; this
  // one stands in for the transaction PIN, so an unlocked phone cannot spend all day and the login
  // token's rotation does not set payment security. Separate columns, lookup, expiry and revocation,
  // so a sign-in token presented for payment authorisation is not found.
  /**
   * SHA-256 of the payment-authorisation token. Never the token itself.
   *
   * Plain SHA-256 for the same reason as `biometricTokenHash`. A separate column so the two
   * credentials cannot be confused by a query and can be revoked independently.
   */
  txnBiometricTokenHash: text("txn_biometric_token_hash"),
  /** The device this payment credential is valid from. Checked on every use. */
  txnBiometricTokenDeviceId: text("txn_biometric_token_device_id"),
  /**
   * Hard expiry, shorter than the sign-in token's.
   *
   * A customer who never types their transaction PIN forgets it, and a PIN reset applies a
   * money-out hold. Expiring the shortcut brings the PIN back into use first.
   */
  txnBiometricTokenExpiresAt: timestamp("txn_biometric_token_expires_at"),
  /** When the current payment credential was issued. Rotated on every use. */
  txnBiometricTokenIssuedAt: timestamp("txn_biometric_token_issued_at"),
  // Request signing (HMAC) for money-moving endpoints (see api-server/src/requestSigning.ts).
  //
  // A per-device secret issued when the device is bound (login, biometric login, reactivation) and
  // used to sign transfer, card and vault request bodies, so a stolen session and device id cannot
  // forge or alter a request, and a captured one cannot be replayed outside a short time window.
  // One secret per account, because the CBN rule permits one bound device.
  /**
   * The signing secret, AES-256-GCM encrypted at rest with `encryptPii` (see kyc.ts), not hashed.
   * HMAC verification needs the actual secret on the server, so it must be readable.
   */
  reqSigningSecretEncrypted: text("req_signing_secret_encrypted"),
  /** The device this secret was issued to. A signature computed elsewhere is refused even if it verifies. */
  reqSigningSecretDeviceId: text("req_signing_secret_device_id"),
  /** When the current secret was issued. Rotates every time the device (re)binds. */
  reqSigningSecretIssuedAt: timestamp("req_signing_secret_issued_at"),
  // WebAuthn / passkey authorisation for the transaction PIN on web (see api-server/src/webauthn.ts).
  //
  // The web equivalent of the txnBiometricToken* columns: separate from sign-in, used only to
  // authorise a money-moving action, scoped, single-use, checked after the lockout and never a
  // bypass of the PIN. One credential per user; re-registering replaces it, matching the CBN
  // one-device model.
  /** Base64url credential ID from the authenticator. The public key's lookup key. */
  webauthnCredentialId: text("webauthn_credential_id"),
  /** COSE public key, base64url, used to verify an assertion. Not a secret. */
  webauthnPublicKey: text("webauthn_public_key"),
  /** Signature counter, for clone detection; see webauthn.ts. */
  webauthnCounter: integer("webauthn_counter").default(0),
  /** Browser/OS's own name for the authenticator, shown on the security screen ("Windows Hello", "Chrome profile"). */
  webauthnDeviceLabel: text("webauthn_device_label"),
  webauthnRegisteredAt: timestamp("webauthn_registered_at"),
  /** Consecutive failed facial checks, for its own brute-force ceiling. */
  facialVerificationAttempts: integer("facial_verification_attempts").default(0).notNull(),
  facialVerificationBlockedUntil: timestamp("facial_verification_blocked_until"),
  // Admin-granted permission: user may edit their own name/email once
  allowNameEdit: boolean("allow_name_edit").default(false).notNull(),
  /*
   * A name change that has been authorised but is not live yet.
   *
   * Names appear on statements, cards and account-name enquiries, so changes are scheduled; see
   * `nameChangeSchedule.ts` and `nameChangePromoter.ts`. The complete intended name is stored, since
   * a null `pendingMiddleName` would be ambiguous in a diff. A non-null `pendingNameEffectiveAt` arms
   * the change, and all three fields are then written verbatim.
   */
  pendingFirstName: varchar("pending_first_name"),
  pendingMiddleName: varchar("pending_middle_name"),
  pendingLastName: varchar("pending_last_name"),
  pendingNameEffectiveAt: timestamp("pending_name_effective_at"),
  // Email OTP verification, must be true before the account can be used
  isVerified: boolean("is_verified").default(false).notNull(),
  /** When email verification completed. `isVerified` remains the boolean gate. */
  emailVerifiedAt: timestamp("email_verified_at"),
  /**
   * Whether the customer proved possession of their phone number.
   *
   * Enforced only when the SMS provider is configured: `sendSms()` returns silently without
   * TERMII_API_KEY, so requiring this without a key would lock out every new customer. See
   * `phoneVerificationEnforced()` in localAuth.
   */
  phoneVerified: boolean("phone_verified").default(false).notNull(),
  phoneVerifiedAt: timestamp("phone_verified_at"),
  /**
   * How far through onboarding this customer is.
   *
   * ACCOUNT → VERIFY → PERSONAL → ADDRESS → COMPLETE
   *
   * 9PSB needs a date of birth, gender and address to open a wallet, so these are required before
   * the dashboard. COMPLETE is the gate the app checks. Users who existed before this column were
   * backfilled to COMPLETE, so COMPLETE does not imply `phoneVerified`.
   */
  onboardingStep: varchar("onboarding_step").default("ACCOUNT").notNull(),
  /**
   * Terms & Privacy consent: the timestamp, the version, and the IP it came from. A regulated
   * payment service needs a record that the customer agreed.
   */
  termsAcceptedAt: timestamp("terms_accepted_at"),
  termsVersion: varchar("terms_version"),
  termsAcceptedIp: varchar("terms_accepted_ip"),
  // Compliance risk profile
  riskRating: text("risk_rating").default("LOW").notNull(),            // LOW | MEDIUM | HIGH | BLOCKED
  failedVerificationCount: integer("failed_verification_count").default(0).notNull(),
  /*
   * INDIVIDUAL | BUSINESS, which limit table applies.
   *
   * Written only by the admin approval path (see business_verifications); the KYB submission endpoint
   * writes an application, never this column. BUSINESS lifts every PulsePay balance and spend ceiling,
   * so it is the most valuable field here to an attacker. Fraud scoring, compliance blocks, provider
   * limits and admin controls still apply; see BUSINESS_LIMITS in api-server/src/limits.ts.
   */
  accountType: text("account_type").default("INDIVIDUAL").notNull(),
  /**
   * When this customer asked to stop receiving admin broadcasts. Null means they have not.
   *
   * Silences only administrator announcements, never transactional mail (debit alerts, OTPs, password
   * resets, KYC decisions, card freezes, refunds), which is how customers learn money has moved.
   * `queueEmail` does not consult this column; only the broadcast audience query does. A timestamp so
   * a complaint can be checked against a broadcast's `created_at`.
   */
  broadcastOptOutAt: timestamp("broadcast_opt_out_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export type UpsertUser = typeof users.$inferInsert;
export type User = typeof users.$inferSelect;
