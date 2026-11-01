import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

/**
 * Staff identity, fully separate from `users`.
 *
 * A staff account has no wallet, KYC record, cards or customer login, and there is no `user_id`
 * column or foreign key to `users`, so no privilege can be inherited across. One person may hold
 * both a customer and a staff account; they stay two independent identities.
 * `status` is checked on every staff request, so a suspension applies from the next call.
 * `roles` is the only input to `staffPermissions.ts`. `staff_id` (`PP0234`) is the immutable
 * handle the audit trail uses, drawn from the shared staff-id allocator.
 */
export const staffAccounts = pgTable(
  "staff_accounts",
  {
    /** A uuid, never a `users.id`. */
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    /** `PP0234`. Unique for ever, drawn from the shared staff-id allocator. */
    staffId: text("staff_id").notNull(),
    /**
     * Corporate login address, stored lower-cased so uniqueness is case-insensitive.
     * Unrelated to `users.email`, even when the strings match.
     */
    email: text("email").notNull(),
    /** Staffing name shown in the audit trail. Not customer-editable profile text. */
    fullName: text("full_name").notNull(),
    /** bcrypt hash of the staff password. NULL until the invite is accepted, so an INVITED row cannot sign in. */
    passwordHash: text("password_hash"),
    /** Closed list, see ADMIN_DEPARTMENTS. Defaults to UNASSIGNED for a bootstrap seed. */
    department: text("department").notNull().default("UNASSIGNED"),
    /**
     * INVITED | ACTIVE | SUSPENDED, checked on every staff request.
     * INVITED has no password and cannot sign in; SUSPENDED is refused on the next request.
     */
    status: text("status").notNull().default("INVITED"),
    /** Roles held, e.g. `["super_admin"]` or `["finance","support"]`. The only source of staff permissions. */
    roles: jsonb("roles").$type<string[]>().notNull().default([]),
    /** bcrypt hash of the current email OTP, never the plaintext. Mirrors the admin OTP scheme. */
    otpHash: text("otp_hash"),
    otpExpiresAt: timestamp("otp_expires_at"),
    otpAttempts: integer("otp_attempts").notNull().default(0),
    lastLoginAt: timestamp("last_login_at"),
    /** When the password was first set (invite accepted / bootstrap). */
    passwordSetAt: timestamp("password_set_at"),
    /** When the staffing name became fixed, at first successful sign-in. */
    nameLockedAt: timestamp("name_locked_at"),
    /**
     * Developer, tester or demo account: may rehearse money workflows but never move real money.
     * Marked on the person because `NODE_ENV` and `ALLOW_TEST_MODE` cannot tell a tester from the
     * owner on staging. The balance-adjustment workflow refuses a test actor against a real customer
     * and refuses it entirely in production, and these checks run before the Super Admin override.
     */
    isTestActor: boolean("is_test_actor").notNull().default(false),
    /** The staff id of whoever created this account. Null for a bootstrap seed. */
    createdByStaffId: text("created_by_staff_id"),
    suspendedAt: timestamp("suspended_at"),
    suspendedReason: text("suspended_reason"),
    /** Staff id of the officer who suspended this account. */
    suspendedBy: text("suspended_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("staff_accounts_staff_id_idx").on(t.staffId),
    uniqueIndex("staff_accounts_email_idx").on(t.email),
    index("staff_accounts_status_idx").on(t.status),
  ],
);

export type StaffAccount = typeof staffAccounts.$inferSelect;
export type InsertStaffAccount = typeof staffAccounts.$inferInsert;

/**
 * Passkeys for a staff account, keyed by `staff_account_id` rather than `users.id`.
 * Several per account; soft-deleted so the security history survives a revocation.
 */
export const staffWebauthnCredentials = pgTable("staff_webauthn_credentials", {
  id: serial("id").primaryKey(),
  staffAccountId: varchar("staff_account_id").notNull(),
  credentialId: text("credential_id").notNull().unique(),
  publicKey: text("public_key").notNull(),
  counter: integer("counter").notNull().default(0),
  deviceLabel: text("device_label"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  lastUsedAt: timestamp("last_used_at"),
  revokedAt: timestamp("revoked_at"),
});

export type StaffWebauthnCredential = typeof staffWebauthnCredentials.$inferSelect;

/**
 * WebAuthn challenges, stored in the database because there is no session at login and the API
 * runs several replicas. Each challenge is single-use and expires.
 */
export const staffWebauthnChallenges = pgTable("staff_webauthn_challenges", {
  id: serial("id").primaryKey(),
  staffAccountId: varchar("staff_account_id").notNull(),
  purpose: text("purpose").notNull(), // register | authenticate
  challenge: text("challenge").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  consumedAt: timestamp("consumed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type StaffWebauthnChallenge = typeof staffWebauthnChallenges.$inferSelect;

/**
 * Invitation to create a staff account. A super-admin sets name, department and roles; the invitee
 * proves the mailbox and sets a password. The token is stored as a SHA-256 hash and expires.
 */
export const staffInvites = pgTable(
  "staff_invites",
  {
    id: serial("id").primaryKey(),
    email: text("email").notNull(),
    /** SHA-256 of the single-use invite token. The plaintext exists only in the emailed link. */
    tokenHash: text("token_hash").notNull(),
    roles: jsonb("roles").$type<string[]>().notNull().default([]),
    department: text("department").notNull(),
    fullName: text("full_name").notNull(),
    /** Staff id of the inviting super-admin. */
    invitedByStaffId: text("invited_by_staff_id"),
    expiresAt: timestamp("expires_at").notNull(),
    acceptedAt: timestamp("accepted_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("staff_invites_token_hash_idx").on(t.tokenHash),
    index("staff_invites_email_idx").on(t.email),
  ],
);

export type StaffInvite = typeof staffInvites.$inferSelect;

/**
 * Append-only staff audit trail, keyed by `actor_staff_id` (`PP0234`).
 * Separate from `admin_audit_logs`, which references `users.id`.
 */
export const staffAuditLogs = pgTable(
  "staff_audit_logs",
  {
    id: serial("id").primaryKey(),
    logId: varchar("log_id").notNull().default(sql`gen_random_uuid()`),
    /** The acting officer's staff id. Null only for system-originated events (e.g. bootstrap). */
    actorStaffId: text("actor_staff_id"),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    metadata: jsonb("metadata"),
    ipAddress: text("ip_address"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("staff_audit_logs_actor_idx").on(t.actorStaffId, t.createdAt)],
);

export type StaffAuditLog = typeof staffAuditLogs.$inferSelect;
