import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, varchar } from "drizzle-orm/pg-core";

/**
 * Identity Vault: one reference row per customer summarising what was verified, by whom and when.
 *
 * The authoritative KYC flags stay on `users`; this row mirrors them via `syncIdentityRecordFromUser`
 * so a vault fault never blocks onboarding. Full BVN/NIN stay encrypted on `users` only (9PSB's
 * wallet upgrade needs them). Here we keep the last four digits and an HMAC-SHA256 blind index
 * (`IDENTITY_INDEX_KEY`, product name in the input) to detect a BVN reused across accounts.
 * `product_scope` is fixed to 'pulsepay' by a CHECK constraint (see `migrate_identity_vault.ts`).
 */
export const identityRecords = pgTable(
  "identity_records",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    userId: varchar("user_id").notNull(),
    productScope: varchar("product_scope").notNull().default("pulsepay"),
    kycTier: integer("kyc_tier").notNull().default(0),
    /** NONE | PENDING | VERIFIED | FAILED | SIMULATED, mirrors users.identity_status. */
    kycStatus: varchar("kyc_status").notNull().default("NONE"),
    /** NONE | VERIFIED */
    bvnStatus: varchar("bvn_status").notNull().default("NONE"),
    bvnLast4: varchar("bvn_last4"),
    bvnIndex: varchar("bvn_index"),
    bvnVerifiedAt: timestamp("bvn_verified_at"),
    bvnProvider: varchar("bvn_provider"),
    bvnProviderRef: varchar("bvn_provider_ref"),
    ninStatus: varchar("nin_status").notNull().default("NONE"),
    ninLast4: varchar("nin_last4"),
    ninIndex: varchar("nin_index"),
    ninVerifiedAt: timestamp("nin_verified_at"),
    ninProvider: varchar("nin_provider"),
    ninProviderRef: varchar("nin_provider_ref"),
    /** How 9PSB's approval reached us: PROVIDER_RESPONSE | WEBHOOK | PROVIDER_REQUERY | LEGACY_BACKFILL. */
    bvnConfirmationSource: varchar("bvn_confirmation_source"),
    ninConfirmationSource: varchar("nin_confirmation_source"),
    /**
     * AES-256-GCM (piiCrypto) JSON of the identity attributes 9PSB returned when it approved the
     * BVN: names, date of birth, gender, phone, email, address. Never the identity number itself.
     */
    verifiedProfileEncrypted: text("verified_profile_encrypted"),
    /** NONE | PENDING | ENROLLED | FAILED | REVOKED, mirrors the active facial enrollment. */
    facialStatus: varchar("facial_status").notNull().default("NONE"),
    /** Set when another PulsePay account holds the same BVN/NIN index. Blocks facial enrollment. */
    duplicateFlaggedAt: timestamp("duplicate_flagged_at"),
    duplicateOfUserId: varchar("duplicate_of_user_id"),
    /** The account staff last reviewed and cleared as not-a-duplicate; that pair is not re-flagged. */
    duplicateReviewedUserId: varchar("duplicate_reviewed_user_id"),
    /** Erasure lifecycle, set by the account-closure path. */
    erasedAt: timestamp("erased_at"),
    lastSyncedAt: timestamp("last_synced_at").defaultNow(),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
  },
  (t) => [
    uniqueIndex("identity_records_user_idx").on(t.userId),
    index("identity_records_bvn_index_idx").on(t.bvnIndex),
    index("identity_records_nin_index_idx").on(t.ninIndex),
    index("identity_records_kyc_status_idx").on(t.kycStatus),
    check("identity_records_product_scope_check", sql`${t.productScope} = 'pulsepay'`),
  ],
);

/**
 * Append-only history of identity verifications (BVN, NIN, facial enrollment, facial verification).
 *
 * Holds outcomes and provider references only, never the identity number, image or provider
 * payload. `reason_code` is a scrubbed internal code (e.g. LIVENESS_FAILED), not provider text.
 */
