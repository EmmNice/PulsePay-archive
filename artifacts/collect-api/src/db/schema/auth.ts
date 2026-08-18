/**
 * Sessions, single-use tokens and MFA recovery codes.
 *
 * Nothing here holds a credential in a usable form. Session tokens, reset tokens
 * and recovery codes are stored as SHA-256 hashes; the raw values exist only in
 * the cookie or the email that carried them.
 */
import {
  bigint,
  bigserial,
  boolean,
  inet,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { businessUsers, businesses } from "./merchant.js";
import { authTokenPurposeEnum, collect } from "./enums.js";

export const businessSessions = collect.table("business_sessions", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  businessUserId: bigint("business_user_id", { mode: "number" })
    .notNull()
    .references(() => businessUsers.id, { onDelete: "cascade" }),
  /** SHA-256 of the session token; the raw token lives only in the cookie. */
  tokenHash: text("token_hash").notNull(),
  /**
   * False until the second factor is satisfied.
   *
   * A session in this state may call the MFA endpoints and nothing else, so a
   * correct password alone never reaches merchant data.
   */
  mfaSatisfied: boolean("mfa_satisfied").notNull().default(false),
  ip: inet("ip"),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  /** Idle expiry, extended as the session is used. */
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  /** Hard ceiling renewal cannot move, so a stolen token cannot live forever. */
  absoluteExpiresAt: timestamp("absolute_expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  revokedReason: text("revoked_reason"),
});

export const authTokens = collect.table("auth_tokens", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  businessUserId: bigint("business_user_id", { mode: "number" })
    .notNull()
    .references(() => businessUsers.id, { onDelete: "cascade" }),
  purpose: authTokenPurposeEnum("purpose").notNull(),
  /** Hash only; the raw token exists solely in the email that carried it. */
  tokenHash: text("token_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  requestedIp: inet("requested_ip"),
  requestedUserAgent: text("requested_user_agent"),
  consumedIp: inet("consumed_ip"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Recovery codes.
 *
 * MFA is mandatory for `owner` and `finance`, so these are not optional: without
 * them a lost phone means manual database intervention to restore a merchant's
 * access to its own money.
 */
export const mfaRecoveryCodes = collect.table(
  "mfa_recovery_codes",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    businessId: bigint("business_id", { mode: "number" })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    businessUserId: bigint("business_user_id", { mode: "number" })
      .notNull()
      .references(() => businessUsers.id, { onDelete: "cascade" }),
    /** Hash only, and single-use. */
    codeHash: text("code_hash").notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    usedIp: inet("used_ip"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.businessUserId, t.codeHash)],
);
