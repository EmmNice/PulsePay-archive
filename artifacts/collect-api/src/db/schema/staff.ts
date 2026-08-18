/**
 * Platform staff: the people who operate Payment Collection.
 *
 * Not merchant users. These rows have **no `business_id` and no `environment`**,
 * because a member of staff belongs to no merchant — and a staff row carrying an
 * "impersonated" business id would let every tenant-scoped query in the codebase
 * silently accept staff, which is the opposite of the isolation this schema is
 * built on.
 *
 * All three tables are platform-owned: row-level security is enabled and forced,
 * they carry a `service_access` policy, and the tenant role has every privilege
 * revoked on them. See migration 0006.
 */
import { bigint, bigserial, boolean, inet, integer, text, timestamp } from "drizzle-orm/pg-core";
import { collect, memberStatusEnum, platformStaffRoleEnum } from "./enums.js";
// The same encrypted-at-rest column type the merchant tables use, so that reading
// one of these without the decryption helper stays visible in review.
import { encrypted } from "./merchant.js";

export const platformStaff = collect.table("platform_staff", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  email: text("email").notNull(),
  fullName: text("full_name").notNull(),
  /**
   * bcrypt(base64(sha256(password))), cost 12 — the same scheme as
   * `business_users`, produced by the same `src/auth/password.ts`. A second
   * password implementation in one codebase is a second thing to get wrong.
   *
   * Unreadable by the `collect_platform` role: migration 0006 revokes SELECT on
   * this column so the admin read path cannot select credential material.
   */
  passwordHash: text("password_hash"),
  role: platformStaffRoleEnum("role").notNull(),
  status: memberStatusEnum("status").notNull().default("invited"),

  /** AES-256-GCM sealed TOTP secret. Also revoked from `collect_platform`. */
  mfaSecretEnc: encrypted("mfa_secret_enc"),
  mfaEnrolledAt: timestamp("mfa_enrolled_at", { withTimezone: true }),
  /** Last accepted TOTP step, so an intercepted code cannot be spent twice. */
  mfaLastStep: bigint("mfa_last_step", { mode: "number" }),

  failedLoginCount: integer("failed_login_count").notNull().default(0),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  passwordChangedAt: timestamp("password_changed_at", { withTimezone: true }),

  /**
   * Free text rather than a self-referencing FK: the first `super_admin` is
   * necessarily created by a provisioning script, not by a peer, and a NOT NULL
   * FK would make that first row unrepresentable.
   */
  createdBy: text("created_by"),
  disabledAt: timestamp("disabled_at", { withTimezone: true }),
  disabledReason: text("disabled_reason"),

  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Staff sessions, mirroring `business_sessions` — including the two independent
 * expiry clocks, because one clock cannot express both "stop trusting an
 * abandoned browser" and "make everyone sign in again eventually".
 *
 * The windows here are deliberately shorter than the merchant dashboard's
 * (30 minutes idle / 8 hours absolute, versus 2 hours / 12): this session can
 * suspend a merchant.
 */
export const platformStaffSessions = collect.table("platform_staff_sessions", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  platformStaffId: bigint("platform_staff_id", { mode: "number" })
    .notNull()
    .references(() => platformStaff.id, { onDelete: "cascade" }),
  /** SHA-256 of the token; the raw value exists only in the cookie. */
  tokenHash: text("token_hash").notNull(),
  /**
   * False until the second factor is satisfied. Such a session holds **no**
   * admin permission at all — it may enrol, confirm, or log out.
   */
  mfaSatisfied: boolean("mfa_satisfied").notNull().default(false),
  ip: inet("ip"),
  userAgent: text("user_agent"),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  /** Idle expiry, extended on use but never past `absoluteExpiresAt`. */
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  /** Hard ceiling, never extended. */
  absoluteExpiresAt: timestamp("absolute_expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  revokedReason: text("revoked_reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The staff permission matrix, held as data.
 *
 * In the database rather than in TypeScript so that "what may this role do" has
 * one answer, and the answer is auditable with a query rather than by reading
 * code. Permissions are namespaced `admin:` and migration 0006 asserts it, so a
 * staff permission can never be mistaken for a merchant one.
 */
export const platformStaffRolePermissions = collect.table("platform_staff_role_permissions", {
  role: platformStaffRoleEnum("role").notNull(),
  permission: text("permission").notNull(),
});