export const identityVerificationEvents = pgTable(
  "identity_verification_events",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    userId: varchar("user_id").notNull(),
    productScope: varchar("product_scope").notNull().default("pulsepay"),
    /** BVN | NIN | FACIAL_ENROLLMENT | FACIAL_VERIFICATION | DUPLICATE_CHECK */
    kind: varchar("kind").notNull(),
    provider: varchar("provider").notNull(),
    providerRef: varchar("provider_ref"),
    /** PASSED | FAILED | PENDING | REVIEW | ERROR | FLAGGED */
    outcome: varchar("outcome").notNull(),
    reasonCode: varchar("reason_code"),
    /** SANDBOX | LIVE | SIMULATED: which environment produced this result. */
    environment: varchar("environment").notNull(),
    confirmationSource: varchar("confirmation_source"),
    /**
     * Idempotency key: one row per (kind, outcome, provider reference / submission attempt), so
     * duplicate webhooks or a webhook plus a reconciler pass insert once.
     */
    dedupeKey: varchar("dedupe_key"),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (t) => [
    index("identity_events_user_idx").on(t.userId, t.createdAt),
    uniqueIndex("identity_events_dedupe_idx").on(t.dedupeKey),
    index("identity_events_outcome_idx").on(t.outcome, t.createdAt),
    check("identity_verification_events_product_scope_check", sql`${t.productScope} = 'pulsepay'`),
  ],
);

/**
 * Biometric consent records. A consent is never updated in place except to stamp `withdrawn_at`,
 * so the row is the evidence of what the customer agreed to and when.
 */
export const biometricConsents = pgTable(
  "biometric_consents",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    userId: varchar("user_id").notNull(),
    productScope: varchar("product_scope").notNull().default("pulsepay"),
    /** FACIAL_ENROLLMENT, the only purpose a consent here covers. */
    purpose: varchar("purpose").notNull(),
    noticeVersion: varchar("notice_version").notNull(),
    grantedAt: timestamp("granted_at").notNull().defaultNow(),
    grantedIp: varchar("granted_ip"),
    withdrawnAt: timestamp("withdrawn_at"),
    withdrawnReason: varchar("withdrawn_reason"),
  },
  (t) => [
    index("biometric_consents_user_idx").on(t.userId, t.grantedAt),
    check("biometric_consents_product_scope_check", sql`${t.productScope} = 'pulsepay'`),
  ],
);

/**
 * One customer's facial enrollment. The provider holds the reference image; we keep only a random
 * `provider_subject_id` (never our user id, so the provider cannot correlate across ENICE products)
 * and the enrollment job reference.
 */
export const facialEnrollments = pgTable(
  "facial_enrollments",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    userId: varchar("user_id").notNull(),
    productScope: varchar("product_scope").notNull().default("pulsepay"),
    provider: varchar("provider").notNull(),
    providerSubjectId: varchar("provider_subject_id").notNull(),
    /** PENDING | ENROLLED | FAILED | REVOKED */
    status: varchar("status").notNull(),
    consentId: varchar("consent_id").notNull(),
    enrollmentJobRef: varchar("enrollment_job_ref"),
    environment: varchar("environment").notNull(),
    enrolledAt: timestamp("enrolled_at"),
    revokedAt: timestamp("revoked_at"),
    revokedReason: varchar("revoked_reason"),
    /** NOT_REQUIRED | PENDING | DONE: deletion of the reference image at the provider. */
    providerDeletionStatus: varchar("provider_deletion_status").notNull().default("NOT_REQUIRED"),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
  },
  (t) => [
    index("facial_enrollments_user_idx").on(t.userId),
    uniqueIndex("facial_enrollments_subject_idx").on(t.provider, t.providerSubjectId),
    // At most one live enrollment per customer, which guards concurrent starts.
    uniqueIndex("facial_enrollments_one_live_per_user_idx")
      .on(t.userId)
      .where(sql`${t.status} IN ('PENDING', 'ENROLLED')`),
    check("facial_enrollments_product_scope_check", sql`${t.productScope} = 'pulsepay'`),
  ],
);

/**
 * A single capture attempt: an enrollment or a later selfie verification.
 * The decision columns (`status`, `result_code`, `decided_at`) are only ever written from the
 * provider's server-side job status, never from anything the client sends.
 */
