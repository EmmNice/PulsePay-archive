import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, text, timestamp, varchar } from "drizzle-orm/pg-core";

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
  profileImageUrl: varchar("profile_image_url"),
  phone: varchar("phone"),
  passwordHash: varchar("password_hash"),
  authProvider: varchar("auth_provider").default("local").notNull(),
  isAdmin: boolean("is_admin").default(false).notNull(),
  isSuperAdmin: boolean("is_super_admin").default(false).notNull(),
  isSuspended: boolean("is_suspended").default(false).notNull(),
  suspendedReason: text("suspended_reason"),
  canBuyAirtime: boolean("can_buy_airtime").default(true).notNull(),
  canBuyData: boolean("can_buy_data").default(true).notNull(),
  canPayElectricity: boolean("can_pay_electricity").default(true).notNull(),
  canPayCableTV: boolean("can_pay_cable_tv").default(true).notNull(),
  canFundWallet: boolean("can_fund_wallet").default(true).notNull(),
  canUseWallet: boolean("can_use_wallet").default(true).notNull(),
  restrictionReason: text("restriction_reason"),
  // KYC / identity verification
  kycTier: integer("kyc_tier").default(0).notNull(), // 0=unverified, 1=BVN verified, 2=full KYC
  bvnVerified: boolean("bvn_verified").default(false).notNull(),
  dateOfBirth: varchar("date_of_birth"), // YYYY-MM-DD, used for BVN matching
  address: text("address"),
  // KYC pipeline statuses
  monnifyStatus: varchar("monnify_status"), // null | PENDING | VERIFIED | FAILED
  allaweeStatus: varchar("allawee_status"), // null | PENDING | PENDING_ADDRESS | APPROVED | FAILED
  allaweeCustomerId: varchar("allawee_customer_id"), // Allawee customer profile ID
  kycRejectionReason: text("kyc_rejection_reason"), // why tier 2 was rejected
  // Monnify virtual account reference (one per user)
  monnifyAccountReference: varchar("monnify_account_reference"),
  // Transfer PIN security (bcrypt-hashed, 4-digit)
  transferPinHash: varchar("transfer_pin_hash"),
  pinAttempts: integer("pin_attempts").default(0).notNull(),
  accountLockedUntil: timestamp("account_locked_until"),
  isManuallyLocked: boolean("is_manually_locked").default(false).notNull(),
  forcesPinReset: boolean("forces_pin_reset").default(false).notNull(),
  // Login brute-force protection
  passwordAttempts: integer("password_attempts").default(0).notNull(),
  isLoginBlocked: boolean("is_login_blocked").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export type UpsertUser = typeof users.$inferInsert;
export type User = typeof users.$inferSelect;
