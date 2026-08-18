/**
 * Merchant identity, team, KYB and credentials.
 *
 * `businessUsers` is a separate identity store from the consumer platform's
 * `users` table. A person may hold both; they are unrelated records.
 */
import {
  bigint,
  bigserial,
  boolean,
  char,
  customType,
  date,
  integer,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import {
  apiKeyTypeEnum,
  businessRoleEnum,
  businessTypeEnum,
  collect,
  environmentEnum,
  kybDocumentTypeEnum,
  memberStatusEnum,
  onboardingStateEnum,
  reviewStatusEnum,
  riskTierEnum,
} from "./enums.js";

/**
 * Encrypted-at-rest column.
 *
 * A distinct type rather than a bare `bytea` so that reading one of these
 * without going through the decryption helper is visible in review. These hold
 * BVN, NIN, TOTP secrets and webhook signing secrets, none of which may ever be
 * returned by an API.
 */
const encrypted = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

export const businesses = collect.table("businesses", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  legalName: text("legal_name").notNull(),
  tradingName: text("trading_name"),
  rcNumber: text("rc_number"),
  tin: text("tin"),
  businessType: businessTypeEnum("business_type").notNull(),
  industry: text("industry"),
  website: text("website"),
  supportEmail: text("support_email").notNull(),
  supportPhone: text("support_phone"),
  country: char("country", { length: 2 }).notNull().default("NG"),
  onboardingState: onboardingStateEnum("onboarding_state").notNull().default("draft"),
  /** Production access. Only a platform admin sets this, and only from `approved`. */
  liveEnabled: boolean("live_enabled").notNull().default(false),
  riskTier: riskTierEnum("risk_tier").notNull().default("standard"),
  suspendedReason: text("suspended_reason"),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  approvedBy: text("approved_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const businessUsers = collect.table("business_users", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  fullName: text("full_name"),
  /** bcrypt cost 12, matching the consumer platform. */
  passwordHash: text("password_hash"),
  role: businessRoleEnum("role").notNull(),
  status: memberStatusEnum("status").notNull().default("invited"),
  emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
  mfaSecretEnc: encrypted("mfa_secret_enc"),
  mfaEnrolledAt: timestamp("mfa_enrolled_at", { withTimezone: true }),
  failedLoginCount: integer("failed_login_count").notNull().default(0),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  /** Lets every session issued before a password change be invalidated. */
  passwordChangedAt: timestamp("password_changed_at", { withTimezone: true }),
  /**
   * Last accepted TOTP time-step.
   *
   * A code at or below this step is refused, which makes each code single-use
   * rather than valid for its whole 30-second window plus skew allowance.
   */
  mfaLastStep: bigint("mfa_last_step", { mode: "number" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const businessInvites = collect.table("business_invites", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: businessRoleEnum("role").notNull(),
  /** Hash only; the raw token exists solely in the invitation email. */
  tokenHash: text("token_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  invitedBy: bigint("invited_by", { mode: "number" }).references(() => businessUsers.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const rolePermissions = collect.table(
  "role_permissions",
  {
    role: businessRoleEnum("role").notNull(),
    permission: text("permission").notNull(),
  },
  (t) => [unique().on(t.role, t.permission)],
);

export const businessDirectors = collect.table("business_directors", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  firstName: text("first_name").notNull(),
  middleName: text("middle_name"),
  lastName: text("last_name").notNull(),
  dateOfBirth: date("date_of_birth").notNull(),
  email: text("email"),
  phone: text("phone"),
  /** ENCRYPTED. Never returned by any API — only `bvnLast4` and the verified flag. */
  bvnEnc: encrypted("bvn_enc"),
  bvnLast4: char("bvn_last4", { length: 4 }),
  bvnVerifiedAt: timestamp("bvn_verified_at", { withTimezone: true }),
  ninEnc: encrypted("nin_enc"),
  ninLast4: char("nin_last4", { length: 4 }),
  ninVerifiedAt: timestamp("nin_verified_at", { withTimezone: true }),
  /** Three-valued: NULL means the declaration has not been made at all. */
  isPep: boolean("is_pep"),
  pepDetails: text("pep_details"),
  shareholdingBp: integer("shareholding_bp"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const businessDocuments = collect.table("business_documents", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  documentType: kybDocumentTypeEnum("document_type").notNull(),
  directorId: bigint("director_id", { mode: "number" }).references(() => businessDirectors.id, {
    onDelete: "cascade",
  }),
  /** Object storage key; document bytes never live in Postgres. */
  storageKey: text("storage_key").notNull(),
  fileSha256: char("file_sha256", { length: 64 }).notNull(),
  mimeType: text("mime_type").notNull(),
  byteSize: bigint("byte_size", { mode: "number" }).notNull(),
  originalFilename: text("original_filename"),
  /** Required for proof of address, which must be under three months old. */
  documentIssuedOn: date("document_issued_on"),
  reviewStatus: reviewStatusEnum("review_status").notNull().default("pending"),
  rejectionReason: text("rejection_reason"),
  reviewedBy: text("reviewed_by"),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  uploadedBy: bigint("uploaded_by", { mode: "number" }).references(() => businessUsers.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const apiKeys = collect.table("api_keys", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  environment: environmentEnum("environment").notNull(),
  keyType: apiKeyTypeEnum("key_type").notNull(),
  /** SHA-256(pepper ‖ secret). Never the secret. */
  secretHash: text("secret_hash").notNull(),
  last4: char("last4", { length: 4 }).notNull(),
  scopes: text("scopes").array().notNull(),
  label: text("label"),
  createdBy: bigint("created_by", { mode: "number" }).references(() => businessUsers.id),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  /** Rotation window: a replaced key stays valid until this passes. */
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  revokedBy: text("revoked_by"),
  revokedReason: text("revoked_reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export { encrypted };
