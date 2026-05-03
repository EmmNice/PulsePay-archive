import { sql } from "drizzle-orm";
import { boolean, index, jsonb, pgTable, text, timestamp, varchar } from "drizzle-orm/pg-core";

// Session storage table.
// (IMPORTANT) This table is mandatory for Replit Auth, don't drop it.
export const sessions = pgTable(
  "sessions",
  {
    sid: varchar("sid").primaryKey(),
    sess: jsonb("sess").notNull(),
    expire: timestamp("expire").notNull(),
  },
  (table) => [index("IDX_session_expire").on(table.expire)]
);

// User storage table.
// (IMPORTANT) This table is mandatory for Replit Auth, don't drop it.
export const users = pgTable("users", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  email: varchar("email").unique(),
  firstName: varchar("first_name"),
  lastName: varchar("last_name"),
  profileImageUrl: varchar("profile_image_url"),
  phone: varchar("phone"),
  passwordHash: varchar("password_hash"),
  authProvider: varchar("auth_provider").default("local").notNull(), // 'local' | 'replit'
  isAdmin: boolean("is_admin").default(false).notNull(),
  isSuperAdmin: boolean("is_super_admin").default(false).notNull(),
  isSuspended: boolean("is_suspended").default(false).notNull(),
  suspendedReason: text("suspended_reason"),
  // Partial restrictions — allow granular permission control
  canBuyAirtime: boolean("can_buy_airtime").default(true).notNull(),
  canBuyData: boolean("can_buy_data").default(true).notNull(),
  canPayElectricity: boolean("can_pay_electricity").default(true).notNull(),
  canPayCableTV: boolean("can_pay_cable_tv").default(true).notNull(),
  canFundWallet: boolean("can_fund_wallet").default(true).notNull(),
  canUseWallet: boolean("can_use_wallet").default(true).notNull(),
  restrictionReason: text("restriction_reason"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export type UpsertUser = typeof users.$inferInsert;
export type User = typeof users.$inferSelect;