export const facialVerificationSessions = pgTable(
  "facial_verification_sessions",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    userId: varchar("user_id").notNull(),
    enrollmentId: varchar("enrollment_id").notNull(),
    /** ENROLLMENT | VERIFICATION */
    kind: varchar("kind").notNull(),
    /** ACCOUNT_RECOVERY | STEP_UP | ENROLLMENT */
    purpose: varchar("purpose").notNull(),
    provider: varchar("provider").notNull(),
    /** CREATED | SUBMITTED | PASSED | FAILED | REVIEW | ERROR | EXPIRED */
    status: varchar("status").notNull(),
    providerJobRef: varchar("provider_job_ref"),
    resultCode: varchar("result_code"),
    environment: varchar("environment").notNull(),
    /**
     * SHA-256 of the single-use capture token. The capture page has no customer session (on mobile
     * it runs in the system browser), so this token is how it gets a provider token for this session.
     */
    captureTokenHash: varchar("capture_token_hash"),
    captureTokenRedeemedAt: timestamp("capture_token_redeemed_at"),
    statusPolls: integer("status_polls").notNull().default(0),
    expiresAt: timestamp("expires_at").notNull(),
    submittedAt: timestamp("submitted_at"),
    decidedAt: timestamp("decided_at"),
    lastPolledAt: timestamp("last_polled_at"),
    /** Set when a PASSED ACCOUNT_RECOVERY session is spent by the recovery flow. Single use. */
    recoveryProofConsumedAt: timestamp("recovery_proof_consumed_at"),
    /** The recovery request that opened this check; the proof can only be spent for that request. */
    recoveryRequestId: varchar("recovery_request_id"),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (t) => [
    index("facial_sessions_user_idx").on(t.userId, t.createdAt),
    uniqueIndex("facial_sessions_job_idx").on(t.provider, t.providerJobRef),
    index("facial_sessions_status_idx").on(t.status, t.createdAt),
    uniqueIndex("facial_sessions_capture_token_idx").on(t.captureTokenHash),
  ],
);

/**
 * The number PulsePay sent to 9PSB for one Tier 2 submission attempt.
 * `users.nin_encrypted` can change while a decision is pending and 9PSB's approval webhook has no
 * submission id, so the vault records the number from this row, not the account.
 * `attempt_at` equals `virtual_accounts.provider_upgrade_requested_at` for that attempt.
 */
export const identitySubmissionSnapshots = pgTable(
  "identity_submission_snapshots",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    userId: varchar("user_id").notNull(),
    kind: varchar("kind").notNull(),
    accountNumber: varchar("account_number").notNull(),
    attemptAt: timestamp("attempt_at").notNull(),
    numberEncrypted: text("number_encrypted").notNull(),
    idType: varchar("id_type"),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (t) => [uniqueIndex("identity_snapshots_attempt_idx").on(t.userId, t.kind, t.attemptAt)],
);

/**
 * Who viewed or changed an identity record, and why. Written by the identity handlers with the
 * stated reason and fields disclosed; read by the Identity → Audit screen. Separate from
 * `admin_audit_logs`.
 */
export const identityAccessLogs = pgTable(
  "identity_access_logs",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    actorType: varchar("actor_type").notNull(),
    actorId: varchar("actor_id").notNull(),
    actorEmail: varchar("actor_email"),
    action: varchar("action").notNull(),
    targetUserId: varchar("target_user_id"),
    reason: text("reason"),
    fields: jsonb("fields"),
    ipAddress: varchar("ip_address"),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (t) => [
    index("identity_access_target_idx").on(t.targetUserId, t.createdAt),
    index("identity_access_created_idx").on(t.createdAt),
  ],
);

/**
 * Customer data-correction requests (NDPA right to rectification) for identity data.
 * Verified values came from 9PSB, so staff resolve a request as REVERIFY or REJECTED, never by editing.
 */
export const identityCorrectionRequests = pgTable(
  "identity_correction_requests",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    userId: varchar("user_id").notNull(),
    field: varchar("field").notNull(),
    description: text("description").notNull(),
    /** OPEN | REVERIFY | REJECTED */
    status: varchar("status").notNull().default("OPEN"),
    resolutionNote: text("resolution_note"),
    resolvedBy: varchar("resolved_by"),
    resolvedAt: timestamp("resolved_at"),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (t) => [index("identity_corrections_status_idx").on(t.status, t.createdAt)],
);

export type IdentityRecord = typeof identityRecords.$inferSelect;
export type FacialEnrollment = typeof facialEnrollments.$inferSelect;
export type FacialVerificationSession = typeof facialVerificationSessions.$inferSelect;
export type BiometricConsent = typeof biometricConsents.$inferSelect;
