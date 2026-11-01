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
  // KYC/AML reviewer. Separate from finance because reading a customer's identity
  // documents and moving that customer's money are different jobs, and an operator
  // who cannot express the difference ends up granting both.
  isComplianceAdmin: boolean("is_compliance_admin").default(false).notNull(),
  /**
   * A developer, tester or demo account — not a real person and not a real customer.
   *
   * Exists because "developers must be able to rehearse the money workflows without ever moving real
   * money" is a statement about PEOPLE, and the only markers available before this were environmental
   * (`NODE_ENV`, `ALLOW_TEST_MODE`). An environment flag cannot tell a tester on staging apart from the
   * owner on staging, so it cannot express the rule.
   *
   * Read by the balance-adjustment workflow in two directions: a test ACTOR may only adjust a test
   * CUSTOMER, and a test actor may not approve anything in production. Those checks sit above the Super
   * Admin override deliberately — see `admin/balanceAdjustment.ts`.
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
   * LEGACY PLAINTEXT. Do not read this column directly and never write it again.
   *
   * A date of birth is identity data: combined with a name it is enough to attempt
   * a BVN match, and it is one of the standard knowledge-based answers used to take
   * over a bank account over the phone. It sat here in the clear while the BVN and
   * NIN beside it were AES-256-GCM encrypted, which meant a database dump that
   * revealed nothing about a customer's BVN still revealed their date of birth.
   *
   * The value now lives in `dateOfBirthEncrypted`. This column is retained only so
   * that rows written before the migration remain readable — `readDateOfBirth()` in
   * api-server/src/userDateOfBirth.ts falls back to it — and the migration nulls it
   * as it encrypts. Once no row has a non-null value here the column can be dropped.
   */
  dateOfBirth: varchar("date_of_birth"), // YYYY-MM-DD — LEGACY, see dateOfBirthEncrypted
  /**
   * The customer's date of birth (YYYY-MM-DD), AES-256-GCM encrypted at rest with
   * `KYC_ENCRYPTION_KEY` — the same scheme and the same key as `bvnEncrypted` and
   * `ninEncrypted`, because it is the same category of data.
   *
   * ALWAYS read this through `readDateOfBirth()` / `resolveDateOfBirth()` rather
   * than decrypting inline. Two reasons, both of which have already caused an
   * outage in this codebase for the neighbouring `gender` column:
   *
   *   1. A narrow `db.select({...})` that projects `dateOfBirth` but forgets this
   *      column reads as "no date of birth on file", which routes every affected
   *      customer back into onboarding and refuses to open their wallet. The
   *      resolver reports that case as `unknown` instead of silently as absent, and
   *      `date-of-birth-encryption.test.ts` fails the build on such a projection.
   *   2. A decrypt failure (a rotated key) must not be indistinguishable from a
   *      customer who never supplied a date. The resolver separates them.
   */
  dateOfBirthEncrypted: text("date_of_birth_encrypted"),
  // 9PSB open_wallet (§3) requires a gender code (0=Male, 1=Female) and rejects
  // wallet creation outright without one. There was no column for it, so
  // provisionPsbWallet() read `user.gender` as undefined on every single call and
  // toPsbGender() threw — meaning NO customer could ever be issued an account
  // number, while the caller swallowed the error and told them it was "being
  // created". Stored as the human-readable label and converted at the provider
  // boundary; sourced authoritatively from the BVN/NIN record that 9PSB returns
  // on identity verification, with a customer-supplied value only as fallback.
  gender: varchar("gender"),             // "male" | "female"
  /**
   * Where `dateOfBirth` came from: "SELF" (typed at onboarding) or "BVN"
   * (returned by the identity provider).
   *
   * Onboarding asks the customer for a date of birth before they verify a BVN,
   * because 9PSB needs one to open the wallet and the customer is the only source
   * available at that point. But the bank's record is authoritative: if a
   * customer mistypes their year, a self-entered value silently overwriting the
   * verified one would break the BVN match on every subsequent provider call and
   * be invisible to everyone.
   *
   * So the rule this column enforces is one-directional: a BVN-sourced date
   * always overwrites a self-entered one, and a self-entered one never overwrites
   * a BVN-sourced one.
   */
  dateOfBirthSource: varchar("date_of_birth_source"), // null | SELF | BVN
  // §3 sends placeOfBirth alongside gender. Optional for the customer, but kept
  // so a value obtained once is not re-requested on a provisioning retry.
  placeOfBirth: varchar("place_of_birth"),
  /**
   * The composed single-line address, which is what 9PSB `open_wallet` takes and
   * what `provisionPsbWallet` reads.
   *
   * DERIVED, not authoritative — built from the structured columns below by
   * `formatNigerianAddress()`. It used to be the only address storage, written by
   * `POST /api/kyc/address` as `` `${address}, ${city}, ${state}` ``, which meant
   * the parts could never be read back, validated, or shown in a form the
   * customer could correct.
   */
  address: text("address"),
  /**
   * Structured residential address, collected during onboarding.
   *
   * Nigeria is assumed; there is deliberately no country column. `state` and
   * `lga` are validated against @workspace/nigeria server-side — an LGA that
   * exists but belongs to a different state is exactly what a dependent dropdown
   * produces when the state is changed after the LGA is picked.
   */
  streetAddress: text("street_address"),
  city: varchar("city"),
  state: varchar("state"),
  lga: varchar("lga"),
  /**
   * Postcode. Collected because the USD card issuer requires one, and for no other reason.
   *
   * 9PSB asks for no postcode anywhere — neither `open_wallet` nor `wallet_upgrade` has the field,
   * so naira banking never needed it and onboarding never asked. Swerv's customer KYC rejects a
   * submission without it, which made every USD card impossible.
   *
   * Deliberately NOT validated against a code table. Nigeria has NIPOST codes but they are rarely
   * used in practice, and `@workspace/nigeria` holds no postcode data — a strict validator would
   * refuse correct-but-unusual entries from customers who know their own address better than we do.
   * The issuer does not check the value either. So this is stored as given.
   */
  postalCode: varchar("postal_code"),
  /**
   * Where the postcode came from. `'USER_ENTERED'` | `'ADMIN_SET'` | null for legacy rows.
   *
   * ## Why provenance is worth a column
   *
   * The postcode is forwarded to a licensed card issuer as part of a KYC submission — a
   * statement about where a customer lives. There was a proposal to fill it in
   * automatically for existing verified customers from their state (Lagos → 100001,
   * Abuja → 900001). Those are real NIPOST head-office codes, which is what makes the
   * idea plausible, and it was rejected: NIPOST codes identify a delivery area, a state
   * holds hundreds of them, and a code that is real but belongs to somewhere else is
   * worse than a blank one — a blank is visibly missing, whereas a wrong code looks
   * verified. Prefilling a guess for the customer to "confirm" is the same act with an
   * extra tap, since a prefilled field gets accepted rather than read.
   *
   * This column is what keeps that decision honest rather than merely intended. If a
   * value can only ever be written alongside `'USER_ENTERED'`, then a future backfill
   * that stamps derived codes across the table has to declare itself, and any question
   * from the issuer or a regulator about a given customer's postcode has an answer.
   *
   * There is deliberately no `'DERIVED'` value. Adding one is the change that would need
   * discussing, and it should be visible in a diff.
   */
  postalCodeSource: varchar("postal_code_source"),
  // Encrypted PII (AES-256-GCM — see server/kyc.ts encryptPii/decryptPii)
  bvnEncrypted: text("bvn_encrypted"),   // encrypted BVN — NEVER log plain text
  ninEncrypted: text("nin_encrypted"),   // encrypted NIN — NEVER log plain text
  /*
   * Which ID document the customer submitted for their Tier 2 upgrade, as a 9PSB
   * WaaS v3.1 §6a numeric code:
   *
   *   1 – National ID (NIN)   2 – Driver's Licence
   *   3 – Voter's Card        4 – International Passport
   *
   * Tier 2 previously demanded an 11-digit NIN and nothing else, so a customer
   * holding only a driver's licence, voter's card or passport could not verify at
   * all — even though 9PSB accepts all four and their own reference payload sends
   * `"nin": ""`. These columns record what was actually presented.
   */
  kycIdType: text("kyc_id_type"),
  /** Encrypted ID number for the submitted document. Never log in plain text. */
  kycIdNumberEncrypted: text("kyc_id_number_encrypted"),
  // KYC pipeline statuses
  // Identity-verification state from the KYC provider (9PSB identity API).
  // Renamed from monnify_status when Monnify was removed (2026-08-12).
  identityStatus: varchar("identity_status"), // null | PENDING | VERIFIED | FAILED | SIMULATED
  /**
   * When `identity_status` last became PENDING — i.e. when a Tier 2 upgrade was submitted.
   *
   * The reconciler previously used `updated_at` for this. That is a generic row-touch
   * timestamp written by dozens of unrelated updates (profile edits, compliance re-rating,
   * admin actions), and using it as the pending clock had two consequences that both hid
   * stuck customers:
   *
   *   1. Any touch pushed the row back inside the 30-minute "give the webhook a chance"
   *      cutoff, so a row touched more often than that was never polled at all.
   *   2. Any touch reset the 72-hour stale clock, so the alert that says "a human should
   *      look at this" could be deferred indefinitely.
   *
   * `updated_at` is also nullable, and the reconciler's `updated_at < cutoff` filter
   * silently drops NULL rows entirely — SQL comparisons against NULL are not false, they
   * are unknown, and the row never matches.
   *
   * This column is written only when the upgrade is submitted and cleared only when it
   * concludes, so it means exactly one thing.
   */
  identityPendingSince: timestamp("identity_pending_since"),
  /*
   * ── Removed: allawee_status / allawee_customer_id ───────────────────────────
   *
   * Two vendor-named columns held a card issuer's customer id and its KYC verdict.
   * `provider_customers` replaced them — keyed (user_id, provider), so a customer can
   * hold an identity at more than one issuer — and the retired issuer was the only
   * thing still writing the old pair.
   *
   * They are dropped from the MODEL, not from the database. There is nothing to gain
   * from a destructive migration against columns nobody reads, and audit rows should
   * outlive the integration that produced them.
   *
   * They had also gone stale in a way that mattered: production held
   * `allawee_status = 'PENDING'` for a customer whose real card-issuer record said
   * APPROVED with `card_eligible = true`, and a different customer id — because the
   * mirror was only ever written for the retired issuer. The admin compliance queue
   * rendered that stale PENDING as the customer's card-KYC badge. Anything wanting
   * that status now reads `provider_customers`, which is the record the issuer
   * actually answered.
   */
  kycRejectionReason: text("kyc_rejection_reason"), // why KYC was rejected
  // Tier 3 address document review
  kycStatus: varchar("kyc_status"),         // null | PENDING_REVIEW | APPROVED | REJECTED
  kycDocPath: text("kyc_doc_path"),         // server-side filename of uploaded proof-of-address
  kycReviewedBy: text("kyc_reviewed_by"),   // admin user ID who approved/rejected
  kycReviewedAt: timestamp("kyc_reviewed_at"), // timestamp of admin review

  /*
   * ── PREMIUM VIP: THE ONLY PER-USER LIMIT OVERRIDE ──────────────────────────
   *
   * Every limit in this system is per-TIER, not per-user: `TIER_LIMITS` in
   * `limits.ts` is a compiled table keyed by `kyc_tier`, and the operator overrides
   * are global `card_settings` rows. So before these columns there was no way to
   * raise one customer's ceiling — the only per-user knobs that existed pointed
   * DOWNWARD (`pnd_restricted_at`, `is_manually_locked`, `account_locked_until`,
   * `transfer_hold_until`, `reactivation_limit_until`).
   *
   * That matters because the obvious implementation of a VIP upgrade — writing
   * `max_daily_transfer_ngn` in `bank_controls` — is wrong twice over: that table is
   * global, so it would raise the ceiling for every customer at once, and nothing on
   * the money path reads those keys anyway, so it would also have changed nothing.
   *
   * Null means "no grant, use the tier table", which is every existing row.
   */
  /** Approved daily ceiling in naira. Clamped to `REGULATORY_TIER_CEILINGS[3]` on grant. */
  premiumVipDailyNgn: numeric("premium_vip_daily_ngn", { precision: 14, scale: 2 }),
  /** Approved per-transaction ceiling in naira. Same clamp. */
  premiumVipPerTxnNgn: numeric("premium_vip_per_txn_ngn", { precision: 14, scale: 2 }),
  /**
   * Waives the maximum-balance ceiling entirely.
   *
   * A boolean rather than a very large number on purpose. The balance cap is enforced
   * on the credit path as `Number.isFinite(cap)`, so "uncapped" is the absence of a
   * limit rather than a big one — encoding it as 999,999,999 would silently become a
   * real ceiling somebody eventually hits, and it would be indistinguishable from a
   * deliberately high grant.
   */
  premiumVipBalanceUncapped: boolean("premium_vip_balance_uncapped").default(false).notNull(),
  premiumVipGrantedAt: timestamp("premium_vip_granted_at"),
  premiumVipGrantedBy: text("premium_vip_granted_by"),
  // Provisioned virtual-account / wallet reference (one per user).
  // Now sourced from 9PSB open_wallet. Renamed from monnify_account_reference.
  walletAccountReference: varchar("wallet_account_reference"),
  // Why the last wallet-provisioning attempt failed, or null when it succeeded.
  //
  // Wallet provisioning runs detached from the request that triggers it, and the
  // failure used to be swallowed into a console.warn — so a customer whose
  // account could not be opened was told it was "being created" and then left
  // waiting forever, with the reason visible only in server logs. Persisting it
  // is what lets both the customer and support see the actual blocker.
  walletProvisioningError: text("wallet_provisioning_error"),
  // Transfer PIN security (bcrypt-hashed, 4-digit)
  transferPinHash: varchar("transfer_pin_hash"),
  pinAttempts: integer("pin_attempts").default(0).notNull(),
  /**
   * When the most recent wrong transaction PIN was entered.
   *
   * ## Why the attempt counter needed a clock
   *
   * `pinAttempts` had no expiry and was cleared in only three places: a correct PIN, the lock being
   * written, and a PIN reset. Nothing else — no cron, no decay, and login did not touch it. So wrong
   * attempts accumulated **indefinitely**.
   *
   * That is what locked a customer out who had not got a single transfer PIN wrong. The budget of
   * four is shared by about fifteen endpoints, several of which move no money — opening the Cards tab
   * fires `POST /api/pin/verify`, and setting a CARD PIN asks for the TRANSACTION PIN to authorise it.
   * A mistype there last week, another today, and two while confirming a card PIN reaches four, and
   * the customer is told "too many incorrect PIN attempts" about attempts they never associated with
   * moving money.
   *
   * With this column the four attempts are a rolling 24-hour budget instead of a lifetime one. See
   * `PIN_ATTEMPT_WINDOW_MS` in `pin.ts` for why the window is exactly 24 hours and why that concedes
   * nothing to an attacker.
   *
   * NULL means no failure has been recorded since the column was added, which is treated as "no
   * recent failures" — the safe reading, because the alternative would be to invent a timestamp and
   * keep a stale count alive.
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
   * `isLoginBlocked` alone was a permanent boolean with no expiry: five wrong
   * passwords locked a customer out until an admin ran
   * POST /api/admin/users/:id/unlock-login. There was no self-service path, no
   * timer, and — the real trap — resetting the password did not clear it, so the
   * one recovery a customer would naturally try left them still receiving 403.
   *
   * A timestamp turns the block into a cooling-off period, which is what actually
   * defeats online brute force: the attacker's throughput collapses while the
   * legitimate owner gets back in without a support ticket. NULL means blocked
   * indefinitely, which is reserved for a deliberate administrative block.
   */
  loginBlockedUntil: timestamp("login_blocked_until"),

  // ── Account deletion lifecycle (see src/accountLifecycle.ts) ───────────────
  //
  // Deletion used to be an immediate hard DELETE across a dozen tables,
  // including `transactions`. For a licensed financial institution that is not a
  // feature, it is the destruction of records it is obliged to keep — and it
  // destroyed the counterparty's evidence too, since a transfer is one row pair
  // shared by two customers.
  //
  // The state machine replaces erasure-on-request with restriction-then-retention:
  //   ACTIVE              — normal
  //   DELETION_REQUESTED  — requested, inside the cancellation window
  //   RESTRICTED          — access withdrawn, contact details erased, financial
  //                         and KYC records retained
  //   ELIGIBLE_FOR_ERASURE— retention period has expired; erasure is now
  //                         permitted but still requires a deliberate act
  deletionState: varchar("deletion_state").default("ACTIVE").notNull(),
  deletionRequestedAt: timestamp("deletion_requested_at"),
  /** When the cancellation window closes and restriction is applied. */
  deletionEffectiveAt: timestamp("deletion_effective_at"),
  /**
   * Earliest date erasure is permitted.
   *
   * NULL means "not yet determined", and is treated as indefinite retention.
   * Failing closed matters here: a null read as "erase now" would delete
   * regulated records because nobody had configured a policy.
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

  // ── Device recognition (see src/deviceFingerprint.ts) ──────────────────────
  //
  // `boundDeviceId` above is the CBN one-device rule: a single allowed device,
  // changing it costs an OTP and a 24-hour spending cap. These columns are a
  // different question — not "is this the one permitted device" but "have we seen
  // this device and this network before". A customer legitimately using a second
  // browser should meet a step-up, not a ₦20k cap.
  //
  // The stored value is a server-computed hash (user agent + accept-language +
  // the client's own id), never the client's id alone. A client-supplied
  // identifier is a claim about a device, not evidence of one.
  /** JSON array of recent device hashes the customer has verified. */
  knownDeviceHashes: text("known_device_hashes"),
  /** Hash of the device on the most recent successful login. */
  lastDeviceHash: text("last_device_hash"),
  /**
   * IP of the most recent successful login, and its /24 (IPv4) or /48 (IPv6).
   *
   * The prefix is what gets compared. Comparing full addresses would flag a
   * customer on mobile data on every single login, which trains people to approve
   * step-ups without reading them — the opposite of the intended effect.
   */
  lastLoginIp: text("last_login_ip"),
  lastLoginIpPrefix: text("last_login_ip_prefix"),
  lastLoginAt: timestamp("last_login_at"),

  // ── Money-out restrictions ─────────────────────────────────────────────────
  //
  // Both are read by limits.evaluateSpend, alongside the KYC tier ceilings and
  // the CBN reactivation cap, so every debit path honours them through one
  // decision function rather than each route remembering to check.
  /**
   * Outgoing transfers are held until this time after a sensitive credential
   * change: PIN reset, password change, or phone number change.
   *
   * A takeover follows a predictable order — change the credential, then move the
   * money. The hold breaks that sequence while leaving the account fully usable
   * for everything that is not irreversible, which is what makes it proportionate
   * enough to apply every time rather than only on a risk score.
   */
  transferHoldUntil: timestamp("transfer_hold_until"),
  /** Why the hold was applied, for the message the customer sees. */
  transferHoldReason: text("transfer_hold_reason"),

  // ── Post No Debit (see src/pnd.ts) ─────────────────────────────────────────
  /**
   * When an administrator applied Post No Debit. NULL means not restricted.
   *
   * PND is the banking control for "this account may receive but may not pay out",
   * applied on a fraud report, a court order, or a compliance investigation. It is
   * indefinite: it ends when a human lifts it, not when a timer expires.
   *
   * ── WHY NOT `isManuallyLocked` ───────────────────────────────────────────────
   *
   * `isManuallyLocked` already has exactly these semantics — indefinite, debit-only,
   * and already wired into `evaluateSpend`, `checkLockout` and `verifyTransferPin` —
   * and nothing in the codebase has ever set it to `true`. It looks like a
   * ready-made PND slot, and adopting it would be a security hole:
   *
   *   pin.ts:22  setTransferPin()  → sets isManuallyLocked: false
   *   pin.ts:98  lockAccount()     → sets isManuallyLocked: false
   *
   * Both are reachable by the CUSTOMER. A customer under PND could lift it by
   * resetting their own PIN, or by deliberately failing four PIN attempts. That is
   * harmless today only because nothing sets the flag; the moment PND used it, the
   * restriction would be self-service.
   *
   * ── WHY NOT A SINGLE `users.status` COLUMN ───────────────────────────────────
   *
   * The brief asks for `users.status = 'RESTRICTED_PND'`. There is no `status` column,
   * and restriction here is already spread across roughly fifteen independent columns
   * — isSuspended, six `can*` service flags, accountLockedUntil, isManuallyLocked,
   * transferHold*, riskRating, reactivationLimitUntil, deletionState. Adding a
   * `status` column that only ever holds PND would be a lie by naming: every reader
   * would reasonably expect it to answer "what state is this account in", and it
   * would answer for one of fifteen. Collapsing all fifteen into one column is a real
   * improvement and a much larger, riskier change than this one.
   *
   * A timestamp rather than a boolean, so the flag and its "when" cannot disagree —
   * the same reason `declineReviewRequiredAt` on virtual_cards is a timestamp.
   */
  pndRestrictedAt: timestamp("pnd_restricted_at"),
  /** Why PND was applied. Shown to the customer, so it must be safe to disclose. */
  pndReason: text("pnd_reason"),
  /** The admin who applied it. Required for the compliance trail. */
  pndAppliedBy: text("pnd_applied_by"),

  // ── Customer security restriction: Duress PIN / Emergency Lock (api-server/src/security/) ──
  /**
   * `DURESS` (silent: entered the duress PIN) or `EMERGENCY_LOCK` (the customer locked the account).
   * While set, every money-out and sensitive change is refused; inbound money is credited normally.
   * Cleared ONLY by a completed recovery (security/recovery.ts), never by time and never by a PIN
   * reset, unlike `isManuallyLocked`.
   */
  securityRestriction: text("security_restriction"),
  securityRestrictedAt: timestamp("security_restricted_at"),
  /** bcrypt hash of the customer's duress PIN. Never equal to the transaction PIN. */
  duressPinHash: text("duress_pin_hash"),
  duressPinSetAt: timestamp("duress_pin_set_at"),

  // ── Facial verification (see src/biometrics/) ──────────────────────────────
  /**
   * Reference face artifact, AES-256-GCM encrypted with KYC_ENCRYPTION_KEY.
   *
   * 9PSB's identity API does NOT return a face template or an image URL — its
   * FACIAL response carries the same text identity fields as the OTP response
   * plus `validated: true`. So the baseline stored here is the selfie the
   * customer supplied on the check the provider validated: provider-attested at
   * the moment of capture, which is the strongest artifact the integration
   * actually yields. If 9PSB later returns a template, this column holds it
   * instead with no schema change.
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
   * Deliberately NOT cleared by the lockout timer running out. Time passing is
   * evidence that time has passed; it is not evidence about who is holding the
   * password. Cleared only by a successful facial check.
   */
  requiresFacialVerification: boolean("requires_facial_verification").default(false).notNull(),
  facialVerifiedAt: timestamp("facial_verified_at"),

  // ── Biometric quick sign-in (see src/biometricAuth.ts) ─────────────────────
  //
  // A device-bound refresh credential, so a customer can sign in with Face ID or
  // a fingerprint instead of retyping their password — the "quick login" every
  // bank app offers.
  //
  // Why this needs to exist at all: biometrics on a phone authenticate the person
  // to the DEVICE, not to us. `expo-local-authentication` returns a boolean, and a
  // boolean from the client is a claim, not evidence — the app-lock gate is
  // explicit that it is a privacy gate over an already-authenticated session and
  // not an authorisation boundary. To turn a local biometric success into a
  // PulsePay session there has to be a real credential on the device that the
  // biometric releases, and that credential has to be verifiable here.
  //
  // Why not just store the password: `lib/secureStorage.ts` states that the raw
  // password must never be stored, and it is right. A password is reusable across
  // every channel, cannot be scoped to one device, and cannot be revoked without
  // changing it everywhere. This token is single-purpose, bound to one device id,
  // rotated on every use, and revocable on its own.
  //
  // One token per user, not a table: the CBN one-account-one-device rule already
  // permits exactly one bound device, so a second row could never be legitimately
  // used.
  /**
   * SHA-256 of the trust token. Never the token itself.
   *
   * Plain SHA-256 rather than bcrypt is correct here and only here: the token is
   * 32 bytes from a CSPRNG, so there is no dictionary to attack and no work factor
   * worth paying on a value with 256 bits of entropy. Passwords need bcrypt
   * because humans choose them.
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
  /** When the current token was issued — every use rotates it, so this moves. */
  biometricTokenIssuedAt: timestamp("biometric_token_issued_at"),
  // ── Biometric authorisation for the TRANSACTION PIN ──────────────────────
  //
  // A SECOND, entirely separate credential. See api-server/src/biometricPin.ts.
  //
  // It would have been less code to let the sign-in token above also authorise a
  // debit, and that is precisely what must not be possible. The sign-in token
  // stands in for the PASSWORD — knowing it means "this is the account holder's
  // enrolled handset". The transaction PIN answers a different question: "the
  // person holding this handset right now intends to move this money." A single
  // credential answering both would mean a phone unlocked once in the morning
  // could spend from the wallet all day, and would mean the login token's own
  // rotation schedule silently set the security of every payment.
  //
  // So: separate columns, separate hash lookup, separate expiry, separate
  // revocation. A sign-in token presented to the payment authorisation endpoint
  // is not found, because it is not in this column.
  /**
   * SHA-256 of the payment-authorisation token. Never the token itself.
   *
   * Same reasoning as `biometricTokenHash` for why plain SHA-256 is right on a
   * 32-byte CSPRNG value. Different column so the two credentials cannot be
   * confused by a query, and so revoking one does not have to mean revoking both.
   */
  txnBiometricTokenHash: text("txn_biometric_token_hash"),
  /** The device this payment credential is valid from. Checked on every use. */
  txnBiometricTokenDeviceId: text("txn_biometric_token_device_id"),
  /**
   * Hard expiry, shorter than the sign-in token's.
   *
   * A customer who never types their transaction PIN forgets it, and forgetting
   * the transaction PIN is expensive — it needs a reset, which applies a
   * money-out hold. Expiring the biometric shortcut brings the PIN back into use
   * before that happens.
   */
  txnBiometricTokenExpiresAt: timestamp("txn_biometric_token_expires_at"),
  /** When the current payment credential was issued — rotated on every use. */
  txnBiometricTokenIssuedAt: timestamp("txn_biometric_token_issued_at"),
  // ── Request signing (HMAC) for money-moving endpoints ────────────────────
  //
  // See api-server/src/requestSigning.ts. A per-device secret, issued at the
  // same moment the device itself is bound (login, biometric login, device
  // reactivation), used to HMAC-sign the body of a transfer/card/vault request
  // so a party that can present a valid session and device id but does NOT hold
  // this secret cannot forge or silently alter a money-moving request, and a
  // captured request cannot be replayed outside a short timestamp window.
  //
  // One secret per account, not per request or per token, because the CBN
  // one-account-one-device rule already permits exactly one bound device — the
  // same reasoning `biometricTokenHash` above uses for storing a single row
  // rather than a table.
  /**
   * The signing secret, AES-256-GCM encrypted at rest with `encryptPii` (see
   * kyc.ts) — NOT hashed. HMAC verification is recomputing the signature and
   * comparing it, which requires the actual secret on the server side; a hash,
   * useful for a bearer credential we only ever need to RECOGNISE (like
   * `biometricTokenHash` above), is useless here because it cannot be used to
   * compute anything. Encryption is the correct control for a secret the server
   * must be able to read, and it is the same encryption already trusted for BVN
   * and NIN.
   */
  reqSigningSecretEncrypted: text("req_signing_secret_encrypted"),
  /** The device this secret was issued to. A signature computed elsewhere is refused even if it verifies. */
  reqSigningSecretDeviceId: text("req_signing_secret_device_id"),
  /** When the current secret was issued — rotates every time the device (re)binds. */
  reqSigningSecretIssuedAt: timestamp("req_signing_secret_issued_at"),
  // ── WebAuthn / Passkey authorisation for the TRANSACTION PIN (web) ───────
  //
  // The web equivalent of the mobile txnBiometricToken* columns above and
  // biometricPin.ts's design: a SEPARATE credential from anything that signs
  // the customer IN, used only to authorise a money-moving action, on the same
  // terms as a biometric grant — scoped, single-use, checked after the
  // lockout, never a bypass of the transaction PIN itself.
  //
  // See api-server/src/webauthn.ts. One credential per user for the simple
  // case; re-registering replaces the previous one — mirroring the
  // "one bound device" model the CBN rule already applies to mobile, rather
  // than introducing a second, looser model for web.
  /** Base64url credential ID from the authenticator. The public key's lookup key. */
  webauthnCredentialId: text("webauthn_credential_id"),
  /** COSE public key, base64url — used to verify an assertion. Not a secret; safe at rest. */
  webauthnPublicKey: text("webauthn_public_key"),
  /** Signature counter, for clone detection — see webauthn.ts. */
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
   * A name is printed on statements, embossed on the card and shown to anybody doing an
   * account-name enquiry before paying this customer, so it does not change the instant
   * somebody types it — see `nameChangeSchedule.ts` for the full reasoning and
   * `nameChangePromoter.ts` for the sweep that applies these.
   *
   * The COMPLETE intended name is stored, not a per-field diff, because
   * `pendingMiddleName = null` would otherwise mean both "not changing it" and "clear
   * it". `pendingNameEffectiveAt` being non-null is the only signal that a change is
   * armed; when it fires all three fields are written verbatim.
   */
  pendingFirstName: varchar("pending_first_name"),
  pendingMiddleName: varchar("pending_middle_name"),
  pendingLastName: varchar("pending_last_name"),
  pendingNameEffectiveAt: timestamp("pending_name_effective_at"),
  // Email OTP verification — must be true before the account can be used
  isVerified: boolean("is_verified").default(false).notNull(),
  /** When email verification completed. `isVerified` remains the boolean gate. */
  emailVerifiedAt: timestamp("email_verified_at"),
  /**
   * Whether the customer proved possession of their phone number.
   *
   * This did not exist, and neither did the flow. Signup sent the SAME email OTP
   * over SMS as a courtesy, so verifying by email marked the account verified and
   * the phone was never proven at all — a typo'd number sailed through, and every
   * SMS alert and every OTP afterwards went to a stranger.
   *
   * Enforcement is conditional on the SMS provider being configured: `sendSms()`
   * returns silently without TERMII_API_KEY, so hard-requiring this on a
   * deployment with no key would lock out every new customer. See
   * `phoneVerificationEnforced()` in localAuth.
   */
  phoneVerified: boolean("phone_verified").default(false).notNull(),
  phoneVerifiedAt: timestamp("phone_verified_at"),
  /**
   * How far through onboarding this customer is.
   *
   * ACCOUNT → VERIFY → PERSONAL → ADDRESS → COMPLETE
   *
   * Registration no longer ends at "account created": 9PSB needs a date of birth,
   * a gender and an address to open a wallet, and collecting them later meant
   * account generation failed at the moment the customer first wanted to use the
   * product. They are now required to reach the dashboard.
   *
   * COMPLETE is the gate the rest of the app checks. Every user who existed
   * before this column was added is backfilled to COMPLETE — they were never
   * asked for these details and must not be dragged back through onboarding. That
   * also means COMPLETE does NOT imply `phoneVerified`, which is why the two are
   * separate columns.
   */
  onboardingStep: varchar("onboarding_step").default("ACCOUNT").notNull(),
  /**
   * Terms & Privacy consent — the timestamp, the version, and the IP it came from.
   *
   * The signup form has always had a required checkbox, and the client
   * destructured `termsAccepted` out of the request body before sending it. So
   * consent was collected, shown to the customer as required, and then discarded:
   * no record existed that any customer had ever agreed to anything, which is not
   * a defensible position for a regulated payment service.
   */
  termsAcceptedAt: timestamp("terms_accepted_at"),
  termsVersion: varchar("terms_version"),
  termsAcceptedIp: varchar("terms_accepted_ip"),
  // Compliance risk profile
  riskRating: text("risk_rating").default("LOW").notNull(),            // LOW | MEDIUM | HIGH | BLOCKED
  failedVerificationCount: integer("failed_verification_count").default(0).notNull(),
  /*
   * INDIVIDUAL | BUSINESS — which limit table applies.
   *
   * Only ever written by the admin approval path (see business_verifications).
   * A customer cannot set this, directly or indirectly: the KYB submission
   * endpoint writes an application, never this column. Granting it lifts every
   * PulsePay balance and spend ceiling, so it is the single most valuable field
   * in this table to an attacker.
   *
   * "Unlimited" applies ONLY to the tier ceiling. Fraud scoring, compliance
   * blocks, provider limits and admin controls all still apply — see
   * BUSINESS_LIMITS in api-server/src/limits.ts.
   */
  accountType: text("account_type").default("INDIVIDUAL").notNull(),
  /**
   * When this customer asked to stop receiving admin BROADCASTS. Null means they have not.
   *
   * ## What it does and does not silence
   *
   * Broadcasts only — the announcements an administrator composes. It has NO effect on
   * transactional mail, and that separation is the whole design:
   *
   *   silenced      "PulsePay now supports X", "scheduled maintenance on Sunday"
   *   NOT silenced  a debit alert, an OTP, a password reset, a KYC decision, a card freeze,
   *                 a failed-payment refund
   *
   * A debit alert is not marketing. It is the customer's record that their money moved, and in
   * several cases the only notice they get that something was charged. Letting one opt-out
   * suppress both would turn "stop emailing me about features" into "stop telling me when money
   * leaves my account", which is a fraud-detection hole disguised as a preference. `queueEmail`
   * therefore does NOT consult this column; only the broadcast audience query does.
   *
   * ## Why a timestamp rather than a boolean
   *
   * "When did they opt out" is the question a complaint actually asks — a customer saying they
   * still received a newsletter is answered by comparing this against the broadcast's `created_at`,
   * which a boolean cannot do. Same reasoning as `termsAcceptedAt` above.
   */
  broadcastOptOutAt: timestamp("broadcast_opt_out_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export type UpsertUser = typeof users.$inferInsert;
export type User = typeof users.$inferSelect;
