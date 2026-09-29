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
 * The standalone staff identity.
 *
 * ## Why this is a table of its own and shares NOTHING with `users`
 *
 * The previous model made an administrator a `users` row — the customer table — with a set of
 * privilege booleans switched on. That coupling is the thing this table exists to break, and the
 * rule it enforces is absolute:
 *
 *   A staff/admin account is NOT a PulsePay customer. It has no wallet, no KYC record, no cards,
 *   and no customer authentication. There is deliberately no `user_id` column and no foreign key
 *   to `users`, because a link is the beginning of privilege inheritance and there must be none.
 *
 * A single human may hold BOTH a customer account and a staff account. They remain two independent
 * identities: two logins, two credentials, two sessions. Nothing about one is readable from, or
 * grants anything on, the other. The only thing they can share is a person, and a person is not a
 * row.
 *
 * ## What is authoritative here
 *
 *   - `status` is the access switch, enforced on every staff request. `SUSPENDED` means "no
 *     console", full stop, and because the gate re-reads this row per request it takes effect on
 *     the very next call — not on the next login.
 *   - `roles` is the WHOLE authorization answer. Permissions are derived from this array by
 *     `staffPermissions.ts` and nowhere else. There are no privilege booleans, and there is no
 *     path by which a customer flag could grant a staff permission.
 *   - `staff_id` (`PP0234`) is the immutable, non-personal handle the audit trail names. Reused
 *     from the existing allocator so the two identity systems draw from one id space and an id
 *     never denotes two officers.
 */
export const staffAccounts = pgTable(
  "staff_accounts",
  {
    /** Own id space. A uuid, never a `users.id`, so the two identities cannot be confused. */
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    /** `PP0234`. Unique for ever, drawn from the shared staff-id allocator. */
    staffId: text("staff_id").notNull(),
    /**
     * The corporate login address, stored lower-cased so uniqueness is case-insensitive.
     *
     * This is the staff login identifier and it is NOT `users.email`. A person whose customer
     * account is `jane@gmail.com` and whose work address is `jane@pulsepay.com.ng` has two
     * unrelated identities; a collision on the same string would still be two separate rows in two
     * separate tables authenticated by two separate flows.
     */
    email: text("email").notNull(),
    /** The staffing name the audit trail resolves to. Not customer-editable profile text. */
    fullName: text("full_name").notNull(),
    /**
     * bcrypt hash of the staff password. NULL until the invite is accepted — an `INVITED` row has
     * no way to authenticate, which is what makes seeding a super-admin before they set a password
     * safe.
     */
    passwordHash: text("password_hash"),
    /** Closed list — see ADMIN_DEPARTMENTS. Defaults to UNASSIGNED for a bootstrap seed. */
    department: text("department").notNull().default("UNASSIGNED"),
    /**
     * INVITED | ACTIVE | SUSPENDED. The access switch, checked on every staff request.
     *
     * INVITED  — created, no password yet, cannot sign in.
     * ACTIVE   — normal.
     * SUSPENDED — revoked. The gate refuses immediately, on the next request.
     */
    status: text("status").notNull().default("INVITED"),
    /**
     * The roles this account holds, e.g. `["super_admin"]` or `["finance","support"]`.
     *
     * The single source of authorization truth. `staffPermissions.ts` turns this into the
     * permission set; there is nothing else to consult, and in particular no customer column.
     */
    roles: jsonb("roles").$type<string[]>().notNull().default([]),
    /** bcrypt hash of the current email OTP, never the plaintext. Mirrors the admin OTP scheme. */
    otpHash: text("otp_hash"),
    otpExpiresAt: timestamp("otp_expires_at"),
    otpAttempts: integer("otp_attempts").notNull().default(0),
    lastLoginAt: timestamp("last_login_at"),
    /** When the password was first set (invite accepted / bootstrap). */
    passwordSetAt: timestamp("password_set_at"),
    /** When the staffing name became fixed — first successful sign-in. */
    nameLockedAt: timestamp("name_locked_at"),
    /**
     * A developer, tester or demo staff account — able to rehearse money workflows, never to move
     * real money.
     *
     * Marked on the ACTOR because the requirement is about people, not environments. `NODE_ENV` and
     * `ALLOW_TEST_MODE` cannot tell a tester on staging apart from the owner on staging, so they
     * cannot express "this person may walk the workflow but must never execute".
     *
     * Read by the balance-adjustment workflow, which refuses a test actor any adjustment against a
     * real customer and refuses one entirely in production. Those checks sit ABOVE the Super Admin
     * override on purpose: a test account carrying `super_admin` must not be a way through, or the
     * safest-sounding account in a sandbox becomes the most dangerous one.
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
 * Passkeys for a staff account.
 *
 * A parallel of `admin_webauthn_credentials`, keyed by `staff_account_id` rather than a `users.id`,
 * so a staff member's second factor lives entirely inside the staff identity. Several credentials
 * per account (a laptop and a security key), soft-deleted rather than dropped so the security
 * history of the account survives a revocation.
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
 * The WebAuthn challenge, stored rather than kept in a session.
 *
 * At login there is no staff session yet, the API runs more than one replica, and a challenge is
 * the whole replay defence — so it must survive a different process, survive a restart, and be
 * usable exactly once.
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
 * An invitation to create a staff account.
 *
 * The organisation issues the account: a super-admin sets the name, department and roles, and the
 * invitee only proves control of the corporate mailbox and sets a password. The token is stored as
 * a SHA-256 hash — a leaked database row must not be a usable invite link — and expires.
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
 * The staff audit trail — append-only, and keyed by the staff identity.
 *
 * Separate from `admin_audit_logs` (which references `users.id`) because a staff action is taken by
 * a staff account, and the trail must name that identity without a detour through the customer
 * table. `actor_staff_id` is the `PP0234` handle, so a line resolves to an officer the same way the
 * existing admin trail does — just without the coupling.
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
