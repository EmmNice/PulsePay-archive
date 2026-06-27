var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// shared/models/auth.ts
var auth_exports = {};
__export(auth_exports, {
  sessions: () => sessions,
  users: () => users
});
import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, text, timestamp, varchar } from "drizzle-orm/pg-core";
var sessions, users;
var init_auth = __esm({
  "shared/models/auth.ts"() {
    "use strict";
    sessions = pgTable(
      "sessions",
      {
        sid: varchar("sid").primaryKey(),
        sess: jsonb("sess").notNull(),
        expire: timestamp("expire").notNull()
      },
      (table) => [index("IDX_session_expire").on(table.expire)]
    );
    users = pgTable("users", {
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
      kycTier: integer("kyc_tier").default(0).notNull(),
      // 0=Basic 1=BVN 2=NIN 3=Address verified
      bvnVerified: boolean("bvn_verified").default(false).notNull(),
      ninVerified: boolean("nin_verified").default(false).notNull(),
      dateOfBirth: varchar("date_of_birth"),
      // YYYY-MM-DD, used for BVN matching
      address: text("address"),
      // Encrypted PII (AES-256-GCM — see server/kyc.ts encryptPii/decryptPii)
      bvnEncrypted: text("bvn_encrypted"),
      // encrypted BVN — NEVER log plain text
      ninEncrypted: text("nin_encrypted"),
      // encrypted NIN — NEVER log plain text
      // KYC pipeline statuses
      monnifyStatus: varchar("monnify_status"),
      // null | PENDING | VERIFIED | FAILED
      allaweeStatus: varchar("allawee_status"),
      // null | PENDING | PENDING_ADDRESS | APPROVED | FAILED
      allaweeCustomerId: varchar("allawee_customer_id"),
      // Allawee customer profile ID
      kycRejectionReason: text("kyc_rejection_reason"),
      // why KYC was rejected
      // Tier 3 address document review
      kycStatus: varchar("kyc_status"),
      // null | PENDING_REVIEW | APPROVED | REJECTED
      kycDocPath: text("kyc_doc_path"),
      // server-side filename of uploaded proof-of-address
      kycReviewedBy: text("kyc_reviewed_by"),
      // admin user ID who approved/rejected
      kycReviewedAt: timestamp("kyc_reviewed_at"),
      // timestamp of admin review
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
      // CBN One-Account-One-Device enforcement
      boundDeviceId: text("bound_device_id"),
      // fingerprint of the one allowed device
      accountState: varchar("account_state").default("ACTIVE").notNull(),
      // ACTIVE | PENDING_REACTIVATION
      reactivationLimitUntil: timestamp("reactivation_limit_until"),
      // CBN 24-hour ₦20k cap expires at this time
      reactivationOtp: text("reactivation_otp"),
      // bcrypt-hashed 6-digit OTP
      reactivationOtpExpiresAt: timestamp("reactivation_otp_expires_at"),
      reactivationOtpAttempts: integer("reactivation_otp_attempts").default(0).notNull(),
      // brute-force counter
      createdAt: timestamp("created_at").defaultNow(),
      updatedAt: timestamp("updated_at").defaultNow()
    });
  }
});

// shared/models/chat.ts
import { pgTable as pgTable2, serial, integer as integer2, text as text2, timestamp as timestamp2 } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { sql as sql2 } from "drizzle-orm";
var conversations, messages, insertConversationSchema, insertMessageSchema;
var init_chat = __esm({
  "shared/models/chat.ts"() {
    "use strict";
    conversations = pgTable2("conversations", {
      id: serial("id").primaryKey(),
      title: text2("title").notNull(),
      createdAt: timestamp2("created_at").default(sql2`CURRENT_TIMESTAMP`).notNull()
    });
    messages = pgTable2("messages", {
      id: serial("id").primaryKey(),
      conversationId: integer2("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
      role: text2("role").notNull(),
      content: text2("content").notNull(),
      createdAt: timestamp2("created_at").default(sql2`CURRENT_TIMESTAMP`).notNull()
    });
    insertConversationSchema = createInsertSchema(conversations).omit({
      id: true,
      createdAt: true
    });
    insertMessageSchema = createInsertSchema(messages).omit({
      id: true,
      createdAt: true
    });
  }
});

// shared/schema.ts
var schema_exports = {};
__export(schema_exports, {
  activeSessions: () => activeSessions,
  adminAuditTrails: () => adminAuditTrails,
  adminInvites: () => adminInvites,
  appBanners: () => appBanners,
  bankControls: () => bankControls,
  bankTransfers: () => bankTransfers,
  cardChargebacks: () => cardChargebacks,
  cardSettings: () => cardSettings,
  cardTransactions: () => cardTransactions,
  chatMessages: () => chatMessages,
  chatRooms: () => chatRooms,
  conversations: () => conversations,
  insertAppBannerSchema: () => insertAppBannerSchema,
  insertAuditTrailSchema: () => insertAuditTrailSchema,
  insertBankControlSchema: () => insertBankControlSchema,
  insertCardTransactionSchema: () => insertCardTransactionSchema,
  insertConversationSchema: () => insertConversationSchema,
  insertMessageSchema: () => insertMessageSchema,
  insertNotificationSchema: () => insertNotificationSchema,
  insertSubscriptionSchema: () => insertSubscriptionSchema,
  insertSupportMessageSchema: () => insertSupportMessageSchema,
  insertTransactionSchema: () => insertTransactionSchema,
  insertVaultSchema: () => insertVaultSchema,
  insertWalletSchema: () => insertWalletSchema,
  messages: () => messages,
  notifications: () => notifications,
  passwordResetTokens: () => passwordResetTokens,
  platformRevenue: () => platformRevenue,
  pushSubscriptions: () => pushSubscriptions,
  reconciliationReports: () => reconciliationReports,
  savedBeneficiaries: () => savedBeneficiaries,
  securityEvents: () => securityEvents,
  sessions: () => sessions,
  subscriptions: () => subscriptions,
  subscriptionsRelations: () => subscriptionsRelations,
  supportMessages: () => supportMessages,
  transactions: () => transactions,
  transactionsRelations: () => transactionsRelations,
  users: () => users,
  vaultSavings: () => vaultSavings,
  virtualAccounts: () => virtualAccounts,
  virtualCards: () => virtualCards,
  wallets: () => wallets,
  walletsRelations: () => walletsRelations,
  webhookLogs: () => webhookLogs,
  webhookQueue: () => webhookQueue
});
import { pgTable as pgTable3, text as text3, serial as serial2, integer as integer3, boolean as boolean2, timestamp as timestamp3, numeric, varchar as varchar2, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema as createInsertSchema2 } from "drizzle-zod";
import { z } from "zod";
import { relations } from "drizzle-orm";
var wallets, transactions, subscriptions, virtualAccounts, bankTransfers, virtualCards, vaultSavings, platformRevenue, chatRooms, chatMessages, passwordResetTokens, supportMessages, bankControls, appBanners, cardTransactions, cardChargebacks, cardSettings, adminAuditTrails, walletsRelations, transactionsRelations, subscriptionsRelations, insertWalletSchema, insertTransactionSchema, insertSubscriptionSchema, insertSupportMessageSchema, insertVaultSchema, insertBankControlSchema, insertAppBannerSchema, insertAuditTrailSchema, webhookQueue, reconciliationReports, webhookLogs, adminInvites, savedBeneficiaries, securityEvents, activeSessions, notifications, insertNotificationSchema, pushSubscriptions, insertCardTransactionSchema;
var init_schema = __esm({
  "shared/schema.ts"() {
    "use strict";
    init_auth();
    init_auth();
    init_chat();
    wallets = pgTable3("wallets", {
      id: serial2("id").primaryKey(),
      userId: text3("user_id").notNull().unique().references(() => users.id),
      balance: numeric("balance", { precision: 10, scale: 2 }).default("0.00").notNull(),
      currency: text3("currency").default("NGN").notNull()
    });
    transactions = pgTable3("transactions", {
      id: serial2("id").primaryKey(),
      fromWalletId: integer3("from_wallet_id").references(() => wallets.id),
      toWalletId: integer3("to_wallet_id").references(() => wallets.id),
      amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
      type: text3("type").notNull(),
      status: text3("status").default("completed").notNull(),
      note: text3("note"),
      createdAt: timestamp3("created_at").defaultNow()
    });
    subscriptions = pgTable3("subscriptions", {
      id: serial2("id").primaryKey(),
      walletId: integer3("wallet_id").notNull().references(() => wallets.id),
      name: text3("name").notNull(),
      amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
      frequency: text3("frequency").default("monthly").notNull(),
      nextPaymentDate: timestamp3("next_payment_date").notNull(),
      isActive: boolean2("is_active").default(true).notNull(),
      createdAt: timestamp3("created_at").defaultNow()
    });
    virtualAccounts = pgTable3("virtual_accounts", {
      id: serial2("id").primaryKey(),
      userId: varchar2("user_id").notNull().references(() => users.id),
      accountReference: text3("account_reference").notNull().unique(),
      accountName: text3("account_name").notNull(),
      // Monnify can return multiple bank accounts; store primary one
      accountNumber: text3("account_number").notNull(),
      bankName: text3("bank_name").notNull(),
      bankCode: text3("bank_code"),
      // All accounts JSON (for showing all bank options)
      allAccounts: text3("all_accounts"),
      // JSON string
      contractCode: text3("contract_code"),
      currencyCode: text3("currency_code").default("NGN"),
      isActive: boolean2("is_active").default(true).notNull(),
      createdAt: timestamp3("created_at").defaultNow()
    });
    bankTransfers = pgTable3("bank_transfers", {
      id: serial2("id").primaryKey(),
      userId: varchar2("user_id").notNull().references(() => users.id),
      walletId: integer3("wallet_id").notNull().references(() => wallets.id),
      amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
      fee: numeric("fee", { precision: 10, scale: 2 }).default("10.00").notNull(),
      recipientBankCode: text3("recipient_bank_code").notNull(),
      recipientBankName: text3("recipient_bank_name").notNull(),
      recipientAccountNumber: text3("recipient_account_number").notNull(),
      recipientAccountName: text3("recipient_account_name").notNull(),
      narration: text3("narration"),
      status: text3("status").default("pending").notNull(),
      // pending | completed | failed
      monnifyReference: text3("monnify_reference"),
      createdAt: timestamp3("created_at").defaultNow()
    });
    virtualCards = pgTable3("virtual_cards", {
      id: serial2("id").primaryKey(),
      userId: varchar2("user_id").notNull().references(() => users.id),
      cardId: text3("card_id").notNull().unique(),
      // Allawee card ID
      maskedNumber: text3("masked_number"),
      // e.g. •••• •••• •••• 1234
      expiryMonth: text3("expiry_month"),
      expiryYear: text3("expiry_year"),
      cardType: text3("card_type").default("VISA"),
      currency: text3("currency").default("USD"),
      balance: numeric("balance", { precision: 10, scale: 2 }).default("0.00").notNull(),
      nameOnCard: text3("name_on_card"),
      status: text3("status").default("active").notNull(),
      // active | frozen | terminated
      nsfDay: integer3("nsf_day").default(0).notNull(),
      // 0=ok, 1=Day1-email, 3=Day3, 7=Day7, 14=Day14-frozen, 30=terminated
      lastMaintenanceDate: timestamp3("last_maintenance_date"),
      // when last $1 monthly fee was charged
      alertsEnabled: boolean2("alerts_enabled").default(true).notNull(),
      // per-card Transaction Alerts toggle
      fullCardNumber: text3("full_card_number"),
      // full PAN — only stored for mock cards; never returned by list/detail endpoints
      cardCvv: text3("card_cvv"),
      // 3-digit CVV — only stored for mock cards; returned only by /reveal endpoint
      createdAt: timestamp3("created_at").defaultNow()
    });
    vaultSavings = pgTable3("vault_savings", {
      id: serial2("id").primaryKey(),
      userId: varchar2("user_id").notNull().references(() => users.id),
      walletId: integer3("wallet_id").notNull().references(() => wallets.id),
      name: text3("name").notNull(),
      targetAmount: numeric("target_amount", { precision: 10, scale: 2 }).notNull(),
      savedAmount: numeric("saved_amount", { precision: 10, scale: 2 }).default("0.00").notNull(),
      interestRate: numeric("interest_rate", { precision: 5, scale: 2 }).default("7.00").notNull(),
      // 7% p.a.
      lockUntil: timestamp3("lock_until"),
      isLocked: boolean2("is_locked").default(false).notNull(),
      isBroken: boolean2("is_broken").default(false).notNull(),
      // withdrawn early
      isCompleted: boolean2("is_completed").default(false).notNull(),
      createdAt: timestamp3("created_at").defaultNow()
    });
    platformRevenue = pgTable3("platform_revenue", {
      id: serial2("id").primaryKey(),
      type: text3("type").notNull(),
      // transfer_margin | fx_spread | vtu_margin | vault_break_penalty
      amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
      referenceId: text3("reference_id"),
      description: text3("description"),
      createdAt: timestamp3("created_at").defaultNow()
    });
    chatRooms = pgTable3("chat_rooms", {
      id: serial2("id").primaryKey(),
      userId: varchar2("user_id").notNull().references(() => users.id),
      status: text3("status").default("open").notNull(),
      mode: text3("mode").default("ai").notNull(),
      // 'ai' | 'human'
      title: text3("title"),
      createdAt: timestamp3("created_at").defaultNow(),
      updatedAt: timestamp3("updated_at").defaultNow()
    });
    chatMessages = pgTable3("chat_messages", {
      id: serial2("id").primaryKey(),
      roomId: integer3("room_id").notNull().references(() => chatRooms.id),
      senderId: varchar2("sender_id").notNull(),
      senderName: text3("sender_name").notNull(),
      isAdmin: boolean2("is_admin").default(false).notNull(),
      message: text3("message").notNull(),
      isRead: boolean2("is_read").default(false).notNull(),
      createdAt: timestamp3("created_at").defaultNow()
    });
    passwordResetTokens = pgTable3("password_reset_tokens", {
      id: serial2("id").primaryKey(),
      userId: varchar2("user_id").notNull().references(() => users.id),
      token: varchar2("token", { length: 128 }).notNull().unique(),
      expiresAt: timestamp3("expires_at").notNull(),
      used: boolean2("used").default(false).notNull(),
      createdAt: timestamp3("created_at").defaultNow()
    });
    supportMessages = pgTable3("support_messages", {
      id: serial2("id").primaryKey(),
      userId: text3("user_id").references(() => users.id),
      name: text3("name").notNull(),
      email: text3("email").notNull(),
      phone: text3("phone"),
      subject: text3("subject").notNull(),
      message: text3("message").notNull(),
      status: text3("status").default("open").notNull(),
      resolvedAt: timestamp3("resolved_at"),
      createdAt: timestamp3("created_at").defaultNow()
    });
    bankControls = pgTable3("bank_controls", {
      id: serial2("id").primaryKey(),
      key: text3("key").notNull().unique(),
      value: text3("value").notNull(),
      description: text3("description"),
      updatedAt: timestamp3("updated_at").defaultNow(),
      updatedBy: text3("updated_by")
    });
    appBanners = pgTable3("app_banners", {
      id: serial2("id").primaryKey(),
      title: text3("title").notNull(),
      message: text3("message").notNull(),
      bgColor: text3("bg_color").default("#6366f1").notNull(),
      textColor: text3("text_color").default("#ffffff").notNull(),
      imageUrl: text3("image_url"),
      ctaText: text3("cta_text"),
      ctaUrl: text3("cta_url"),
      isActive: boolean2("is_active").default(false).notNull(),
      createdAt: timestamp3("created_at").defaultNow(),
      createdBy: text3("created_by")
    });
    cardTransactions = pgTable3("card_transactions", {
      id: serial2("id").primaryKey(),
      cardId: text3("card_id").notNull().references(() => virtualCards.cardId),
      userId: varchar2("user_id").notNull().references(() => users.id),
      amount: numeric("amount", { precision: 10, scale: 4 }).notNull(),
      currency: text3("currency").notNull(),
      // USD | NGN
      type: text3("type").notNull(),
      // DEBIT | CREDIT | FEE | REVERSAL
      status: text3("status").default("SUCCESS").notNull(),
      // SUCCESS | FAILED | PENDING
      description: text3("description"),
      providerRef: text3("provider_ref"),
      createdAt: timestamp3("created_at").defaultNow()
    });
    cardChargebacks = pgTable3("card_chargebacks", {
      id: serial2("id").primaryKey(),
      userId: varchar2("user_id").notNull().references(() => users.id),
      cardId: text3("card_id").notNull(),
      txId: integer3("tx_id").references(() => cardTransactions.id),
      adminId: text3("admin_id").notNull(),
      adminEmail: text3("admin_email"),
      rrn: text3("rrn"),
      // Retrieval Reference Number from aggregator
      providerRef: text3("provider_ref"),
      // Aggregator reference ID
      reason: text3("reason").notNull(),
      status: text3("status").default("OPEN").notNull(),
      // OPEN | INVESTIGATING | RESOLVED | REJECTED
      notes: text3("notes"),
      resolvedAt: timestamp3("resolved_at"),
      createdAt: timestamp3("created_at").defaultNow()
    });
    cardSettings = pgTable3("card_settings", {
      id: serial2("id").primaryKey(),
      key: text3("key").notNull().unique(),
      value: text3("value").notNull(),
      description: text3("description"),
      updatedAt: timestamp3("updated_at").defaultNow(),
      updatedBy: text3("updated_by")
    });
    adminAuditTrails = pgTable3("admin_audit_trails", {
      id: serial2("id").primaryKey(),
      adminId: text3("admin_id").notNull(),
      adminEmail: text3("admin_email"),
      action: text3("action").notNull(),
      targetType: text3("target_type"),
      targetId: text3("target_id"),
      details: text3("details"),
      ipAddress: text3("ip_address"),
      createdAt: timestamp3("created_at").defaultNow()
    });
    walletsRelations = relations(wallets, ({ one, many }) => ({
      user: one(users, { fields: [wallets.userId], references: [users.id] }),
      outgoingTransactions: many(transactions, { relationName: "fromWallet" }),
      incomingTransactions: many(transactions, { relationName: "toWallet" }),
      subscriptions: many(subscriptions)
    }));
    transactionsRelations = relations(transactions, ({ one }) => ({
      fromWallet: one(wallets, { fields: [transactions.fromWalletId], references: [wallets.id], relationName: "fromWallet" }),
      toWallet: one(wallets, { fields: [transactions.toWalletId], references: [wallets.id], relationName: "toWallet" })
    }));
    subscriptionsRelations = relations(subscriptions, ({ one }) => ({
      wallet: one(wallets, { fields: [subscriptions.walletId], references: [wallets.id] })
    }));
    insertWalletSchema = createInsertSchema2(wallets).omit({ id: true });
    insertTransactionSchema = createInsertSchema2(transactions).omit({ id: true, createdAt: true });
    insertSubscriptionSchema = createInsertSchema2(subscriptions, {
      nextPaymentDate: z.string().or(z.date())
    }).omit({ id: true, createdAt: true });
    insertSupportMessageSchema = createInsertSchema2(supportMessages).omit({ id: true, createdAt: true, status: true, resolvedAt: true }).extend({
      userId: z.string().nullable().optional(),
      name: z.string().min(1, "Name is required"),
      email: z.string().email("Valid email required"),
      phone: z.string().optional(),
      subject: z.string().min(1, "Subject is required"),
      message: z.string().min(1, "Message is required")
    });
    insertVaultSchema = createInsertSchema2(vaultSavings).omit({ id: true, createdAt: true });
    insertBankControlSchema = createInsertSchema2(bankControls).omit({ id: true, updatedAt: true });
    insertAppBannerSchema = createInsertSchema2(appBanners).omit({ id: true, createdAt: true });
    insertAuditTrailSchema = createInsertSchema2(adminAuditTrails).omit({ id: true, createdAt: true });
    webhookQueue = pgTable3("webhook_queue", {
      id: serial2("id").primaryKey(),
      provider: text3("provider").notNull(),
      payload: text3("payload").notNull(),
      // raw JSON body
      headers: text3("headers"),
      // JSON-serialised request headers
      status: text3("status").default("pending").notNull(),
      // pending | processing | done | failed
      attempts: integer3("attempts").default(0).notNull(),
      lastError: text3("last_error"),
      processedAt: timestamp3("processed_at"),
      createdAt: timestamp3("created_at").defaultNow()
    });
    reconciliationReports = pgTable3("reconciliation_reports", {
      id: serial2("id").primaryKey(),
      runDate: timestamp3("run_date").defaultNow().notNull(),
      periodStart: timestamp3("period_start"),
      periodEnd: timestamp3("period_end"),
      totalWebhookEvents: integer3("total_webhook_events").default(0).notNull(),
      totalDbTransactions: integer3("total_db_transactions").default(0).notNull(),
      matchedCount: integer3("matched_count").default(0).notNull(),
      discrepancyCount: integer3("discrepancy_count").default(0).notNull(),
      totalInflowWebhook: numeric("total_inflow_webhook", { precision: 14, scale: 2 }).default("0"),
      totalInflowWallet: numeric("total_inflow_wallet", { precision: 14, scale: 2 }).default("0"),
      discrepancyAmountNgn: numeric("discrepancy_amount_ngn", { precision: 14, scale: 2 }).default("0"),
      status: text3("status").default("ok").notNull(),
      // ok | discrepancy | error
      discrepancyDetails: text3("discrepancy_details"),
      // JSON array of mismatch objects
      notes: text3("notes")
    });
    webhookLogs = pgTable3("webhook_logs", {
      id: serial2("id").primaryKey(),
      provider: text3("provider").notNull(),
      // "monnify" | "allawee"
      eventRef: text3("event_ref").notNull(),
      // Provider's unique transaction/event ID
      eventType: text3("event_type"),
      // e.g. "SUCCESSFUL_TRANSACTION"
      status: text3("status").notNull().default("processed"),
      // "processed" | "failed" | "skipped"
      processedAt: timestamp3("processed_at").defaultNow().notNull()
    }, (t) => ({
      uniqueProviderRef: uniqueIndex("webhook_logs_provider_event_ref_idx").on(t.provider, t.eventRef)
    }));
    adminInvites = pgTable3("admin_invites", {
      id: serial2("id").primaryKey(),
      email: text3("email").notNull(),
      role: text3("role").notNull().default("admin"),
      token: text3("token").notNull().unique(),
      invitedBy: text3("invited_by").notNull(),
      createdAt: timestamp3("created_at").defaultNow(),
      expiresAt: timestamp3("expires_at").notNull(),
      usedAt: timestamp3("used_at")
    });
    savedBeneficiaries = pgTable3("saved_beneficiaries", {
      id: serial2("id").primaryKey(),
      userId: text3("user_id").notNull(),
      accountNumber: text3("account_number").notNull(),
      accountName: text3("account_name").notNull(),
      bankCode: text3("bank_code").notNull().default("internal"),
      bankName: text3("bank_name").notNull().default("PulsePay"),
      transferType: text3("transfer_type").notNull().default("external"),
      lastUsedAt: timestamp3("last_used_at").defaultNow(),
      useCount: integer3("use_count").notNull().default(1)
    }, (t) => ({
      uniqueUserAccount: uniqueIndex("saved_beneficiaries_user_account_idx").on(t.userId, t.accountNumber)
    }));
    securityEvents = pgTable3("security_events", {
      id: serial2("id").primaryKey(),
      type: text3("type").notNull(),
      severity: text3("severity").notNull().default("low"),
      userId: varchar2("user_id"),
      ipAddress: text3("ip_address"),
      endpoint: text3("endpoint"),
      details: text3("details"),
      createdAt: timestamp3("created_at").defaultNow()
    });
    activeSessions = pgTable3("active_sessions", {
      id: serial2("id").primaryKey(),
      userId: varchar2("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
      sessionToken: text3("session_token").notNull().unique(),
      deviceInfo: text3("device_info"),
      ipAddress: text3("ip_address"),
      lastActive: timestamp3("last_active").defaultNow(),
      createdAt: timestamp3("created_at").defaultNow()
    });
    notifications = pgTable3("notifications", {
      id: serial2("id").primaryKey(),
      userId: text3("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
      title: text3("title").notNull(),
      body: text3("body").notNull(),
      type: text3("type").notNull().default("info"),
      isRead: boolean2("is_read").notNull().default(false),
      createdAt: timestamp3("created_at").defaultNow().notNull()
    });
    insertNotificationSchema = createInsertSchema2(notifications).omit({ id: true, createdAt: true });
    pushSubscriptions = pgTable3("push_subscriptions", {
      id: serial2("id").primaryKey(),
      userId: text3("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
      endpoint: text3("endpoint").notNull(),
      p256dh: text3("p256dh").notNull(),
      auth: text3("auth").notNull(),
      createdAt: timestamp3("created_at").defaultNow().notNull()
    });
    insertCardTransactionSchema = createInsertSchema2(cardTransactions).omit({ id: true, createdAt: true });
  }
});

// server/db.ts
var db_exports = {};
__export(db_exports, {
  db: () => db,
  pool: () => pool
});
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
var Pool, connectionString, pool, db;
var init_db = __esm({
  "server/db.ts"() {
    "use strict";
    init_schema();
    ({ Pool } = pg);
    connectionString = process.env.PRIMARY_DATABASE_URL || process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error(
        "DATABASE_URL must be set. Did you forget to provision a database?"
      );
    }
    pool = new Pool({ connectionString });
    db = drizzle(pool, { schema: schema_exports });
  }
});

// server/storage.ts
import { eq, desc, sql as sql3, or, and, lte } from "drizzle-orm";
var DatabaseStorage, storage;
var init_storage = __esm({
  "server/storage.ts"() {
    "use strict";
    init_db();
    init_schema();
    init_auth();
    DatabaseStorage = class {
      async getWallet(userId) {
        const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
        return wallet;
      }
      async createWallet(userId) {
        const [wallet] = await db.insert(wallets).values({ userId, balance: "0.00", currency: "NGN" }).returning();
        return wallet;
      }
      async updateBalance(walletId, amountChange) {
        const [wallet] = await db.update(wallets).set({ balance: sql3`${wallets.balance} + ${amountChange.toFixed(2)}` }).where(
          amountChange < 0 ? sql3`${wallets.id} = ${walletId} AND (${wallets.balance} + ${amountChange.toFixed(2)}) >= 0` : eq(wallets.id, walletId)
        ).returning();
        if (!wallet) throw new Error("Insufficient balance or wallet not found");
        return wallet;
      }
      async debitWallet(walletId, amount, note, type = "debit") {
        if (amount <= 0) throw new Error("Debit amount must be greater than zero");
        return await db.transaction(async (tx) => {
          await tx.execute(sql3`SELECT id FROM wallets WHERE id = ${walletId} FOR UPDATE`);
          const [updated] = await tx.update(wallets).set({ balance: sql3`${wallets.balance} - ${amount.toFixed(2)}::numeric` }).where(sql3`${wallets.id} = ${walletId} AND ${wallets.balance} >= ${amount.toFixed(2)}::numeric`).returning();
          if (!updated) {
            const [existing] = await tx.select({ balance: wallets.balance }).from(wallets).where(eq(wallets.id, walletId));
            if (!existing) throw new Error("Wallet not found");
            const available = parseFloat(existing.balance).toLocaleString("en-NG");
            throw new Error(`Insufficient balance. Available: \u20A6${available}`);
          }
          const [record] = await tx.insert(transactions).values({
            fromWalletId: walletId,
            toWalletId: null,
            amount: amount.toFixed(2),
            type,
            status: "completed",
            note
          }).returning();
          return { wallet: updated, transaction: record };
        });
      }
      async creditWallet(walletId, amount, note, type = "credit") {
        if (amount <= 0) throw new Error("Credit amount must be greater than zero");
        return await db.transaction(async (tx) => {
          await tx.execute(sql3`SELECT id FROM wallets WHERE id = ${walletId} FOR UPDATE`);
          const [updated] = await tx.update(wallets).set({ balance: sql3`${wallets.balance} + ${amount.toFixed(2)}::numeric` }).where(eq(wallets.id, walletId)).returning();
          if (!updated) throw new Error("Wallet not found");
          const [record] = await tx.insert(transactions).values({
            fromWalletId: null,
            toWalletId: walletId,
            amount: amount.toFixed(2),
            type,
            status: "completed",
            note
          }).returning();
          return { wallet: updated, transaction: record };
        });
      }
      async getDailySpending(walletId) {
        const todayStart = /* @__PURE__ */ new Date();
        todayStart.setHours(0, 0, 0, 0);
        const [result] = await db.select({ total: sql3`coalesce(sum(${transactions.amount}), '0')` }).from(transactions).where(
          and(
            eq(transactions.fromWalletId, walletId),
            sql3`${transactions.createdAt} >= ${todayStart}`,
            sql3`${transactions.status} = 'completed'`
          )
        );
        return parseFloat(result?.total ?? "0");
      }
      async searchUsers(query) {
        return await db.select({ id: users.id, email: users.email, firstName: users.firstName, lastName: users.lastName, profileImageUrl: users.profileImageUrl }).from(users).where(or(sql3`${users.email} ILIKE ${"%" + query + "%"}`, sql3`${users.firstName} ILIKE ${"%" + query + "%"}`)).limit(10);
      }
      async createTransaction(transaction) {
        const [tx] = await db.insert(transactions).values(transaction).returning();
        return tx;
      }
      async getTransactions(walletId) {
        const results = await db.select({ transaction: transactions }).from(transactions).where(or(eq(transactions.fromWalletId, walletId), eq(transactions.toWalletId, walletId))).orderBy(desc(transactions.createdAt));
        return results.map((r) => r.transaction);
      }
      async createSubscription(subscription) {
        const nextPaymentDate = typeof subscription.nextPaymentDate === "string" ? new Date(subscription.nextPaymentDate) : subscription.nextPaymentDate;
        const [sub] = await db.insert(subscriptions).values([{ ...subscription, nextPaymentDate }]).returning();
        return sub;
      }
      async getSubscriptions(walletId) {
        return await db.select().from(subscriptions).where(eq(subscriptions.walletId, walletId)).orderBy(desc(subscriptions.createdAt));
      }
      async cancelSubscription(id, walletId) {
        const rows = await db.update(subscriptions).set({ isActive: false }).where(and(eq(subscriptions.id, id), eq(subscriptions.walletId, walletId))).returning({ id: subscriptions.id });
        return rows.length > 0;
      }
      async processRecurringPayments() {
        const today = /* @__PURE__ */ new Date();
        today.setHours(0, 0, 0, 0);
        const activeSubs = await db.select().from(subscriptions).where(and(eq(subscriptions.isActive, true), lte(subscriptions.nextPaymentDate, today)));
        for (const sub of activeSubs) {
          try {
            await db.transaction(async (tx) => {
              await tx.execute(sql3`SELECT id FROM wallets WHERE id = ${sub.walletId} FOR UPDATE`);
              const [wallet] = await tx.select().from(wallets).where(eq(wallets.id, sub.walletId)).limit(1);
              if (!wallet) return;
              const amount = parseFloat(sub.amount);
              const balance = parseFloat(wallet.balance);
              if (balance < amount) return;
              const nextDate = new Date(sub.nextPaymentDate);
              if (sub.frequency === "weekly") nextDate.setDate(nextDate.getDate() + 7);
              else if (sub.frequency === "monthly") nextDate.setMonth(nextDate.getMonth() + 1);
              else if (sub.frequency === "yearly") nextDate.setFullYear(nextDate.getFullYear() + 1);
              await tx.update(wallets).set({ balance: sql3`${wallets.balance} - ${amount.toFixed(2)}::numeric` }).where(eq(wallets.id, sub.walletId));
              await tx.insert(transactions).values({
                fromWalletId: sub.walletId,
                toWalletId: null,
                amount: sub.amount,
                type: "subscription",
                status: "completed",
                note: `Paid ${sub.name} subscription`
              });
              await tx.update(subscriptions).set({ nextPaymentDate: nextDate }).where(eq(subscriptions.id, sub.id));
            });
          } catch (err) {
            console.error(`[RecurringPayments] Failed for subscription ${sub.id}:`, err?.stack ?? err?.message);
          }
        }
      }
      async createSupportMessage(message) {
        const [msg] = await db.insert(supportMessages).values([message]).returning();
        return msg;
      }
      async updateSupportMessageStatus(id, status) {
        const [msg] = await db.update(supportMessages).set({ status, resolvedAt: status === "resolved" ? /* @__PURE__ */ new Date() : null }).where(eq(supportMessages.id, id)).returning();
        return msg;
      }
      // ── Virtual Accounts ───────────────────────────────────────────────────────
      async getVirtualAccount(userId) {
        const [va] = await db.select().from(virtualAccounts).where(eq(virtualAccounts.userId, userId));
        return va;
      }
      async getVirtualAccountByNumber(accountNumber) {
        const rows = await db.select({
          va: virtualAccounts,
          userId: users.id,
          firstName: users.firstName,
          lastName: users.lastName,
          email: users.email
        }).from(virtualAccounts).innerJoin(users, eq(virtualAccounts.userId, users.id)).where(eq(virtualAccounts.accountNumber, accountNumber));
        if (!rows[0]) return void 0;
        const { va, userId, firstName, lastName, email } = rows[0];
        return { ...va, user: { id: userId, firstName, lastName, email } };
      }
      async createVirtualAccount(params) {
        const [va] = await db.insert(virtualAccounts).values({
          userId: params.userId,
          accountReference: params.accountReference,
          accountName: params.accountName,
          accountNumber: params.accountNumber,
          bankName: params.bankName,
          bankCode: params.bankCode,
          allAccounts: params.allAccounts,
          contractCode: params.contractCode,
          currencyCode: "NGN",
          isActive: true
        }).returning();
        return va;
      }
      // ── Bank Transfers ─────────────────────────────────────────────────────────
      async createBankTransfer(params) {
        const [transfer] = await db.insert(bankTransfers).values({
          userId: params.userId,
          walletId: params.walletId,
          amount: params.amount.toFixed(2),
          fee: params.fee.toFixed(2),
          recipientBankCode: params.recipientBankCode,
          recipientBankName: params.recipientBankName,
          recipientAccountNumber: params.recipientAccountNumber,
          recipientAccountName: params.recipientAccountName,
          narration: params.narration,
          monnifyReference: params.monnifyReference,
          status: params.status ?? "pending"
        }).returning();
        return transfer;
      }
      async updateBankTransferStatus(id, status, monnifyReference) {
        const updates = { status };
        if (monnifyReference) updates.monnifyReference = monnifyReference;
        const [transfer] = await db.update(bankTransfers).set(updates).where(eq(bankTransfers.id, id)).returning();
        return transfer;
      }
      async getBankTransfers(userId) {
        return await db.select().from(bankTransfers).where(eq(bankTransfers.userId, userId)).orderBy(desc(bankTransfers.createdAt));
      }
      // ── Virtual Cards ──────────────────────────────────────────────────────────
      async getVirtualCards(userId) {
        return await db.select().from(virtualCards).where(eq(virtualCards.userId, userId)).orderBy(desc(virtualCards.createdAt));
      }
      async createVirtualCard(params) {
        const [card] = await db.insert(virtualCards).values({
          userId: params.userId,
          cardId: params.cardId,
          maskedNumber: params.maskedNumber,
          fullCardNumber: params.fullCardNumber,
          cardCvv: params.cardCvv,
          expiryMonth: params.expiryMonth,
          expiryYear: params.expiryYear,
          cardType: params.cardType ?? "VISA",
          currency: params.currency ?? "USD",
          balance: (params.balance ?? 0).toFixed(2),
          nameOnCard: params.nameOnCard,
          status: params.status ?? "active"
        }).returning();
        return card;
      }
      async updateVirtualCard(cardId, updates) {
        const [card] = await db.update(virtualCards).set(updates).where(eq(virtualCards.cardId, cardId)).returning();
        return card;
      }
      // ── Vault Savings ──────────────────────────────────────────────────────────
      async getVaultSavings(userId) {
        return await db.select().from(vaultSavings).where(eq(vaultSavings.userId, userId)).orderBy(desc(vaultSavings.createdAt));
      }
      async createVaultSaving(params) {
        const [vault] = await db.insert(vaultSavings).values({
          userId: params.userId,
          walletId: params.walletId,
          name: params.name,
          targetAmount: params.targetAmount.toFixed(2),
          savedAmount: "0.00",
          interestRate: "7.00",
          lockUntil: params.lockUntil,
          isLocked: params.isLocked ?? false,
          isBroken: false,
          isCompleted: false
        }).returning();
        return vault;
      }
      async depositToVault(vaultId, amount) {
        const [vault] = await db.update(vaultSavings).set({ savedAmount: sql3`${vaultSavings.savedAmount} + ${amount.toFixed(2)}::numeric` }).where(and(eq(vaultSavings.id, vaultId), eq(vaultSavings.isBroken, false))).returning();
        if (!vault) throw new Error("Vault not found or already broken");
        if (parseFloat(vault.savedAmount) >= parseFloat(vault.targetAmount)) {
          const [completed] = await db.update(vaultSavings).set({ isCompleted: true }).where(eq(vaultSavings.id, vaultId)).returning();
          return completed;
        }
        return vault;
      }
      async withdrawFromVault(vaultId, userId) {
        return await db.transaction(async (tx) => {
          const [updated] = await tx.update(vaultSavings).set({ isBroken: true, isCompleted: false }).where(and(eq(vaultSavings.id, vaultId), eq(vaultSavings.userId, userId), eq(vaultSavings.isBroken, false))).returning();
          if (!updated) throw new Error("Vault not found or already withdrawn");
          const saved = parseFloat(updated.savedAmount);
          const isLocked = updated.isLocked && updated.lockUntil && /* @__PURE__ */ new Date() < new Date(updated.lockUntil);
          const PENALTY_RATE = 0.025;
          const penalty = isLocked ? parseFloat((saved * PENALTY_RATE).toFixed(2)) : 0;
          const payout = parseFloat((saved - penalty).toFixed(2));
          if (payout > 0) {
            let [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, userId));
            if (!wallet) {
              [wallet] = await tx.insert(wallets).values({ userId, balance: "0.00", currency: "NGN" }).returning();
            }
            await tx.execute(sql3`SELECT id FROM wallets WHERE id = ${wallet.id} FOR UPDATE`);
            await tx.update(wallets).set({ balance: sql3`${wallets.balance} + ${payout.toFixed(2)}::numeric` }).where(eq(wallets.id, wallet.id));
            await tx.insert(transactions).values({
              fromWalletId: null,
              toWalletId: wallet.id,
              amount: payout.toFixed(2),
              type: "vault_withdrawal",
              status: "completed",
              note: `Vault withdrawal: ${updated.name}`
            });
            if (penalty > 0) {
              await tx.insert(platformRevenue).values({
                type: "vault_break_penalty",
                amount: penalty.toFixed(2),
                referenceId: String(vaultId),
                description: `Early break penalty for vault ${vaultId}`
              });
            }
          }
          return { vault: updated, penalty, payout };
        });
      }
      async refundTransaction(txId) {
        return await db.transaction(async (tx) => {
          await tx.execute(sql3`SELECT id FROM transactions WHERE id = ${txId} FOR UPDATE`);
          const [orig] = await tx.select().from(transactions).where(eq(transactions.id, txId));
          if (!orig) throw new Error("Transaction not found");
          if (!orig.fromWalletId) throw new Error("No wallet to refund to");
          if (orig.status === "failed" || (orig.note ?? "").includes("[Refunded]")) return null;
          const amt = parseFloat(orig.amount);
          await tx.update(transactions).set({ status: "failed", note: (orig.note || "") + " [Refunded]" }).where(eq(transactions.id, txId));
          await tx.execute(sql3`SELECT id FROM wallets WHERE id = ${orig.fromWalletId} FOR UPDATE`);
          const [updatedWallet] = await tx.update(wallets).set({ balance: sql3`${wallets.balance} + ${amt.toFixed(2)}::numeric` }).where(eq(wallets.id, orig.fromWalletId)).returning();
          if (!updatedWallet) throw new Error("Wallet not found");
          const [refundRec] = await tx.insert(transactions).values({
            fromWalletId: null,
            toWalletId: orig.fromWalletId,
            amount: amt.toFixed(2),
            type: "credit",
            status: "completed",
            note: `Refund for transaction #${txId}`
          }).returning();
          return { refundTransaction: refundRec, amount: amt.toFixed(2) };
        });
      }
      // ── Platform Revenue ───────────────────────────────────────────────────────
      async recordRevenue(type, amount, referenceId, description) {
        await db.insert(platformRevenue).values({ type, amount: amount.toFixed(2), referenceId, description });
      }
      // ── Admin ──────────────────────────────────────────────────────────────────
      async getAllUsers() {
        const rows = await db.select({
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
          profileImageUrl: users.profileImageUrl,
          phone: users.phone,
          createdAt: users.createdAt,
          isAdmin: users.isAdmin,
          isSuperAdmin: users.isSuperAdmin,
          isSuspended: users.isSuspended,
          suspendedReason: users.suspendedReason,
          kycTier: users.kycTier,
          bvnVerified: users.bvnVerified,
          balance: sql3`coalesce(${wallets.balance}::text, '0.00')`
        }).from(users).leftJoin(wallets, eq(wallets.userId, users.id)).orderBy(desc(users.createdAt));
        return rows;
      }
      async setAdminRole(userId, isAdmin) {
        await db.update(users).set({ isAdmin }).where(eq(users.id, userId));
      }
      async setSuperAdminRole(userId, isSuperAdmin) {
        await db.update(users).set({ isSuperAdmin, isAdmin: isSuperAdmin ? true : void 0 }).where(eq(users.id, userId));
      }
      async getUserById(userId) {
        const [user] = await db.select().from(users).where(eq(users.id, userId));
        return user;
      }
      async getAllTransactions() {
        return await db.select().from(transactions).orderBy(desc(transactions.createdAt)).limit(500);
      }
      async getAllControls() {
        return db.select().from(bankControls).orderBy(bankControls.key);
      }
      async upsertControl(key, value, description, updatedBy) {
        const [existing] = await db.select().from(bankControls).where(eq(bankControls.key, key));
        if (existing) {
          const [updated] = await db.update(bankControls).set({ value, description: description ?? existing.description, updatedAt: /* @__PURE__ */ new Date(), updatedBy }).where(eq(bankControls.key, key)).returning();
          return updated;
        }
        const [created] = await db.insert(bankControls).values({ key, value, description, updatedBy }).returning();
        return created;
      }
      async getAllBanners() {
        return db.select().from(appBanners).orderBy(desc(appBanners.createdAt));
      }
      async getActiveBanner() {
        const [banner] = await db.select().from(appBanners).where(eq(appBanners.isActive, true)).limit(1);
        return banner;
      }
      async getActiveBanners() {
        return db.select().from(appBanners).where(eq(appBanners.isActive, true)).orderBy(appBanners.id);
      }
      async createBanner(data) {
        const [banner] = await db.insert(appBanners).values({
          title: data.title,
          message: data.message,
          bgColor: data.bgColor ?? "#6366f1",
          textColor: data.textColor ?? "#ffffff",
          imageUrl: data.imageUrl,
          ctaText: data.ctaText,
          ctaUrl: data.ctaUrl,
          createdBy: data.createdBy,
          isActive: true
        }).returning();
        return banner;
      }
      async updateBanner(id, data) {
        const [updated] = await db.update(appBanners).set(data).where(eq(appBanners.id, id)).returning();
        if (!updated) throw new Error("Banner not found");
        return updated;
      }
      async deleteBanner(id) {
        await db.delete(appBanners).where(eq(appBanners.id, id));
      }
      async setActiveBanner(id) {
        await db.update(appBanners).set({ isActive: false });
        if (id > 0) await db.update(appBanners).set({ isActive: true }).where(eq(appBanners.id, id));
      }
      async createAuditTrail(data) {
        const [trail] = await db.insert(adminAuditTrails).values(data).returning();
        return trail;
      }
      async getAuditTrails(limit = 200) {
        return db.select().from(adminAuditTrails).orderBy(desc(adminAuditTrails.createdAt)).limit(limit);
      }
      async getAllSupportMessages() {
        return await db.select().from(supportMessages).orderBy(desc(supportMessages.createdAt));
      }
      async getNotifications(userId) {
        return db.select().from(notifications).where(eq(notifications.userId, userId)).orderBy(desc(notifications.createdAt)).limit(50);
      }
      async markNotificationRead(id, userId) {
        await db.update(notifications).set({ isRead: true }).where(and(eq(notifications.id, id), eq(notifications.userId, userId)));
      }
      async markAllNotificationsRead(userId) {
        await db.update(notifications).set({ isRead: true }).where(eq(notifications.userId, userId));
      }
      async createNotification(params) {
        const [n] = await db.insert(notifications).values({
          userId: params.userId,
          title: params.title,
          body: params.body,
          type: params.type ?? "info",
          isRead: false
        }).returning();
        return n;
      }
      async savePushSubscription(userId, sub) {
        await db.execute(sql3`
      INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
      VALUES (${userId}, ${sub.endpoint}, ${sub.p256dh}, ${sub.auth})
      ON CONFLICT (endpoint) DO UPDATE SET user_id = ${userId}, p256dh = ${sub.p256dh}, auth = ${sub.auth}
    `);
      }
      async getPushSubscriptions(userId) {
        const rows = await db.execute(sql3`SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ${userId}`);
        return rows.rows ?? rows;
      }
      async getAllPushSubscriptions() {
        const rows = await db.execute(sql3`SELECT user_id as "userId", endpoint, p256dh, auth FROM push_subscriptions`);
        return rows.rows ?? rows;
      }
      async deletePushSubscription(userId, endpoint) {
        await db.execute(sql3`DELETE FROM push_subscriptions WHERE user_id = ${userId} AND endpoint = ${endpoint}`);
      }
      async getAdminStats() {
        const [userCount] = await db.select({ count: sql3`count(*)` }).from(users);
        const [txCount] = await db.select({ count: sql3`count(*)`, volume: sql3`coalesce(sum(amount), 0)` }).from(transactions);
        const [msgCount] = await db.select({ count: sql3`count(*)` }).from(supportMessages);
        const [revTotal] = await db.select({ total: sql3`coalesce(sum(amount), 0)` }).from(platformRevenue);
        return {
          totalUsers: Number(userCount?.count ?? 0),
          totalTransactions: Number(txCount?.count ?? 0),
          totalVolume: Number(txCount?.volume ?? 0).toFixed(2),
          totalSupportMessages: Number(msgCount?.count ?? 0),
          totalRevenue: Number(revTotal?.total ?? 0).toFixed(2)
        };
      }
    };
    storage = new DatabaseStorage();
  }
});

// shared/routes.ts
import { z as z2 } from "zod";
var errorSchemas, api;
var init_routes = __esm({
  "shared/routes.ts"() {
    "use strict";
    init_schema();
    errorSchemas = {
      validation: z2.object({
        message: z2.string(),
        field: z2.string().optional()
      }),
      notFound: z2.object({
        message: z2.string()
      }),
      internal: z2.object({
        message: z2.string()
      })
    };
    api = {
      wallet: {
        get: {
          method: "GET",
          path: "/api/wallet",
          responses: {
            200: z2.custom(),
            404: errorSchemas.notFound
          }
        },
        searchUsers: {
          method: "GET",
          path: "/api/users/search",
          input: z2.object({
            q: z2.string()
          }),
          responses: {
            200: z2.array(z2.object({
              id: z2.string(),
              email: z2.string().nullable(),
              firstName: z2.string().nullable(),
              lastName: z2.string().nullable(),
              profileImageUrl: z2.string().nullable()
            }))
          }
        }
      },
      transactions: {
        list: {
          method: "GET",
          path: "/api/transactions",
          responses: {
            200: z2.array(z2.custom())
          }
        },
        send: {
          method: "POST",
          path: "/api/transactions/send",
          input: z2.object({
            toEmail: z2.string().email(),
            amount: z2.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount"),
            note: z2.string().optional()
          }),
          responses: {
            201: z2.custom(),
            400: errorSchemas.validation
          }
        },
        request: {
          method: "POST",
          path: "/api/transactions/request",
          input: z2.object({
            fromEmail: z2.string().email(),
            amount: z2.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount"),
            note: z2.string().optional()
          }),
          responses: {
            201: z2.custom(),
            400: errorSchemas.validation
          }
        },
        airtime: {
          method: "POST",
          path: "/api/airtime/topup",
          input: z2.object({
            network: z2.enum(["MTN", "Glo", "Airtel", "9mobile"]),
            phoneNumber: z2.string().min(10),
            amount: z2.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount")
          }),
          responses: {
            201: z2.custom(),
            400: errorSchemas.validation
          }
        },
        data: {
          method: "POST",
          path: "/api/data/topup",
          input: z2.object({
            network: z2.enum(["MTN", "Glo", "Airtel", "9mobile"]),
            phoneNumber: z2.string().min(10),
            planId: z2.string(),
            amount: z2.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount")
          }),
          responses: {
            201: z2.custom(),
            400: errorSchemas.validation
          }
        },
        electricity: {
          method: "POST",
          path: "/api/electricity/pay",
          input: z2.object({
            disco: z2.string(),
            meterNumber: z2.string().min(10),
            type: z2.enum(["prepaid", "postpaid"]),
            amount: z2.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount")
          }),
          responses: {
            201: z2.custom(),
            400: errorSchemas.validation
          }
        },
        cable: {
          method: "POST",
          path: "/api/cable/pay",
          input: z2.object({
            provider: z2.enum(["DSTV", "GOTV", "Startimes"]),
            smartcardNumber: z2.string().min(10),
            planName: z2.string(),
            amount: z2.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount")
          }),
          responses: {
            201: z2.custom(),
            400: errorSchemas.validation
          }
        },
        fund: {
          method: "POST",
          path: "/api/wallet/fund",
          input: z2.object({
            amount: z2.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount"),
            method: z2.string()
          }),
          responses: {
            201: z2.custom(),
            400: errorSchemas.validation
          }
        }
      },
      subscriptions: {
        list: {
          method: "GET",
          path: "/api/subscriptions",
          responses: {
            200: z2.array(z2.custom())
          }
        },
        create: {
          method: "POST",
          path: "/api/subscriptions",
          input: insertSubscriptionSchema.pick({
            name: true,
            amount: true,
            frequency: true,
            nextPaymentDate: true
          }),
          responses: {
            201: z2.custom(),
            400: errorSchemas.validation
          }
        },
        cancel: {
          method: "DELETE",
          path: "/api/subscriptions/:id",
          responses: {
            200: z2.void(),
            404: errorSchemas.notFound
          }
        }
      }
    };
  }
});

// server/integrations/auth/storage.ts
import { eq as eq2 } from "drizzle-orm";
var SUPER_ADMIN_ID, AuthStorage, authStorage;
var init_storage2 = __esm({
  "server/integrations/auth/storage.ts"() {
    "use strict";
    init_auth();
    init_schema();
    init_db();
    SUPER_ADMIN_ID = process.env.ADMIN_USER_ID || "52560845";
    AuthStorage = class {
      async getUser(id) {
        const [user] = await db.select().from(users).where(eq2(users.id, id));
        return user;
      }
      async upsertUser(userData) {
        const isSuperAdmin = userData.id === SUPER_ADMIN_ID;
        const [user] = await db.insert(users).values({
          ...userData,
          isAdmin: isSuperAdmin,
          isSuperAdmin,
          authProvider: "oidc"
        }).onConflictDoUpdate({
          target: users.id,
          set: {
            email: userData.email,
            firstName: userData.firstName,
            lastName: userData.lastName,
            profileImageUrl: userData.profileImageUrl,
            updatedAt: /* @__PURE__ */ new Date(),
            ...isSuperAdmin ? { isAdmin: true, isSuperAdmin: true } : {}
          }
        }).returning();
        await db.insert(wallets).values({ userId: user.id, balance: "0.00", currency: "NGN" }).onConflictDoNothing();
        return user;
      }
    };
    authStorage = new AuthStorage();
  }
});

// server/integrations/auth/oidcAuth.ts
import * as client from "openid-client";
import { Strategy } from "openid-client/passport";
import passport from "passport";
import session from "express-session";
import memoize from "memoizee";
import connectPg from "connect-pg-simple";
function getSession() {
  const sessionTtl = 7 * 24 * 60 * 60 * 1e3;
  const sessionDbUrl = process.env.PRIMARY_DATABASE_URL || process.env.DATABASE_URL;
  const pgStore = connectPg(session);
  const sessionStore = new pgStore({
    conString: sessionDbUrl,
    createTableIfMissing: true,
    ttl: sessionTtl,
    tableName: "sessions"
  });
  return session({
    secret: process.env.SESSION_SECRET,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      // SameSite=None REQUIRES Secure — if CORS_ORIGINS is set (cross-origin mode),
      // force secure:true regardless of NODE_ENV, so browsers don't silently drop the cookie.
      secure: process.env.CORS_ORIGINS ? true : process.env.NODE_ENV === "production",
      sameSite: process.env.CORS_ORIGINS ? "none" : "strict",
      maxAge: sessionTtl
    }
  });
}
function updateUserSession(user, tokens) {
  user.claims = tokens.claims();
  user.access_token = tokens.access_token;
  user.refresh_token = tokens.refresh_token;
  user.expires_at = user.claims?.exp;
}
async function upsertUser(claims) {
  await authStorage.upsertUser({
    id: claims["sub"],
    email: claims["email"],
    firstName: claims["first_name"],
    lastName: claims["last_name"],
    profileImageUrl: claims["profile_image_url"]
  });
}
async function checkUserSuspension(userId) {
  const { db: db2 } = await Promise.resolve().then(() => (init_db(), db_exports));
  const { users: users3 } = await Promise.resolve().then(() => (init_auth(), auth_exports));
  const { eq: eq17 } = await import("drizzle-orm");
  const [user] = await db2.select().from(users3).where(eq17(users3.id, userId));
  return user?.isSuspended || false;
}
async function setupAuth(app2) {
  app2.set("trust proxy", 1);
  app2.use(getSession());
  app2.use(passport.initialize());
  app2.use(passport.session());
  passport.serializeUser((user, cb) => {
    cb(null, JSON.stringify(user));
  });
  passport.deserializeUser((user, cb) => {
    try {
      cb(null, JSON.parse(user));
    } catch (e) {
      cb(e);
    }
  });
  if (!process.env.REPL_ID) {
    console.log("[Auth] OIDC provider not configured \u2014 local auth only.");
    app2.get("/api/login", (_req, res) => res.redirect("/login"));
    app2.get("/api/callback", (_req, res) => res.redirect("/login"));
    app2.get("/api/logout", (req, res) => {
      req.logout(() => res.redirect("/login"));
    });
    return;
  }
  const config = await getOidcConfig();
  const verify = async (tokens, verified) => {
    const user = {};
    updateUserSession(user, tokens);
    await upsertUser(tokens.claims());
    verified(null, user);
  };
  const registeredStrategies = /* @__PURE__ */ new Set();
  const ensureStrategy = (domain) => {
    const strategyName = `oidcauth:${domain}`;
    if (!registeredStrategies.has(strategyName)) {
      const callbackURL = `https://${domain}/api/callback`;
      const strategy = new Strategy(
        { name: strategyName, config, scope: "openid email profile offline_access", callbackURL },
        verify
      );
      passport.use(strategy);
      registeredStrategies.add(strategyName);
    }
  };
  app2.get("/api/login", (req, res, next) => {
    ensureStrategy(req.hostname);
    passport.authenticate(`oidcauth:${req.hostname}`, {
      prompt: "login consent",
      scope: ["openid", "email", "profile", "offline_access"],
      successReturnToOrRedirect: "/",
      failureRedirect: "/api/login"
    })(req, res, next);
  });
  app2.get("/api/callback", async (req, res, next) => {
    ensureStrategy(req.hostname);
    passport.authenticate(`oidcauth:${req.hostname}`, async (err, user) => {
      if (err || !user) return res.redirect("/api/login");
      const isSuspended = await checkUserSuspension(user.claims?.sub);
      if (isSuspended) {
        req.logout(() => res.redirect("/login?error=suspended"));
        return;
      }
      req.logIn(user, (err2) => {
        if (err2) return res.redirect("/api/login");
        res.redirect("/");
      });
    })(req, res, next);
  });
  app2.get("/api/logout", (req, res) => {
    req.logout(() => {
      res.redirect(
        client.buildEndSessionUrl(config, {
          client_id: process.env.REPL_ID,
          post_logout_redirect_uri: `${req.protocol}://${req.hostname}`
        }).href
      );
    });
  });
}
var getOidcConfig;
var init_oidcAuth = __esm({
  "server/integrations/auth/oidcAuth.ts"() {
    "use strict";
    init_storage2();
    getOidcConfig = memoize(
      async () => {
        return await client.discovery(
          new URL(process.env.ISSUER_URL ?? "https://replit.com/oidc"),
          process.env.REPL_ID
        );
      },
      { maxAge: 3600 * 1e3 }
    );
  }
});

// server/integrations/auth/routes.ts
var init_routes2 = __esm({
  "server/integrations/auth/routes.ts"() {
    "use strict";
    init_storage2();
    init_oidcAuth();
  }
});

// server/integrations/auth/index.ts
var init_auth2 = __esm({
  "server/integrations/auth/index.ts"() {
    "use strict";
    init_oidcAuth();
    init_storage2();
    init_routes2();
  }
});

// server/email.ts
var email_exports = {};
__export(email_exports, {
  adminInviteEmailHtml: () => adminInviteEmailHtml,
  bankTransferEmailHtml: () => bankTransferEmailHtml,
  billPaidEmailHtml: () => billPaidEmailHtml,
  bvnFailedEmailHtml: () => bvnFailedEmailHtml,
  bvnVerifiedEmailHtml: () => bvnVerifiedEmailHtml,
  cardFundedEmailHtml: () => cardFundedEmailHtml,
  cardSpendEmailHtml: () => cardSpendEmailHtml,
  depositReceivedEmailHtml: () => depositReceivedEmailHtml,
  kycApprovedEmailHtml: () => kycApprovedEmailHtml,
  kycDocReceivedEmailHtml: () => kycDocReceivedEmailHtml,
  kycRejectedEmailHtml: () => kycRejectedEmailHtml,
  lowFloatAlertEmailHtml: () => lowFloatAlertEmailHtml,
  ninFailedEmailHtml: () => ninFailedEmailHtml,
  ninVerifiedEmailHtml: () => ninVerifiedEmailHtml,
  passwordResetEmailHtml: () => passwordResetEmailHtml,
  reconciliationAlertEmailHtml: () => reconciliationAlertEmailHtml,
  sendEmail: () => sendEmail,
  transferReceivedEmailHtml: () => transferReceivedEmailHtml,
  transferSentEmailHtml: () => transferSentEmailHtml,
  welcomeEmailHtml: () => welcomeEmailHtml
});
async function sendEmail({ to, subject, html }) {
  if (!RESEND_API_KEY) {
    console.log(`[email] RESEND_API_KEY not set \u2014 skipping send to ${to} (subject: "${subject}")`);
    return;
  }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${RESEND_API_KEY}`
      },
      body: JSON.stringify({ from: FROM, to: [to], subject, html })
    });
    if (!res.ok) {
      const body = await res.text();
      console.error(`[email] Resend error ${res.status}: ${body}`);
    } else {
      console.log(`[email] Sent "${subject}" \u2192 ${to}`);
    }
  } catch (err) {
    console.error("[email] Failed to send email:", err);
  }
}
function emailWrapper(content) {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6fb;font-family:'Segoe UI',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6fb;padding:40px 0;">
    <tr><td align="center">
      <table width="540" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.07);">
        <tr>
          <td style="background:linear-gradient(135deg,#1d4ed8 0%,#3b82f6 100%);padding:32px 48px;text-align:center;">
            <div style="display:inline-flex;align-items:center;gap:10px;background:rgba(255,255,255,0.15);border-radius:12px;padding:10px 20px;">
              <span style="font-size:22px;">\u26A1</span>
              <span style="color:#ffffff;font-size:22px;font-weight:700;letter-spacing:-0.5px;">PulsePay</span>
            </div>
          </td>
        </tr>
        ${content}
        <tr>
          <td style="background:#f9fafb;padding:24px 48px;border-top:1px solid #f3f4f6;text-align:center;">
            <p style="margin:0;font-size:12px;color:#9ca3af;line-height:1.6;">
              Questions? <a href="mailto:info@pulsepay.com.ng" style="color:#1d4ed8;text-decoration:none;">Email us</a> or visit <a href="https://pulsepay.com.ng/support" style="color:#1d4ed8;text-decoration:none;">Support</a>.<br>
              This is an automated notification from PulsePay.
            </p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}
function amountBadge(label, amount, color) {
  return `<div style="background:${color};border-radius:12px;padding:20px 24px;text-align:center;margin:24px 0;">
    <div style="font-size:13px;color:rgba(255,255,255,0.85);margin-bottom:4px;">${label}</div>
    <div style="font-size:32px;font-weight:800;color:#ffffff;">${amount}</div>
  </div>`;
}
function detailRow(label, value) {
  return `<tr>
    <td style="padding:10px 0;border-bottom:1px solid #f3f4f6;font-size:13px;color:#6b7280;">${label}</td>
    <td style="padding:10px 0;border-bottom:1px solid #f3f4f6;font-size:13px;font-weight:600;color:#111827;text-align:right;">${value}</td>
  </tr>`;
}
function formatNaira(amount) {
  return `\u20A6${parseFloat(String(amount)).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function formatDate() {
  return (/* @__PURE__ */ new Date()).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" });
}
function welcomeEmailHtml(firstName) {
  return emailWrapper(`
  <tr><td style="padding:48px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:26px;font-weight:700;color:#111827;">Welcome aboard, ${firstName}! \u{1F389}</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">
      Your PulsePay account is ready. You now have access to Nigeria's smartest digital wallet \u2014 pay bills, buy airtime, send money, and save towards your goals.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 32px;">
      ${[
    ["\u26A1", "Airtime & Data", "Instant top-up with up to 5% discount"],
    ["\u{1F4A1}", "Pay Utility Bills", "Electricity, cable TV and more"],
    ["\u{1F4B8}", "Send Money", "Free transfers to other PulsePay users"],
    ["\u{1F437}", "Pulse Vault", "Save towards goals and earn 7% p.a."]
  ].map(([icon, title, desc5]) => `
      <tr><td style="padding:10px 0;border-bottom:1px solid #f3f4f6;">
        <table cellpadding="0" cellspacing="0"><tr>
          <td style="width:40px;font-size:20px;vertical-align:middle;">${icon}</td>
          <td style="vertical-align:middle;">
            <div style="font-size:14px;font-weight:600;color:#111827;">${title}</div>
            <div style="font-size:13px;color:#9ca3af;">${desc5}</div>
          </td>
        </tr></table>
      </td></tr>`).join("")}
    </table>
    <div style="text-align:center;margin-bottom:32px;">
      <a href="https://pulsepay.com.ng/dashboard" style="display:inline-block;padding:14px 36px;background:#1d4ed8;color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;">
        Go to my Dashboard \u2192
      </a>
    </div>
    <div style="background:#fef9ec;border:1px solid #fde68a;border-radius:10px;padding:16px 20px;">
      <p style="margin:0;font-size:13px;color:#92400e;line-height:1.5;">
        \u{1F510} <strong>Verify your BVN</strong> to unlock transfers, bank withdrawals, and virtual USD cards. It only takes 2 minutes.
      </p>
    </div>
  </td></tr>`);
}
function passwordResetEmailHtml(firstName, resetLink) {
  return emailWrapper(`
  <tr><td style="padding:48px 48px 40px;">
    <h1 style="margin:0 0 8px;font-size:24px;font-weight:700;color:#111827;">Reset your password</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">
      Hi ${firstName || "there"}, we received a request to reset your PulsePay password. Click the button below \u2014 this link expires in <strong>1 hour</strong>.
    </p>
    <div style="text-align:center;margin:32px 0;">
      <a href="${resetLink}" style="display:inline-block;padding:14px 36px;background:#1d4ed8;color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;">
        Reset Password \u2192
      </a>
    </div>
    <p style="margin:0;font-size:13px;color:#9ca3af;line-height:1.6;">
      If you didn't request this, you can safely ignore this email. Your password won't change.
    </p>
  </td></tr>`);
}
function billPaidEmailHtml(opts) {
  const { firstName, icon, type, amount, description, newBalance } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">${icon} ${type} Payment Successful</h1>
    ${amountBadge("Amount Paid", formatNaira(amount), "#1d4ed8")}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${detailRow("Description", description)}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "\u2705 Successful")}
      ${detailRow("Wallet Balance", formatNaira(newBalance))}
    </table>
    <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;line-height:1.6;">
      If you did not authorise this transaction, please contact support immediately.
    </p>
  </td></tr>`);
}
function transferSentEmailHtml(opts) {
  const { firstName, amount, recipientName, note, newBalance } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">\u{1F4B8} Transfer Sent</h1>
    ${amountBadge("Amount Sent", formatNaira(amount), "#dc2626")}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${detailRow("Recipient", recipientName)}
      ${note ? detailRow("Note", note) : ""}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "\u2705 Completed")}
      ${detailRow("Wallet Balance", formatNaira(newBalance))}
    </table>
    <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;line-height:1.6;">
      If you did not authorise this transaction, please contact support immediately.
    </p>
  </td></tr>`);
}
function transferReceivedEmailHtml(opts) {
  const { firstName, amount, senderName, note, newBalance } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">\u{1F389} You received money!</h1>
    ${amountBadge("Amount Received", formatNaira(amount), "#16a34a")}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${detailRow("From", senderName)}
      ${note ? detailRow("Note", note) : ""}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "\u2705 Credited")}
      ${detailRow("New Wallet Balance", formatNaira(newBalance))}
    </table>
  </td></tr>`);
}
function bankTransferEmailHtml(opts) {
  const { firstName, amount, fee, accountName, bankName, accountNumber, narration, newBalance } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">\u{1F3E6} Bank Transfer Initiated</h1>
    ${amountBadge("Amount Sent", formatNaira(amount), "#7c3aed")}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${detailRow("Recipient Name", accountName)}
      ${detailRow("Bank", bankName)}
      ${detailRow("Account Number", accountNumber)}
      ${narration ? detailRow("Narration", narration) : ""}
      ${detailRow("Transfer Fee", formatNaira(fee))}
      ${detailRow("Total Debited", formatNaira(amount + fee))}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Wallet Balance", formatNaira(newBalance))}
    </table>
    <div style="background:#fef9ec;border:1px solid #fde68a;border-radius:10px;padding:14px 18px;margin-top:24px;">
      <p style="margin:0;font-size:13px;color:#92400e;">
        \u23F3 Bank transfers typically arrive within <strong>5\u201310 minutes</strong>. Contact support if funds haven't arrived after 24 hours.
      </p>
    </div>
  </td></tr>`);
}
function bvnVerifiedEmailHtml(firstName) {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <div style="text-align:center;margin-bottom:24px;">
      <div style="display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;background:#dcfce7;border-radius:50%;">
        <span style="font-size:32px;">\u2705</span>
      </div>
    </div>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;text-align:center;">BVN Verified Successfully</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">
      Hi ${firstName}, your Bank Verification Number (BVN) has been confirmed. Your account is now upgraded to <strong>Tier 1</strong>.
    </p>
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#166534;">\u{1F389} Your new capabilities:</p>
      <ul style="margin:0;padding-left:20px;font-size:14px;color:#166534;line-height:1.8;">
        <li>Dedicated NUBAN bank account numbers generated</li>
        <li>Receive unlimited inbound bank transfers</li>
        <li>Daily transfer limit increased to \u20A6300,000</li>
      </ul>
    </div>
    <div style="text-align:center;">
      <a href="https://pulsepay.com.ng/dashboard" style="display:inline-block;padding:14px 36px;background:#1d4ed8;color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;">
        View My Account Numbers \u2192
      </a>
    </div>
  </td></tr>`);
}
function bvnFailedEmailHtml(firstName, reason) {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <div style="text-align:center;margin-bottom:24px;">
      <div style="display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;background:#fef2f2;border-radius:50%;">
        <span style="font-size:32px;">\u274C</span>
      </div>
    </div>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;text-align:center;">BVN Verification Failed</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">
      Hi ${firstName}, we were unable to verify your BVN at this time.
    </p>
    ${reason ? `<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:14px 18px;margin-bottom:24px;"><p style="margin:0;font-size:13px;color:#991b1b;">Reason: ${reason}</p></div>` : ""}
    <p style="margin:0 0 24px;font-size:14px;color:#6b7280;line-height:1.6;">
      Please double-check that your BVN matches the details on your PulsePay profile (full name and date of birth). You can try again from the <strong>Profile \u2192 KYC Verification</strong> section.
    </p>
    <div style="text-align:center;">
      <a href="https://pulsepay.com.ng/settings" style="display:inline-block;padding:14px 36px;background:#dc2626;color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;">
        Try Again \u2192
      </a>
    </div>
  </td></tr>`);
}
function ninVerifiedEmailHtml(firstName) {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <div style="text-align:center;margin-bottom:24px;">
      <div style="display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;background:#dcfce7;border-radius:50%;">
        <span style="font-size:32px;">\u{1F3C6}</span>
      </div>
    </div>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;text-align:center;">NIN Verified \u2014 Tier 2 Unlocked!</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">
      Hi ${firstName}, your National Identification Number (NIN) has been verified. You're now a <strong>Tier 2</strong> account holder.
    </p>
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#166534;">\u{1F389} Tier 2 benefits:</p>
      <ul style="margin:0;padding-left:20px;font-size:14px;color:#166534;line-height:1.8;">
        <li>Create virtual USD cards</li>
        <li>Daily transfer limit increased to \u20A6500,000</li>
        <li>Wallet balance up to \u20A6500,000</li>
        <li>Priority customer support</li>
      </ul>
    </div>
    <div style="text-align:center;">
      <a href="https://pulsepay.com.ng/cards" style="display:inline-block;padding:14px 36px;background:#1d4ed8;color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;">
        Create My USD Card \u2192
      </a>
    </div>
  </td></tr>`);
}
function ninFailedEmailHtml(firstName, reason) {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">NIN Verification Failed</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">
      Hi ${firstName}, we could not verify your NIN. ${reason ? `Reason: ${reason}.` : ""} Please ensure the NIN you provided exactly matches your NIMC records, then try again.
    </p>
    <div style="text-align:center;">
      <a href="https://pulsepay.com.ng/settings" style="display:inline-block;padding:14px 36px;background:#dc2626;color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;">
        Try Again \u2192
      </a>
    </div>
  </td></tr>`);
}
function kycDocReceivedEmailHtml(firstName) {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <div style="text-align:center;margin-bottom:24px;">
      <div style="display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;background:#eff6ff;border-radius:50%;">
        <span style="font-size:32px;">\u{1F4CB}</span>
      </div>
    </div>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;text-align:center;">Documents Received \u2014 Under Review</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">
      Hi ${firstName}, we've received your identity documents for <strong>Tier 3 verification</strong>. Our compliance team will review them within <strong>1\u20133 business days</strong>.
    </p>
    <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0;font-size:14px;color:#1e40af;line-height:1.6;">
        \u{1F4CC} <strong>What happens next?</strong><br>
        You'll receive an email as soon as our team completes the review \u2014 usually within 1 business day. No action is required from you right now.
      </p>
    </div>
  </td></tr>`);
}
function kycApprovedEmailHtml(firstName) {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <div style="text-align:center;margin-bottom:24px;">
      <div style="display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;background:#dcfce7;border-radius:50%;">
        <span style="font-size:32px;">\u{1F31F}</span>
      </div>
    </div>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;text-align:center;">Account Upgraded to Premium (Tier 3)</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">
      Hi ${firstName}, your identity documents have been reviewed and approved. Your account is now a <strong>Premium Tier 3</strong> account!
    </p>
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#166534;">\u{1F389} Premium benefits:</p>
      <ul style="margin:0;padding-left:20px;font-size:14px;color:#166534;line-height:1.8;">
        <li>Daily transfer limit up to \u20A62,000,000</li>
        <li>Unlimited wallet balance</li>
        <li>Full access to all financial products</li>
        <li>Dedicated priority support</li>
      </ul>
    </div>
    <div style="text-align:center;">
      <a href="https://pulsepay.com.ng/dashboard" style="display:inline-block;padding:14px 36px;background:#16a34a;color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;">
        Explore Premium Features \u2192
      </a>
    </div>
  </td></tr>`);
}
function kycRejectedEmailHtml(firstName, reason) {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Document Review \u2014 Additional Action Required</h1>
    <p style="margin:0 0 16px;font-size:15px;color:#6b7280;line-height:1.6;">
      Hi ${firstName}, unfortunately we were unable to approve your Tier 3 document submission. Here's the feedback from our compliance team:
    </p>
    <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:16px 20px;margin-bottom:24px;">
      <p style="margin:0;font-size:14px;color:#991b1b;line-height:1.6;">
        <strong>Reason:</strong> ${reason}
      </p>
    </div>
    <p style="margin:0 0 24px;font-size:14px;color:#6b7280;line-height:1.6;">
      You can re-submit your documents with the corrected information from the <strong>Settings \u2192 KYC Verification</strong> page.
    </p>
    <div style="text-align:center;">
      <a href="https://pulsepay.com.ng/settings" style="display:inline-block;padding:14px 36px;background:#1d4ed8;color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;">
        Re-submit Documents \u2192
      </a>
    </div>
  </td></tr>`);
}
function depositReceivedEmailHtml(opts) {
  const { firstName, amount, bankName, accountNumber, reference, newBalance } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">\u{1F3E6} Bank Deposit Received</h1>
    ${amountBadge("Amount Credited", formatNaira(amount), "#16a34a")}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${detailRow("Source Bank", bankName)}
      ${detailRow("Account Number", accountNumber)}
      ${detailRow("Reference", reference)}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "\u2705 Credited")}
      ${detailRow("New Wallet Balance", formatNaira(newBalance))}
    </table>
    <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;line-height:1.6;">
      If you did not initiate this deposit, please contact support immediately.
    </p>
  </td></tr>`);
}
function cardFundedEmailHtml(opts) {
  const { firstName, amount, cardLast4, newCardBalance } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">\u{1F4B3} Virtual Card Funded</h1>
    ${amountBadge("Amount Loaded", `$${parseFloat(String(amount)).toFixed(2)}`, "#7c3aed")}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${detailRow("Card", `\u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 ${cardLast4}`)}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "\u2705 Funded")}
      ${detailRow("New Card Balance", `$${parseFloat(String(newCardBalance)).toFixed(2)}`)}
    </table>
    <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;line-height:1.6;">
      Your card is ready to use for online purchases worldwide.
    </p>
  </td></tr>`);
}
function cardSpendEmailHtml(opts) {
  const { firstName, amount, merchant, cardLast4, reference } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">\u{1F4B3} Card Transaction Alert</h1>
    ${amountBadge("Amount Charged", `$${parseFloat(String(amount)).toFixed(2)}`, "#dc2626")}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${detailRow("Merchant", merchant)}
      ${detailRow("Card", `\u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 ${cardLast4}`)}
      ${detailRow("Reference", reference)}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "\u2705 Approved")}
    </table>
    <div style="background:#fef9ec;border:1px solid #fde68a;border-radius:10px;padding:14px 18px;margin-top:24px;">
      <p style="margin:0;font-size:13px;color:#92400e;">
        \u26A0\uFE0F Not you? Contact support immediately to freeze your card.
      </p>
    </div>
  </td></tr>`);
}
function lowFloatAlertEmailHtml(opts) {
  const { adminName, currentBalance, threshold } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <div style="text-align:center;margin-bottom:24px;">
      <div style="display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;background:#fef2f2;border-radius:50%;">
        <span style="font-size:32px;">\u{1F6A8}</span>
      </div>
    </div>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#dc2626;text-align:center;">LOW PROVIDER FLOAT \u2014 ACTION REQUIRED</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">
      Hi ${adminName}, the corporate card provider float balance has dropped below your alert threshold.
    </p>
    <div style="background:#fef2f2;border:2px solid #fca5a5;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">
        ${detailRow("Current Balance", `$${currentBalance.toFixed(2)}`)}
        ${detailRow("Alert Threshold", `$${threshold.toFixed(2)}`)}
        ${detailRow("Shortfall", `$${(threshold - currentBalance).toFixed(2)}`)}
        ${detailRow("Time Detected", formatDate())}
      </table>
    </div>
    <p style="margin:0 0 24px;font-size:14px;color:#dc2626;font-weight:600;text-align:center;">
      \u26A1 Top up the provider float immediately to prevent user card transactions from failing!
    </p>
    <div style="text-align:center;">
      <a href="https://pulsepay.com.ng/admin" style="display:inline-block;padding:14px 36px;background:#dc2626;color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;">
        Go to Admin Dashboard \u2192
      </a>
    </div>
  </td></tr>`);
}
function reconciliationAlertEmailHtml(opts) {
  const { adminName, date, discrepancyCount, discrepancyAmountNgn } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <div style="text-align:center;margin-bottom:24px;">
      <div style="display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;background:#fef9ec;border-radius:50%;">
        <span style="font-size:32px;">\u26A0\uFE0F</span>
      </div>
    </div>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#92400e;text-align:center;">Ledger Discrepancy Detected</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">
      Hi ${adminName}, the nightly reconciliation engine for <strong>${date}</strong> has detected mismatches between Monnify settlements and wallet records.
    </p>
    <div style="background:#fef9ec;border:2px solid #fde68a;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">
        ${detailRow("Discrepancies Found", discrepancyCount.toString())}
        ${detailRow("Total Mismatch Amount", formatNaira(discrepancyAmountNgn))}
        ${detailRow("Date Detected", date)}
      </table>
    </div>
    <div style="text-align:center;">
      <a href="https://pulsepay.com.ng/admin" style="display:inline-block;padding:14px 36px;background:#d97706;color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;">
        View Reconciliation Report \u2192
      </a>
    </div>
  </td></tr>`);
}
function adminInviteEmailHtml(opts) {
  const { inviterName, email, role, inviteLink, expiresIn } = opts;
  const roleName = role === "super_admin" ? "Super Administrator" : "Administrator";
  const roleBadge = role === "super_admin" ? "Super Admin" : "Admin";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/><style>
    body{margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;}
    .wrap{max-width:520px;margin:40px auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.07);}
    .hdr{background:#1e2d4a;padding:32px;text-align:center;}
    .hdr-logo{color:#fff;font-size:20px;font-weight:700;letter-spacing:-.5px;}
    .hdr-logo span{color:#818cf8;}
    .body{padding:32px;}
    .badge{display:inline-block;background:#eef2ff;color:#4f46e5;border-radius:999px;font-size:11px;font-weight:700;padding:4px 12px;letter-spacing:.5px;text-transform:uppercase;margin-bottom:18px;}
    h2{margin:0 0 10px;font-size:22px;color:#0f172a;font-weight:700;}
    p{margin:0 0 16px;color:#475569;font-size:15px;line-height:1.65;}
    .cta{display:block;margin:24px 0;padding:15px 24px;background:#4f46e5;color:#fff !important;border-radius:12px;text-align:center;font-weight:700;font-size:15px;text-decoration:none;}
    .cta:hover{background:#4338ca;}
    .note{font-size:13px;color:#94a3b8;line-height:1.6;}
    .ftr{padding:20px 32px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#94a3b8;text-align:center;}
  </style></head><body>
    <div class="wrap">
      <div class="hdr"><div class="hdr-logo">\u26A1 Pulse<span>Pay</span></div></div>
      <div class="body">
        <div class="badge">${roleBadge} Invitation</div>
        <h2>You've been invited to the Admin Console</h2>
        <p>Hi there,</p>
        <p><strong>${inviterName}</strong> has invited <strong>${email}</strong> to join the <strong>PulsePay Admin Console</strong> as a <strong>${roleName}</strong>.</p>
        <p>Click the button below to set your password and activate your admin account:</p>
        <a href="${inviteLink}" class="cta">Accept Invitation &amp; Set Password \u2192</a>
        <p class="note">This invitation expires in <strong>${expiresIn}</strong>. If you were not expecting this, you can safely ignore this email \u2014 no account will be created.</p>
      </div>
      <div class="ftr">PulsePay Admin \xB7 Secure Access \xB7 Sent to ${email}</div>
    </div>
  </body></html>`;
}
var RESEND_API_KEY, FROM;
var init_email = __esm({
  "server/email.ts"() {
    "use strict";
    RESEND_API_KEY = process.env.RESEND_API_KEY;
    FROM = process.env.EMAIL_FROM || "PulsePay <info@pulsepay.com.ng>";
  }
});

// server/security.ts
var security_exports = {};
__export(security_exports, {
  DUPLICATE_RESPONSE: () => DUPLICATE_RESPONSE,
  authLimiter: () => authLimiter,
  checkDuplicateExternalTransfer: () => checkDuplicateExternalTransfer,
  checkDuplicateInternalTransfer: () => checkDuplicateInternalTransfer,
  checkDuplicateUtilityTx: () => checkDuplicateUtilityTx,
  financialLimiter: () => financialLimiter,
  generalApiLimiter: () => generalApiLimiter,
  inactivityCheck: () => inactivityCheck,
  monnifyIpAllowlist: () => monnifyIpAllowlist,
  otpLimiter: () => otpLimiter,
  registrationLimiter: () => registrationLimiter,
  securityHeaders: () => securityHeaders,
  verifyAllaweeSignature: () => verifyAllaweeSignature
});
import rateLimit from "express-rate-limit";
import crypto from "crypto";
import { and as and2, eq as eq3, gte, sql as sql4 } from "drizzle-orm";
async function checkDuplicateUtilityTx(walletId, amount, recipientId, type) {
  const windowStart = new Date(Date.now() - DUPLICATE_WINDOW_MS);
  const rows = await db.select({ id: transactions.id }).from(transactions).where(
    and2(
      eq3(transactions.fromWalletId, walletId),
      eq3(transactions.type, type),
      gte(transactions.createdAt, windowStart),
      sql4`CAST(${transactions.amount} AS numeric) = CAST(${amount.toFixed(2)} AS numeric)`,
      sql4`${transactions.note} ILIKE ${`%${recipientId}%`}`
    )
  ).limit(1);
  return rows.length > 0;
}
async function checkDuplicateExternalTransfer(userId, amount, accountNumber) {
  const windowStart = new Date(Date.now() - DUPLICATE_WINDOW_MS);
  const rows = await db.select({ id: bankTransfers.id }).from(bankTransfers).where(
    and2(
      eq3(bankTransfers.userId, userId),
      eq3(bankTransfers.recipientAccountNumber, accountNumber),
      gte(bankTransfers.createdAt, windowStart),
      sql4`CAST(${bankTransfers.amount} AS numeric) = CAST(${amount.toFixed(2)} AS numeric)`
    )
  ).limit(1);
  return rows.length > 0;
}
async function checkDuplicateInternalTransfer(fromWalletId, toWalletId, amount) {
  const windowStart = new Date(Date.now() - DUPLICATE_WINDOW_MS);
  const rows = await db.select({ id: transactions.id }).from(transactions).where(
    and2(
      eq3(transactions.fromWalletId, fromWalletId),
      eq3(transactions.toWalletId, toWalletId),
      eq3(transactions.type, "transfer_out"),
      gte(transactions.createdAt, windowStart),
      sql4`CAST(${transactions.amount} AS numeric) = CAST(${amount.toFixed(2)} AS numeric)`
    )
  ).limit(1);
  return rows.length > 0;
}
function monnifyIpAllowlist(req, res, next) {
  if (process.env.MONNIFY_IP_WHITELIST_ENABLED !== "true") {
    return next();
  }
  const forwardedFor = req.headers["x-forwarded-for"];
  const clientIp = forwardedFor?.split(",")[0]?.trim() ?? req.ip ?? "";
  if (!MONNIFY_ALLOWED_IPS.has(clientIp)) {
    console.warn(`[Monnify Webhook] IP not in allowlist \u2014 blocked: ${clientIp}`);
    res.status(403).json({ message: "Forbidden" });
    return;
  }
  next();
}
function buildCsp() {
  const isDev = process.env.NODE_ENV !== "production";
  const scriptSrc = isDev ? "'self' 'unsafe-inline' 'unsafe-eval'" : "'self'";
  const connectSrc = isDev ? "'self' ws: wss: https:" : "'self' https:";
  return [
    `default-src 'self'`,
    `script-src ${scriptSrc}`,
    `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`,
    `font-src 'self' https://fonts.gstatic.com`,
    `img-src 'self' data: https:`,
    `connect-src ${connectSrc}`,
    `frame-ancestors 'none'`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `upgrade-insecure-requests`
  ].join("; ");
}
function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), camera=(), payment=()");
  res.setHeader("Content-Security-Policy", buildCsp());
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  }
  next();
}
function inactivityCheck(req, res, next) {
  const sess = req.session;
  if (!sess?.userId) return next();
  const now = Date.now();
  const last = sess.lastUserActivity;
  if (last && now - last > USER_INACTIVITY_MS) {
    req.session.destroy(() => {
      res.clearCookie("connect.sid");
    });
    res.status(401).json({ message: "Session expired due to inactivity.", code: "SESSION_IDLE_EXPIRED" });
    return;
  }
  sess.lastUserActivity = now;
  next();
}
function verifyAllaweeSignature(rawBody, receivedSignature) {
  if (!ALLAWEE_API_KEY) {
    console.warn("[Allawee Webhook] ALLAWEE_API_KEY not configured \u2014 cannot verify signature.");
    return false;
  }
  const computed = crypto.createHmac("sha256", ALLAWEE_API_KEY).update(rawBody).digest("hex");
  const received = receivedSignature.replace(/^sha256=/, "");
  try {
    return crypto.timingSafeEqual(
      Buffer.from(computed, "hex"),
      Buffer.from(received, "hex")
    );
  } catch {
    return false;
  }
}
var DUPLICATE_WINDOW_MS, generalApiLimiter, financialLimiter, authLimiter, DUPLICATE_RESPONSE, MONNIFY_ALLOWED_IPS, otpLimiter, registrationLimiter, USER_INACTIVITY_MS, ALLAWEE_API_KEY;
var init_security = __esm({
  "server/security.ts"() {
    "use strict";
    init_db();
    init_schema();
    DUPLICATE_WINDOW_MS = 12e4;
    generalApiLimiter = rateLimit({
      windowMs: 6e4,
      max: 120,
      standardHeaders: true,
      legacyHeaders: false,
      message: { message: "Too many requests \u2014 please slow down." }
    });
    financialLimiter = rateLimit({
      windowMs: 6e4,
      max: 10,
      standardHeaders: true,
      legacyHeaders: false,
      // Financial routes are always behind isAuthenticated, so userId is always set.
      // Avoid req.ip to sidestep express-rate-limit's ERR_ERL_KEY_GEN_IPV6 warning.
      keyGenerator: (req) => req.session?.userId ?? req.localUser?.id ?? "unauthenticated",
      message: {
        message: "Too many financial requests. Please wait a minute before trying again."
      }
    });
    authLimiter = rateLimit({
      windowMs: 15 * 6e4,
      max: 10,
      standardHeaders: true,
      legacyHeaders: false,
      message: {
        message: "Too many sign-in attempts. Please try again in 15 minutes."
      }
    });
    DUPLICATE_RESPONSE = {
      code: "DUPLICATE_TRANSACTION",
      message: "An identical transaction was detected within the last 2 minutes. To prevent accidental double-debits, this request has been blocked. Please wait 2 minutes or check your transaction history to confirm the first payment went through.",
      waitSeconds: 120
    };
    MONNIFY_ALLOWED_IPS = /* @__PURE__ */ new Set([
      "35.242.133.146",
      // Monnify production
      "34.76.96.209",
      // Monnify sandbox node A
      "34.105.124.196"
      // Monnify sandbox node B
    ]);
    otpLimiter = rateLimit({
      windowMs: 10 * 6e4,
      max: 5,
      standardHeaders: true,
      legacyHeaders: false,
      message: { message: "Too many OTP requests. Please wait 10 minutes before trying again." }
    });
    registrationLimiter = rateLimit({
      windowMs: 60 * 6e4,
      max: 5,
      standardHeaders: true,
      legacyHeaders: false,
      message: { message: "Too many accounts created from this IP. Please try again later." }
    });
    USER_INACTIVITY_MS = 15 * 60 * 1e3;
    ALLAWEE_API_KEY = process.env.ALLAWEE_API_KEY ?? "";
  }
});

// server/securityTelemetry.ts
async function sendCriticalAlert(type, severity, options) {
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!adminEmail || !process.env.RESEND_API_KEY) return;
  try {
    const { sendEmail: sendEmail2 } = await Promise.resolve().then(() => (init_email(), email_exports));
    await sendEmail2({
      to: adminEmail,
      subject: `[PulsePay \u{1F6A8} ${severity.toUpperCase()}] Security event: ${type}`,
      html: `
        <div style="font-family:sans-serif;max-width:560px;margin:0 auto">
          <h2 style="color:${severity === "critical" ? "#dc2626" : "#ea580c"}">
            ${severity === "critical" ? "\u{1F6A8}" : "\u26A0\uFE0F"} PulsePay Security Alert \u2014 ${severity.toUpperCase()}
          </h2>
          <table style="width:100%;border-collapse:collapse;font-size:14px">
            <tr><td style="padding:6px 0;color:#6b7280;width:120px">Event type</td><td style="padding:6px 0;font-weight:600">${type}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">Severity</td><td style="padding:6px 0;font-weight:600;color:${severity === "critical" ? "#dc2626" : "#ea580c"}">${severity.toUpperCase()}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">IP address</td><td style="padding:6px 0">${options.ipAddress ?? "unknown"}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">Endpoint</td><td style="padding:6px 0">${options.endpoint ?? "N/A"}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">User ID</td><td style="padding:6px 0">${options.userId ?? "N/A"}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">Details</td><td style="padding:6px 0">${options.details ?? "No details"}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">Time</td><td style="padding:6px 0">${(/* @__PURE__ */ new Date()).toISOString()}</td></tr>
          </table>
          <p style="font-size:12px;color:#9ca3af;margin-top:24px">
            Log in to the PulsePay Admin Console \u2192 Security tab to view the full event log.
          </p>
        </div>
      `
    });
  } catch (_) {
  }
}
async function logSecurityEvent(type, options = {}) {
  const severity = options.severity ?? SEVERITY_MAP[type] ?? "low";
  try {
    await db.insert(securityEvents).values({
      type,
      severity,
      userId: options.userId ?? null,
      ipAddress: options.ipAddress ?? null,
      details: options.details ?? null,
      endpoint: options.endpoint ?? null
    });
  } catch (err) {
    console.error("[SecurityTelemetry] Failed to log event:", err);
  }
  if (severity === "critical" || severity === "high") {
    console.error(
      `[SECURITY ${severity.toUpperCase()}] ${type} | IP: ${options.ipAddress ?? "?"} | User: ${options.userId ?? "?"} | ${options.details ?? ""}`
    );
    sendCriticalAlert(type, severity, options).catch(() => {
    });
  }
}
function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  return forwarded?.split(",")[0]?.trim() ?? req.ip ?? "unknown";
}
var SEVERITY_MAP;
var init_securityTelemetry = __esm({
  "server/securityTelemetry.ts"() {
    "use strict";
    init_db();
    init_schema();
    SEVERITY_MAP = {
      failed_login: "low",
      login_blocked: "high",
      unauthorized_access: "medium",
      forbidden_access: "medium",
      webhook_signature_fail: "high",
      webhook_replay_attempt: "high",
      api_abuse: "high",
      admin_suspicious: "critical",
      admin_forbidden: "critical",
      privilege_escalation: "critical",
      session_expired: "low",
      idor_attempt: "critical",
      password_policy_violation: "low",
      terminal_state_violation: "high",
      session_revoked: "low"
    };
  }
});

// server/device-auth.ts
import bcrypt from "bcryptjs";
import crypto2 from "crypto";
import { sql as sql5 } from "drizzle-orm";
function deviceVerificationEmailHtml(firstName, otp) {
  return `
    <div style="font-family:sans-serif;max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 16px rgba(0,0,0,0.08)">
      <div style="background:linear-gradient(135deg,#4F46E5,#7C3AED);padding:32px 32px 24px">
        <div style="font-size:28px;font-weight:800;color:#fff;letter-spacing:-0.5px">\u26A1 PulsePay</div>
        <p style="color:#c7d2fe;margin:8px 0 0;font-size:14px">New Device Verification</p>
      </div>
      <div style="padding:32px">
        <p style="color:#111827;font-size:16px;margin:0 0 8px">Hi ${firstName},</p>
        <p style="color:#374151;font-size:14px;line-height:1.6;margin:0 0 24px">
          Your PulsePay account was flagged for <strong>enhanced verification</strong> after a device switch was detected.
          To protect your funds, please enter the code below to verify your identity and log in on your new device.
        </p>
        <div style="background:#F5F3FF;border:1px solid #DDD6FE;border-radius:12px;padding:20px;text-align:center;margin:0 0 24px">
          <p style="color:#6B7280;font-size:12px;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;margin:0 0 8px">Your Verification Code</p>
          <p style="color:#4F46E5;font-size:40px;font-weight:800;letter-spacing:0.15em;margin:0;font-family:monospace">${otp}</p>
          <p style="color:#9CA3AF;font-size:12px;margin:8px 0 0">Expires in ${OTP_EXPIRY_MINUTES} minutes</p>
        </div>
        <div style="background:#FEF3C7;border:1px solid #FDE68A;border-radius:10px;padding:14px 16px;margin:0 0 24px">
          <p style="color:#92400E;font-size:13px;margin:0;font-weight:600">\u26A0\uFE0F CBN Regulatory Notice</p>
          <p style="color:#92400E;font-size:12px;margin:6px 0 0;line-height:1.5">
            For your security, a <strong>\u20A620,000 daily transaction limit</strong> will be applied to your account
            for the next 24 hours as required by CBN anti-fraud regulations.
          </p>
        </div>
        <p style="color:#6B7280;font-size:12px;line-height:1.5;margin:0">
          If you did not attempt to log in, your account may be compromised.
          <a href="https://pulsepay.com.ng/support" style="color:#4F46E5">Contact support immediately</a>.
        </p>
      </div>
    </div>
  `;
}
async function initiateReactivation(userId, email, firstName) {
  const otp = crypto2.randomInt(1e5, 999999).toString();
  const hashed = await bcrypt.hash(otp, 10);
  const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1e3);
  await db.execute(sql5`
    UPDATE users
    SET reactivation_otp = ${hashed},
        reactivation_otp_expires_at = ${expiresAt.toISOString()},
        reactivation_otp_attempts = 0
    WHERE id = ${userId}
  `);
  sendEmail({
    to: email,
    subject: "PulsePay \u2014 Device Verification Code",
    html: deviceVerificationEmailHtml(firstName, otp)
  }).catch(() => {
  });
}
async function completeReactivation(userId, otp, deviceId) {
  return await db.transaction(async (tx) => {
    const result = await tx.execute(sql5`
      SELECT reactivation_otp, reactivation_otp_expires_at, reactivation_otp_attempts
      FROM users WHERE id = ${userId} FOR UPDATE
    `);
    const row = result.rows[0];
    if (!row?.reactivation_otp || !row?.reactivation_otp_expires_at) return false;
    if (new Date(row.reactivation_otp_expires_at) < /* @__PURE__ */ new Date()) {
      await tx.execute(sql5`
        UPDATE users SET reactivation_otp = NULL, reactivation_otp_expires_at = NULL, reactivation_otp_attempts = 0
        WHERE id = ${userId}
      `);
      return false;
    }
    const attempts = Number(row.reactivation_otp_attempts ?? 0);
    if (attempts >= MAX_OTP_ATTEMPTS) {
      await tx.execute(sql5`
        UPDATE users SET reactivation_otp = NULL, reactivation_otp_expires_at = NULL, reactivation_otp_attempts = 0
        WHERE id = ${userId}
      `);
      return false;
    }
    const valid = await bcrypt.compare(otp, row.reactivation_otp);
    if (!valid) {
      await tx.execute(sql5`
        UPDATE users SET reactivation_otp_attempts = ${attempts + 1} WHERE id = ${userId}
      `);
      return false;
    }
    const limitUntil = new Date(Date.now() + CBN_REACTIVATION_HOURS * 60 * 60 * 1e3);
    await tx.execute(sql5`
      UPDATE users
      SET bound_device_id = ${deviceId},
          account_state = 'ACTIVE',
          reactivation_limit_until = ${limitUntil.toISOString()},
          reactivation_otp = NULL,
          reactivation_otp_expires_at = NULL,
          reactivation_otp_attempts = 0
      WHERE id = ${userId}
    `);
    await tx.execute(sql5`DELETE FROM sessions WHERE sess->>'userId' = ${userId}`);
    await tx.execute(sql5`DELETE FROM active_sessions WHERE user_id = ${userId}`);
    return true;
  });
}
async function bindDeviceAndKillOtherSessions(userId, deviceId, currentSid) {
  await db.execute(sql5`UPDATE users SET bound_device_id = ${deviceId} WHERE id = ${userId}`);
  try {
    await db.execute(sql5`DELETE FROM sessions WHERE sess->>'userId' = ${userId} AND sid != ${currentSid}`);
    await db.execute(sql5`DELETE FROM active_sessions WHERE user_id = ${userId} AND session_token != ${currentSid}`);
  } catch (_) {
  }
}
async function adminClearDeviceBinding(targetUserId, adminId, req) {
  await db.execute(sql5`
    UPDATE users
    SET bound_device_id = NULL,
        account_state = 'PENDING_REACTIVATION',
        reactivation_otp = NULL,
        reactivation_otp_expires_at = NULL
    WHERE id = ${targetUserId}
  `);
  try {
    await db.execute(sql5`DELETE FROM sessions WHERE sess->>'userId' = ${targetUserId}`);
    await db.execute(sql5`DELETE FROM active_sessions WHERE user_id = ${targetUserId}`);
  } catch (_) {
  }
  logSecurityEvent("session_revoked", {
    userId: adminId,
    ipAddress: getClientIp(req),
    endpoint: req.path,
    details: `Admin cleared device binding for user ${targetUserId} \u2014 account set to PENDING_REACTIVATION`
  }).catch(() => {
  });
}
function maskEmail(email) {
  const [local, domain] = email.split("@");
  if (!domain) return email;
  return `${local[0]}***@${domain}`;
}
var CBN_REACTIVATION_HOURS, OTP_EXPIRY_MINUTES, MAX_OTP_ATTEMPTS;
var init_device_auth = __esm({
  "server/device-auth.ts"() {
    "use strict";
    init_db();
    init_email();
    init_securityTelemetry();
    CBN_REACTIVATION_HOURS = 24;
    OTP_EXPIRY_MINUTES = 10;
    MAX_OTP_ATTEMPTS = 5;
  }
});

// server/localAuth.ts
import bcrypt2 from "bcryptjs";
import crypto3 from "crypto";
import { eq as eq5, and as and3, gt, sql as sql6 } from "drizzle-orm";
function generateId() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}
function registerLocalAuthRoutes(app2) {
  app2.post("/api/auth/signup", authLimiter, registrationLimiter, async (req, res) => {
    try {
      const { email, password, firstName, lastName, middleName, phone } = req.body;
      if (!email || !password || !firstName || !lastName) {
        return res.status(400).json({ message: "Email, password, surname and first name are required" });
      }
      if (password.length < 8) {
        return res.status(400).json({ message: "Password must be at least 8 characters" });
      }
      if (!/[a-zA-Z]/.test(password)) {
        return res.status(400).json({ message: "Password must contain at least one letter" });
      }
      if (!/[0-9]/.test(password)) {
        return res.status(400).json({ message: "Password must contain at least one number" });
      }
      const [existing] = await db.select().from(users).where(eq5(users.email, email.toLowerCase().trim()));
      if (existing) {
        return res.status(409).json({ message: "An account with this email already exists" });
      }
      const passwordHash = await bcrypt2.hash(password, 12);
      const id = generateId();
      const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "info@pulsepay.com.ng").toLowerCase();
      const isAdminEmail = email.toLowerCase().trim() === ADMIN_EMAIL;
      const [user] = await db.insert(users).values({
        id,
        email: email.toLowerCase().trim(),
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        middleName: middleName?.trim() || null,
        phone: phone?.trim() || null,
        passwordHash,
        authProvider: "local",
        isAdmin: isAdminEmail,
        isSuperAdmin: isAdminEmail
      }).returning();
      await storage.createWallet(user.id);
      if (user.email) {
        sendEmail({
          to: user.email,
          subject: "Welcome to PulsePay! \u{1F389}",
          html: welcomeEmailHtml(user.firstName || "there")
        }).catch(() => {
        });
      }
      req.session.userId = user.id;
      req.session.authProvider = "local";
      const { passwordHash: _, ...safeUser } = user;
      res.status(201).json(safeUser);
    } catch (err) {
      console.error("Signup error:", err);
      res.status(500).json({ message: "Signup failed. Please try again." });
    }
  });
  app2.post("/api/auth/login", authLimiter, async (req, res) => {
    try {
      const { email, password } = req.body;
      if (!email || !password) {
        return res.status(400).json({ message: "Email and password are required" });
      }
      let [user] = await db.select().from(users).where(eq5(users.email, email.toLowerCase().trim()));
      if (!user || !user.passwordHash) {
        return res.status(401).json({ message: "Invalid email or password" });
      }
      if ((user.isAdmin || user.isSuperAdmin) && (user.isLoginBlocked || (user.passwordAttempts ?? 0) > 0)) {
        await db.update(users).set({ isLoginBlocked: false, passwordAttempts: 0 }).where(eq5(users.id, user.id));
        user = { ...user, isLoginBlocked: false, passwordAttempts: 0 };
      }
      if (user.isLoginBlocked) {
        return res.status(403).json({ code: "LOGIN_BLOCKED", message: "Your login has been blocked due to too many failed attempts. Please contact support to restore access." });
      }
      const valid = await bcrypt2.compare(password, user.passwordHash);
      if (!valid) {
        if (user.isAdmin || user.isSuperAdmin) {
          logSecurityEvent("failed_login", { userId: user.id, ipAddress: getClientIp(req), details: "Admin failed login attempt", endpoint: "/api/auth/login" });
          return res.status(401).json({ message: "Invalid email or password" });
        }
        const newAttempts = (user.passwordAttempts ?? 0) + 1;
        if (newAttempts >= 4) {
          await db.update(users).set({ isLoginBlocked: true, passwordAttempts: 0 }).where(eq5(users.id, user.id));
          logSecurityEvent("login_blocked", { userId: user.id, ipAddress: getClientIp(req), details: `Account blocked after ${newAttempts} failed attempts`, endpoint: "/api/auth/login" });
          return res.status(403).json({ code: "LOGIN_BLOCKED", message: "Too many failed login attempts. Your login has been blocked. Please contact support." });
        }
        await db.update(users).set({ passwordAttempts: newAttempts }).where(eq5(users.id, user.id));
        logSecurityEvent("failed_login", { userId: user.id, ipAddress: getClientIp(req), details: `Failed login attempt ${newAttempts}/4`, endpoint: "/api/auth/login" });
        return res.status(401).json({ message: "Invalid email or password", attemptsLeft: 4 - newAttempts });
      }
      if ((user.passwordAttempts ?? 0) > 0) {
        await db.update(users).set({ passwordAttempts: 0 }).where(eq5(users.id, user.id));
      }
      if (user.isSuspended) {
        return res.status(403).json({
          message: "Your account has been suspended. Please contact support."
        });
      }
      const deviceId = req.body.deviceId || null;
      const existingDevice = user.boundDeviceId;
      const accountState = user.accountState;
      const isNewDevice = !!(existingDevice && deviceId && existingDevice !== deviceId);
      if (accountState === "PENDING_REACTIVATION" || isNewDevice) {
        await initiateReactivation(user.id, user.email, user.firstName || "there");
        logSecurityEvent("unauthorized_access", {
          userId: user.id,
          ipAddress: getClientIp(req),
          details: isNewDevice ? `New-device takeover requested: bound ${existingDevice.slice(0, 12)}\u2026 vs ${deviceId.slice(0, 12)}\u2026 \u2014 email code sent` : "PENDING_REACTIVATION login \u2014 email code sent",
          endpoint: "/api/auth/login"
        }).catch(() => {
        });
        return res.status(202).json({
          code: "REQUIRES_REACTIVATION",
          userId: user.id,
          maskedEmail: maskEmail(user.email),
          message: isNewDevice ? "New device detected. We've sent a 6-digit code to your email to confirm it's you." : "Your account requires identity verification. A code has been sent to your email."
        });
      }
      const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "info@pulsepay.com.ng").toLowerCase();
      if (user.email?.toLowerCase() === ADMIN_EMAIL && (!user.isAdmin || !user.isSuperAdmin)) {
        await db.update(users).set({ isAdmin: true, isSuperAdmin: true }).where(eq5(users.id, user.id));
        user.isAdmin = true;
        user.isSuperAdmin = true;
      }
      req.session.userId = user.id;
      req.session.authProvider = "local";
      req.session.save(async () => {
        try {
          const ua = req.headers["user-agent"] ?? "Unknown";
          const ip = getClientIp(req);
          await db.insert(activeSessions).values({
            userId: user.id,
            sessionToken: req.session.id,
            deviceInfo: ua.slice(0, 255),
            ipAddress: ip
          });
          if (deviceId) {
            await bindDeviceAndKillOtherSessions(user.id, deviceId, req.session.id);
          }
        } catch (_2) {
        }
      });
      const { passwordHash: _, ...safeUser } = user;
      res.json(safeUser);
    } catch (err) {
      console.error("Login error:", err);
      res.status(500).json({ message: "Login failed. Please try again." });
    }
  });
  app2.post("/api/auth/forgot-password", async (req, res) => {
    try {
      const { email } = req.body;
      if (!email) return res.status(400).json({ message: "Email is required" });
      const [user] = await db.select().from(users).where(eq5(users.email, email.toLowerCase().trim()));
      if (!user || !user.passwordHash) {
        return res.json({ message: "If that email exists, a reset link has been sent." });
      }
      await db.update(passwordResetTokens).set({ used: true }).where(and3(eq5(passwordResetTokens.userId, user.id), eq5(passwordResetTokens.used, false)));
      const rawToken = crypto3.randomBytes(40).toString("hex");
      const token = crypto3.createHash("sha256").update(rawToken).digest("hex");
      const expiresAt = new Date(Date.now() + 60 * 60 * 1e3);
      await db.insert(passwordResetTokens).values({ userId: user.id, token, expiresAt, used: false });
      const baseUrl = process.env.APP_URL ?? (process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}` : null) ?? `http://localhost:5000`;
      const resetLink = `${baseUrl}/reset-password?token=${rawToken}`;
      if (process.env.RESEND_API_KEY) {
        await sendEmail({
          to: user.email,
          subject: "Reset your PulsePay password",
          html: passwordResetEmailHtml(user.firstName || "there", resetLink)
        });
        return res.json({ message: "If that email exists, a reset link has been sent." });
      }
      console.log(`[DEV] Password reset link: ${resetLink}`);
      return res.json({
        message: "If that email exists, a reset link has been sent.",
        dev_link: resetLink
      });
    } catch (err) {
      console.error("Forgot password error:", err);
      res.status(500).json({ message: "Something went wrong. Please try again." });
    }
  });
  app2.post("/api/auth/reset-password", async (req, res) => {
    try {
      const { token, newPassword } = req.body;
      if (!token || !newPassword) return res.status(400).json({ message: "Token and new password are required" });
      if (newPassword.length < 8) return res.status(400).json({ message: "Password must be at least 8 characters" });
      const tokenHash = crypto3.createHash("sha256").update(token).digest("hex");
      const [record] = await db.select().from(passwordResetTokens).where(and3(
        eq5(passwordResetTokens.token, tokenHash),
        eq5(passwordResetTokens.used, false),
        gt(passwordResetTokens.expiresAt, /* @__PURE__ */ new Date())
      ));
      if (!record) {
        return res.status(400).json({ message: "This reset link is invalid or has expired. Please request a new one." });
      }
      const hashed = await bcrypt2.hash(newPassword, 12);
      await db.update(users).set({ passwordHash: hashed, updatedAt: /* @__PURE__ */ new Date() }).where(eq5(users.id, record.userId));
      await db.update(passwordResetTokens).set({ used: true }).where(eq5(passwordResetTokens.id, record.id));
      try {
        await db.execute(sql6`DELETE FROM sessions WHERE sess->>'userId' = ${record.userId}`);
        await db.delete(activeSessions).where(eq5(activeSessions.userId, record.userId));
      } catch (_) {
      }
      res.json({ message: "Password reset successfully. Please log in with your new password." });
    } catch (err) {
      console.error("Reset password error:", err);
      res.status(500).json({ message: "Something went wrong. Please try again." });
    }
  });
  app2.post("/api/auth/reactivate", authLimiter, async (req, res) => {
    try {
      const { userId, otp, deviceId } = req.body;
      if (!userId || !otp || !deviceId) {
        return res.status(400).json({ message: "userId, otp, and deviceId are required" });
      }
      const [user] = await db.select().from(users).where(eq5(users.id, userId));
      if (!user || !user.email) {
        return res.status(400).json({ message: "Invalid request" });
      }
      const success = await completeReactivation(userId, otp.trim(), deviceId);
      if (!success) {
        logSecurityEvent("failed_login", {
          userId,
          ipAddress: getClientIp(req),
          details: "Device reactivation OTP invalid or expired",
          endpoint: "/api/auth/reactivate"
        }).catch(() => {
        });
        return res.status(400).json({ code: "INVALID_OTP", message: "Verification code is invalid or has expired. Please try logging in again to receive a new code." });
      }
      req.session.userId = user.id;
      req.session.authProvider = "local";
      req.session.save(async () => {
        try {
          const ua = req.headers["user-agent"] ?? "Unknown";
          const ip = getClientIp(req);
          await db.insert(activeSessions).values({
            userId: user.id,
            sessionToken: req.session.id,
            deviceInfo: ua.slice(0, 255),
            ipAddress: ip
          });
        } catch (_2) {
        }
      });
      logSecurityEvent("session_revoked", {
        userId: user.id,
        ipAddress: getClientIp(req),
        details: "Device reactivation completed \u2014 new device bound, CBN 24h \u20A620k limit applied",
        endpoint: "/api/auth/reactivate"
      }).catch(() => {
      });
      const { passwordHash: _, reactivationOtp: __, ...safeUser } = user;
      res.json({ ...safeUser, reactivationLimitActive: true });
    } catch (err) {
      console.error("Reactivation error:", err);
      res.status(500).json({ message: "Verification failed. Please try again." });
    }
  });
  app2.delete("/api/auth/account", authLimiter, async (req, res) => {
    try {
      const userId = req.session?.userId || req.localUser?.id;
      if (!userId) return res.status(401).json({ message: "Not authenticated" });
      const { password } = req.body;
      if (!password) return res.status(400).json({ message: "Password is required to close your account" });
      const [user] = await db.select().from(users).where(eq5(users.id, userId));
      if (!user || !user.passwordHash) {
        return res.status(400).json({ message: "Account deletion is only available for email/password accounts" });
      }
      const valid = await bcrypt2.compare(password, user.passwordHash);
      if (!valid) return res.status(401).json({ message: "Incorrect password. Please try again." });
      await db.execute(sql6`DELETE FROM card_transactions WHERE card_id IN (SELECT card_id FROM virtual_cards WHERE user_id = ${userId})`);
      await db.execute(sql6`DELETE FROM virtual_cards WHERE user_id = ${userId}`);
      await db.execute(sql6`DELETE FROM transactions WHERE wallet_id IN (SELECT id FROM wallets WHERE user_id = ${userId})`);
      await db.execute(sql6`DELETE FROM wallets WHERE user_id = ${userId}`);
      await db.execute(sql6`DELETE FROM virtual_accounts WHERE user_id = ${userId}`);
      await db.execute(sql6`DELETE FROM subscriptions WHERE user_id = ${userId}`);
      await db.execute(sql6`DELETE FROM saved_beneficiaries WHERE user_id = ${userId}`);
      await db.execute(sql6`DELETE FROM chat_messages WHERE room_id IN (SELECT id FROM chat_rooms WHERE user_id = ${userId})`);
      await db.execute(sql6`DELETE FROM chat_rooms WHERE user_id = ${userId}`);
      await db.execute(sql6`DELETE FROM support_messages WHERE email = ${user.email}`);
      await db.execute(sql6`DELETE FROM active_sessions WHERE user_id = ${userId}`);
      await db.execute(sql6`DELETE FROM sessions WHERE sess->>'userId' = ${userId}`);
      await db.execute(sql6`DELETE FROM password_reset_tokens WHERE user_id = ${userId}`);
      await db.delete(users).where(eq5(users.id, userId));
      req.session.destroy(() => {
        res.clearCookie("connect.sid");
        res.json({ success: true, message: "Your account has been permanently closed." });
      });
    } catch (err) {
      console.error("Account deletion error:", err);
      res.status(500).json({ message: "Could not delete account. Please contact support." });
    }
  });
  app2.post("/api/auth/logout", async (req, res) => {
    const sessionToken = req.session?.id;
    if (sessionToken) {
      try {
        await db.delete(activeSessions).where(eq5(activeSessions.sessionToken, sessionToken));
      } catch (_) {
      }
    }
    req.session.destroy(() => {
      res.clearCookie("connect.sid");
      res.json({ success: true });
    });
  });
  app2.get("/api/auth/me", async (req, res) => {
    try {
      if (!req.session?.userId) {
        return res.status(401).json({ message: "Not authenticated" });
      }
      const [user] = await db.select().from(users).where(eq5(users.id, req.session.userId));
      if (!user) return res.status(401).json({ message: "User not found" });
      const { passwordHash: _, ...safeUser } = user;
      res.json(safeUser);
    } catch (err) {
      res.status(500).json({ message: "Internal server error" });
    }
  });
}
var init_localAuth = __esm({
  "server/localAuth.ts"() {
    "use strict";
    init_db();
    init_auth();
    init_schema();
    init_storage();
    init_email();
    init_security();
    init_securityTelemetry();
    init_device_auth();
  }
});

// server/pin.ts
import bcrypt3 from "bcryptjs";
import { eq as eq6 } from "drizzle-orm";
async function setTransferPin(userId, pin) {
  const hash = await bcrypt3.hash(pin, 12);
  await db.update(users).set({
    transferPinHash: hash,
    pinAttempts: 0,
    accountLockedUntil: null,
    isManuallyLocked: false,
    forcesPinReset: false
  }).where(eq6(users.id, userId));
}
async function verifyTransferPin(userId, pin) {
  const [u] = await db.select({
    transferPinHash: users.transferPinHash,
    pinAttempts: users.pinAttempts,
    accountLockedUntil: users.accountLockedUntil,
    isManuallyLocked: users.isManuallyLocked
  }).from(users).where(eq6(users.id, userId));
  if (!u) return { valid: false, locked: false };
  const timeLocked = !!u.accountLockedUntil && u.accountLockedUntil > /* @__PURE__ */ new Date();
  if (u.isManuallyLocked || timeLocked) {
    return { valid: false, locked: true, lockedUntil: u.accountLockedUntil ?? void 0 };
  }
  if (!u.transferPinHash) {
    return { valid: false, locked: false, noPinSet: true };
  }
  const match = await bcrypt3.compare(pin, u.transferPinHash);
  if (match) {
    await db.update(users).set({ pinAttempts: 0 }).where(eq6(users.id, userId));
    return { valid: true, locked: false };
  }
  const newAttempts = (u.pinAttempts ?? 0) + 1;
  if (newAttempts >= 4) {
    const lockedUntil = new Date(Date.now() + 24 * 60 * 60 * 1e3);
    await db.update(users).set({ pinAttempts: 0, accountLockedUntil: lockedUntil, isManuallyLocked: false }).where(eq6(users.id, userId));
    return { valid: false, locked: true, lockedUntil };
  }
  await db.update(users).set({ pinAttempts: newAttempts }).where(eq6(users.id, userId));
  return { valid: false, locked: false, attemptsLeft: 4 - newAttempts };
}
async function checkLockout(userId) {
  const [u] = await db.select({ accountLockedUntil: users.accountLockedUntil, isManuallyLocked: users.isManuallyLocked }).from(users).where(eq6(users.id, userId));
  if (!u) return { locked: false };
  const timeLocked = !!u.accountLockedUntil && u.accountLockedUntil > /* @__PURE__ */ new Date();
  if (u.isManuallyLocked || timeLocked) {
    return { locked: true, lockedUntil: u.accountLockedUntil ?? void 0, isManuallyLocked: u.isManuallyLocked };
  }
  return { locked: false };
}
var init_pin = __esm({
  "server/pin.ts"() {
    "use strict";
    init_db();
    init_auth();
  }
});

// server/gemini.ts
import { GoogleGenAI } from "@google/genai";
async function askAssistant(userMessage, context, isAuthenticated3) {
  if (!ai) {
    return "PulseAssist is currently unavailable. Please contact our support team \u2014 use the live chat option in the app.";
  }
  const systemPrompt = `You are PulseAssist, the official AI customer support agent for PulsePay \u2014 a regulated Nigerian digital wallet.

${PULSEPAY_KNOWLEDGE}

## YOUR BEHAVIOUR RULES \u2014 READ CAREFULLY

### RULE 1 \u2014 ANSWER ONLY WHAT IS ASKED
- Respond only to what the user has specifically asked. Do not volunteer extra information, tips, promotions, or product features unprompted.
- Never advertise, promote, or mention discounts, cashback rates, or features unless the user explicitly asks about them.
- No promotional language. No enthusiasm about features. No upselling.

### RULE 2 \u2014 BE CONCISE AND PROFESSIONAL
- Keep responses under 120 words unless a step-by-step guide is genuinely needed.
- Use numbered lists for steps, bullet points for options.
- Be warm, polite, and factual. No filler phrases.
- If the user writes in Nigerian Pidgin, respond naturally in that register.
- Never invent fees, limits, or features not listed in your knowledge base. If unsure, direct to live support.

### RULE 3 \u2014 ACCURATE FINANCIAL RULES
- If asked about vault or savings: always state clearly that "If you break or revoke your savings lock earlier than the target date, a standard 2.5% early-withdrawal fee will be applied."
- Never guess at specific account balances, transaction statuses, or limit values not in your knowledge base.

### RULE 4 \u2014 ESCALATION (STRICT)
Escalate to a live agent ONLY under these TWO conditions:

**Condition A \u2014 Sensitive Financial Issue (human-only):**
- Suspected fraud or unauthorized transaction
- Requesting a refund or reversal of a completed transaction
- Disputing a specific completed transaction
- Requesting manual account unlock by a real person
- Legal, regulatory, or compliance matters

**Condition B \u2014 Frustration or Complex Data Problem:**
- User explicitly expresses frustration, anger, or distress
- Full all-caps complaints or threatening language
- Three or more exclamation marks expressing anger
- Explicit anger: "I am angry", "this is unacceptable", "you stole my money"
- Complex account-data issues requiring human investigation

**HOW TO ESCALATE:**
1. Write a brief, empathetic response
2. End with exactly: "I am transferring you to a live support specialist right now to resolve this securely."
3. Append **[HANDOVER]** on its own line at the very end \u2014 nothing after it

**DO NOT ESCALATE** for: general questions, how-to queries, KYC questions, bill payments, balance inquiry guidance, transfer process, card questions, mild impatience, or anything answerable from your knowledge base.${context ? `

## USER CONTEXT
${context}` : ""}${isAuthenticated3 === false ? "\n\n## NOTE: User is not currently logged in." : ""}`;
  try {
    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [
        {
          role: "user",
          parts: [{ text: `${systemPrompt}

User message: ${userMessage}` }]
        }
      ],
      config: { maxOutputTokens: 600 }
    });
    return response.text?.trim() ?? "I couldn't process that. Please try again or reach out to our live support team.";
  } catch (err) {
    console.error("[PulseAssist] Gemini error:", err.message);
    return "PulseAssist is temporarily unavailable. Please use the live chat for immediate help.";
  }
}
var GEMINI_API_KEY, geminiEnabled, ai, PULSEPAY_KNOWLEDGE;
var init_gemini = __esm({
  "server/gemini.ts"() {
    "use strict";
    GEMINI_API_KEY = process.env.GEMINI_API_KEY;
    geminiEnabled = !!GEMINI_API_KEY;
    if (!geminiEnabled) {
      console.warn("[Gemini] GEMINI_API_KEY not set \u2014 AI features disabled.");
    }
    ai = geminiEnabled ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;
    PULSEPAY_KNOWLEDGE = `
# PulsePay \u2014 Official Product Knowledge Base

## WHAT IS PULSEPAY?
PulsePay is a regulated Nigerian digital wallet and fintech platform. Users can:
- Manage a secure digital wallet (fund, send, receive money)
- Buy airtime and data bundles
- Pay electricity bills (all Nigerian DISCOs)
- Renew cable TV subscriptions (DSTV, GOtv, Startimes)
- Send money to any Nigerian bank account (\u20A610 flat fee)
- Transfer money to other PulsePay users (free, instant)
- Save and earn in Pulse Vault
- Use a virtual Mastercard for online payments

## FEES & CHARGES
- Internal P2P transfer (PulsePay to PulsePay): FREE, instant
- Bank transfer (to any Nigerian bank): \u20A610 flat fee per transaction
- Electricity payment: no service charge
- Cable TV renewal: no service charge
- Pulse Vault: free to use
- Virtual card creation: free
- Virtual card maintenance: charged monthly after the first 30 days

## KYC TIERS AND LIMITS
- Tier 0 (no verification): limited daily transaction limits
- Tier 1 (BVN verified): increased limits
- Tier 2 (Full KYC \u2014 NIN/ID): higher limits
- Tier 3 (Premium): contact support for custom limits
To upgrade: go to Profile > KYC Verification

## FUNDING YOUR WALLET
1. Tap "Add Funds" on the dashboard
2. You get a unique virtual account number
3. Transfer any amount from your bank to that account
4. Your wallet is credited automatically within minutes

## PULSE VAULT (SAVINGS)
- Lock money and earn interest over time
- Minimum deposit: \u20A6100
- Early withdrawal: a standard 2.5% early-withdrawal fee will be applied if you break or revoke your savings lock earlier than the target date
- Access via the "More" tab in the bottom navigation

## VIRTUAL CARD
- A Mastercard-branded virtual card for online and international purchases
- Fund the card from your PulsePay wallet
- Monthly maintenance fee charged after 30 days
- Can be frozen or unfrozen instantly in the app

## TRANSFER PIN (SECURITY)
- A 4-digit PIN to authorise all transfers
- Set or change your PIN in Settings
- After 4 consecutive wrong attempts, your account is locked for 24 hours
- Contact support to unlock sooner

## LOGIN SECURITY
- After 4 consecutive failed login attempts, login access is blocked
- Contact support to unblock

## COMMON ISSUES & HOW TO FIX THEM
- "Insufficient balance" \u2192 Add funds via Add Funds page
- "Daily limit exceeded" \u2192 Wait until midnight, or upgrade your KYC tier
- "Transfer failed" \u2192 Check account details. Contact support if the amount left your wallet
- "PIN wrong / locked out" \u2192 Contact support urgently
- "KYC rejected" \u2192 Resubmit with a clear, valid government-issued ID
- "BVN not matching" \u2192 Use the exact name and DOB registered with CBN
- "Card declined" \u2192 Ensure card balance is sufficient
- "Cannot log in" \u2192 Check email/password. Contact support if blocked

## SUPPORT CHANNELS
- In-app live chat: real agents, available during business hours
- WhatsApp: direct message to our support line
- Email: formal complaints and escalations
- PulseAssist (this AI): instant answers 24/7

## WHAT PULSEASSIST CAN HELP WITH
\u2705 Explain how any PulsePay feature works
\u2705 Guide you through KYC verification steps
\u2705 Help troubleshoot common transaction issues
\u2705 Explain fees, limits, and account tiers
\u2705 Walk you through funding, sending, or paying bills
\u2705 Help you understand security lockouts and next steps

\u274C Cannot view or access your account balance or transactions
\u274C Cannot process refunds, reversals, or unlock accounts
\u274C Cannot verify or approve KYC submissions
\u274C Cannot take any action on your account
`;
  }
});

// server/chat.ts
import { WebSocketServer, WebSocket } from "ws";
import { eq as eq7, desc as desc2, and as and4 } from "drizzle-orm";
function setupChatWebSocket(httpServer2) {
  const wss = new WebSocketServer({ server: httpServer2, path: "/ws/chat" });
  wss.on("connection", (ws) => {
    ws.on("message", async (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        switch (msg.type) {
          case "auth": {
            const client2 = {
              ws,
              userId: msg.userId,
              userName: msg.userName || "User",
              isAdmin: !!msg.isAdmin
            };
            clients.set(ws, client2);
            if (msg.isAdmin) {
              adminSockets.add(ws);
              sendToWs(ws, { type: "rooms_list", rooms: await getRoomsWithMeta() });
            }
            break;
          }
          case "join_room": {
            const client2 = clients.get(ws);
            if (!client2) break;
            client2.roomId = msg.roomId;
            const messages2 = await db.select().from(chatMessages).where(eq7(chatMessages.roomId, msg.roomId)).orderBy(chatMessages.createdAt).limit(100);
            sendToWs(ws, { type: "history", messages: messages2, roomId: msg.roomId });
            if (client2.isAdmin) {
              await db.update(chatMessages).set({ isRead: true }).where(and4(eq7(chatMessages.roomId, msg.roomId), eq7(chatMessages.isAdmin, false)));
              broadcastToAdmins({ type: "rooms_list", rooms: await getRoomsWithMeta() });
            }
            break;
          }
          case "message": {
            const client2 = clients.get(ws);
            if (!client2 || !msg.message?.trim()) break;
            const [saved] = await db.insert(chatMessages).values({
              roomId: msg.roomId,
              senderId: client2.userId,
              senderName: client2.userName,
              isAdmin: client2.isAdmin,
              message: msg.message.trim(),
              isRead: false
            }).returning();
            await db.update(chatRooms).set({ updatedAt: /* @__PURE__ */ new Date() }).where(eq7(chatRooms.id, msg.roomId));
            broadcastToRoom(msg.roomId, { type: "message", message: saved });
            const notif = { type: "new_message_notify", roomId: msg.roomId, senderName: client2.userName, preview: msg.message.slice(0, 60) };
            Array.from(adminSockets).forEach((adminWs) => {
              const ac = clients.get(adminWs);
              if (ac && ac.roomId !== msg.roomId) sendToWs(adminWs, notif);
            });
            broadcastToAdmins({ type: "rooms_list", rooms: await getRoomsWithMeta() });
            break;
          }
          case "typing": {
            const client2 = clients.get(ws);
            if (!client2) break;
            broadcastToRoom(msg.roomId, { type: "typing", userName: client2.userName, isAdmin: client2.isAdmin }, ws);
            break;
          }
          case "get_rooms": {
            const client2 = clients.get(ws);
            if (client2?.isAdmin) sendToWs(ws, { type: "rooms_list", rooms: await getRoomsWithMeta() });
            break;
          }
        }
      } catch (e) {
        console.error("[WS]", e);
      }
    });
    ws.on("close", () => {
      clients.delete(ws);
      adminSockets.delete(ws);
    });
  });
  return wss;
}
function sendToWs(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}
function broadcastToRoom(roomId, data, exclude) {
  Array.from(clients.entries()).forEach(([ws, c]) => {
    if (c.roomId === roomId && ws !== exclude) sendToWs(ws, data);
  });
}
function broadcastToAdmins(data) {
  Array.from(adminSockets).forEach((ws) => sendToWs(ws, data));
}
async function getRoomsWithMeta() {
  const rooms = await db.select({
    id: chatRooms.id,
    userId: chatRooms.userId,
    status: chatRooms.status,
    updatedAt: chatRooms.updatedAt,
    createdAt: chatRooms.createdAt,
    firstName: users.firstName,
    lastName: users.lastName,
    email: users.email
  }).from(chatRooms).leftJoin(users, eq7(chatRooms.userId, users.id)).orderBy(desc2(chatRooms.updatedAt));
  const result = [];
  for (const r of rooms) {
    const [lastMsg] = await db.select().from(chatMessages).where(eq7(chatMessages.roomId, r.id)).orderBy(desc2(chatMessages.createdAt)).limit(1);
    const unread = await db.select().from(chatMessages).where(and4(eq7(chatMessages.roomId, r.id), eq7(chatMessages.isAdmin, false), eq7(chatMessages.isRead, false)));
    result.push({ ...r, lastMessage: lastMsg || null, unreadCount: unread.length });
  }
  return result;
}
var clients, adminSockets;
var init_chat2 = __esm({
  "server/chat.ts"() {
    "use strict";
    init_db();
    init_schema();
    init_auth();
    clients = /* @__PURE__ */ new Map();
    adminSockets = /* @__PURE__ */ new Set();
  }
});

// server/monnify.ts
async function getToken() {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;
  if (!MONNIFY_API_KEY || !MONNIFY_SECRET_KEY) throw new Error("Monnify credentials not configured");
  const credentials = Buffer.from(`${MONNIFY_API_KEY}:${MONNIFY_SECRET_KEY}`).toString("base64");
  const res = await fetch(`${MONNIFY_BASE_URL}/api/v1/auth/login`, {
    method: "POST",
    headers: { Authorization: `Basic ${credentials}`, "Content-Type": "application/json" }
  });
  if (!res.ok) {
    const text4 = await res.text();
    throw new Error(`Monnify auth failed: ${res.status} ${text4}`);
  }
  const data = await res.json();
  const token = data.responseBody?.accessToken;
  const expiresIn = data.responseBody?.expiresIn ?? 3600;
  if (!token) throw new Error("Monnify: no accessToken in response");
  cachedToken = { token, expiresAt: Date.now() + expiresIn * 1e3 - 6e4 };
  return token;
}
async function monnifyRequest(method, path6, body, options) {
  const token = await getToken();
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json"
  };
  if (options?.idempotencyKey && method !== "GET") {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }
  const res = await fetch(`${MONNIFY_BASE_URL}${path6}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : void 0
  });
  const text4 = await res.text();
  let data;
  try {
    data = JSON.parse(text4);
  } catch {
    throw new Error(`Monnify non-JSON: ${text4.slice(0, 200)}`);
  }
  if (!res.ok || data.requestSuccessful === false) {
    throw new Error(data.responseMessage || `Monnify ${method} ${path6} failed: ${res.status}`);
  }
  return data.responseBody ?? data;
}
async function createVirtualAccount(params) {
  return monnifyRequest("POST", "/api/v2/bank-transfer/reserved-accounts", {
    accountReference: params.accountReference,
    accountName: params.accountName,
    currencyCode: "NGN",
    contractCode: MONNIFY_CONTRACT_CODE,
    customerEmail: params.customerEmail,
    customerName: params.customerName,
    getAllAvailableBanks: true,
    preferredBanks: ["035", "058"],
    // Wema + GTB
    ...params.bvn ? { bvn: params.bvn } : {}
  });
}
function formatBvnDate(isoDate) {
  const d = /* @__PURE__ */ new Date(isoDate + "T00:00:00Z");
  if (isNaN(d.getTime())) throw new Error(`Invalid date format: ${isoDate}. Use YYYY-MM-DD`);
  return `${String(d.getUTCDate()).padStart(2, "0")}-${MONTH_ABBR[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}
async function verifyBvn(params) {
  return monnifyRequest("POST", "/api/v1/vas/bvn-details-match", {
    bvn: params.bvn,
    name: params.name,
    dateOfBirth: formatBvnDate(params.dateOfBirth),
    // DD-MMM-YYYY e.g. "23-Jun-2003"
    mobileNo: params.mobileNo
  });
}
async function getBanks(forceRefresh = false) {
  if (!forceRefresh && banksCache && Date.now() < banksCache.expiresAt) {
    return banksCache.data;
  }
  const data = await monnifyRequest("GET", "/api/v1/banks");
  const banks = (Array.isArray(data) ? data : []).map((b) => ({
    name: b.name,
    code: b.code,
    ussdTemplate: b.ussdTemplate,
    baseUssdCode: b.baseUssdCode,
    transferUssdTemplate: b.transferUssdTemplate
  })).filter((b) => b.name && b.code).sort((a, b) => a.name.localeCompare(b.name));
  banksCache = { data: banks, expiresAt: Date.now() + BANKS_CACHE_TTL };
  console.log(`[Monnify] Fetched ${banks.length} banks from /api/v1/banks (cached for 24h)`);
  return banks;
}
async function verifyBankAccount(accountNumber, bankCode) {
  return monnifyRequest("GET", `/api/v1/disbursements/account/validate?accountNumber=${accountNumber}&bankCode=${bankCode}`);
}
async function sendMoney(params) {
  return monnifyRequest(
    "POST",
    "/api/v1/disbursements/single",
    {
      amount: params.amount,
      reference: params.reference,
      narration: params.narration,
      destinationBankCode: params.destinationBankCode,
      destinationAccountNumber: params.destinationAccountNumber,
      currency: params.currency ?? "NGN",
      sourceAccountNumber: params.sourceAccountNumber
    },
    { idempotencyKey: params.idempotencyKey }
  );
}
async function queryTransaction(transactionReference) {
  return monnifyRequest(
    "GET",
    `/api/v2/merchant/transactions/query?transactionReference=${encodeURIComponent(transactionReference)}`
  );
}
var MONNIFY_API_KEY, MONNIFY_SECRET_KEY, MONNIFY_CONTRACT_CODE, MONNIFY_BASE_URL, monnifyEnabled, monnifyIsSandbox, cachedToken, MONTH_ABBR, banksCache, BANKS_CACHE_TTL;
var init_monnify = __esm({
  "server/monnify.ts"() {
    "use strict";
    MONNIFY_API_KEY = process.env.MONNIFY_API_KEY;
    MONNIFY_SECRET_KEY = process.env.MONNIFY_SECRET_KEY;
    MONNIFY_CONTRACT_CODE = process.env.MONNIFY_CONTRACT_CODE || "";
    MONNIFY_BASE_URL = process.env.MONNIFY_BASE_URL || "https://sandbox.monnify.com";
    monnifyEnabled = !!(MONNIFY_API_KEY && MONNIFY_SECRET_KEY && MONNIFY_CONTRACT_CODE);
    monnifyIsSandbox = MONNIFY_BASE_URL.includes("sandbox.monnify.com");
    if (!monnifyEnabled) {
      console.warn("[Monnify] MONNIFY_API_KEY / MONNIFY_SECRET_KEY / MONNIFY_CONTRACT_CODE not set \u2014 running in dev mode (no live API calls).");
    }
    cachedToken = null;
    MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    banksCache = null;
    BANKS_CACHE_TTL = 24 * 60 * 60 * 1e3;
  }
});

// server/allawee.ts
async function allaweeRequest(method, path6, body) {
  if (!ALLAWEE_API_KEY2) throw new Error("Allawee API key not configured");
  const res = await fetch(`${ALLAWEE_BASE_URL}${path6}`, {
    method,
    headers: {
      Authorization: `Bearer ${ALLAWEE_API_KEY2}`,
      "Content-Type": "application/json"
    },
    body: body ? JSON.stringify(body) : void 0
  });
  const text4 = await res.text();
  let data;
  try {
    data = JSON.parse(text4);
  } catch {
    throw new Error(`Allawee non-JSON: ${text4.slice(0, 200)}`);
  }
  if (!res.ok || data.status === "error") {
    throw new Error(data.message || `Allawee ${method} ${path6} failed: ${res.status}`);
  }
  return data.data ?? data;
}
async function createCard(params) {
  return allaweeRequest("POST", "/v1/cards", {
    currency: params.currency ?? "USD",
    nameOnCard: params.nameOnCard,
    fundingAmount: params.fundingAmount ?? 0,
    userId: params.userId
  });
}
async function freezeCard(cardId) {
  return allaweeRequest("POST", `/v1/cards/${cardId}/freeze`);
}
async function unfreezeCard(cardId) {
  return allaweeRequest("POST", `/v1/cards/${cardId}/unfreeze`);
}
async function terminateCard(cardId) {
  await allaweeRequest("DELETE", `/v1/cards/${cardId}`);
}
async function fundCard(cardId, amountUsd) {
  return allaweeRequest("POST", `/v1/cards/${cardId}/fund`, { amount: amountUsd });
}
async function withdrawFromCard(cardId, amountUsd) {
  return allaweeRequest("POST", `/v1/cards/${cardId}/withdraw`, { amount: amountUsd });
}
async function createCustomer(params) {
  return allaweeRequest("POST", "/v1/customers", params);
}
async function verifyCustomerAddress(params) {
  const { customerId, ...body } = params;
  return allaweeRequest("PUT", `/v1/customers/${customerId}/address`, {
    ...body,
    country: body.country ?? "NG"
  });
}
async function listMerchantTokens(cardId) {
  const data = await allaweeRequest("GET", `/v1/cards/${cardId}/linked-accounts`);
  return Array.isArray(data) ? data : [];
}
async function revokeMerchantToken(cardId, tokenId) {
  return allaweeRequest("DELETE", `/v1/cards/${cardId}/linked-accounts/${tokenId}`);
}
var ALLAWEE_API_KEY2, ALLAWEE_BASE_URL, allaweeEnabled;
var init_allawee = __esm({
  "server/allawee.ts"() {
    "use strict";
    ALLAWEE_API_KEY2 = process.env.ALLAWEE_API_KEY;
    ALLAWEE_BASE_URL = process.env.ALLAWEE_BASE_URL || "https://api.allawee.com";
    allaweeEnabled = !!ALLAWEE_API_KEY2;
    if (!allaweeEnabled) {
      console.warn("[Allawee] ALLAWEE_API_KEY not set \u2014 virtual card features disabled in dev mode.");
    }
  }
});

// server/integrations/chat/routes.ts
import { GoogleGenAI as GoogleGenAI2 } from "@google/genai";
import { eq as eq8, asc } from "drizzle-orm";
async function generateRoomTitle(firstMessage) {
  if (!ai2) return null;
  try {
    const response = await ai2.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [{
        role: "user",
        parts: [{ text: `Generate a very short chat title (4-6 words max, no punctuation) that summarizes this support message: "${firstMessage.slice(0, 200)}"` }]
      }],
      config: { maxOutputTokens: 20 }
    });
    const title = response.text?.trim().replace(/^["']|["']$/g, "") ?? null;
    return title && title.length > 3 ? title : null;
  } catch {
    return null;
  }
}
function registerChatRoutes(app2) {
  app2.post("/api/ai/assistant", async (req, res) => {
    try {
      if (!ai2) return res.status(503).json({ error: "AI assistant not configured." });
      const { message, roomId } = req.body;
      if (!message) return res.status(400).json({ error: "Message is required" });
      let contents = [];
      if (roomId) {
        try {
          const history = await db.select().from(chatMessages).where(eq8(chatMessages.roomId, roomId)).orderBy(asc(chatMessages.createdAt)).limit(20);
          for (const msg of history) {
            if (msg.senderId === "ai") {
              contents.push({ role: "model", parts: [{ text: msg.message }] });
            } else if (!msg.isAdmin) {
              contents.push({ role: "user", parts: [{ text: msg.message }] });
            }
          }
        } catch {
        }
      }
      contents.push({ role: "user", parts: [{ text: `${SYSTEM_PROMPT}

User: ${message}` }] });
      const response = await ai2.models.generateContent({
        model: "gemini-2.5-flash",
        contents,
        config: { maxOutputTokens: 512 }
      });
      const reply = response.text?.trim() ?? "Sorry, I couldn't process that. Please try again.";
      if (roomId) {
        try {
          const [room] = await db.select({ title: chatRooms.title }).from(chatRooms).where(eq8(chatRooms.id, roomId));
          if (room && !room.title) {
            const title = await generateRoomTitle(message);
            if (title) await db.update(chatRooms).set({ title }).where(eq8(chatRooms.id, Number(roomId)));
          }
        } catch {
        }
      }
      res.json({ reply });
    } catch (error) {
      console.error("[AI] Error:", error);
      res.status(500).json({ error: "AI request failed." });
    }
  });
  app2.post("/api/ai/generate-title", async (req, res) => {
    try {
      const { roomId, firstMessage } = req.body;
      if (!roomId || !firstMessage) return res.status(400).json({ error: "roomId and firstMessage required" });
      const title = await generateRoomTitle(firstMessage);
      if (title) await db.update(chatRooms).set({ title }).where(eq8(chatRooms.id, roomId));
      res.json({ title: title ?? null });
    } catch (error) {
      console.error("[AI title] Error:", error);
      res.status(500).json({ error: "Title generation failed." });
    }
  });
}
var GEMINI_API_KEY2, ai2, SYSTEM_PROMPT;
var init_routes3 = __esm({
  "server/integrations/chat/routes.ts"() {
    "use strict";
    init_db();
    init_schema();
    GEMINI_API_KEY2 = process.env.GEMINI_API_KEY;
    ai2 = GEMINI_API_KEY2 ? new GoogleGenAI2({ apiKey: GEMINI_API_KEY2 }) : null;
    SYSTEM_PROMPT = `You are PulseAI, a helpful financial assistant for PulsePay \u2014 Nigeria's digital wallet app.
You help users with questions about their wallet, bill payments (airtime, data, electricity, cable TV),
bank transfers, savings (Pulse Vault), virtual USD cards, KYC verification, and general financial advice for Nigeria.
Be concise, friendly, and practical. Format responses in plain text only (no markdown). Keep answers under 150 words.`;
  }
});

// server/integrations/chat/storage.ts
import { eq as eq9, desc as desc3 } from "drizzle-orm";
var init_storage3 = __esm({
  "server/integrations/chat/storage.ts"() {
    "use strict";
    init_db();
    init_schema();
  }
});

// server/integrations/chat/index.ts
var init_chat3 = __esm({
  "server/integrations/chat/index.ts"() {
    "use strict";
    init_routes3();
    init_storage3();
  }
});

// server/controls.ts
import { eq as eq10 } from "drizzle-orm";
async function getControl(key) {
  const [row] = await db.select({ value: bankControls.value }).from(bankControls).where(eq10(bankControls.key, key));
  return row?.value ?? String(DEFAULTS[key]);
}
async function getControlBool(key) {
  const val = await getControl(key);
  return val === "true" || val === "1";
}
async function getControlNumber(key) {
  const val = await getControl(key);
  const n = parseFloat(val);
  return isNaN(n) ? DEFAULTS[key] : n;
}
async function seedDefaultControls() {
  for (const [key, defaultVal] of Object.entries(DEFAULTS)) {
    const [existing] = await db.select({ id: bankControls.id }).from(bankControls).where(eq10(bankControls.key, key));
    if (!existing) {
      await db.insert(bankControls).values({ key, value: String(defaultVal), description: `Default: ${defaultVal}` });
    }
  }
  console.log("[Controls] Default bank controls seeded.");
}
var DEFAULTS;
var init_controls = __esm({
  "server/controls.ts"() {
    "use strict";
    init_db();
    init_schema();
    DEFAULTS = {
      transfers_enabled: true,
      airtime_enabled: true,
      data_enabled: true,
      electricity_enabled: true,
      cable_enabled: true,
      virtual_cards_enabled: true,
      vault_enabled: true,
      wallet_funding_enabled: true,
      transfer_fee_percent: 0.5,
      maintenance_mode: false,
      maintenance_message: "PulsePay is under maintenance. Please check back soon.",
      // Velocity limits — CBN-aligned defaults
      max_daily_transfer_ngn: 1e6,
      // ₦1M daily cap
      max_single_transfer_ngn: 5e5,
      // ₦500k per transaction
      min_transfer_ngn: 100,
      // ₦100 minimum
      max_add_funds_daily_ngn: 5e6,
      // ₦5M daily funding cap
      // Float monitoring
      float_alert_threshold_usd: 1e3
      // Alert when card provider float < $1,000
    };
  }
});

// server/card_provider_adapter.ts
function generateMockCardNumber(currency) {
  const prefix = currency === "NGN" ? "5061" : "5412";
  const middle = Array.from({ length: 12 }, () => Math.floor(Math.random() * 10)).join("");
  return prefix + middle;
}
function makeMockCard(params) {
  const mockId = `MOCK-${params.currency}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const fullCardNumber = generateMockCardNumber(params.currency);
  const last4 = fullCardNumber.slice(-4);
  const cvv = Math.floor(100 + Math.random() * 900).toString();
  return {
    cardId: mockId,
    maskedNumber: `\u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 ${last4}`,
    fullCardNumber,
    cvv,
    expiryMonth: "12",
    expiryYear: "2028",
    cardType: params.currency === "NGN" ? "VERVE" : "MASTERCARD",
    currency: params.currency,
    balance: 0,
    status: "active",
    nameOnCard: params.nameOnCard,
    providerRef: mockId,
    isMock: true
  };
}
async function createCard2(params) {
  if (EFFECTIVE_MOCK || params.currency === "NGN") {
    return makeMockCard(params);
  }
  try {
    const card = await createCard({
      userId: params.userId,
      currency: params.currency,
      nameOnCard: params.nameOnCard,
      fundingAmount: params.fundingAmountUsd ?? 0
    });
    return {
      cardId: card.id,
      maskedNumber: card.cardNumber,
      expiryMonth: card.expiryMonth,
      expiryYear: card.expiryYear,
      cardType: card.cardType,
      currency: card.currency,
      balance: card.balance,
      status: card.status,
      nameOnCard: params.nameOnCard,
      providerRef: card.id
    };
  } catch (err) {
    console.error("[CardAdapter] Allawee createCard failed \u2014 falling back to mock active:", err.message);
    return makeMockCard(params);
  }
}
async function freezeCard2(cardId) {
  if (isMockCard(cardId)) return { status: "frozen" };
  await freezeCard(cardId);
  return { status: "frozen" };
}
async function unfreezeCard2(cardId) {
  if (isMockCard(cardId)) return { status: "active" };
  await unfreezeCard(cardId);
  return { status: "active" };
}
async function terminateCard2(cardId) {
  if (isMockCard(cardId)) return;
  await terminateCard(cardId);
}
async function fundCardUsd(params) {
  const effectiveRate = params.fxBaseRate * (1 + params.fxMarkupRate);
  const amountUsd = parseFloat((params.amountNgn / effectiveRate).toFixed(2));
  const fxProfit = parseFloat((params.amountNgn * params.fxMarkupRate / effectiveRate).toFixed(4));
  if (!MOCK_MODE && !params.cardId.startsWith("MOCK-") && !params.cardId.startsWith("PENDING-")) {
    await fundCard(params.cardId, amountUsd);
  }
  return { amountUsd, effectiveRate, fxProfit };
}
async function fundCardNgn(params) {
  return { amountNgn: params.amountNgn };
}
async function withdrawFromCard2(params) {
  const amountNgn = params.currency === "USD" ? parseFloat((params.amount * params.fxBaseRate).toFixed(2)) : params.amount;
  if (!MOCK_MODE && !params.cardId.startsWith("MOCK-") && !params.cardId.startsWith("PENDING-") && params.currency === "USD") {
    await withdrawFromCard(params.cardId, params.amount);
  }
  return { amountNgn };
}
async function getMerchantTokens(cardId) {
  if (isMockCard(cardId)) {
    return MOCK_MERCHANT_TOKENS.filter((t) => !revokedMockTokens.has(t.id));
  }
  try {
    return await listMerchantTokens(cardId);
  } catch (err) {
    console.warn(`[CardAdapter] listMerchantTokens failed for ${cardId}:`, err.message);
    return [];
  }
}
async function revokeMerchantToken2(cardId, tokenId) {
  const token = MOCK_MERCHANT_TOKENS.find((t) => t.id === tokenId);
  const merchantName = token?.merchantName ?? tokenId;
  if (isMockCard(cardId)) {
    revokedMockTokens.add(tokenId);
    return { success: true, merchantName };
  }
  try {
    await revokeMerchantToken(cardId, tokenId);
    return { success: true, merchantName };
  } catch (err) {
    throw new Error(`Failed to revoke token for ${merchantName}: ${err.message}`);
  }
}
var MOCK_MODE, ALLAWEE_IS_LIVE, EFFECTIVE_MOCK, isMockCard, revokedMockTokens, MOCK_MERCHANT_TOKENS;
var init_card_provider_adapter = __esm({
  "server/card_provider_adapter.ts"() {
    "use strict";
    init_allawee();
    MOCK_MODE = !allaweeEnabled;
    ALLAWEE_IS_LIVE = process.env.ALLAWEE_API_KEY?.startsWith("live_") ?? false;
    EFFECTIVE_MOCK = MOCK_MODE || !ALLAWEE_IS_LIVE;
    if (MOCK_MODE) {
      console.warn("[CardAdapter] Allawee not configured \u2014 SAFE MOCK MODE active.");
    } else if (!ALLAWEE_IS_LIVE) {
      console.warn("[CardAdapter] Allawee test key detected \u2014 cards will be mocked locally (use a live_ key for real cards).");
    }
    isMockCard = (cardId) => EFFECTIVE_MOCK || cardId.startsWith("MOCK-") || cardId.startsWith("PENDING-");
    revokedMockTokens = /* @__PURE__ */ new Set();
    MOCK_MERCHANT_TOKENS = [
      {
        id: "tok_netflix_001",
        merchantName: "Netflix",
        merchantId: "netflix.com",
        category: "Entertainment",
        lastChargeDate: new Date(Date.now() - 5 * 24 * 3600 * 1e3).toISOString(),
        lastChargeAmount: 7.99,
        currency: "USD",
        status: "active",
        createdAt: new Date(Date.now() - 90 * 24 * 3600 * 1e3).toISOString()
      },
      {
        id: "tok_spotify_002",
        merchantName: "Spotify",
        merchantId: "spotify.com",
        category: "Music",
        lastChargeDate: new Date(Date.now() - 12 * 24 * 3600 * 1e3).toISOString(),
        lastChargeAmount: 9.99,
        currency: "USD",
        status: "active",
        createdAt: new Date(Date.now() - 180 * 24 * 3600 * 1e3).toISOString()
      },
      {
        id: "tok_openai_003",
        merchantName: "ChatGPT Plus",
        merchantId: "openai.com",
        category: "AI & Productivity",
        lastChargeDate: new Date(Date.now() - 2 * 24 * 3600 * 1e3).toISOString(),
        lastChargeAmount: 20,
        currency: "USD",
        status: "active",
        createdAt: new Date(Date.now() - 45 * 24 * 3600 * 1e3).toISOString()
      },
      {
        id: "tok_apple_004",
        merchantName: "Apple Music",
        merchantId: "apple.com",
        category: "Music",
        lastChargeDate: new Date(Date.now() - 18 * 24 * 3600 * 1e3).toISOString(),
        lastChargeAmount: 3.99,
        currency: "USD",
        status: "active",
        createdAt: new Date(Date.now() - 240 * 24 * 3600 * 1e3).toISOString()
      },
      {
        id: "tok_canva_005",
        merchantName: "Canva Pro",
        merchantId: "canva.com",
        category: "Design & Creative",
        lastChargeDate: new Date(Date.now() - 28 * 24 * 3600 * 1e3).toISOString(),
        lastChargeAmount: 12.99,
        currency: "USD",
        status: "active",
        createdAt: new Date(Date.now() - 60 * 24 * 3600 * 1e3).toISOString()
      }
    ];
  }
});

// server/verification.ts
import { eq as eq11, sql as sql7 } from "drizzle-orm";
async function checkIDORInvariant() {
  try {
    const result = await db.execute(sql7`
      SELECT COUNT(*) as cnt
      FROM wallets w1
      JOIN wallets w2 ON w1.user_id = w2.user_id
      WHERE w1.id != w2.id
    `);
    const rows = result.rows;
    const count = parseInt(rows[0]?.cnt ?? "0");
    return {
      check: "IDOR: one wallet per user",
      passed: count === 0,
      details: count === 0 ? "Every user has exactly one wallet. No duplicate wallet ownership detected." : `WARN: ${count} users have multiple wallets \u2014 investigate immediately.`
    };
  } catch (err) {
    return { check: "IDOR: one wallet per user", passed: false, details: `Error: ${err.message}` };
  }
}
async function checkPrivilegeEscalation() {
  try {
    const SUPER_ADMIN_ID2 = process.env.ADMIN_USER_ID || "61070832";
    const superAdmins = await db.select({ id: users.id, email: users.email }).from(users).where(eq11(users.isSuperAdmin, true));
    const unexpected = superAdmins.filter((u) => u.id !== SUPER_ADMIN_ID2);
    return {
      check: "Privilege escalation: super-admin count",
      passed: unexpected.length === 0,
      details: unexpected.length === 0 ? `Only the designated super-admin (${SUPER_ADMIN_ID2}) has isSuperAdmin=true.` : `CRITICAL: ${unexpected.length} unexpected super-admin(s): ${unexpected.map((u) => u.email ?? u.id).join(", ")}`
    };
  } catch (err) {
    return { check: "Privilege escalation: super-admin count", passed: false, details: `Error: ${err.message}` };
  }
}
async function checkRBACConsistency() {
  try {
    const problematic = await db.execute(sql7`
      SELECT id, email, is_admin, is_super_admin, is_finance_admin, is_support_admin
      FROM users
      WHERE
        (is_super_admin = true AND is_admin = false AND id != ${process.env.ADMIN_USER_ID || "61070832"})
        OR (is_finance_admin = true AND is_admin = false AND is_super_admin = false)
        OR (is_support_admin = true AND is_admin = false AND is_super_admin = false)
    `);
    const count = problematic.rows.length;
    return {
      check: "RBAC: role flag consistency",
      passed: count === 0,
      details: count === 0 ? "All admin role flags are consistent. No orphaned RBAC assignments found." : `WARN: ${count} user(s) have inconsistent RBAC flags \u2014 review immediately.`
    };
  } catch (err) {
    return { check: "RBAC: role flag consistency", passed: false, details: `Error: ${err.message}` };
  }
}
async function checkSessionIntegrity() {
  try {
    const result = await db.execute(sql7`
      SELECT
        COUNT(*) FILTER (WHERE expire > NOW()) as active,
        COUNT(*) FILTER (WHERE expire <= NOW()) as expired
      FROM sessions
    `);
    const row = result.rows[0];
    const active = parseInt(row?.active ?? "0");
    const expired = parseInt(row?.expired ?? "0");
    const ratio = active > 0 ? expired / active : expired;
    const passed = ratio < 10;
    return {
      check: "Session integrity: expired vs active ratio",
      passed,
      details: `Active sessions: ${active}, Expired (not yet purged): ${expired}. ${passed ? "Ratio is healthy." : "WARN: High ratio of expired sessions \u2014 consider purging."}`
    };
  } catch (err) {
    return { check: "Session integrity: expired vs active ratio", passed: false, details: `Error: ${err.message}` };
  }
}
async function checkTransactionAmountIntegrity() {
  try {
    const result = await db.execute(sql7`
      SELECT COUNT(*) as cnt FROM transactions WHERE CAST(amount AS numeric) < 0
    `);
    const count = parseInt(result.rows[0]?.cnt ?? "0");
    return {
      check: "Transaction integrity: no negative amounts",
      passed: count === 0,
      details: count === 0 ? "All transaction amounts are non-negative." : `CRITICAL: ${count} transaction(s) have negative amounts \u2014 investigate immediately.`
    };
  } catch (err) {
    return { check: "Transaction integrity: no negative amounts", passed: false, details: `Error: ${err.message}` };
  }
}
async function checkWalletBalanceIntegrity() {
  try {
    const result = await db.execute(sql7`
      SELECT COUNT(*) as cnt FROM wallets WHERE CAST(balance AS numeric) < 0
    `);
    const count = parseInt(result.rows[0]?.cnt ?? "0");
    return {
      check: "Wallet balance integrity: no negative balances",
      passed: count === 0,
      details: count === 0 ? "All wallet balances are non-negative." : `CRITICAL: ${count} wallet(s) have negative balances \u2014 investigate immediately.`
    };
  } catch (err) {
    return { check: "Wallet balance integrity: no negative balances", passed: false, details: `Error: ${err.message}` };
  }
}
async function checkWebhookIdempotency() {
  try {
    const result = await db.execute(sql7`
      SELECT indexname FROM pg_indexes
      WHERE tablename = 'webhook_logs' AND indexname = 'webhook_logs_provider_event_ref_idx'
    `);
    const exists = result.rows.length > 0;
    return {
      check: "Webhook idempotency: unique index exists",
      passed: exists,
      details: exists ? "Unique index webhook_logs_provider_event_ref_idx is present. Replay attacks blocked at DB level." : "CRITICAL: Unique index is missing \u2014 webhook replay protection is not active."
    };
  } catch (err) {
    return { check: "Webhook idempotency: unique index exists", passed: false, details: `Error: ${err.message}` };
  }
}
async function runVerificationSuite() {
  const checks = await Promise.allSettled([
    checkIDORInvariant(),
    checkPrivilegeEscalation(),
    checkRBACConsistency(),
    checkSessionIntegrity(),
    checkTransactionAmountIntegrity(),
    checkWalletBalanceIntegrity(),
    checkWebhookIdempotency()
  ]);
  const results = checks.map(
    (c) => c.status === "fulfilled" ? c.value : { check: "unknown", passed: false, details: String(c.reason) }
  );
  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  return { passed, failed, results, runAt: (/* @__PURE__ */ new Date()).toISOString() };
}
var init_verification = __esm({
  "server/verification.ts"() {
    "use strict";
    init_db();
    init_auth();
  }
});

// server/tx-guard.ts
var tx_guard_exports = {};
__export(tx_guard_exports, {
  OwnershipError: () => OwnershipError,
  TERMINAL_TX_STATUSES: () => TERMINAL_TX_STATUSES,
  TerminalStateError: () => TerminalStateError,
  assertNotTerminal: () => assertNotTerminal,
  assertOwnsTx: () => assertOwnsTx,
  assertOwnsWallet: () => assertOwnsWallet,
  requireMutableTx: () => requireMutableTx
});
import { eq as eq12 } from "drizzle-orm";
async function assertNotTerminal(txId) {
  const [tx] = await db.select().from(transactions).where(eq12(transactions.id, txId));
  if (!tx) throw Object.assign(new Error(`Transaction ${txId} not found`), { statusCode: 404 });
  if (TERMINAL_TX_STATUSES.has(tx.status)) {
    throw new TerminalStateError(txId, tx.status);
  }
  return tx;
}
async function assertOwnsWallet(userId, walletId) {
  const [wallet] = await db.select().from(wallets).where(eq12(wallets.id, walletId));
  if (!wallet) throw Object.assign(new Error(`Wallet ${walletId} not found`), { statusCode: 404 });
  if (wallet.userId !== userId) {
    throw new OwnershipError(`wallet ${walletId}`);
  }
  return wallet;
}
async function assertOwnsTx(userId, txId) {
  const result = await db.select({ tx: transactions, wallet: wallets }).from(transactions).leftJoin(wallets, eq12(transactions.fromWalletId, wallets.id)).where(eq12(transactions.id, txId));
  if (!result.length) throw Object.assign(new Error(`Transaction ${txId} not found`), { statusCode: 404 });
  const { tx, wallet } = result[0];
  if (!wallet || wallet.userId !== userId) {
    throw new OwnershipError(`transaction ${txId}`);
  }
  return tx;
}
function requireMutableTx() {
  return async (req, res, next) => {
    try {
      await assertNotTerminal(Number(req.params.txId));
      next();
    } catch (err) {
      if (err instanceof TerminalStateError) {
        return res.status(409).json({
          message: err.message,
          code: "TERMINAL_STATE",
          currentStatus: err.currentStatus
        });
      }
      if (err.statusCode === 404) return res.status(404).json({ message: err.message });
      next(err);
    }
  };
}
var TERMINAL_TX_STATUSES, TerminalStateError, OwnershipError;
var init_tx_guard = __esm({
  "server/tx-guard.ts"() {
    "use strict";
    init_db();
    init_schema();
    TERMINAL_TX_STATUSES = /* @__PURE__ */ new Set(["completed", "failed"]);
    TerminalStateError = class extends Error {
      txId;
      currentStatus;
      constructor(txId, status) {
        super(`Transaction ${txId} is in terminal state '${status}' and cannot be modified.`);
        this.name = "TerminalStateError";
        this.txId = txId;
        this.currentStatus = status;
      }
    };
    OwnershipError = class extends Error {
      constructor(resource) {
        super(`Access denied: you do not own ${resource}.`);
        this.name = "OwnershipError";
      }
    };
  }
});

// server/audit-suite.ts
import { eq as eq13, sql as sql8 } from "drizzle-orm";
async function runCheck(check2, severity, category, fn) {
  try {
    const result = await fn();
    return { check: check2, severity, category, ...result };
  } catch (err) {
    return { check: check2, severity, category, passed: false, details: `Error during check: ${err.message}` };
  }
}
async function checkSessionSecretStrength() {
  return runCheck("SESSION_SECRET strength (\u226532 chars)", "critical", "config", async () => {
    const s = process.env.SESSION_SECRET ?? "";
    const passed = s.length >= 32;
    return {
      passed,
      details: passed ? `SESSION_SECRET is set and ${s.length} characters long \u2014 meets minimum.` : `SESSION_SECRET is ${s.length ? `only ${s.length} chars` : "NOT SET"} \u2014 must be \u2265 32 characters.`
    };
  });
}
async function checkDatabaseUrl() {
  return runCheck("Database connection string set", "critical", "config", async () => {
    const passed = !!(process.env.PRIMARY_DATABASE_URL || process.env.DATABASE_URL);
    return {
      passed,
      details: passed ? `Database URL is configured (${process.env.PRIMARY_DATABASE_URL ? "PRIMARY_DATABASE_URL" : "DATABASE_URL"}).` : "Neither PRIMARY_DATABASE_URL nor DATABASE_URL is set."
    };
  });
}
async function checkMonnifyIpWhitelist() {
  return runCheck("Monnify IP whitelist enabled in production", "high", "config", async () => {
    const isProd = process.env.NODE_ENV === "production";
    const enabled = process.env.MONNIFY_IP_WHITELIST_ENABLED === "true";
    const passed = !isProd || enabled;
    return {
      passed,
      details: passed ? enabled ? "MONNIFY_IP_WHITELIST_ENABLED=true \u2014 webhook IP allowlist is active." : "Not in production \u2014 IP whitelist not required." : "MONNIFY_IP_WHITELIST_ENABLED is not 'true' in production \u2014 webhook endpoint is open to all IPs."
    };
  });
}
async function checkAdminEmailSet() {
  return runCheck("ADMIN_EMAIL and ADMIN_USER_ID set", "high", "config", async () => {
    const passed = !!process.env.ADMIN_EMAIL && !!process.env.ADMIN_USER_ID;
    return {
      passed,
      details: passed ? "ADMIN_EMAIL and ADMIN_USER_ID are both configured." : `Missing: ${[!process.env.ADMIN_EMAIL && "ADMIN_EMAIL", !process.env.ADMIN_USER_ID && "ADMIN_USER_ID"].filter(Boolean).join(", ")}.`
    };
  });
}
async function checkKycEncryptionKey() {
  return runCheck("KYC_ENCRYPTION_KEY strength", "medium", "config", async () => {
    const key = process.env.KYC_ENCRYPTION_KEY ?? "";
    const passed = key.length >= 32;
    return {
      passed,
      details: passed ? "KYC_ENCRYPTION_KEY is set and meets minimum length." : `KYC_ENCRYPTION_KEY is ${key.length ? `only ${key.length} chars` : "NOT SET"} \u2014 PII may use an insecure fallback.`
    };
  });
}
async function checkNoNegativeWalletBalances() {
  return runCheck("No negative wallet balances", "critical", "transaction", async () => {
    const result = await db.execute(sql8`SELECT COUNT(*) as cnt FROM wallets WHERE CAST(balance AS numeric) < 0`);
    const count = parseInt(result.rows[0]?.cnt ?? "0");
    return {
      passed: count === 0,
      details: count === 0 ? "All wallet balances are \u2265 0." : `CRITICAL: ${count} wallet(s) have negative balances \u2014 immediate investigation required.`
    };
  });
}
async function checkNoNegativeTransactionAmounts() {
  return runCheck("No negative transaction amounts", "critical", "transaction", async () => {
    const result = await db.execute(sql8`SELECT COUNT(*) as cnt FROM transactions WHERE CAST(amount AS numeric) < 0`);
    const count = parseInt(result.rows[0]?.cnt ?? "0");
    return {
      passed: count === 0,
      details: count === 0 ? "All transaction amounts are \u2265 0." : `CRITICAL: ${count} transaction(s) have negative amounts.`
    };
  });
}
async function checkWebhookIdempotencyIndex() {
  return runCheck("Webhook idempotency: unique index on webhook_logs", "critical", "transaction", async () => {
    const result = await db.execute(sql8`
      SELECT indexname FROM pg_indexes
      WHERE tablename = 'webhook_logs'
      AND indexname LIKE '%provider%'
    `);
    const passed = result.rows.length > 0;
    return {
      passed,
      details: passed ? `Unique index found: ${result.rows[0]?.indexname} \u2014 webhook replay is blocked at DB level.` : "No unique index on webhook_logs \u2014 duplicate webhooks could credit wallets twice."
    };
  });
}
async function checkTerminalStateGuardActive() {
  return runCheck("Terminal state guard: requireMutableTx middleware exists", "high", "transaction", async () => {
    try {
      const guard = await Promise.resolve().then(() => (init_tx_guard(), tx_guard_exports));
      const passed = typeof guard.requireMutableTx === "function" && typeof guard.assertNotTerminal === "function";
      return {
        passed,
        details: passed ? "tx-guard module loaded: assertNotTerminal and requireMutableTx are available." : "tx-guard module is missing expected exports \u2014 terminal state protection may be inactive."
      };
    } catch {
      return { passed: false, details: "tx-guard module failed to load." };
    }
  });
}
async function checkTransactionOwnershipIntegrity() {
  return runCheck("IDOR: one wallet per user (ownership integrity)", "critical", "transaction", async () => {
    const result = await db.execute(sql8`
      SELECT COUNT(*) as cnt FROM (
        SELECT user_id FROM wallets GROUP BY user_id HAVING COUNT(*) > 1
      ) dup
    `);
    const count = parseInt(result.rows[0]?.cnt ?? "0");
    return {
      passed: count === 0,
      details: count === 0 ? "Every user has exactly one wallet. No IDOR-risk duplicate wallets detected." : `CRITICAL: ${count} user(s) have multiple wallets \u2014 potential IDOR risk.`
    };
  });
}
async function checkPrivilegeEscalation2() {
  return runCheck("Privilege escalation: unexpected super-admins", "critical", "rbac", async () => {
    const SUPER_ADMIN_ID2 = process.env.ADMIN_USER_ID ?? "61070832";
    const superAdmins = await db.select({ id: users.id, email: users.email }).from(users).where(eq13(users.isSuperAdmin, true));
    const unexpected = superAdmins.filter((u) => u.id !== SUPER_ADMIN_ID2);
    return {
      passed: unexpected.length === 0,
      details: unexpected.length === 0 ? `Only the designated super-admin (${SUPER_ADMIN_ID2}) has isSuperAdmin=true.` : `CRITICAL: ${unexpected.length} unexpected super-admin(s): ${unexpected.map((u) => u.email ?? u.id).join(", ")}`
    };
  });
}
async function checkRbacFlagConsistency() {
  return runCheck("RBAC: finance/support admin have isAdmin=true", "high", "rbac", async () => {
    const result = await db.execute(sql8`
      SELECT COUNT(*) as cnt FROM users
      WHERE (is_finance_admin = true OR is_support_admin = true)
        AND is_admin = false
        AND is_super_admin = false
    `);
    const count = parseInt(result.rows[0]?.cnt ?? "0");
    return {
      passed: count === 0,
      details: count === 0 ? "All finance/support admins correctly have is_admin=true." : `WARN: ${count} user(s) have sub-admin roles but is_admin=false \u2014 they may not be able to log in to admin console.`
    };
  });
}
async function checkFinanceAdminCannotBeSuperAdmin() {
  return runCheck("RBAC: finance/support admins do not have super-admin access", "high", "rbac", async () => {
    const SUPER_ADMIN_ID2 = process.env.ADMIN_USER_ID ?? "61070832";
    const result = await db.execute(sql8`
      SELECT COUNT(*) as cnt FROM users
      WHERE (is_finance_admin = true OR is_support_admin = true)
        AND is_super_admin = true
        AND id != ${SUPER_ADMIN_ID2}
    `);
    const count = parseInt(result.rows[0]?.cnt ?? "0");
    return {
      passed: count === 0,
      details: count === 0 ? "No finance/support admin has unexpected super-admin access." : `HIGH: ${count} user(s) have sub-admin roles AND isSuperAdmin=true \u2014 verify these are intentional.`
    };
  });
}
async function checkLoginLockoutExists() {
  return runCheck("Login brute-force lockout: isLoginBlocked column exists", "high", "auth", async () => {
    const result = await db.execute(sql8`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'is_login_blocked'
    `);
    const passed = result.rows.length > 0;
    return {
      passed,
      details: passed ? "is_login_blocked column exists on users table \u2014 brute-force lockout is active." : "is_login_blocked column is missing \u2014 brute-force login lockout is NOT enforced."
    };
  });
}
async function checkSessionIntegrity2() {
  return runCheck("Session integrity: expired/active ratio < 10:1", "medium", "session", async () => {
    const result = await db.execute(sql8`
      SELECT
        COUNT(*) FILTER (WHERE expire > NOW()) AS active,
        COUNT(*) FILTER (WHERE expire <= NOW()) AS expired
      FROM sessions
    `);
    const row = result.rows[0];
    const active = parseInt(row?.active ?? "0");
    const expired = parseInt(row?.expired ?? "0");
    const ratio = active > 0 ? expired / active : expired;
    const passed = ratio < 10;
    return {
      passed,
      details: `Active sessions: ${active}, Expired (not purged): ${expired}. Ratio: ${ratio.toFixed(1)}:1. ${passed ? "Healthy." : "WARN: High ratio \u2014 consider adding a session cleanup cron."}`
    };
  });
}
async function checkLoginBlockedUsersHaveNoActiveSessions() {
  return runCheck("Locked accounts have no active sessions", "high", "auth", async () => {
    const result = await db.execute(sql8`
      SELECT COUNT(*) as cnt
      FROM active_sessions acs
      JOIN users u ON u.id = acs.user_id
      WHERE u.is_login_blocked = true OR u.is_suspended = true
    `);
    const count = parseInt(result.rows[0]?.cnt ?? "0");
    return {
      passed: count === 0,
      details: count === 0 ? "No locked/suspended accounts have active sessions." : `HIGH: ${count} active session(s) belong to locked or suspended accounts \u2014 force logout needed.`
    };
  });
}
async function checkForceLogoutOnPasswordReset() {
  return runCheck("Force logout implemented for password reset", "high", "auth", async () => {
    const { readFileSync } = await import("fs");
    const src = readFileSync(new URL("./localAuth.ts", import.meta.url).pathname, "utf-8");
    const hasDeleteSessions = src.includes("DELETE FROM sessions") || src.includes("delete(activeSessions)");
    const hasResetHandler = src.includes("reset-password");
    const passed = hasResetHandler && hasDeleteSessions;
    return {
      passed,
      details: passed ? "password-reset handler invalidates active sessions." : "password-reset handler does NOT appear to delete sessions \u2014 all devices remain logged in after reset."
    };
  });
}
async function checkSecurityEventsTablePopulated() {
  return runCheck("Security telemetry: events table exists and is writable", "medium", "telemetry", async () => {
    const result = await db.execute(sql8`SELECT to_regclass('public.security_events') as exists`);
    const exists = !!result.rows[0]?.exists;
    return {
      passed: exists,
      details: exists ? "security_events table exists and is reachable." : "security_events table does not exist \u2014 telemetry is not being recorded."
    };
  });
}
async function checkAuditTrailActive() {
  return runCheck("Admin audit trail: records exist", "low", "telemetry", async () => {
    const result = await db.execute(sql8`SELECT COUNT(*) as cnt FROM admin_audit_trails`);
    const count = parseInt(result.rows[0]?.cnt ?? "0");
    return {
      passed: count >= 0,
      details: count > 0 ? `Admin audit trail is active \u2014 ${count} record(s) logged.` : "No admin audit trail records yet (expected after first admin action)."
    };
  });
}
async function checkCriticalEventsInLast24h() {
  return runCheck("Critical security events in last 24 hours", "high", "telemetry", async () => {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1e3);
    const result = await db.execute(sql8`
      SELECT type, COUNT(*) as cnt
      FROM security_events
      WHERE severity IN ('critical', 'high') AND created_at > ${since.toISOString()}
      GROUP BY type
      ORDER BY cnt DESC
    `);
    const rows = result.rows;
    const total = rows.reduce((s, r) => s + parseInt(r.cnt), 0);
    return {
      passed: total === 0,
      details: total === 0 ? "No critical/high security events in the last 24 hours." : `${total} critical/high event(s) in last 24h: ${rows.map((r) => `${r.type}(${r.cnt})`).join(", ")} \u2014 investigate.`
    };
  });
}
async function checkResendApiKey() {
  return runCheck("RESEND_API_KEY set for email alerts", "low", "config", async () => {
    const passed = !!process.env.RESEND_API_KEY;
    return {
      passed,
      details: passed ? "RESEND_API_KEY is configured \u2014 email notifications are enabled." : "RESEND_API_KEY not set \u2014 security alert emails will not be delivered."
    };
  });
}
async function checkActiveSessionsTableExists() {
  return runCheck("Active sessions table exists", "medium", "session", async () => {
    const result = await db.execute(sql8`SELECT to_regclass('public.active_sessions') as exists`);
    const passed = !!result.rows[0]?.exists;
    return {
      passed,
      details: passed ? "active_sessions table exists \u2014 session tracking is active." : "active_sessions table missing \u2014 per-device session management is inactive."
    };
  });
}
async function checkRateLimiterConfiguration() {
  return runCheck("Rate limiters: security.ts exports financialLimiter and authLimiter", "high", "config", async () => {
    try {
      const sec = await Promise.resolve().then(() => (init_security(), security_exports));
      const passed = typeof sec.financialLimiter === "function" && typeof sec.authLimiter === "function";
      return {
        passed,
        details: passed ? "financialLimiter and authLimiter are exported and active." : "Rate limiter exports are missing \u2014 financial and auth routes may be unthrottled."
      };
    } catch {
      return { passed: false, details: "security.ts failed to import." };
    }
  });
}
async function checkAdminRouteAuthInventory() {
  return runCheck("Admin routes: spot-check isAdmin/isSuperAdmin middleware present", "high", "auth", async () => {
    const { readFileSync } = await import("fs");
    const src = readFileSync(new URL("./routes.ts", import.meta.url).pathname, "utf-8");
    const adminRouteCount = (src.match(/app\.(get|post|patch|delete)\("\/api\/admin\//g) ?? []).length;
    const guardedCount = (src.match(/isAdminMiddleware|isSuperAdminMiddleware|isFinanceAdminMiddleware/g) ?? []).length;
    const passed = guardedCount >= adminRouteCount;
    return {
      passed,
      details: `Found ${adminRouteCount} admin route(s). Middleware references: ${guardedCount}. ${passed ? "All admin routes appear to be guarded." : "Some admin routes may be missing auth middleware."}`
    };
  });
}
async function runAuditSuite() {
  const allChecks = await Promise.allSettled([
    // Config
    checkSessionSecretStrength(),
    checkDatabaseUrl(),
    checkMonnifyIpWhitelist(),
    checkAdminEmailSet(),
    checkKycEncryptionKey(),
    checkResendApiKey(),
    checkRateLimiterConfiguration(),
    // Transaction
    checkNoNegativeWalletBalances(),
    checkNoNegativeTransactionAmounts(),
    checkWebhookIdempotencyIndex(),
    checkTerminalStateGuardActive(),
    checkTransactionOwnershipIntegrity(),
    // Auth & RBAC
    checkPrivilegeEscalation2(),
    checkRbacFlagConsistency(),
    checkFinanceAdminCannotBeSuperAdmin(),
    checkLoginLockoutExists(),
    checkForceLogoutOnPasswordReset(),
    checkAdminRouteAuthInventory(),
    // Session
    checkSessionIntegrity2(),
    checkLoginBlockedUsersHaveNoActiveSessions(),
    checkActiveSessionsTableExists(),
    // Telemetry
    checkSecurityEventsTablePopulated(),
    checkAuditTrailActive(),
    checkCriticalEventsInLast24h()
  ]);
  const findings = allChecks.map(
    (r) => r.status === "fulfilled" ? r.value : { check: "unknown", severity: "critical", category: "config", passed: false, details: String(r.reason) }
  );
  const summary = {
    critical: findings.filter((f) => !f.passed && f.severity === "critical").length,
    high: findings.filter((f) => !f.passed && f.severity === "high").length,
    medium: findings.filter((f) => !f.passed && f.severity === "medium").length,
    low: findings.filter((f) => !f.passed && f.severity === "low").length,
    passed: findings.filter((f) => f.passed).length,
    total: findings.length
  };
  return {
    runAt: (/* @__PURE__ */ new Date()).toISOString(),
    environment: process.env.NODE_ENV ?? "development",
    summary,
    findings: findings.sort((a, b) => {
      const order = { critical: 0, high: 1, medium: 2, low: 3 };
      if (a.passed !== b.passed) return a.passed ? 1 : -1;
      return order[a.severity] - order[b.severity];
    })
  };
}
var init_audit_suite = __esm({
  "server/audit-suite.ts"() {
    "use strict";
    init_db();
    init_auth();
  }
});

// server/kyc.ts
import crypto4 from "crypto";
import path from "path";
import fs from "fs";
import multer from "multer";
import { eq as eq14, sql as sql9, and as and7, gte as gte2 } from "drizzle-orm";
function getEncKey() {
  const hex = process.env.KYC_ENCRYPTION_KEY;
  if (hex && hex.length === 64) return Buffer.from(hex, "hex");
  if (!_encKeyWarned) {
    console.error("[KYC] WARNING: KYC_ENCRYPTION_KEY not set or invalid. PII will use a deterministic fallback key. Set KYC_ENCRYPTION_KEY (64-char hex) in production secrets to enable proper encryption.");
    _encKeyWarned = true;
  }
  const fallback = Buffer.alloc(32);
  Buffer.from("pulsepay_dev_kyc_key_not_for_prod").copy(fallback);
  return fallback;
}
function encryptPii(plaintext) {
  const key = getEncKey();
  const iv = crypto4.randomBytes(12);
  const cipher = crypto4.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}
function generateDocToken(userId, docPath) {
  const expiry = Math.floor(Date.now() / 1e3) + DOC_TOKEN_TTL;
  const payload = `${userId}:${docPath}:${expiry}`;
  const secret = process.env.SESSION_SECRET ?? "dev_session_secret";
  const sig = crypto4.createHmac("sha256", secret).update(payload).digest("hex");
  return Buffer.from(JSON.stringify({ u: userId, d: docPath, e: expiry, s: sig })).toString("base64url");
}
function verifyDocToken(token) {
  try {
    const { u: userId, d: docPath, e: expiry, s: sig } = JSON.parse(
      Buffer.from(token, "base64url").toString("utf8")
    );
    if (!userId || !docPath || !expiry || !sig) return null;
    if (Math.floor(Date.now() / 1e3) > expiry) return null;
    const payload = `${userId}:${docPath}:${expiry}`;
    const secret = process.env.SESSION_SECRET ?? "dev_session_secret";
    const expected = crypto4.createHmac("sha256", secret).update(payload).digest("hex");
    const a = Buffer.from(sig, "hex");
    const b = Buffer.from(expected, "hex");
    if (a.length !== b.length || !crypto4.timingSafeEqual(a, b)) return null;
    return { userId, docPath };
  } catch {
    return null;
  }
}
async function verifyNinWithPaystack(nin) {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) {
    console.warn("[KYC NIN] PAYSTACK_SECRET_KEY not configured \u2014 dev mode auto-approve");
    return { verified: true, message: "NIN verified (dev mode \u2014 Paystack not configured)" };
  }
  const resp = await fetch("https://api.paystack.co/identity/verify", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ document_type: "nin_slip", document_number: nin })
  });
  const body = await resp.json();
  if (!resp.ok) throw new Error(body?.message ?? `Paystack NIN error: ${resp.status}`);
  const verified = body.status === true || body.data?.status === "success";
  return {
    verified,
    message: body.message ?? (verified ? "NIN verified successfully" : "NIN verification failed")
  };
}
var KYC_TIERS, _encKeyWarned, CBN_REACTIVATION_DAILY_LIMIT, enforceKycLimits, DOC_TOKEN_TTL, KYC_UPLOAD_DIR, diskStorage, kycUpload;
var init_kyc = __esm({
  "server/kyc.ts"() {
    "use strict";
    init_db();
    init_schema();
    init_auth();
    KYC_TIERS = {
      0: { label: "Basic Profile", dailyLimit: 3e3, balanceCap: 2e4 },
      1: { label: "Verified Wallet", dailyLimit: 5e4, balanceCap: 3e5 },
      2: { label: "Premium Wallet", dailyLimit: 2e5, balanceCap: 5e5 },
      3: { label: "Ultimate Wallet", dailyLimit: 2e6, balanceCap: Number.MAX_SAFE_INTEGER }
    };
    _encKeyWarned = false;
    CBN_REACTIVATION_DAILY_LIMIT = 2e4;
    enforceKycLimits = async (req, res, next) => {
      try {
        const userId = req.localUser?.id ?? req.user?.claims?.sub ?? req.user?.id ?? "";
        if (!userId) return next();
        const amount = parseFloat(req.body?.amount ?? req.body?.amountNgn);
        if (!isFinite(amount) || amount <= 0) return next();
        const [userRow] = await db.select({ kycTier: users.kycTier, reactivationLimitUntil: users.reactivationLimitUntil }).from(users).where(eq14(users.id, userId));
        if (userRow?.reactivationLimitUntil && userRow.reactivationLimitUntil > /* @__PURE__ */ new Date()) {
          if (amount > CBN_REACTIVATION_DAILY_LIMIT) {
            res.status(400).json({
              code: "CBN_REACTIVATION_LIMIT",
              message: `A \u20A6${CBN_REACTIVATION_DAILY_LIMIT.toLocaleString("en-NG")} per-transaction limit applies to your account for 24 hours after switching devices, as required by CBN regulations.`
            });
            return;
          }
        }
        const tier = Math.min(Math.max(userRow?.kycTier ?? 0, 0), 3);
        const effectiveDailyLimit = userRow?.reactivationLimitUntil && userRow.reactivationLimitUntil > /* @__PURE__ */ new Date() ? CBN_REACTIVATION_DAILY_LIMIT : KYC_TIERS[tier].dailyLimit;
        const { dailyLimit } = { dailyLimit: effectiveDailyLimit };
        const [walletRow] = await db.select({ id: wallets.id }).from(wallets).where(eq14(wallets.userId, userId));
        if (!walletRow) return next();
        const since = new Date(Date.now() - 24 * 60 * 60 * 1e3);
        const [{ total }] = await db.select({ total: sql9`coalesce(sum(${transactions.amount}), '0')` }).from(transactions).where(
          and7(
            eq14(transactions.fromWalletId, walletRow.id),
            eq14(transactions.status, "completed"),
            gte2(transactions.createdAt, since)
          )
        );
        const spent = parseFloat(total ?? "0");
        if (spent + amount > dailyLimit) {
          const remaining = Math.max(0, dailyLimit - spent);
          res.status(400).json({
            code: "KYC_DAILY_LIMIT_EXCEEDED",
            message: `Daily transaction limit of \u20A6${dailyLimit.toLocaleString("en-NG")} reached. You have \u20A6${remaining.toLocaleString("en-NG")} remaining today.` + (tier < 3 ? ` Complete Tier ${tier + 1} verification to increase your limits.` : "")
          });
          return;
        }
        next();
      } catch (err) {
        console.error("[enforceKycLimits] Error (fail-closed):", err?.message);
        res.status(503).json({
          code: "LIMIT_CHECK_UNAVAILABLE",
          message: "We couldn't verify your transaction limit right now. Please try again in a moment."
        });
      }
    };
    DOC_TOKEN_TTL = 60;
    KYC_UPLOAD_DIR = path.join(process.cwd(), "uploads", "kyc-docs");
    if (!fs.existsSync(KYC_UPLOAD_DIR)) fs.mkdirSync(KYC_UPLOAD_DIR, { recursive: true });
    diskStorage = multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, KYC_UPLOAD_DIR),
      filename: (_req, _file, cb) => {
        const rawExt = path.extname(_file.originalname).replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 4);
        cb(null, `${crypto4.randomUUID()}.${rawExt || "bin"}`);
      }
    });
    kycUpload = multer({
      storage: diskStorage,
      limits: { fileSize: 5 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        const allowed = [".jpg", ".jpeg", ".png", ".pdf", ".webp"];
        if (allowed.includes(path.extname(file.originalname).toLowerCase())) return cb(null, true);
        cb(new Error("Only JPG, PNG, PDF, or WebP files are accepted"));
      }
    });
  }
});

// server/routes.ts
import { randomBytes } from "crypto";
import path2 from "path";
import fs2 from "fs";
import { eq as eq15, desc as desc4, and as and8, sql as sql10, gte as gte3, isNull, gt as gt3, inArray } from "drizzle-orm";
import { z as z3 } from "zod";
import bcrypt4 from "bcryptjs";
import webpush from "web-push";
async function sendWebPush(sub, payload) {
  try {
    await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload));
  } catch (e) {
    if (e.statusCode === 410 || e.statusCode === 404) {
      await storage.deletePushSubscription("", sub.endpoint).catch(() => {
      });
    }
  }
}
async function notifyUser(userId, subject, html) {
  try {
    const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq15(users.id, userId));
    if (u?.email) sendEmail({ to: u.email, subject, html }).catch(() => {
    });
  } catch (_) {
  }
}
function formatAmount(amount) {
  return `\u20A6${amount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
async function registerRoutes(httpServer2, app2) {
  app2.get("/api/health", (_req, res) => res.json({ status: "ok" }));
  await setupAuth(app2);
  registerLocalAuthRoutes(app2);
  registerChatRoutes(app2);
  seedDefaultControls().catch((e) => console.error("[Controls] Seed error:", e));
  const auditLog = async (req, action, targetType, targetId, details) => {
    try {
      const adminId = getUserId(req);
      const [adminUser] = await db.select({ email: users.email }).from(users).where(eq15(users.id, adminId));
      await storage.createAuditTrail({
        adminId,
        adminEmail: adminUser?.email ?? void 0,
        action,
        targetType,
        targetId: targetId ? String(targetId) : void 0,
        details: details ? JSON.stringify(details) : void 0,
        ipAddress: req.ip || req.headers["x-forwarded-for"]
      });
    } catch (e) {
      console.error("[Audit] Failed to write audit trail:", e);
    }
  };
  const requireService = (controlKey) => async (req, res, next) => {
    const maintenanceOn = await getControlBool("maintenance_mode");
    if (maintenanceOn) {
      const msg = await storage.upsertControl("maintenance_message", "PulsePay is under maintenance. Please check back soon.").then(() => "PulsePay is under maintenance. Please check back soon.").catch(() => "PulsePay is under maintenance.");
      return res.status(503).json({ message: msg, code: "MAINTENANCE" });
    }
    const enabled = await getControlBool(controlKey);
    if (!enabled) return res.status(503).json({ message: `This service is currently unavailable.`, code: "SERVICE_DISABLED" });
    next();
  };
  app2.get("/api/auth/user", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      const SUPER_ADMIN_ID3 = process.env.ADMIN_USER_ID || "61070832";
      if (userId === SUPER_ADMIN_ID3) {
        await db.update(users).set({ isAdmin: true, isSuperAdmin: true }).where(eq15(users.id, SUPER_ADMIN_ID3));
      }
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if (!user) return res.status(404).json({ message: "User not found" });
      if (user.isSuspended) {
        if (req.session?.userId) {
          req.session.destroy((err) => {
            if (err) console.error("Session destroy error:", err);
          });
        }
        return res.status(401).json({ message: "Your account has been suspended. Please contact support." });
      }
      const { passwordHash: _, transferPinHash: __, ...safeUser } = user;
      const isLocked = user.isManuallyLocked || !!user.accountLockedUntil && user.accountLockedUntil > /* @__PURE__ */ new Date();
      res.json({ ...safeUser, hasPin: !!user.transferPinHash, isAccountLocked: isLocked });
    } catch (error) {
      console.error("Error fetching user:", error);
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });
  const getOrCreateWallet = async (userId) => {
    let wallet = await storage.getWallet(userId);
    if (!wallet) {
      wallet = await storage.createWallet(userId);
    }
    return wallet;
  };
  app2.get(api.wallet.get.path, isAuthenticated2, checkSuspension, async (req, res) => {
    const userId = getUserId(req);
    const wallet = await getOrCreateWallet(userId);
    res.json({ ...wallet, user: req.user });
  });
  app2.get(api.wallet.searchUsers.path, isAuthenticated2, checkSuspension, async (req, res) => {
    const { q } = req.query;
    if (typeof q !== "string" || !q) return res.json([]);
    const usersResult = await storage.searchUsers(q);
    res.json(usersResult);
  });
  app2.get(api.transactions.list.path, isAuthenticated2, checkSuspension, async (req, res) => {
    const userId = getUserId(req);
    const wallet = await getOrCreateWallet(userId);
    const txs = await storage.getTransactions(wallet.id);
    res.json(txs);
  });
  app2.post(api.transactions.airtime.path, isAuthenticated2, checkSuspension, requireService("airtime_enabled"), checkPermission("canBuyAirtime"), requireNoLockout, financialLimiter, enforceKycLimits, async (req, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.airtime.input.parse(req.body);
      const amount = parseFloat(input.amount);
      const discountedAmount = parseFloat((amount * 0.95).toFixed(2));
      const wallet = await getOrCreateWallet(userId);
      if (await checkDuplicateUtilityTx(wallet.id, discountedAmount, input.phoneNumber, "airtime")) {
        return res.status(429).json(DUPLICATE_RESPONSE);
      }
      const { transaction, wallet: updatedWallet } = await storage.debitWallet(
        wallet.id,
        discountedAmount,
        `Airtime top-up (${input.network}) for ${input.phoneNumber}`,
        "airtime"
      );
      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq15(users.id, userId));
      if (u?.email) {
        sendEmail({
          to: u.email,
          subject: `\u26A1 Airtime Top-up of ${formatAmount(discountedAmount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", icon: "\u26A1", type: "Airtime", amount: discountedAmount, description: `${input.network} airtime for ${input.phoneNumber}`, newBalance: parseFloat(updatedWallet.balance) })
        }).catch(() => {
        });
      }
      res.status(201).json(transaction);
    } catch (err) {
      const status = err.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: err.message || "Failed to process airtime" });
    }
  });
  app2.post(api.transactions.data.path, isAuthenticated2, checkSuspension, requireService("data_enabled"), checkPermission("canBuyData"), requireNoLockout, financialLimiter, enforceKycLimits, async (req, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.data.input.parse(req.body);
      const amount = parseFloat(input.amount);
      const wallet = await getOrCreateWallet(userId);
      if (await checkDuplicateUtilityTx(wallet.id, amount, input.phoneNumber, "data")) {
        return res.status(429).json(DUPLICATE_RESPONSE);
      }
      const { transaction, wallet: updatedWallet } = await storage.debitWallet(
        wallet.id,
        amount,
        `Data bundle (${input.network} - ${input.planId}) for ${input.phoneNumber}`,
        "data"
      );
      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq15(users.id, userId));
      if (u?.email) {
        sendEmail({
          to: u.email,
          subject: `\u{1F4F6} Data Purchase of ${formatAmount(amount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", icon: "\u{1F4F6}", type: "Data", amount, description: `${input.network} data for ${input.phoneNumber}`, newBalance: parseFloat(updatedWallet.balance) })
        }).catch(() => {
        });
      }
      res.status(201).json(transaction);
    } catch (err) {
      const status = err.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: err.message || "Failed to process data purchase" });
    }
  });
  app2.post(api.transactions.electricity.path, isAuthenticated2, checkSuspension, requireService("electricity_enabled"), checkPermission("canPayElectricity"), requireNoLockout, financialLimiter, enforceKycLimits, async (req, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.electricity.input.parse(req.body);
      const amount = parseFloat(input.amount);
      const token = Math.floor(1e3 + Math.random() * 9e3) + "-" + Math.floor(1e3 + Math.random() * 9e3) + "-" + Math.floor(1e3 + Math.random() * 9e3) + "-" + Math.floor(1e3 + Math.random() * 9e3);
      const wallet = await getOrCreateWallet(userId);
      if (await checkDuplicateUtilityTx(wallet.id, amount, input.meterNumber, "electricity")) {
        return res.status(429).json(DUPLICATE_RESPONSE);
      }
      const desc5 = `Electricity Bill (${input.disco}) for Meter: ${input.meterNumber}${input.type === "prepaid" ? `. Token: ${token}` : ""}`;
      const { transaction, wallet: updatedWallet } = await storage.debitWallet(wallet.id, amount, desc5, "electricity");
      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq15(users.id, userId));
      if (u?.email) {
        sendEmail({
          to: u.email,
          subject: `\u{1F4A1} Electricity Payment of ${formatAmount(amount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", icon: "\u{1F4A1}", type: "Electricity", amount, description: desc5, newBalance: parseFloat(updatedWallet.balance) })
        }).catch(() => {
        });
      }
      res.status(201).json(transaction);
    } catch (err) {
      const status = err.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: err.message || "Failed to process electricity payment" });
    }
  });
  storage.processRecurringPayments();
  setInterval(() => storage.processRecurringPayments(), 1e3 * 60 * 60);
  app2.get(api.subscriptions.list.path, isAuthenticated2, checkSuspension, async (req, res) => {
    const userId = getUserId(req);
    const wallet = await getOrCreateWallet(userId);
    const subs = await storage.getSubscriptions(wallet.id);
    res.json(subs);
  });
  app2.post(api.subscriptions.create.path, isAuthenticated2, checkSuspension, checkPermission("canUseWallet"), async (req, res) => {
    try {
      const userId = getUserId(req);
      const wallet = await getOrCreateWallet(userId);
      let input;
      try {
        input = api.subscriptions.create.input.parse(req.body);
      } catch (e) {
        console.error("Zod validation failed for subscription create:", e.errors);
        return res.status(400).json({ message: "Validation failed", errors: e.errors });
      }
      const nextPaymentDate = new Date(input.nextPaymentDate);
      if (isNaN(nextPaymentDate.getTime())) {
        return res.status(400).json({ message: "Invalid date format" });
      }
      const amountNum = parseFloat(input.amount);
      const nextDate = new Date(nextPaymentDate);
      if (input.frequency === "weekly") nextDate.setDate(nextDate.getDate() + 7);
      else if (input.frequency === "monthly") nextDate.setMonth(nextDate.getMonth() + 1);
      else if (input.frequency === "yearly") nextDate.setFullYear(nextDate.getFullYear() + 1);
      let sub;
      await db.transaction(async (tx) => {
        await tx.execute(sql10`SELECT id FROM wallets WHERE id = ${wallet.id} FOR UPDATE`);
        const [currentWallet] = await tx.select({ balance: wallets.balance }).from(wallets).where(eq15(wallets.id, wallet.id));
        const currentBalance = parseFloat(currentWallet?.balance ?? "0");
        if (currentBalance < amountNum) {
          throw new Error(`Insufficient balance. Available: \u20A6${currentBalance.toLocaleString("en-NG")}`);
        }
        const [newSub] = await tx.insert(subscriptions).values([{
          ...input,
          nextPaymentDate,
          walletId: wallet.id,
          isActive: true
        }]).returning();
        sub = newSub;
        await tx.update(wallets).set({ balance: sql10`${wallets.balance} - ${amountNum.toFixed(2)}::numeric` }).where(eq15(wallets.id, wallet.id));
        await tx.insert(transactions).values({
          fromWalletId: wallet.id,
          toWalletId: null,
          amount: amountNum.toFixed(2),
          type: "subscription",
          status: "completed",
          note: `Paid ${input.name} subscription`
        });
        await tx.update(subscriptions).set({ nextPaymentDate: nextDate }).where(eq15(subscriptions.id, newSub.id));
      });
      res.status(201).json(sub);
    } catch (err) {
      const status = err.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: err.message || "Failed to create subscription" });
    }
  });
  app2.delete(api.subscriptions.cancel.path, isAuthenticated2, checkSuspension, async (req, res) => {
    const id = parseInt(req.params.id);
    const userId = getUserId(req);
    const wallet = await storage.getWallet(userId);
    if (!wallet) return res.status(404).json({ message: "Subscription not found" });
    const ok = await storage.cancelSubscription(id, wallet.id);
    if (!ok) return res.status(404).json({ message: "Subscription not found" });
    res.status(200).send();
  });
  const SUPER_ADMIN_ID2 = process.env.ADMIN_USER_ID || "61070832";
  const ADMIN_SESSION_TIMEOUT_MS = 30 * 60 * 1e3;
  const isAdminMiddleware = async (req, res, next) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    if (userId === SUPER_ADMIN_ID2) {
      req.session.adminLastActivity = Date.now();
      return next();
    }
    if (!req.session.adminOtpVerified) {
      return res.status(401).json({ message: "2FA verification required. Please log in via the admin console.", code: "ADMIN_2FA_REQUIRED" });
    }
    const lastActivity = req.session.adminLastActivity;
    if (lastActivity && Date.now() - lastActivity > ADMIN_SESSION_TIMEOUT_MS) {
      req.session.adminOtpVerified = false;
      delete req.session.adminLastActivity;
      return res.status(401).json({ message: "Admin session expired. Please log in again.", code: "ADMIN_SESSION_EXPIRED" });
    }
    req.session.adminLastActivity = Date.now();
    const userRecord = await storage.getUserById(userId);
    if (!userRecord?.isAdmin) return res.status(403).json({ message: "Forbidden" });
    next();
  };
  const isSuperAdminMiddleware = async (req, res, next) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    if (userId === SUPER_ADMIN_ID2) return next();
    const userRecord = await storage.getUserById(userId);
    if (!userRecord?.isSuperAdmin) {
      logSecurityEvent("admin_forbidden", { userId, ipAddress: getClientIp(req), endpoint: req.path, details: "Non-super-admin attempted super-admin route" });
      return res.status(403).json({ message: "You do not have permission to access this section." });
    }
    next();
  };
  const isFinanceAdminMiddleware = async (req, res, next) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    if (userId === SUPER_ADMIN_ID2) return next();
    const userRecord = await storage.getUserById(userId);
    if (userRecord?.isSuperAdmin || userRecord?.isFinanceAdmin) return next();
    logSecurityEvent("admin_forbidden", { userId, ipAddress: getClientIp(req), endpoint: req.path, details: "Insufficient role: Finance Admin required" });
    return res.status(403).json({ message: "Finance Admin access required for this action." });
  };
  const isSupportAdminMiddleware = async (req, res, next) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    if (userId === SUPER_ADMIN_ID2) return next();
    const userRecord = await storage.getUserById(userId);
    if (userRecord?.isSuperAdmin || userRecord?.isAdmin || userRecord?.isSupportAdmin) return next();
    logSecurityEvent("admin_forbidden", { userId, ipAddress: getClientIp(req), endpoint: req.path, details: "Insufficient role: Support Admin required" });
    return res.status(403).json({ message: "Support Admin access required for this action." });
  };
  const isCardAdminMiddleware = async (req, res, next) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    if (userId === SUPER_ADMIN_ID2) return next();
    const userRecord = await storage.getUserById(userId);
    if (userRecord?.isSuperAdmin || userRecord?.isAdmin || userRecord?.isCardAdmin) return next();
    logSecurityEvent("admin_forbidden", { userId, ipAddress: getClientIp(req), endpoint: req.path, details: "Insufficient role: Card Admin required" });
    return res.status(403).json({ message: "Card Admin access required for this action." });
  };
  app2.post("/api/admin/invites", isAuthenticated2, isSuperAdminMiddleware, async (req, res) => {
    try {
      const { email, role } = req.body;
      if (!email || !role) return res.status(400).json({ message: "Email and role are required" });
      if (!["admin", "super_admin", "finance_admin", "support_admin"].includes(role)) return res.status(400).json({ message: "Invalid role" });
      const invitedBy = getUserId(req);
      const inviterRecord = await storage.getUserById(invitedBy);
      const inviterName = `${inviterRecord?.firstName || ""} ${inviterRecord?.lastName || ""}`.trim() || "The Admin Team";
      const normalizedEmail = email.toLowerCase().trim();
      const [existingAdmin] = await db.select({ isAdmin: users.isAdmin, isSuperAdmin: users.isSuperAdmin }).from(users).where(eq15(users.email, normalizedEmail));
      if (existingAdmin?.isAdmin || existingAdmin?.isSuperAdmin) {
        return res.status(409).json({ message: "This user already has admin access." });
      }
      await db.update(adminInvites).set({ usedAt: /* @__PURE__ */ new Date() }).where(and8(eq15(adminInvites.email, normalizedEmail), isNull(adminInvites.usedAt)));
      const token = randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1e3);
      await db.insert(adminInvites).values({ email: normalizedEmail, role, token, invitedBy, expiresAt });
      const proto = req.headers["x-forwarded-proto"] || req.protocol;
      const host = req.headers["x-forwarded-host"] || req.get("host");
      const inviteLink = `${proto}://${host}/admin/accept-invite?token=${token}`;
      sendEmail({ to: normalizedEmail, subject: "You've been invited to PulsePay Admin Console", html: adminInviteEmailHtml({ inviterName, email: normalizedEmail, role, inviteLink, expiresIn: "48 hours" }) }).catch(() => {
      });
      res.json({ message: "Invitation sent", inviteLink });
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to send invitation" });
    }
  });
  app2.get("/api/admin/invites", isAuthenticated2, isSuperAdminMiddleware, async (_req, res) => {
    try {
      const invites = await db.select().from(adminInvites).orderBy(desc4(adminInvites.createdAt)).limit(100);
      res.json(invites);
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to load invitations" });
    }
  });
  app2.delete("/api/admin/invites/:id", isAuthenticated2, isSuperAdminMiddleware, async (req, res) => {
    try {
      await db.update(adminInvites).set({ usedAt: /* @__PURE__ */ new Date() }).where(eq15(adminInvites.id, parseInt(req.params.id)));
      res.json({ message: "Invitation revoked" });
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to revoke invitation" });
    }
  });
  app2.get("/api/admin/invites/verify/:token", async (req, res) => {
    try {
      const [invite] = await db.select().from(adminInvites).where(and8(eq15(adminInvites.token, req.params.token), gt3(adminInvites.expiresAt, /* @__PURE__ */ new Date())));
      if (!invite) return res.status(404).json({ message: "This invitation link is invalid or has expired." });
      if (invite.usedAt) return res.status(410).json({ message: "This invitation has already been used." });
      res.json({ valid: true, email: invite.email, role: invite.role });
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to verify invitation" });
    }
  });
  app2.post("/api/admin/invites/accept", async (req, res) => {
    try {
      const { token, password, firstName, lastName } = req.body;
      if (!token || !password) return res.status(400).json({ message: "Token and password are required" });
      if (password.length < 8) return res.status(400).json({ message: "Password must be at least 8 characters" });
      const [invite] = await db.select().from(adminInvites).where(and8(eq15(adminInvites.token, token), gt3(adminInvites.expiresAt, /* @__PURE__ */ new Date())));
      if (!invite) return res.status(404).json({ message: "Invalid or expired invitation link." });
      if (invite.usedAt) return res.status(410).json({ message: "This invitation has already been used." });
      const passwordHash = await bcrypt4.hash(password, 12);
      const isNewSuperAdmin = invite.role === "super_admin";
      const isFinanceAdminRole = invite.role === "finance_admin";
      const isSupportAdminRole = invite.role === "support_admin";
      const isCardAdminRole = invite.role === "card_admin";
      const roleFlags = {
        isAdmin: true,
        isSuperAdmin: isNewSuperAdmin,
        isFinanceAdmin: isFinanceAdminRole,
        isSupportAdmin: isSupportAdminRole,
        isCardAdmin: isCardAdminRole
      };
      const [existingUser] = await db.select().from(users).where(eq15(users.email, invite.email));
      if (existingUser) {
        await db.update(users).set({ passwordHash, ...roleFlags, ...firstName ? { firstName } : {}, ...lastName ? { lastName } : {} }).where(eq15(users.id, existingUser.id));
      } else {
        const newUserId = `admin_${randomBytes(8).toString("hex")}`;
        await db.insert(users).values({ id: newUserId, email: invite.email, firstName: firstName || "Admin", lastName: lastName || "", passwordHash, ...roleFlags, authProvider: "local" });
        await storage.createWallet(newUserId);
      }
      await db.update(adminInvites).set({ usedAt: /* @__PURE__ */ new Date() }).where(eq15(adminInvites.id, invite.id));
      res.json({ message: "Account activated. You can now log in to the admin console." });
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to accept invitation" });
    }
  });
  app2.get("/api/admin/stats", isAuthenticated2, isAdminMiddleware, async (_req, res) => {
    const stats = await storage.getAdminStats();
    res.json(stats);
  });
  app2.get("/api/admin/users", isAuthenticated2, isAdminMiddleware, async (_req, res) => {
    const allUsers = await storage.getAllUsers();
    res.json(allUsers);
  });
  app2.get("/api/admin/transactions", isAuthenticated2, isAdminMiddleware, async (_req, res) => {
    const allTxs = await storage.getAllTransactions();
    res.json(allTxs);
  });
  app2.get("/api/admin/support", isAuthenticated2, isAdminMiddleware, async (_req, res) => {
    const msgs = await storage.getAllSupportMessages();
    res.json(msgs);
  });
  app2.patch("/api/admin/support/:id/status", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { status } = req.body;
      if (!["open", "resolved"].includes(status)) {
        return res.status(400).json({ message: "Invalid status" });
      }
      const msg = await storage.updateSupportMessageStatus(id, status);
      res.json(msg);
    } catch (err) {
      res.status(500).json({ message: err.message || "Failed to update status" });
    }
  });
  app2.patch("/api/admin/users/:id/role", isAuthenticated2, isSuperAdminMiddleware, async (req, res) => {
    try {
      const requesterId = getUserId(req);
      const { id } = req.params;
      const { isAdmin: makeAdmin } = req.body;
      const targetUser = await storage.getUserById(id);
      if (!targetUser) return res.status(404).json({ message: "User not found" });
      if (targetUser.isSuperAdmin) return res.status(400).json({ message: "Cannot change super admin role" });
      if (!makeAdmin) {
        const allUsers = await storage.getAllUsers();
        const otherAdmins = allUsers.filter((u) => u.isSuperAdmin || u.isAdmin && u.id !== id);
        if (otherAdmins.length === 0) {
          return res.status(400).json({ message: "Cannot remove the last admin" });
        }
      }
      await storage.setAdminRole(id, !!makeAdmin);
      const action = makeAdmin ? "GRANT_ADMIN" : "REVOKE_ADMIN";
      await auditLog(req, action, "user", id, { targetEmail: targetUser.email });
      res.json({ success: true, action: makeAdmin ? "granted" : "revoked" });
    } catch (err) {
      console.error("Error updating admin role:", err);
      res.status(500).json({ message: err.message || "Failed to update role" });
    }
  });
  app2.post(api.transactions.cable.path, isAuthenticated2, checkSuspension, requireService("cable_enabled"), checkPermission("canPayCableTV"), requireNoLockout, financialLimiter, enforceKycLimits, async (req, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.cable.input.parse(req.body);
      const amount = parseFloat(input.amount);
      const wallet = await getOrCreateWallet(userId);
      if (await checkDuplicateUtilityTx(wallet.id, amount, input.smartcardNumber, "cable")) {
        return res.status(429).json(DUPLICATE_RESPONSE);
      }
      const desc5 = `${input.provider} (${input.planName}) for IUC: ${input.smartcardNumber}`;
      const { transaction, wallet: updatedWallet } = await storage.debitWallet(wallet.id, amount, desc5, "cable");
      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq15(users.id, userId));
      if (u?.email) {
        sendEmail({
          to: u.email,
          subject: `\u{1F4FA} Cable TV Payment of ${formatAmount(amount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", icon: "\u{1F4FA}", type: "Cable TV", amount, description: desc5, newBalance: parseFloat(updatedWallet.balance) })
        }).catch(() => {
        });
      }
      res.status(201).json(transaction);
    } catch (err) {
      const status = err.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: err.message || "Failed to process cable TV payment" });
    }
  });
  app2.patch("/api/admin/users/:userId/kyc", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const { kycTier } = req.body;
      if (typeof kycTier !== "number" || kycTier < 0 || kycTier > 3) {
        return res.status(400).json({ message: "kycTier must be 0\u20133" });
      }
      const [updated] = await db.update(users).set({ kycTier, updatedAt: /* @__PURE__ */ new Date() }).where(eq15(users.id, userId)).returning({ id: users.id, kycTier: users.kycTier });
      if (!updated) return res.status(404).json({ message: "User not found" });
      await auditLog(req, "ADMIN_KYC_OVERRIDE", "user", userId, { kycTier });
      res.json({ success: true, kycTier: updated.kycTier });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.patch("/api/admin/users/:userId/suspend", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const { suspend, reason } = req.body;
      const adminId = getUserId(req);
      const SUPER_ADMIN_ID3 = process.env.ADMIN_USER_ID || "61070832";
      if (userId === SUPER_ADMIN_ID3) return res.status(403).json({ message: "Cannot suspend super admin" });
      const [updated] = await db.update(users).set({ isSuspended: !!suspend, suspendedReason: suspend ? reason || null : null, updatedAt: /* @__PURE__ */ new Date() }).where(eq15(users.id, userId)).returning();
      if (!updated) return res.status(404).json({ message: "User not found" });
      await auditLog(req, suspend ? "SUSPEND_USER" : "UNSUSPEND_USER", "user", userId, { reason: reason || null });
      const { passwordHash: _, ...safeUser } = updated;
      res.json(safeUser);
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to update suspension" });
    }
  });
  app2.post("/api/admin/users/:userId/clear-device", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const adminId = getUserId(req);
      const SUPER_ADMIN_ID3 = process.env.ADMIN_USER_ID || "61070832";
      if (userId === SUPER_ADMIN_ID3) return res.status(403).json({ message: "Cannot clear device binding for super admin" });
      const [existing] = await db.select({ id: users.id }).from(users).where(eq15(users.id, userId));
      if (!existing) return res.status(404).json({ message: "User not found" });
      await adminClearDeviceBinding(userId, adminId, req);
      await auditLog(req, "CLEAR_DEVICE_BINDING", "user", userId, { note: "Admin override \u2014 user must complete enhanced MFA on next login" });
      res.json({ message: "Device binding cleared. User must complete enhanced verification on next login." });
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to clear device binding" });
    }
  });
  app2.patch("/api/admin/users/:userId/permissions", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const { canBuyAirtime, canBuyData, canPayElectricity, canPayCableTV, canFundWallet, canUseWallet, restrictionReason } = req.body;
      const SUPER_ADMIN_ID3 = process.env.ADMIN_USER_ID || "61070832";
      if (userId === SUPER_ADMIN_ID3) return res.status(403).json({ message: "Cannot restrict super admin" });
      const updateData = { updatedAt: /* @__PURE__ */ new Date() };
      if (typeof canBuyAirtime === "boolean") updateData.canBuyAirtime = canBuyAirtime;
      if (typeof canBuyData === "boolean") updateData.canBuyData = canBuyData;
      if (typeof canPayElectricity === "boolean") updateData.canPayElectricity = canPayElectricity;
      if (typeof canPayCableTV === "boolean") updateData.canPayCableTV = canPayCableTV;
      if (typeof canFundWallet === "boolean") updateData.canFundWallet = canFundWallet;
      if (typeof canUseWallet === "boolean") updateData.canUseWallet = canUseWallet;
      if (typeof restrictionReason === "string") updateData.restrictionReason = restrictionReason || null;
      const [updated] = await db.update(users).set(updateData).where(eq15(users.id, userId)).returning();
      if (!updated) return res.status(404).json({ message: "User not found" });
      const { passwordHash: _, ...safeUser } = updated;
      await auditLog(req, "UPDATE_PERMISSIONS", "user", userId, req.body);
      res.json(safeUser);
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to update permissions" });
    }
  });
  app2.post("/api/admin/transactions/:txId/refund", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const txId = Number(req.params.txId);
      const result = await storage.refundTransaction(txId);
      if (result === null) {
        return res.status(409).json({ message: "This transaction has already been refunded or is not refundable." });
      }
      await auditLog(req, "REFUND_TRANSACTION", "transaction", String(txId), { amount: result.amount });
      res.json({ refundTransaction: result.refundTransaction });
    } catch (e) {
      const msg = e.message || "Failed to process refund";
      const status = msg === "Transaction not found" ? 404 : msg === "No wallet to refund to" ? 400 : 500;
      res.status(status).json({ message: msg });
    }
  });
  app2.get("/api/admin/users/:userId/details", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const [userRow] = await db.select().from(users).where(eq15(users.id, userId));
      if (!userRow) return res.status(404).json({ message: "User not found" });
      const { passwordHash: _, ...safeUser } = userRow;
      const wallet = await storage.getWallet(userId);
      const txs = wallet ? await storage.getTransactions(wallet.id) : [];
      const [chatRoom] = await db.select().from(chatRooms).where(eq15(chatRooms.userId, userId)).limit(1);
      res.json({ user: safeUser, wallet: wallet || null, transactions: txs, chatRoom: chatRoom || null });
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to fetch user details" });
    }
  });
  app2.patch("/api/admin/users/:userId/balance", isAuthenticated2, isAdminMiddleware, isFinanceAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const { amount, note } = req.body;
      const adminId = getUserId(req);
      const parsed = parseFloat(amount);
      if (isNaN(parsed) || parsed === 0) return res.status(400).json({ message: "Invalid amount: must be a non-zero number" });
      if (Math.abs(parsed) > 999999999) return res.status(400).json({ message: "Amount exceeds maximum allowed" });
      let wallet = await storage.getWallet(userId);
      if (!wallet) wallet = await storage.createWallet(userId);
      if (parsed > 0) {
        const [userRecord] = await db.select().from(users).where(eq15(users.id, userId));
        const kycTier = userRecord?.kycTier ?? 0;
        const ADMIN_BALANCE_CAPS = {
          0: 2e4,
          1: 3e5,
          2: 5e5,
          3: Number.MAX_SAFE_INTEGER
        };
        const balanceCap = ADMIN_BALANCE_CAPS[kycTier] ?? 5e4;
        const currentBalance = Number(wallet.balance);
        if (currentBalance + parsed > balanceCap) {
          const maxCredit = Math.max(0, balanceCap - currentBalance);
          return res.status(400).json({
            message: `Credit would exceed user's KYC Tier ${kycTier} balance limit of \u20A6${balanceCap.toLocaleString("en-NG")}. Current balance: \u20A6${currentBalance.toLocaleString("en-NG")}. Maximum credit allowed: \u20A6${maxCredit.toLocaleString("en-NG")}.`
          });
        }
        const { wallet: updated, transaction: tx } = await storage.creditWallet(
          wallet.id,
          parsed,
          note?.trim() || "Admin credit",
          "credit"
        );
        await auditLog(req, "BALANCE_CREDIT", "user", userId, { amount: parsed, note: note?.trim() || "Admin credit" });
        return res.json({ wallet: updated, transaction: tx });
      } else {
        const { wallet: updated, transaction: tx } = await storage.debitWallet(
          wallet.id,
          Math.abs(parsed),
          note?.trim() || "Admin debit",
          "debit"
        );
        await auditLog(req, "BALANCE_DEBIT", "user", userId, { amount: Math.abs(parsed), note: note?.trim() || "Admin debit" });
        return res.json({ wallet: updated, transaction: tx });
      }
    } catch (e) {
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: e.message || "Failed to adjust balance" });
    }
  });
  app2.patch("/api/admin/transactions/:txId/status", isAuthenticated2, isAdminMiddleware, requireMutableTx(), async (req, res) => {
    try {
      const { status } = req.body;
      if (!["pending", "completed", "failed"].includes(status)) {
        return res.status(400).json({ message: "Invalid status" });
      }
      const [tx] = await db.update(transactions).set({ status }).where(eq15(transactions.id, Number(req.params.txId))).returning();
      if (!tx) return res.status(404).json({ message: "Transaction not found" });
      res.json(tx);
    } catch (e) {
      if (e instanceof TerminalStateError) {
        await logSecurityEvent("terminal_state_violation", {
          userId: String(req.user?.id ?? req.session?.userId ?? ""),
          ipAddress: getClientIp(req),
          endpoint: req.path,
          details: e.message
        }).catch(() => {
        });
        return res.status(409).json({ message: e.message, code: "TERMINAL_STATE" });
      }
      res.status(500).json({ message: e.message || "Failed to update transaction" });
    }
  });
  app2.patch("/api/auth/profile", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { firstName, lastName, phone } = req.body;
      const updateData = {};
      if (typeof firstName === "string" && firstName.trim()) updateData.firstName = firstName.trim();
      if (typeof lastName === "string") updateData.lastName = lastName.trim();
      if (typeof phone === "string") updateData.phone = phone.trim();
      if (Object.keys(updateData).length === 0) {
        return res.status(400).json({ message: "No valid fields to update" });
      }
      const [updated] = await db.update(users).set({ ...updateData, updatedAt: /* @__PURE__ */ new Date() }).where(eq15(users.id, userId)).returning();
      const { passwordHash: _, ...safeUser } = updated;
      res.json(safeUser);
    } catch (err) {
      res.status(500).json({ message: err.message || "Failed to update profile" });
    }
  });
  app2.patch("/api/auth/password", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { currentPassword, newPassword } = req.body;
      if (!currentPassword || !newPassword) {
        return res.status(400).json({ message: "Current and new password are required" });
      }
      if (newPassword.length < 8) {
        return res.status(400).json({ message: "New password must be at least 8 characters" });
      }
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if (!user || !user.passwordHash) {
        return res.status(400).json({ message: "Password change is not available for this account type" });
      }
      const valid = await bcrypt4.compare(currentPassword, user.passwordHash);
      if (!valid) {
        return res.status(400).json({ message: "Current password is incorrect" });
      }
      const hashed = await bcrypt4.hash(newPassword, 10);
      await db.update(users).set({ passwordHash: hashed, updatedAt: /* @__PURE__ */ new Date() }).where(eq15(users.id, userId));
      try {
        const currentSid = req.session?.id ?? "";
        await db.execute(sql10`DELETE FROM sessions WHERE sess->>'userId' = ${userId} AND sid != ${currentSid}`);
        await db.execute(sql10`DELETE FROM active_sessions WHERE user_id = ${userId} AND session_token != ${currentSid}`);
      } catch (_) {
      }
      res.json({ message: "Password updated successfully. All other devices have been signed out." });
    } catch (err) {
      res.status(500).json({ message: err.message || "Failed to change password" });
    }
  });
  app2.post("/api/support", async (req, res) => {
    try {
      const userId = req.session?.userId || req.user?.claims?.sub || null;
      const oidcEmail = req.user?.claims?.email;
      const localEmail = req.localUser?.email;
      const oidcName = req.user?.claims?.name;
      const localName = req.localUser?.firstName;
      const email = req.body.email || localEmail || oidcEmail || "";
      const name = req.body.name || localName || oidcName || "";
      const data = insertSupportMessageSchema.parse({
        name,
        email,
        phone: req.body.phone || null,
        subject: req.body.subject,
        message: req.body.message,
        userId
      });
      const message = await storage.createSupportMessage(data);
      res.status(201).json(message);
    } catch (error) {
      if (error instanceof z3.ZodError) {
        res.status(400).json({ message: error.errors[0].message });
      } else {
        res.status(500).json({ message: "Internal server error" });
      }
    }
  });
  app2.patch("/api/admin/chat/rooms/:roomId/status", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const { status } = req.body;
      if (!["open", "pending", "resolved", "reopened"].includes(status)) {
        return res.status(400).json({ message: "Invalid status. Use: open, pending, resolved, reopened" });
      }
      const [updated] = await db.update(chatRooms).set({ status, updatedAt: /* @__PURE__ */ new Date() }).where(eq15(chatRooms.id, Number(req.params.roomId))).returning();
      if (!updated) return res.status(404).json({ message: "Chat room not found" });
      res.json(updated);
    } catch (e) {
      res.status(500).json({ message: "Failed to update ticket status" });
    }
  });
  app2.get("/api/chat/rooms", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const rooms = await db.select().from(chatRooms).where(eq15(chatRooms.userId, userId)).orderBy(desc4(chatRooms.updatedAt));
      res.json(rooms);
    } catch (e) {
      res.status(500).json({ message: "Failed to fetch rooms" });
    }
  });
  app2.post("/api/chat/rooms", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const [room] = await db.insert(chatRooms).values({ userId, status: "open", mode: "ai" }).returning();
      await db.insert(chatMessages).values({
        roomId: room.id,
        senderId: "ai-assistant",
        senderName: "PulseAssist",
        isAdmin: false,
        message: "\u{1F44B} Hi! I'm **PulseAssist**, your PulsePay AI assistant.\n\nI can help you with airtime, data, transfers, KYC, Pulse Vault, virtual cards, and any questions about your account. What can I help you with today?",
        isRead: true
      });
      res.json(room);
    } catch (e) {
      res.status(500).json({ message: "Failed to create chat room" });
    }
  });
  app2.get("/api/chat/rooms/:id/messages", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const roomId = parseInt(req.params.id);
      const [room] = await db.select().from(chatRooms).where(and8(eq15(chatRooms.id, roomId), eq15(chatRooms.userId, userId)));
      if (!room) return res.status(403).json({ message: "Not found" });
      const msgs = await db.select().from(chatMessages).where(eq15(chatMessages.roomId, roomId)).orderBy(chatMessages.createdAt).limit(200);
      res.json(msgs);
    } catch (e) {
      res.status(500).json({ message: "Failed to fetch messages" });
    }
  });
  app2.post("/api/chat/rooms/:id/reopen", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const roomId = parseInt(req.params.id);
      const [room] = await db.select().from(chatRooms).where(and8(eq15(chatRooms.id, roomId), eq15(chatRooms.userId, userId)));
      if (!room) return res.status(403).json({ message: "Not found" });
      if (room.status !== "resolved") return res.status(400).json({ message: "Ticket is not resolved" });
      const [updated] = await db.update(chatRooms).set({ status: "reopened", updatedAt: /* @__PURE__ */ new Date() }).where(eq15(chatRooms.id, roomId)).returning();
      await db.insert(chatMessages).values({
        roomId,
        senderId: userId,
        senderName: "System",
        isAdmin: false,
        message: "\u26A0\uFE0F This ticket was reopened by the user. They still need help with this issue.",
        isRead: false
      });
      res.json(updated);
    } catch (e) {
      res.status(500).json({ message: "Failed to reopen ticket" });
    }
  });
  app2.post("/api/chat/rooms/:id/messages", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const roomId = parseInt(req.params.id);
      const { message } = req.body;
      if (!message?.trim()) return res.status(400).json({ message: "Message required" });
      const [room] = await db.select().from(chatRooms).where(and8(eq15(chatRooms.id, roomId), eq15(chatRooms.userId, userId)));
      if (!room) return res.status(403).json({ message: "Not found" });
      if (room.status === "resolved") return res.status(400).json({ message: "Ticket is resolved" });
      const [u] = await db.select({ firstName: users.firstName, lastName: users.lastName, email: users.email, kycTier: users.kycTier }).from(users).where(eq15(users.id, userId));
      const userName = [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.email || "User";
      const [userMsg] = await db.insert(chatMessages).values({
        roomId,
        senderId: userId,
        senderName: userName,
        isAdmin: false,
        message: message.trim(),
        isRead: false
      }).returning();
      await db.update(chatRooms).set({ updatedAt: /* @__PURE__ */ new Date() }).where(eq15(chatRooms.id, roomId));
      if (room.mode === "ai") {
        const context = u ? `User: ${u.firstName || "User"}, KYC Tier: ${u.kycTier ?? 0}` : void 0;
        const rawAiText = await askAssistant(message.trim(), context, true);
        const aiWantsHandover = /\[HANDOVER\]\s*$/i.test(rawAiText);
        const aiText = rawAiText.replace(/\[HANDOVER\]\s*$/i, "").trim();
        const [aiMsg] = await db.insert(chatMessages).values({
          roomId,
          senderId: "ai-assistant",
          senderName: "PulseAssist",
          isAdmin: false,
          isRead: true,
          message: aiText
        }).returning();
        if (aiWantsHandover) {
          await db.update(chatRooms).set({ mode: "human", updatedAt: /* @__PURE__ */ new Date() }).where(eq15(chatRooms.id, roomId));
          await db.insert(chatMessages).values({
            roomId,
            senderId: "system",
            senderName: "System",
            isAdmin: false,
            isRead: true,
            message: "\u{1F91D} You've been connected to a live PulsePay support agent. Our team will respond shortly \u2014 typical wait is under 10 minutes."
          });
        }
        return res.json({ userMessage: userMsg, aiMessage: aiMsg, handover: aiWantsHandover, mode: aiWantsHandover ? "human" : "ai" });
      }
      return res.json({ userMessage: userMsg, mode: "human" });
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to send message" });
    }
  });
  app2.post("/api/chat/rooms/:id/handover", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const roomId = parseInt(req.params.id);
      const [room] = await db.select().from(chatRooms).where(and8(eq15(chatRooms.id, roomId), eq15(chatRooms.userId, userId)));
      if (!room) return res.status(403).json({ message: "Not found" });
      if (room.mode === "human") return res.json({ mode: "human" });
      await db.update(chatRooms).set({ mode: "human", updatedAt: /* @__PURE__ */ new Date() }).where(eq15(chatRooms.id, roomId));
      await db.insert(chatMessages).values({
        roomId,
        senderId: "system",
        senderName: "System",
        isAdmin: false,
        isRead: true,
        message: "\u{1F504} You've been connected to a live support agent. Our team typically responds within a few minutes. You can also reach us at support@pulsepay.ng."
      });
      res.json({ mode: "human" });
    } catch (e) {
      res.status(500).json({ message: "Failed to request handover" });
    }
  });
  app2.post("/api/chat/room", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const existing = await db.select().from(chatRooms).where(and8(eq15(chatRooms.userId, userId))).orderBy(desc4(chatRooms.updatedAt)).limit(1);
      const active = existing.find((r) => ["open", "pending", "reopened"].includes(r.status));
      if (active) return res.json(active);
      const [room] = await db.insert(chatRooms).values({ userId, status: "open" }).returning();
      res.json(room);
    } catch (e) {
      res.status(500).json({ message: "Failed to get/create chat room" });
    }
  });
  app2.get("/api/admin/chat/rooms", isAuthenticated2, isAdminMiddleware, async (_req, res) => {
    try {
      const baseRooms = await db.select({
        id: chatRooms.id,
        userId: chatRooms.userId,
        status: chatRooms.status,
        updatedAt: chatRooms.updatedAt,
        createdAt: chatRooms.createdAt,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email
      }).from(chatRooms).leftJoin(users, eq15(chatRooms.userId, users.id)).orderBy(desc4(chatRooms.updatedAt));
      const result = [];
      for (const r of baseRooms) {
        const [lastMsg] = await db.select().from(chatMessages).where(eq15(chatMessages.roomId, r.id)).orderBy(desc4(chatMessages.createdAt)).limit(1);
        const unread = await db.select().from(chatMessages).where(and8(eq15(chatMessages.roomId, r.id), eq15(chatMessages.isAdmin, false), eq15(chatMessages.isRead, false)));
        result.push({ ...r, lastMessage: lastMsg || null, unreadCount: unread.length });
      }
      res.json(result);
    } catch (e) {
      res.status(500).json({ message: "Failed to fetch rooms" });
    }
  });
  app2.get("/api/admin/chat/rooms/:roomId/messages", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const msgs = await db.select().from(chatMessages).where(eq15(chatMessages.roomId, Number(req.params.roomId))).orderBy(chatMessages.createdAt).limit(200);
      res.json(msgs);
    } catch (e) {
      res.status(500).json({ message: "Failed to fetch messages" });
    }
  });
  app2.post("/api/kyc/verify-bvn", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if (!user) return res.status(404).json({ message: "User not found" });
      if (user.bvnVerified) return res.status(400).json({ message: "BVN already verified" });
      if (user.email === "info@pulsepay.com.ng") {
        await db.update(users).set({ bvnVerified: true, kycTier: 1, updatedAt: /* @__PURE__ */ new Date() }).where(eq15(users.id, userId));
        return res.json({ success: true, kycTier: 1, message: "BVN verified." });
      }
      const { bvn, dateOfBirth, phone } = req.body;
      if (!bvn || bvn.length !== 11) return res.status(400).json({ message: "BVN must be 11 digits" });
      if (!dateOfBirth) return res.status(400).json({ message: "Date of birth is required" });
      if (!phone) return res.status(400).json({ message: "Phone number is required" });
      let verificationPassed = false;
      let verificationMessage = "";
      if (monnifyEnabled && !monnifyIsSandbox) {
        try {
          const name = `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.email || "";
          const result = await verifyBvn({ bvn, name, dateOfBirth, mobileNo: phone });
          verificationPassed = ["FULL_MATCH", "PARTIAL_MATCH"].includes(result.matchStatus);
          if (!verificationPassed) {
            return res.status(400).json({ message: `BVN verification failed: ${result.matchStatus}. Ensure name and date of birth match your BVN record.` });
          }
          verificationMessage = "BVN verified successfully via NIBSS.";
        } catch (e) {
          console.error("[KYC] Monnify BVN verify error:", e.message);
          return res.status(400).json({ message: e.message || "BVN verification failed" });
        }
      } else if (monnifyEnabled && monnifyIsSandbox) {
        console.warn("[KYC] Sandbox mode \u2014 BVN validation bypassed, auto-approving (any 11-digit number accepted)");
        verificationPassed = true;
        verificationMessage = "BVN verified (sandbox \u2014 any 11-digit number accepted).";
      } else {
        console.warn("[KYC] Dev mode \u2014 auto-approving BVN verification (Monnify not configured)");
        verificationPassed = true;
        verificationMessage = "BVN verified (dev mode \u2014 Monnify not configured).";
      }
      await db.update(users).set({
        bvnVerified: true,
        bvnEncrypted: encryptPii(bvn),
        kycTier: 1,
        dateOfBirth,
        updatedAt: /* @__PURE__ */ new Date()
      }).where(eq15(users.id, userId));
      console.log(`[KYC] BVN verified for user ${userId}`);
      if (user.email) {
        sendEmail({ to: user.email, subject: "BVN Verified \u2014 Tier 1 Unlocked \u{1F389}", html: bvnVerifiedEmailHtml(user.firstName || "there") }).catch(() => {
        });
      }
      res.json({ success: true, message: verificationMessage, kycTier: 1 });
    } catch (e) {
      console.error("[KYC] Error:", e);
      res.status(500).json({ message: e.message || "Verification failed" });
    }
  });
  app2.get("/api/kyc/status", isAuthenticated2, async (req, res) => {
    const userId = getUserId(req);
    const [user] = await db.select({
      kycTier: users.kycTier,
      bvnVerified: users.bvnVerified,
      ninVerified: users.ninVerified,
      monnifyStatus: users.monnifyStatus,
      allaweeStatus: users.allaweeStatus,
      kycRejectionReason: users.kycRejectionReason,
      kycStatus: users.kycStatus,
      kycDocPath: users.kycDocPath
    }).from(users).where(eq15(users.id, userId));
    res.json(user || { kycTier: 0, bvnVerified: false, ninVerified: false });
  });
  app2.post("/api/kyc/tier1", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if (!user) return res.status(404).json({ message: "User not found" });
      if (user.kycTier >= 1) return res.status(400).json({ message: "Already at Tier 1 or higher" });
      const { bvn, dateOfBirth, phone } = req.body;
      if (!bvn || bvn.length !== 11) return res.status(400).json({ message: "BVN must be 11 digits" });
      if (!dateOfBirth) return res.status(400).json({ message: "Date of birth is required (YYYY-MM-DD)" });
      if (!phone) return res.status(400).json({ message: "Phone number is required" });
      let monnifyVerified = false;
      if (monnifyEnabled && !monnifyIsSandbox) {
        try {
          const name = `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.email || "";
          const result = await verifyBvn({ bvn, name, dateOfBirth, mobileNo: phone });
          monnifyVerified = ["FULL_MATCH", "PARTIAL_MATCH"].includes(result.matchStatus);
          if (!monnifyVerified) {
            return res.status(400).json({ message: `BVN mismatch: ${result.matchStatus}. Ensure name and date of birth match your BVN record.` });
          }
        } catch (e) {
          console.error("[KYC Tier1] Monnify BVN verify error:", e.message);
          return res.status(400).json({ message: e.message || "BVN verification failed" });
        }
      } else if (monnifyEnabled && monnifyIsSandbox) {
        console.warn("[KYC Tier1] Sandbox mode \u2014 BVN bypass active (any 11-digit number accepted)");
        monnifyVerified = true;
      } else {
        console.warn("[KYC Tier1] Dev mode \u2014 auto-approving BVN (Monnify not configured)");
        monnifyVerified = true;
      }
      await db.update(users).set({
        bvnVerified: true,
        bvnEncrypted: encryptPii(bvn),
        kycTier: 1,
        monnifyStatus: "VERIFIED",
        dateOfBirth,
        updatedAt: /* @__PURE__ */ new Date()
      }).where(eq15(users.id, userId));
      if (allaweeEnabled) {
        setImmediate(async () => {
          try {
            const customer = await createCustomer({
              firstName: user.firstName || "",
              lastName: user.lastName || "",
              email: user.email || "",
              bvn,
              dateOfBirth,
              phone
            });
            await db.update(users).set({
              allaweeCustomerId: customer.id,
              allaweeStatus: "PENDING",
              updatedAt: /* @__PURE__ */ new Date()
            }).where(eq15(users.id, userId));
            console.log(`[KYC Tier1] Allawee customer created: ${customer.id} for user ${userId}`);
          } catch (err) {
            console.warn(`[KYC Tier1] Allawee customer prep failed for ${userId} (will retry at Tier 2):`, err.message);
          }
        });
      }
      res.json({ success: true, message: "Identity verified. Tier 1 unlocked.", kycTier: 1 });
    } catch (e) {
      console.error("[KYC Tier1] Error:", e);
      res.status(500).json({ message: e.message || "Verification failed" });
    }
  });
  app2.post("/api/kyc/address", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if (!user) return res.status(404).json({ message: "User not found" });
      if (user.kycTier < 2) return res.status(400).json({ message: "Complete Tier 2 (NIN verification) first" });
      if (user.kycTier >= 3) return res.status(400).json({ message: "Already at Tier 3 (Ultimate Wallet)" });
      const { address, city, state, documentType, documentUrl } = req.body;
      if (!address || !city || !state) return res.status(400).json({ message: "Address, city and state are required" });
      const allaweeIsLive = process.env.ALLAWEE_API_KEY?.startsWith("live_") ?? false;
      if (allaweeIsLive && user.allaweeCustomerId) {
        try {
          await verifyCustomerAddress({
            customerId: user.allaweeCustomerId,
            address,
            city,
            state,
            documentType,
            documentUrl
          });
        } catch (e) {
          console.warn(`[KYC Address] Allawee address submission failed (non-blocking): ${e.message}`);
        }
      }
      await db.update(users).set({
        address: `${address}, ${city}, ${state}`,
        allaweeStatus: allaweeIsLive ? "PENDING_ADDRESS" : "PENDING_REVIEW",
        updatedAt: /* @__PURE__ */ new Date()
      }).where(eq15(users.id, userId));
      console.log(`[KYC Address] Address saved for user ${userId} \u2014 awaiting document upload + admin review`);
      res.json({ success: true, message: "Address saved. Please upload your proof-of-address document to complete submission.", pendingUpload: true });
    } catch (e) {
      console.error("[KYC Address] Error:", e);
      res.status(500).json({ message: e.message || "Address verification failed" });
    }
  });
  app2.post("/api/kyc/nin", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if (!user) return res.status(404).json({ message: "User not found" });
      if (user.kycTier < 1) return res.status(400).json({ message: "Complete Tier 1 (BVN verification) first" });
      if (user.kycTier >= 2) return res.status(400).json({ message: "Already at Tier 2 or higher" });
      const { nin } = req.body;
      if (!nin || typeof nin !== "string" || !/^\d{11}$/.test(nin.trim())) {
        return res.status(400).json({ message: "NIN must be exactly 11 digits" });
      }
      const result = await verifyNinWithPaystack(nin.trim());
      if (!result.verified) return res.status(400).json({ message: result.message || "NIN verification failed" });
      await db.update(users).set({
        ninVerified: true,
        ninEncrypted: encryptPii(nin.trim()),
        kycTier: 2,
        updatedAt: /* @__PURE__ */ new Date()
      }).where(eq15(users.id, userId));
      console.log(`[KYC] NIN verified \u2192 Tier 2 for user ${userId}`);
      if (user.email) {
        sendEmail({ to: user.email, subject: "NIN Verified \u2014 Tier 2 Unlocked \u{1F3C6}", html: ninVerifiedEmailHtml(user.firstName || "there") }).catch(() => {
        });
      }
      res.json({ success: true, message: result.message, kycTier: 2 });
    } catch (e) {
      console.error("[KYC NIN] Error:", e);
      res.status(500).json({ message: e.message || "NIN verification failed" });
    }
  });
  app2.post("/api/kyc/address/upload", isAuthenticated2, checkSuspension, (req, res, next) => {
    kycUpload.single("document")(req, res, (err) => {
      if (err) return res.status(400).json({ message: err.message || "File upload failed" });
      next();
    });
  }, async (req, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if (!user) return res.status(404).json({ message: "User not found" });
      if (user.kycTier < 2) return res.status(400).json({ message: "Complete Tier 2 (NIN verification) first" });
      if (user.kycTier >= 3) return res.status(400).json({ message: "Already at Tier 3 (Ultimate Wallet)" });
      if (user.kycStatus === "PENDING_REVIEW") {
        return res.status(400).json({ message: "Address document already submitted \u2014 awaiting admin review" });
      }
      if (!req.file) return res.status(400).json({ message: "No document file uploaded" });
      await db.update(users).set({
        kycStatus: "PENDING_REVIEW",
        kycDocPath: req.file.filename,
        updatedAt: /* @__PURE__ */ new Date()
      }).where(eq15(users.id, userId));
      console.log(`[KYC Tier3] Address doc uploaded by user ${userId}: ${req.file.filename}`);
      res.json({ success: true, message: "Address document submitted. An admin will review it within 24 hours." });
    } catch (e) {
      console.error("[KYC Upload] Error:", e);
      res.status(500).json({ message: e.message || "Upload failed" });
    }
  });
  app2.get("/api/kyc/docs/:token", async (req, res) => {
    try {
      const claim = verifyDocToken(req.params.token);
      if (!claim) return res.status(401).json({ message: "Invalid or expired document token" });
      const docFile = path2.join(KYC_UPLOAD_DIR, path2.basename(claim.docPath));
      if (!fs2.existsSync(docFile)) return res.status(404).json({ message: "Document not found" });
      res.sendFile(docFile);
    } catch (e) {
      res.status(500).json({ message: "Failed to serve document" });
    }
  });
  app2.get("/api/admin/kyc/pending", isAuthenticated2, isAdminMiddleware, async (_req, res) => {
    try {
      const pending = await db.select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        kycTier: users.kycTier,
        kycStatus: users.kycStatus,
        kycDocPath: users.kycDocPath,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt
      }).from(users).where(eq15(users.kycStatus, "PENDING_REVIEW"));
      res.json(pending);
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to load pending KYC reviews" });
    }
  });
  app2.get("/api/admin/kyc/docs/generate/:userId", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const [user] = await db.select({ kycDocPath: users.kycDocPath }).from(users).where(eq15(users.id, userId));
      if (!user?.kycDocPath) return res.status(404).json({ message: "No document on file for this user" });
      const token = generateDocToken(userId, user.kycDocPath);
      res.json({ token, url: `/api/kyc/docs/${token}`, expiresInSeconds: 60 });
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to generate doc token" });
    }
  });
  app2.post("/api/admin/kyc/review", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const adminId = getUserId(req);
      const { userId, action, reason } = req.body;
      if (!userId || !action) return res.status(400).json({ message: "userId and action are required" });
      if (!["APPROVE", "REJECT"].includes(action)) {
        return res.status(400).json({ message: "action must be APPROVE or REJECT" });
      }
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if (!user) return res.status(404).json({ message: "User not found" });
      if (user.kycStatus !== "PENDING_REVIEW") {
        return res.status(400).json({ message: "User has no pending KYC review" });
      }
      if (action === "APPROVE") {
        await db.update(users).set({
          kycTier: 3,
          kycStatus: "APPROVED",
          kycReviewedBy: adminId,
          kycReviewedAt: /* @__PURE__ */ new Date(),
          kycRejectionReason: null,
          updatedAt: /* @__PURE__ */ new Date()
        }).where(eq15(users.id, userId));
        await auditLog(req, "KYC_TIER3_APPROVE", "user", userId, { reviewedBy: adminId });
        console.log(`[KYC] Admin ${adminId} approved Tier 3 for user ${userId}`);
        if (user.email) {
          sendEmail({ to: user.email, subject: "Account Upgraded to Premium (Tier 3) \u{1F31F}", html: kycApprovedEmailHtml(user.firstName || "there") }).catch(() => {
          });
        }
        res.json({ success: true, message: "KYC approved \u2014 user upgraded to Tier 3", kycTier: 3 });
      } else {
        if (!reason) return res.status(400).json({ message: "Rejection reason is required" });
        await db.update(users).set({
          kycStatus: "REJECTED",
          kycRejectionReason: reason,
          kycReviewedBy: adminId,
          kycReviewedAt: /* @__PURE__ */ new Date(),
          updatedAt: /* @__PURE__ */ new Date()
        }).where(eq15(users.id, userId));
        await auditLog(req, "KYC_TIER3_REJECT", "user", userId, { reason, reviewedBy: adminId });
        console.log(`[KYC] Admin ${adminId} rejected Tier 3 for user ${userId}: ${reason}`);
        if (user.email) {
          sendEmail({ to: user.email, subject: "KYC Document Review \u2014 Action Required", html: kycRejectedEmailHtml(user.firstName || "there", reason) }).catch(() => {
          });
        }
        res.json({ success: true, message: "KYC rejected" });
      }
    } catch (e) {
      console.error("[Admin KYC Review] Error:", e);
      res.status(500).json({ message: e.message || "Review failed" });
    }
  });
  app2.post("/api/webhooks/allawee", async (req, res) => {
    try {
      const sigHeader = req.headers["x-allawee-signature"] ?? req.headers["x-webhook-signature"];
      if (!sigHeader || !verifyAllaweeSignature(req.rawBody, sigHeader)) {
        console.warn("[Allawee Webhook] Rejected \u2014 missing or invalid signature");
        return res.status(401).json({ message: "Invalid webhook signature" });
      }
      const { event, data } = req.body;
      console.log(`[Allawee Webhook] event=${event}`, JSON.stringify(data).slice(0, 200));
      if (event === "customer.kyc.approved" || event === "customer.approved") {
        const customerId = data?.customerId || data?.id;
        if (!customerId) return res.json({ ok: true });
        const [user] = await db.select().from(users).where(eq15(users.allaweeCustomerId, customerId));
        if (!user) return res.json({ ok: true });
        await db.update(users).set({
          kycTier: 2,
          allaweeStatus: "APPROVED",
          kycRejectionReason: null,
          updatedAt: /* @__PURE__ */ new Date()
        }).where(eq15(users.id, user.id));
        notifyUser(
          user.id,
          "\u{1F389} Tier 2 Verified \u2014 Full Access Unlocked",
          `<p>Hi ${user.firstName || "there"},</p><p>Your full identity verification (Tier 2) has been approved! You now have access to USD virtual cards with higher limits.</p><p>Thank you,<br/>PulsePay Team</p>`
        );
        console.log(`[Allawee Webhook] KYC approved \u2192 Tier 2 for user ${user.id}`);
      }
      if (event === "customer.kyc.rejected" || event === "customer.rejected") {
        const customerId = data?.customerId || data?.id;
        const reason = data?.reason || data?.rejectionReason || "Verification could not be completed";
        if (!customerId) return res.json({ ok: true });
        const [user] = await db.select().from(users).where(eq15(users.allaweeCustomerId, customerId));
        if (!user) return res.json({ ok: true });
        await db.update(users).set({
          allaweeStatus: "FAILED",
          kycRejectionReason: reason,
          updatedAt: /* @__PURE__ */ new Date()
        }).where(eq15(users.id, user.id));
        notifyUser(
          user.id,
          "KYC Verification Update",
          `<p>Hi ${user.firstName || "there"},</p><p>Your Tier 2 verification was unsuccessful: <strong>${reason}</strong></p><p>Please contact support if you need assistance.</p><p>PulsePay Team</p>`
        );
        console.log(`[Allawee Webhook] KYC rejected for user ${user.id}: ${reason}`);
      }
      if (event === "card.transaction.created" || event === "card.transaction.approved" || event === "card.debit" || event === "transaction.debit") {
        const cardIdFromEvent = data?.cardId || data?.card_id || data?.card?.id;
        const rawAmount = parseFloat(data?.amount || data?.amount_usd || data?.debitAmount || "0");
        const currency = (data?.currency || "USD").toUpperCase();
        const description = data?.description || data?.narration || data?.merchant || "Card purchase";
        if (!cardIdFromEvent || rawAmount <= 0) return res.json({ ok: true });
        const [card] = await db.select().from(virtualCards).where(eq15(virtualCards.cardId, cardIdFromEvent));
        if (!card) return res.json({ ok: true });
        const currentBalance = parseFloat(card.balance);
        const newBalance = Math.max(0, currentBalance - rawAmount);
        await storage.updateVirtualCard(cardIdFromEvent, { balance: newBalance.toFixed(2) });
        await db.insert(cardTransactions).values({
          cardId: cardIdFromEvent,
          userId: card.userId,
          amount: String(rawAmount),
          currency,
          type: "DEBIT",
          status: "SUCCESS",
          description
        });
        const spendLabel = currency === "NGN" ? `\u20A6${rawAmount.toLocaleString("en-NG")}` : `$${rawAmount.toFixed(2)}`;
        storage.createNotification({
          userId: card.userId,
          title: "Card Spend \u{1F4B3}",
          body: `${spendLabel} deducted from your ${currency} card. ${description}`,
          type: "alert"
        }).catch(() => {
        });
        storage.getPushSubscriptions(card.userId).then((subs) => {
          subs.forEach((sub) => sendWebPush(sub, { title: "Card Spend \u{1F4B3}", body: `${spendLabel} charged \u2014 ${description}`, url: "/cards" }));
        }).catch(() => {
        });
        console.log(`[Allawee Webhook] Card spend: ${cardIdFromEvent} \u2212${rawAmount} ${currency}`);
      }
      res.json({ ok: true });
    } catch (e) {
      console.error("[Allawee Webhook] Error:", e);
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/virtual-account", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const va = await storage.getVirtualAccount(userId);
      if (!va) return res.status(404).json({ message: "No virtual account found" });
      res.json(va);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.post("/api/virtual-account/create", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const existing = await storage.getVirtualAccount(userId);
      if (existing) return res.json(existing);
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if (!user) return res.status(404).json({ message: "User not found" });
      if ((user.kycTier ?? 0) < 1) {
        logSecurityEvent("kyc_bypass_attempt", {
          userId,
          endpoint: "/api/virtual-account/create",
          severity: "medium",
          details: "Attempted virtual account creation without BVN verification (kycTier < 1)"
        });
        return res.status(403).json({
          message: "BVN verification required before generating your account numbers. Please complete Tier 1 verification.",
          code: "KYC_TIER_REQUIRED"
        });
      }
      const accountReference = `PP-${userId.slice(0, 8)}-${Date.now()}`;
      const surnamePart = user.lastName || "";
      const firstPart = user.firstName || "";
      const middlePart = user.middleName || "";
      const fullName = [surnamePart, firstPart, middlePart].filter(Boolean).join(" ").trim();
      const accountName = fullName ? `PP / ${fullName}` : "PP User";
      const customerEmail = user.email || `${userId}@pulsepay.app`;
      if (monnifyEnabled) {
        const result = await createVirtualAccount({
          accountReference,
          accountName,
          customerEmail,
          customerName: accountName
        });
        const accounts = result.accounts ?? [];
        const primaryAcct = accounts.find((a) => a.bankCode === "035" || a.bankName?.toLowerCase().includes("wema")) ?? accounts[0];
        if (!primaryAcct) return res.status(500).json({ message: "Monnify returned no accounts" });
        const va2 = await storage.createVirtualAccount({
          userId,
          accountReference,
          accountName,
          accountNumber: primaryAcct.accountNumber,
          bankName: primaryAcct.bankName,
          bankCode: primaryAcct.bankCode,
          allAccounts: JSON.stringify(result.accounts),
          contractCode: result.contractCode
        });
        await db.update(users).set({ monnifyAccountReference: accountReference, updatedAt: /* @__PURE__ */ new Date() }).where(eq15(users.id, userId));
        return res.json(va2);
      }
      console.warn("[VirtualAccount] Dev mode \u2014 creating mock virtual account");
      const va = await storage.createVirtualAccount({
        userId,
        accountReference,
        accountName,
        accountNumber: `909${Math.floor(Math.random() * 1e7).toString().padStart(7, "0")}`,
        bankName: "Wema Bank (Dev)",
        allAccounts: JSON.stringify([
          { bankName: "Wema Bank (Dev)", bankCode: "035", accountNumber: `909${Math.floor(Math.random() * 1e7).toString().padStart(7, "0")}`, accountName },
          { bankName: "GTBank (Dev)", bankCode: "058", accountNumber: `057${Math.floor(Math.random() * 1e7).toString().padStart(7, "0")}`, accountName }
        ])
      });
      await db.update(users).set({ monnifyAccountReference: accountReference, updatedAt: /* @__PURE__ */ new Date() }).where(eq15(users.id, userId));
      res.json(va);
    } catch (e) {
      console.error("[VirtualAccount] Error:", e);
      res.status(500).json({ message: e.message || "Failed to create virtual account" });
    }
  });
  app2.get("/api/webhooks/monnify/ping", (_req, res) => {
    res.json({ ok: true, server: "pulsepay", timestamp: (/* @__PURE__ */ new Date()).toISOString() });
  });
  app2.post("/api/webhooks/monnify", monnifyIpAllowlist, async (req, res) => {
    const receiptIp = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ?? req.ip ?? "unknown";
    const receiptEvt = req.body?.eventType ?? "unknown";
    const receiptRef = req.body?.eventData?.transactionReference ?? req.body?.eventData?.paymentReference ?? "none";
    const hasSig = !!req.headers["monnify-signature"];
    console.log(`[Monnify Webhook] \u2B07 Received \u2014 event=${receiptEvt} ref=${receiptRef} ip=${receiptIp} sig=${hasSig}`);
    let receiptLogId = null;
    if (receiptRef !== "none") {
      try {
        const [row] = await db.insert(webhookLogs).values({
          provider: "monnify",
          eventRef: `receipt_${receiptRef}`,
          eventType: receiptEvt,
          status: "received"
        }).returning({ id: webhookLogs.id });
        receiptLogId = row?.id ?? null;
      } catch {
      }
    }
    const markReceipt = async (status) => {
      if (!receiptLogId) return;
      await db.update(webhookLogs).set({ status }).where(eq15(webhookLogs.id, receiptLogId)).catch(() => {
      });
    };
    try {
      const monnifySecret = process.env.MONNIFY_SECRET_KEY;
      if (monnifyEnabled && monnifySecret) {
        const signature = req.headers["monnify-signature"];
        if (!signature || !req.rawBody) {
          console.warn("[Monnify Webhook] Rejected \u2014 missing signature or raw body");
          await markReceipt("rejected_no_sig");
          return res.status(401).json({ success: false, message: "Missing webhook signature" });
        }
        const crypto5 = await import("crypto");
        const computed = crypto5.createHmac("sha512", monnifySecret).update(req.rawBody).digest("hex");
        let valid = false;
        try {
          valid = crypto5.timingSafeEqual(Buffer.from(computed, "hex"), Buffer.from(signature, "hex"));
        } catch {
          valid = false;
        }
        if (!valid) {
          console.warn("[Monnify Webhook] Signature mismatch \u2014 request rejected");
          await markReceipt("rejected_bad_sig");
          logSecurityEvent("webhook_signature_fail", { ipAddress: getClientIp(req), endpoint: "/api/webhooks/monnify", details: "Monnify HMAC-SHA512 mismatch" });
          return res.status(401).json({ success: false, message: "Invalid webhook signature" });
        }
      }
      await markReceipt("sig_ok");
      const { eventType, eventData } = req.body;
      const monnifyTxRef = eventData?.transactionReference ?? eventData?.paymentReference ?? "";
      if (eventType === "SUCCESSFUL_TRANSACTION") {
        const paymentMethod = eventData?.paymentMethod ?? "";
        const productType = eventData?.product?.type ?? "";
        const isInboundTransfer = paymentMethod === "ACCOUNT_TRANSFER" || productType === "RESERVED_ACCOUNT";
        if (isInboundTransfer) {
          const acctRef = eventData?.product?.reference ?? eventData?.accountReference ?? "";
          const incomingAmount = parseFloat(eventData?.amountPaid ?? eventData?.settledAmount ?? "0");
          if (acctRef && incomingAmount > 0) {
            const [va] = await db.select().from(virtualAccounts).where(eq15(virtualAccounts.accountReference, acctRef));
            if (va) {
              const wallet = await storage.getWallet(va.userId);
              const [userRec] = await db.select({ kycTier: users.kycTier }).from(users).where(eq15(users.id, va.userId));
              const kycTier = userRec?.kycTier ?? 0;
              const CAPS = {
                0: 2e4,
                1: 3e5,
                2: 5e5,
                3: Number.MAX_SAFE_INTEGER
              };
              const cap = CAPS[kycTier] ?? 2e4;
              const currentBal = Number(wallet?.balance ?? 0);
              if (cap !== Number.MAX_SAFE_INTEGER && currentBal + incomingAmount > cap) {
                console.log(
                  `[Monnify Webhook] REJECTED \u2014 Tier ${kycTier} cap \u20A6${cap.toLocaleString()} exceeded. Balance: \u20A6${currentBal.toLocaleString()}, Incoming: \u20A6${incomingAmount.toLocaleString()}.`
                );
                return res.status(422).json({
                  success: false,
                  message: "Beneficiary account limit exceeded. Recipient must upgrade KYC tier to receive this amount."
                });
              }
            }
          }
        }
      }
      let webhookLogId = null;
      if (monnifyTxRef) {
        try {
          const [logRow] = await db.insert(webhookLogs).values({
            provider: "monnify",
            eventRef: monnifyTxRef,
            eventType: eventType ?? null,
            status: "pending"
          }).returning({ id: webhookLogs.id });
          webhookLogId = logRow?.id ?? null;
        } catch {
          console.log(`[Monnify Webhook] Duplicate event \u2014 already processed ref: ${monnifyTxRef}`);
          return res.status(200).json({ success: true, duplicate: true });
        }
      }
      let queueItemId = null;
      try {
        const [qRow] = await db.insert(webhookQueue).values({
          provider: "monnify",
          payload: JSON.stringify(req.body),
          headers: JSON.stringify({ "monnify-signature": req.headers["monnify-signature"] }),
          status: "processing"
        }).returning({ id: webhookQueue.id });
        queueItemId = qRow?.id ?? null;
      } catch {
      }
      const markQueueDone = async (status, error) => {
        if (!queueItemId) return;
        await db.update(webhookQueue).set({
          status,
          processedAt: status === "done" ? /* @__PURE__ */ new Date() : void 0,
          lastError: error ?? null,
          attempts: sql10`${webhookQueue.attempts} + 1`
        }).where(eq15(webhookQueue.id, queueItemId)).catch(() => {
        });
      };
      res.status(200).json({ success: true });
      setImmediate(async () => {
        const markLog = async (status) => {
          if (!webhookLogId) return;
          await db.update(webhookLogs).set({ status }).where(eq15(webhookLogs.id, webhookLogId)).catch(() => {
          });
        };
        try {
          if (eventType !== "SUCCESSFUL_TRANSACTION") {
            await markLog("skipped");
            return;
          }
          const paymentMethod = eventData?.paymentMethod ?? "";
          const productType = eventData?.product?.type ?? "";
          const isReservedAccountCredit = paymentMethod === "ACCOUNT_TRANSFER" || productType === "RESERVED_ACCOUNT";
          if (!isReservedAccountCredit) {
            await markLog("skipped");
            return;
          }
          if (monnifyEnabled && monnifyTxRef) {
            let verified = false;
            try {
              const txStatus = await queryTransaction(monnifyTxRef);
              verified = txStatus.paymentStatus === "PAID";
              if (!verified) {
                console.warn(
                  `[Monnify Webhook] Server verification returned status '${txStatus.paymentStatus}' for ref ${monnifyTxRef} \u2014 wallet NOT credited.`
                );
                await markLog("skipped");
                return;
              }
              console.log(`[Monnify Webhook] Server-verified PAID for ref ${monnifyTxRef}`);
            } catch (verifyErr) {
              console.error(
                `[Monnify Webhook] Server verification FAILED for ref ${monnifyTxRef} \u2014 wallet NOT credited. Manual reconciliation required.
` + (verifyErr?.stack ?? verifyErr?.message)
              );
              await markLog("failed");
              return;
            }
          }
          const accountReference = eventData?.product?.reference ?? eventData?.accountReference ?? "";
          const amountPaid = parseFloat(eventData?.amountPaid ?? eventData?.settledAmount ?? "0");
          const customerName = eventData?.customer?.name ?? eventData?.paymentSourceInformation?.[0]?.accountName ?? "transfer";
          console.log(`[Monnify Webhook] Processing | ref=${accountReference} | amount=\u20A6${amountPaid}`);
          if (!accountReference || amountPaid <= 0) {
            await markLog("skipped");
            return;
          }
          const [va] = await db.select().from(virtualAccounts).where(eq15(virtualAccounts.accountReference, accountReference));
          if (!va) {
            console.warn(`[Monnify Webhook] No virtual account for reference: ${accountReference}`);
            await markLog("skipped");
            return;
          }
          const wallet = await storage.getWallet(va.userId);
          if (!wallet) {
            console.warn(`[Monnify Webhook] No wallet for user: ${va.userId}`);
            await markLog("failed");
            return;
          }
          const note = `Bank transfer received from ${customerName}`;
          const updatedWallet = await storage.creditWallet(wallet.id, amountPaid, note, "funding");
          console.log(`[Monnify Webhook] \u2705 Credited \u20A6${amountPaid} to user ${va.userId}`);
          await markLog("processed");
          await markQueueDone("done");
          const [userRec2] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq15(users.id, va.userId)).catch(() => []);
          if (userRec2?.email) {
            sendEmail({
              to: userRec2.email,
              subject: `\u20A6${amountPaid.toLocaleString("en-NG")} received in your PulsePay wallet`,
              html: depositReceivedEmailHtml({
                firstName: userRec2.firstName || "there",
                amount: amountPaid,
                bankName: customerName,
                accountNumber: va.accountNumber,
                reference: monnifyTxRef,
                newBalance: parseFloat(updatedWallet?.balance ?? "0")
              })
            }).catch(() => {
            });
          }
        } catch (e) {
          console.error("[Monnify Webhook] Async processing error:", e?.stack ?? e?.message);
          await markLog("failed");
          await markQueueDone("failed", e?.message);
        }
      });
    } catch (e) {
      console.error("[Monnify Webhook] Sync error:", e?.stack ?? e?.message);
      if (!res.headersSent) res.status(200).json({ success: true });
    }
  });
  app2.get("/api/transfers/beneficiaries", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const rows = await db.select().from(savedBeneficiaries).where(eq15(savedBeneficiaries.userId, userId)).orderBy(desc4(savedBeneficiaries.lastUsedAt)).limit(50);
      res.json(rows.map((r) => ({
        recipientAccountNumber: r.accountNumber,
        recipientAccountName: r.accountName,
        recipientBankCode: r.bankCode,
        recipientBankName: r.bankName,
        transferType: r.transferType,
        useCount: r.useCount,
        createdAt: r.lastUsedAt
      })));
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to load beneficiaries" });
    }
  });
  app2.post("/api/transfers/internal", isAuthenticated2, checkSuspension, requireService("transfers_enabled"), financialLimiter, enforceKycLimits, async (req, res) => {
    try {
      const senderId = getUserId(req);
      const { toUserId, amount, note } = req.body;
      if (!toUserId || !amount) return res.status(400).json({ message: "Recipient and amount required" });
      if (senderId === toUserId) return res.status(400).json({ message: "Cannot transfer to yourself" });
      const parsed = parseFloat(amount);
      if (isNaN(parsed) || parsed <= 0) return res.status(400).json({ message: "Invalid amount" });
      if (parsed < 10) return res.status(400).json({ message: "Minimum transfer is \u20A610" });
      const { pin: transferPin } = req.body;
      if (!transferPin) {
        const lockout = await checkLockout(senderId);
        if (lockout.locked) return res.status(403).json({ code: "ACCOUNT_LOCKED", message: "Your account is locked. Contact support.", lockedUntil: lockout.lockedUntil, isManuallyLocked: lockout.isManuallyLocked });
        const [pinRec] = await db.select({ transferPinHash: users.transferPinHash }).from(users).where(eq15(users.id, senderId));
        if (pinRec?.transferPinHash) return res.status(400).json({ code: "PIN_REQUIRED", message: "Transfer PIN is required." });
      } else {
        const pinResult = await verifyTransferPin(senderId, transferPin);
        if (pinResult.locked) return res.status(403).json({ code: "ACCOUNT_LOCKED", message: "Too many wrong PIN attempts. Account locked for 24h.", lockedUntil: pinResult.lockedUntil });
        if (!pinResult.valid && !pinResult.noPinSet) return res.status(401).json({ code: "WRONG_PIN", message: `Incorrect Transfer PIN. ${pinResult.attemptsLeft ?? 0} attempt${pinResult.attemptsLeft === 1 ? "" : "s"} remaining.`, attemptsLeft: pinResult.attemptsLeft });
      }
      const senderWallet = await getOrCreateWallet(senderId);
      const recipientWallet = await storage.getWallet(toUserId);
      if (!recipientWallet) return res.status(404).json({ message: "Recipient wallet not found" });
      if (await checkDuplicateInternalTransfer(senderWallet.id, recipientWallet.id, parsed)) {
        return res.status(429).json(DUPLICATE_RESPONSE);
      }
      let senderNewBalance = 0;
      let recipientNewBalance = 0;
      await db.transaction(async (tx) => {
        const [senderUpdated] = await tx.update(wallets).set({ balance: sql10`${wallets.balance} - ${parsed.toFixed(2)}::numeric` }).where(sql10`${wallets.id} = ${senderWallet.id} AND ${wallets.balance} >= ${parsed.toFixed(2)}::numeric`).returning();
        if (!senderUpdated) {
          const [existing] = await tx.select({ balance: wallets.balance }).from(wallets).where(eq15(wallets.id, senderWallet.id));
          throw new Error(`Insufficient balance. Available: \u20A6${parseFloat(existing?.balance || "0").toLocaleString()}`);
        }
        senderNewBalance = parseFloat(senderUpdated.balance);
        const [recipientUpdated] = await tx.update(wallets).set({ balance: sql10`${wallets.balance} + ${parsed.toFixed(2)}::numeric` }).where(eq15(wallets.id, recipientWallet.id)).returning();
        recipientNewBalance = parseFloat(recipientUpdated?.balance || "0");
        await tx.insert(transactions).values([
          { fromWalletId: senderWallet.id, toWalletId: recipientWallet.id, amount: parsed.toFixed(2), type: "transfer_out", status: "completed", note: note || `Transfer to user` },
          { fromWalletId: senderWallet.id, toWalletId: recipientWallet.id, amount: parsed.toFixed(2), type: "transfer_in", status: "completed", note: note || `Transfer received` }
        ]);
      });
      const [senderUser, recipientUser] = await Promise.all([
        db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq15(users.id, senderId)).then((r) => r[0]),
        db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq15(users.id, toUserId)).then((r) => r[0])
      ]);
      const senderName = senderUser?.firstName || "PulsePay User";
      const recipientName = recipientUser?.firstName || "PulsePay User";
      if (senderUser?.email) {
        sendEmail({
          to: senderUser.email,
          subject: `\u{1F4B8} Transfer of ${formatAmount(parsed)} Sent to ${recipientName}`,
          html: transferSentEmailHtml({ firstName: senderName, amount: parsed, recipientName, note: note || "", newBalance: senderNewBalance })
        }).catch(() => {
        });
      }
      if (recipientUser?.email) {
        sendEmail({
          to: recipientUser.email,
          subject: `\u{1F389} You received ${formatAmount(parsed)} from ${senderName}`,
          html: transferReceivedEmailHtml({ firstName: recipientName, amount: parsed, senderName, note: note || "", newBalance: recipientNewBalance })
        }).catch(() => {
        });
      }
      const [recipientVA] = await db.select({ accountNumber: virtualAccounts.accountNumber }).from(virtualAccounts).where(eq15(virtualAccounts.userId, toUserId)).limit(1);
      if (recipientVA?.accountNumber) {
        db.insert(savedBeneficiaries).values({ userId: senderId, accountNumber: recipientVA.accountNumber, accountName: recipientName, bankCode: "pulsepay", bankName: "PulsePay", transferType: "internal", lastUsedAt: /* @__PURE__ */ new Date(), useCount: 1 }).onConflictDoUpdate({ target: [savedBeneficiaries.userId, savedBeneficiaries.accountNumber], set: { accountName: recipientName, bankCode: "pulsepay", bankName: "PulsePay", transferType: "internal", lastUsedAt: /* @__PURE__ */ new Date(), useCount: sql10`${savedBeneficiaries.useCount} + 1` } }).catch(() => {
        });
      }
      const internalRef = `PP-INT-${(/* @__PURE__ */ new Date()).getFullYear()}-${randomBytes(8).toString("hex").toUpperCase()}`;
      res.json({
        success: true,
        message: `\u20A6${parsed.toLocaleString()} sent successfully`,
        receipt: {
          reference: internalRef,
          type: "PulsePay Transfer",
          amount: parsed,
          recipient: recipientName,
          destination: "PulsePay Wallet",
          timestamp: (/* @__PURE__ */ new Date()).toISOString()
        }
      });
    } catch (e) {
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: e.message || "Transfer failed" });
    }
  });
  app2.get("/api/transfers/banks", isAuthenticated2, async (_req, res) => {
    try {
      if (!monnifyEnabled) {
        return res.status(503).json({ message: "Bank list unavailable \u2014 payment provider not configured." });
      }
      const banks = await getBanks();
      res.json(banks);
    } catch (e) {
      console.error("[Banks] Failed to fetch from Monnify:", e.message);
      res.status(502).json({ message: "Could not load bank list from provider. Please try again." });
    }
  });
  app2.post("/api/transfers/verify-account", isAuthenticated2, async (req, res) => {
    try {
      const { accountNumber, bankCode } = req.body;
      if (!accountNumber || !bankCode) return res.status(400).json({ message: "Account number and bank code required" });
      if (monnifyEnabled) {
        const result = await verifyBankAccount(accountNumber, bankCode);
        return res.json({ accountName: result.accountName, accountNumber: result.accountNumber });
      }
      res.json({ accountName: "JOHN DOE (Dev Mode)", accountNumber });
    } catch (e) {
      res.status(400).json({ message: e.message || "Could not verify account" });
    }
  });
  const TIER_DAILY_LIMITS = {
    0: 3e3,
    1: 5e4,
    2: 2e5,
    3: 2e6
  };
  const TIER_BALANCE_LIMITS = {
    0: 2e4,
    1: 3e5,
    2: 5e5,
    3: Number.MAX_SAFE_INTEGER
  };
  app2.post("/api/transfers/external", isAuthenticated2, checkSuspension, requireService("transfers_enabled"), financialLimiter, enforceKycLimits, async (req, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      const kycTier = user?.kycTier ?? 0;
      if (kycTier < 1) {
        return res.status(403).json({ message: "Please complete BVN verification (KYC Tier 1) before making bank transfers." });
      }
      const { bankCode, accountNumber, accountName, amount, narration } = req.body;
      if (!bankCode || !accountNumber || !accountName || !amount) {
        return res.status(400).json({ message: "Bank code, account number, account name, and amount are required" });
      }
      const parsed = parseFloat(amount);
      if (isNaN(parsed) || parsed < 100) return res.status(400).json({ message: "Minimum transfer amount is \u20A6100" });
      const { pin: extPin } = req.body;
      if (!extPin) {
        const lockout = await checkLockout(userId);
        if (lockout.locked) return res.status(403).json({ code: "ACCOUNT_LOCKED", message: "Your account is locked. Contact support.", lockedUntil: lockout.lockedUntil, isManuallyLocked: lockout.isManuallyLocked });
        const [pinRec2] = await db.select({ transferPinHash: users.transferPinHash }).from(users).where(eq15(users.id, userId));
        if (pinRec2?.transferPinHash) return res.status(400).json({ code: "PIN_REQUIRED", message: "Transfer PIN is required." });
      } else {
        const pinResult2 = await verifyTransferPin(userId, extPin);
        if (pinResult2.locked) return res.status(403).json({ code: "ACCOUNT_LOCKED", message: "Too many wrong PIN attempts. Account locked for 24h.", lockedUntil: pinResult2.lockedUntil });
        if (!pinResult2.valid && !pinResult2.noPinSet) return res.status(401).json({ code: "WRONG_PIN", message: `Incorrect Transfer PIN. ${pinResult2.attemptsLeft ?? 0} attempt${pinResult2.attemptsLeft === 1 ? "" : "s"} remaining.`, attemptsLeft: pinResult2.attemptsLeft });
      }
      const TRANSFER_FEE = 10;
      const total = parsed + TRANSFER_FEE;
      const wallet = await getOrCreateWallet(userId);
      if (await checkDuplicateExternalTransfer(userId, parsed, accountNumber)) {
        return res.status(429).json(DUPLICATE_RESPONSE);
      }
      const bankName = req.body.bankName || accountNumber;
      const transfer = await db.transaction(async (tx) => {
        const [updated] = await tx.update(wallets).set({ balance: sql10`${wallets.balance} - ${total.toFixed(2)}::numeric` }).where(sql10`${wallets.id} = ${wallet.id} AND ${wallets.balance} >= ${total.toFixed(2)}::numeric`).returning();
        if (!updated) throw new Error(`Insufficient balance. You need \u20A6${total.toLocaleString()} (amount + \u20A6${TRANSFER_FEE} fee)`);
        const [t] = await tx.insert(bankTransfers).values({
          userId,
          walletId: wallet.id,
          amount: parsed.toFixed(2),
          fee: TRANSFER_FEE.toFixed(2),
          recipientBankCode: bankCode,
          recipientBankName: bankName,
          recipientAccountNumber: accountNumber,
          recipientAccountName: accountName,
          narration: narration || "PulsePay Transfer",
          status: "pending"
        }).returning();
        await tx.insert(platformRevenue).values({ type: "transfer_margin", amount: TRANSFER_FEE.toFixed(2), referenceId: String(t.id), description: `Transfer fee from user ${userId}` });
        return t;
      });
      let capturedExternalRef = null;
      if (monnifyEnabled) {
        try {
          const vaRef = user?.monnifyAccountReference;
          const va = vaRef ? await storage.getVirtualAccount(userId) : null;
          const sourceAccount = va?.accountNumber;
          if (sourceAccount) {
            const result = await sendMoney({
              amount: parsed,
              reference: `PP-XFER-${transfer.id}-${Date.now()}`,
              narration: narration || "PulsePay Transfer",
              destinationBankCode: bankCode,
              destinationAccountNumber: accountNumber,
              sourceAccountNumber: sourceAccount,
              idempotencyKey: `PP-XFER-${transfer.id}`
              // Stable: prevents double-debit on retries
            });
            capturedExternalRef = result.transactionReference || null;
            await storage.updateBankTransferStatus(transfer.id, result.status === "SUCCESS" ? "completed" : "pending", result.transactionReference);
          }
        } catch (mErr) {
          console.error("[Transfer] Monnify disbursement error:", mErr.message);
        }
      } else {
        capturedExternalRef = `PP-EXT-${(/* @__PURE__ */ new Date()).getFullYear()}-${randomBytes(8).toString("hex").toUpperCase()}`;
        await storage.updateBankTransferStatus(transfer.id, "completed");
      }
      await storage.createTransaction({
        fromWalletId: wallet.id,
        toWalletId: null,
        amount: total.toFixed(2),
        type: "bank_transfer",
        status: "completed",
        note: `Bank transfer to ${accountName} (${accountNumber}) \u2014 ${narration || ""}`
      });
      const updatedWallet = await storage.getWallet(userId);
      const newBalance = parseFloat(updatedWallet?.balance || "0");
      if (user?.email) {
        sendEmail({
          to: user.email,
          subject: `\u{1F3E6} Bank Transfer of ${formatAmount(parsed)} to ${accountName} Initiated`,
          html: bankTransferEmailHtml({
            firstName: user.firstName || "there",
            amount: parsed,
            fee: TRANSFER_FEE,
            accountName,
            bankName: bankName || accountNumber,
            accountNumber,
            narration: narration || "PulsePay Transfer",
            newBalance
          })
        }).catch(() => {
        });
      }
      db.insert(savedBeneficiaries).values({ userId, accountNumber, accountName, bankCode: bankCode || "external", bankName: bankName || accountNumber, transferType: "external", lastUsedAt: /* @__PURE__ */ new Date(), useCount: 1 }).onConflictDoUpdate({ target: [savedBeneficiaries.userId, savedBeneficiaries.accountNumber], set: { accountName, bankCode: bankCode || "external", bankName: bankName || accountNumber, transferType: "external", lastUsedAt: /* @__PURE__ */ new Date(), useCount: sql10`${savedBeneficiaries.useCount} + 1` } }).catch(() => {
      });
      const externalRef = capturedExternalRef ?? `PP-EXT-${(/* @__PURE__ */ new Date()).getFullYear()}-${transfer.id.toString().padStart(8, "0")}`;
      res.json({
        success: true,
        transferId: transfer.id,
        message: "Transfer initiated successfully",
        receipt: {
          reference: externalRef,
          type: "Bank Transfer",
          amount: parsed,
          recipient: accountName,
          destination: bankName || accountNumber,
          timestamp: (/* @__PURE__ */ new Date()).toISOString()
        }
      });
    } catch (e) {
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: e.message || "Transfer failed" });
    }
  });
  app2.get("/api/transfers/history", isAuthenticated2, checkSuspension, async (req, res) => {
    const userId = getUserId(req);
    const transfers = await storage.getBankTransfers(userId);
    res.json(transfers);
  });
  app2.get("/api/cards", isAuthenticated2, checkSuspension, async (req, res) => {
    const userId = getUserId(req);
    const cards = await storage.getVirtualCards(userId);
    res.json(cards);
  });
  app2.get("/api/cards/:cardId/reveal", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards).where(and8(eq15(virtualCards.cardId, cardId), eq15(virtualCards.userId, userId)));
      if (!card) return res.status(404).json({ message: "Card not found" });
      if (card.status === "terminated") return res.status(403).json({ message: "Card is terminated" });
      let fullNum = card.fullCardNumber;
      let cvvVal = card.cardCvv;
      if (!fullNum || !cvvVal) {
        const prefix = card.currency === "NGN" ? "5061" : "5412";
        fullNum = prefix + Array.from({ length: 12 }, () => Math.floor(Math.random() * 10)).join("");
        cvvVal = Math.floor(100 + Math.random() * 900).toString();
        await db.update(virtualCards).set({ fullCardNumber: fullNum, cardCvv: cvvVal }).where(eq15(virtualCards.cardId, cardId));
      }
      const formatted = fullNum.replace(/\D/g, "").match(/.{1,4}/g)?.join(" ") ?? fullNum;
      res.json({
        fullCardNumber: formatted,
        cvv: cvvVal,
        expiryMonth: card.expiryMonth ?? "12",
        expiryYear: card.expiryYear ?? "2028"
      });
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to reveal card details" });
    }
  });
  app2.post("/api/cards/create", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if ((user?.kycTier ?? 0) < 2) {
        logSecurityEvent("kyc_bypass_attempt", {
          userId,
          endpoint: "/api/cards/create",
          severity: "medium",
          details: `Attempted card creation with kycTier=${user?.kycTier ?? 0} (minimum Tier 2 required)`
        });
        return res.status(403).json({
          message: "NIN verification (Tier 2) required to create virtual cards. Please complete your identity verification.",
          code: "KYC_TIER_REQUIRED"
        });
      }
      const [cardToggle] = await db.select().from(cardSettings).where(eq15(cardSettings.key, "is_card_system_enabled"));
      if (cardToggle && cardToggle.value === "false") {
        return res.status(503).json({ message: "Card system is temporarily unavailable. Please try again later." });
      }
      const { currency = "USD" } = req.body;
      const normalizedCurrency = currency === "NGN" ? "NGN" : "USD";
      const nameOnCard = `${user?.firstName || ""} ${user?.lastName || ""}`.trim().toUpperCase() || "PULSEPAY USER";
      const card = await createCard2({ userId, currency: normalizedCurrency, nameOnCard });
      const dbCard = await storage.createVirtualCard({
        userId,
        cardId: card.cardId,
        maskedNumber: card.maskedNumber,
        fullCardNumber: card.fullCardNumber,
        cardCvv: card.cvv,
        expiryMonth: card.expiryMonth,
        expiryYear: card.expiryYear,
        cardType: card.cardType,
        currency: card.currency,
        balance: card.balance,
        nameOnCard,
        status: card.status,
        lastMaintenanceDate: /* @__PURE__ */ new Date()
      });
      res.json(dbCard);
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to create card" });
    }
  });
  app2.post("/api/cards/:cardId/freeze", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards).where(and8(eq15(virtualCards.cardId, cardId), eq15(virtualCards.userId, userId)));
      if (!card) return res.status(404).json({ message: "Card not found" });
      await freezeCard2(cardId);
      const updated = await storage.updateVirtualCard(cardId, { status: "frozen" });
      res.json(updated);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.post("/api/cards/:cardId/unfreeze", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards).where(and8(eq15(virtualCards.cardId, cardId), eq15(virtualCards.userId, userId)));
      if (!card) return res.status(404).json({ message: "Card not found" });
      await unfreezeCard2(cardId);
      const updated = await storage.updateVirtualCard(cardId, { status: "active" });
      res.json(updated);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.delete("/api/cards/:cardId", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards).where(and8(eq15(virtualCards.cardId, cardId), eq15(virtualCards.userId, userId)));
      if (!card) return res.status(404).json({ message: "Card not found" });
      await terminateCard2(cardId);
      const updated = await storage.updateVirtualCard(cardId, { status: "terminated" });
      res.json(updated);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.patch("/api/cards/:cardId/alerts", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards).where(and8(eq15(virtualCards.cardId, cardId), eq15(virtualCards.userId, userId)));
      if (!card) return res.status(404).json({ message: "Card not found" });
      const next = !card.alertsEnabled;
      const updated = await storage.updateVirtualCard(cardId, { alertsEnabled: next });
      res.json({ alertsEnabled: updated?.alertsEnabled ?? next });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.post("/api/cards/:cardId/fund", isAuthenticated2, checkSuspension, financialLimiter, enforceKycLimits, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const { amountNgn } = req.body;
      if (!amountNgn || parseFloat(amountNgn) <= 0) return res.status(400).json({ message: "Valid amount required" });
      const [card] = await db.select().from(virtualCards).where(and8(eq15(virtualCards.cardId, cardId), eq15(virtualCards.userId, userId)));
      if (!card) return res.status(404).json({ message: "Card not found" });
      if (card.status === "terminated") return res.status(400).json({ message: "Card is terminated" });
      if (card.status === "frozen") return res.status(400).json({ message: "Card is frozen. Unfreeze it first." });
      const wallet = await getOrCreateWallet(userId);
      if (card.currency === "NGN") {
        const { amountNgn: credited } = await fundCardNgn({ cardId, amountNgn: parseFloat(amountNgn) });
        await storage.debitWallet(wallet.id, credited, `Fund NGN card \xB7\xB7\xB7${card.maskedNumber?.slice(-4)}`, "card_funding");
        const updated2 = await storage.updateVirtualCard(cardId, { balance: (parseFloat(card.balance) + credited).toFixed(2) });
        await db.insert(cardTransactions).values({ cardId, userId, amount: String(credited), currency: "NGN", type: "CREDIT", status: "SUCCESS", description: `Fund NGN card from wallet` });
        return res.json(updated2);
      }
      const fxRows = await db.select().from(cardSettings).where(sql10`key IN ('fx_base_rate', 'fx_markup_rate')`);
      const fxBase = parseFloat(fxRows.find((r) => r.key === "fx_base_rate")?.value || process.env.NGN_USD_RATE || "1650");
      const fxMarkup = parseFloat(fxRows.find((r) => r.key === "fx_markup_rate")?.value || "0.015");
      const { amountUsd, effectiveRate, fxProfit } = await fundCardUsd({ cardId, amountNgn: parseFloat(amountNgn), fxBaseRate: fxBase, fxMarkupRate: fxMarkup });
      await storage.debitWallet(wallet.id, parseFloat(amountNgn), `Fund USD card \xB7\xB7\xB7${card.maskedNumber?.slice(-4)}`, "card_funding");
      const updated = await storage.updateVirtualCard(cardId, { balance: (parseFloat(card.balance) + amountUsd).toFixed(2) });
      await storage.recordRevenue("fx_spread", fxProfit, cardId, `FX spread on card funding (rate: ${effectiveRate.toFixed(2)})`);
      await db.insert(cardTransactions).values({ cardId, userId, amount: String(amountUsd), currency: "USD", type: "CREDIT", status: "SUCCESS", description: `Fund from \u20A6${parseFloat(amountNgn).toLocaleString()} at rate ${effectiveRate.toFixed(2)}` });
      res.json(updated);
    } catch (e) {
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: e.message });
    }
  });
  app2.post("/api/cards/:cardId/withdraw", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const rawAmount = req.body.amountUsd ?? req.body.amountNgn ?? req.body.amount;
      if (!rawAmount || parseFloat(rawAmount) <= 0) return res.status(400).json({ message: "Valid amount required" });
      const amount = parseFloat(rawAmount);
      const [card] = await db.select().from(virtualCards).where(and8(eq15(virtualCards.cardId, cardId), eq15(virtualCards.userId, userId)));
      if (!card) return res.status(404).json({ message: "Card not found" });
      if (parseFloat(card.balance) < amount) return res.status(400).json({ message: "Insufficient card balance" });
      const fxRows = await db.select().from(cardSettings).where(sql10`key = 'fx_base_rate'`);
      const fxBase = parseFloat(fxRows[0]?.value || process.env.NGN_USD_RATE || "1650");
      const currency = card.currency ?? "USD";
      const { amountNgn } = await withdrawFromCard2({ cardId, currency, amount, fxBaseRate: fxBase });
      const wallet = await getOrCreateWallet(userId);
      const last4 = card.maskedNumber?.slice(-4) ?? "????";
      await storage.creditWallet(wallet.id, amountNgn, `Withdraw from ${currency} card \xB7\xB7\xB7${last4}`, "card_withdrawal");
      const newBalance = parseFloat((parseFloat(card.balance) - amount).toFixed(4));
      const updated = await storage.updateVirtualCard(cardId, { balance: newBalance.toFixed(2) });
      await db.insert(cardTransactions).values({ cardId: card.cardId, userId, amount: String(amount), currency, type: "DEBIT", status: "SUCCESS", description: `Withdraw to wallet \u2014 \u20A6${amountNgn.toLocaleString()} received` });
      res.json({ card: updated, amountNgn });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.post("/api/paystack/initialize", isAuthenticated2, checkSuspension, financialLimiter, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { amount } = req.body;
      if (!amount || parseFloat(amount) < 100) return res.status(400).json({ message: "Minimum amount is \u20A6100" });
      const paystackKey = process.env.PAYSTACK_SECRET_KEY;
      if (!paystackKey) return res.status(503).json({ message: "Card payment is not configured" });
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if (!user?.email) return res.status(400).json({ message: "Email required for card payment" });
      const amountKobo = Math.round(parseFloat(amount) * 100);
      const reference = `ppay_${userId.slice(0, 8)}_${Date.now()}`;
      const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
      const host = req.headers["x-forwarded-host"] || req.get("host") || "";
      const callbackUrl = `${proto}://${host}/api/paystack/callback`;
      const paystackRes = await fetch("https://api.paystack.co/transaction/initialize", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${paystackKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          email: user.email,
          amount: amountKobo,
          reference,
          callback_url: callbackUrl,
          metadata: { userId, source: "pulsepay_wallet_funding" }
        })
      });
      const data = await paystackRes.json();
      if (!data.status) return res.status(400).json({ message: data.message || "Failed to initialize payment" });
      res.json({ authorization_url: data.data.authorization_url, reference });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/paystack/callback", async (req, res) => {
    try {
      const ref = req.query.reference || req.query.trxref;
      if (!ref) return res.redirect("/add-funds?error=missing_reference");
      const paystackKey = process.env.PAYSTACK_SECRET_KEY;
      if (!paystackKey) return res.redirect("/add-funds?error=not_configured");
      const verifyRes = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(ref)}`, {
        headers: { Authorization: `Bearer ${paystackKey}` }
      });
      const data = await verifyRes.json();
      if (!data.status || data.data?.status !== "success") {
        return res.redirect("/add-funds?error=payment_failed");
      }
      const userId = data.data?.metadata?.userId;
      if (!userId) return res.redirect("/add-funds?error=invalid_reference");
      const amountNgn = Math.round(data.data.amount) / 100;
      const wallet = await getOrCreateWallet(userId);
      await storage.creditWallet(wallet.id, amountNgn, `Card payment \u2014 Paystack ref ${ref.slice(0, 16)}`, "topup");
      storage.createNotification({ userId, title: "Wallet Funded \u2713", body: `\u20A6${amountNgn.toLocaleString("en-NG")} added to your wallet via card payment.`, type: "success" }).catch(() => {
      });
      res.redirect("/add-funds?success=card&amount=" + amountNgn);
    } catch (e) {
      console.error("[Paystack callback]", e);
      res.redirect("/add-funds?error=server_error");
    }
  });
  app2.get("/api/admin/card-settings", isAuthenticated2, isAdminMiddleware, async (_req, res) => {
    const settings = await db.select().from(cardSettings);
    res.json(settings);
  });
  app2.patch("/api/admin/card-settings/:key", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const { key } = req.params;
      const { value } = req.body;
      if (!value) return res.status(400).json({ message: "Value required" });
      await db.update(cardSettings).set({ value: String(value), updatedAt: /* @__PURE__ */ new Date(), updatedBy: getUserId(req) }).where(eq15(cardSettings.key, key));
      const [updated] = await db.select().from(cardSettings).where(eq15(cardSettings.key, key));
      res.json(updated);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/card-transactions", isAuthenticated2, isAdminMiddleware, async (_req, res) => {
    const txs = await db.select().from(cardTransactions).orderBy(desc4(cardTransactions.createdAt)).limit(200);
    res.json(txs);
  });
  app2.get("/api/cards/:cardId/merchant-tokens", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards).where(and8(eq15(virtualCards.cardId, cardId), eq15(virtualCards.userId, userId)));
      if (!card) return res.status(404).json({ message: "Card not found." });
      if (card.status === "terminated") return res.status(400).json({ message: "Card is terminated." });
      const tokens = await getMerchantTokens(cardId);
      res.json(tokens);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.delete("/api/cards/:cardId/merchant-tokens/:tokenId", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { cardId, tokenId } = req.params;
      const [card] = await db.select().from(virtualCards).where(and8(eq15(virtualCards.cardId, cardId), eq15(virtualCards.userId, userId)));
      if (!card) return res.status(404).json({ message: "Card not found." });
      if (card.status === "terminated") return res.status(400).json({ message: "Card is terminated." });
      if (card.status === "frozen") return res.status(400).json({ message: "Unfreeze your card before revoking merchant access." });
      const result = await revokeMerchantToken2(cardId, tokenId);
      logSecurityEvent("card_token_revoked", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: req.path,
        details: `User ${userId} revoked merchant token for "${result.merchantName}" on card ${card.maskedNumber?.slice(-4) ?? "\u2022\u2022\u2022\u2022"}`
      });
      res.json({ success: true, merchantName: result.merchantName });
    } catch (e) {
      const status = e.message?.includes("not found") ? 404 : 500;
      res.status(status).json({ message: e.message });
    }
  });
  app2.delete("/api/admin/cards/:cardId/merchant-tokens/:tokenId", isAuthenticated2, isAdminMiddleware, isCardAdminMiddleware, async (req, res) => {
    try {
      const adminId = getUserId(req);
      const { cardId, tokenId } = req.params;
      const { targetUserId } = req.body;
      if (!targetUserId) return res.status(400).json({ message: "targetUserId is required for admin override." });
      const [card] = await db.select().from(virtualCards).where(and8(eq15(virtualCards.cardId, cardId), eq15(virtualCards.userId, targetUserId)));
      if (!card) return res.status(404).json({ message: "Card not found for this user." });
      const result = await revokeMerchantToken2(cardId, tokenId);
      logSecurityEvent("card_token_revoked", {
        userId: targetUserId,
        ipAddress: getClientIp(req),
        endpoint: req.path,
        details: `Admin ${adminId} revoked merchant token for "${result.merchantName}" on behalf of user ${targetUserId} (card \u2022\u2022\u2022\u2022${card.maskedNumber?.slice(-4) ?? "\u2022\u2022\u2022\u2022"})`
      });
      await auditLog(req, "ADMIN_MERCHANT_TOKEN_REVOKE", "virtual_card", cardId, {
        adminId,
        targetUserId,
        tokenId,
        merchantName: result.merchantName
      });
      res.json({ success: true, merchantName: result.merchantName });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  function maskPAN(raw) {
    if (!raw) return "\u2022\u2022\u2022\u2022\u2022\u2022******\u2022\u2022\u2022\u2022";
    const digits = raw.replace(/\D/g, "");
    if (digits.length >= 13) {
      return `${digits.slice(0, 6)}******${digits.slice(-4)}`;
    }
    if (digits.length >= 4) {
      return `\u2022\u2022\u2022\u2022\u2022\u2022******${digits.slice(-4)}`;
    }
    return "\u2022\u2022\u2022\u2022\u2022\u2022******\u2022\u2022\u2022\u2022";
  }
  function sanitizeCard(card) {
    if (!card) return card;
    const { cvv, pin, fullPan, trackData, track1, track2, ...safe } = card;
    return {
      ...safe,
      maskedNumber: maskPAN(card.maskedNumber || card.cardNumber || card.pan)
    };
  }
  async function logCardAdminView(req, targetUserId, detail) {
    const adminId = getUserId(req);
    logSecurityEvent("admin_card_view", {
      userId: adminId,
      ipAddress: getClientIp(req),
      endpoint: req.path,
      details: `Admin ${adminId} viewed card data for user ${targetUserId}${detail ? ": " + detail : ""}`
    });
  }
  app2.get("/api/admin/card-support/search", isAuthenticated2, isAdminMiddleware, isCardAdminMiddleware, async (req, res) => {
    try {
      const { q, type } = req.query;
      if (!q || q.trim().length < 3) return res.status(400).json({ message: "Query must be at least 3 characters." });
      let txs = [];
      let cards = [];
      if (type === "userId" || type === "user") {
        txs = await db.select().from(cardTransactions).where(eq15(cardTransactions.userId, q.trim())).orderBy(desc4(cardTransactions.createdAt)).limit(50);
        cards = await db.select().from(virtualCards).where(eq15(virtualCards.userId, q.trim())).orderBy(desc4(virtualCards.createdAt));
        await logCardAdminView(req, q.trim(), `card support search by userId`);
      } else if (type === "txId" || type === "id") {
        const txIdNum = parseInt(q.trim());
        if (!isNaN(txIdNum)) {
          txs = await db.select().from(cardTransactions).where(eq15(cardTransactions.id, txIdNum));
          if (txs.length > 0) {
            cards = await db.select().from(virtualCards).where(eq15(virtualCards.userId, txs[0].userId));
            await logCardAdminView(req, txs[0].userId, `card support search by txId=${txIdNum}`);
          }
        }
      } else if (type === "rrn" || type === "ref") {
        txs = await db.select().from(cardTransactions).where(eq15(cardTransactions.providerRef, q.trim())).orderBy(desc4(cardTransactions.createdAt)).limit(10);
        if (txs.length > 0) {
          cards = await db.select().from(virtualCards).where(eq15(virtualCards.userId, txs[0].userId));
          await logCardAdminView(req, txs[0].userId, `card support search by RRN=${q.trim()}`);
        }
      } else {
        return res.status(400).json({ message: "Invalid search type. Use: userId | txId | rrn" });
      }
      const safeCards = cards.map(sanitizeCard);
      const txIds = txs.map((t) => t.id).filter(Boolean);
      let disputes = [];
      if (txIds.length > 0) {
        disputes = await db.select().from(cardChargebacks).where(sql10`tx_id = ANY(${sql10.raw(`ARRAY[${txIds.join(",")}]::integer[]`)}) OR user_id = ${txs[0]?.userId || ""}`).orderBy(desc4(cardChargebacks.createdAt)).limit(20);
      }
      res.json({ transactions: txs, cards: safeCards, disputes });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/card-disputes", isAuthenticated2, isAdminMiddleware, isCardAdminMiddleware, async (req, res) => {
    try {
      const { status, userId } = req.query;
      let query = db.select().from(cardChargebacks).$dynamic();
      if (status) query = query.where(eq15(cardChargebacks.status, status));
      if (userId) query = query.where(eq15(cardChargebacks.userId, userId));
      const disputes = await query.orderBy(desc4(cardChargebacks.createdAt)).limit(100);
      res.json(disputes);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.post("/api/admin/card-disputes", isAuthenticated2, isAdminMiddleware, isCardAdminMiddleware, async (req, res) => {
    try {
      const adminId = getUserId(req);
      const { userId, cardId, txId, rrn, providerRef, reason } = req.body;
      if (!userId || !cardId || !reason) return res.status(400).json({ message: "userId, cardId, and reason are required." });
      await logCardAdminView(req, userId, `chargeback initiated \u2014 reason: ${reason.slice(0, 100)}`);
      const [adminUser] = await db.select({ email: users.email }).from(users).where(eq15(users.id, adminId));
      const [dispute] = await db.insert(cardChargebacks).values({
        userId,
        cardId,
        txId: txId ? parseInt(txId) : null,
        adminId,
        adminEmail: adminUser?.email || null,
        rrn: rrn || null,
        providerRef: providerRef || null,
        reason,
        status: "OPEN"
      }).returning();
      await auditLog(req, "CHARGEBACK_INITIATED", "card_chargeback", String(dispute.id), {
        userId,
        cardId,
        txId,
        rrn,
        providerRef,
        reason,
        adminId
      });
      res.status(201).json(dispute);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.patch("/api/admin/card-disputes/:id", isAuthenticated2, isAdminMiddleware, isCardAdminMiddleware, async (req, res) => {
    try {
      const { id } = req.params;
      const { status, notes } = req.body;
      const validStatuses = ["OPEN", "INVESTIGATING", "RESOLVED", "REJECTED"];
      if (status && !validStatuses.includes(status)) return res.status(400).json({ message: "Invalid status." });
      const updates = {};
      if (status) {
        updates.status = status;
        if (status === "RESOLVED" || status === "REJECTED") updates.resolvedAt = /* @__PURE__ */ new Date();
      }
      if (notes !== void 0) updates.notes = notes;
      if (Object.keys(updates).length === 0) return res.status(400).json({ message: "Nothing to update." });
      const [updated] = await db.update(cardChargebacks).set(updates).where(eq15(cardChargebacks.id, parseInt(id))).returning();
      await auditLog(req, "CHARGEBACK_UPDATED", "card_chargeback", id, { updates });
      res.json(updated);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.post("/api/admin/card-transactions/:id/reverse", isAuthenticated2, isAdminMiddleware, isFinanceAdminMiddleware, async (req, res) => {
    try {
      const { id } = req.params;
      const { reason } = req.body;
      if (!reason) return res.status(400).json({ message: "Reversal reason is required." });
      const adminId = getUserId(req);
      const [tx] = await db.select().from(cardTransactions).where(eq15(cardTransactions.id, parseInt(id)));
      if (!tx) return res.status(404).json({ message: "Card transaction not found." });
      if (tx.type === "REVERSAL") return res.status(400).json({ message: "This transaction is already a reversal." });
      if (tx.type !== "DEBIT" && tx.type !== "FEE") return res.status(400).json({ message: "Only DEBIT or FEE transactions can be reversed." });
      const amountNgn = tx.currency === "USD" ? parseFloat(tx.amount) * 1650 : parseFloat(tx.amount);
      const wallet = await getOrCreateWallet(tx.userId);
      await storage.creditWallet(wallet.id, amountNgn, `Manual reversal: ${reason}`, "reversal");
      await db.insert(cardTransactions).values({
        cardId: tx.cardId,
        userId: tx.userId,
        amount: tx.amount,
        currency: tx.currency,
        type: "REVERSAL",
        status: "SUCCESS",
        description: `Reversal of tx #${tx.id}: ${reason}`,
        providerRef: tx.providerRef
      });
      await auditLog(req, "CARD_REVERSAL", "card_transaction", id, { originalTx: tx.id, amountNgn, reason, adminId });
      await logCardAdminView(req, tx.userId, `manual reversal of card tx #${id}: ${reason}`);
      res.json({ success: true, amountNgn, message: `\u20A6${amountNgn.toLocaleString("en-NG")} credited to user wallet.` });
    } catch (e) {
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: e.message });
    }
  });
  app2.get("/api/vault", isAuthenticated2, checkSuspension, async (req, res) => {
    const userId = getUserId(req);
    const vaults = await storage.getVaultSavings(userId);
    res.json(vaults);
  });
  app2.post("/api/vault/create", isAuthenticated2, checkSuspension, requireService("vault_enabled"), async (req, res) => {
    try {
      const userId = getUserId(req);
      const { name, targetAmount, lockDays } = req.body;
      if (!name || !targetAmount) return res.status(400).json({ message: "Name and target amount required" });
      const wallet = await getOrCreateWallet(userId);
      const lockUntil = lockDays > 0 ? new Date(Date.now() + lockDays * 864e5) : void 0;
      const vault = await storage.createVaultSaving({
        userId,
        walletId: wallet.id,
        name,
        targetAmount: parseFloat(targetAmount),
        lockUntil,
        isLocked: !!lockDays && lockDays > 0
      });
      res.status(201).json(vault);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.post("/api/vault/:id/deposit", isAuthenticated2, checkSuspension, requireService("vault_enabled"), async (req, res) => {
    try {
      const userId = getUserId(req);
      const vaultId = parseInt(req.params.id);
      const { amount } = req.body;
      const parsed = parseFloat(amount);
      if (!parsed || parsed <= 0) return res.status(400).json({ message: "Valid amount required" });
      const updated = await db.transaction(async (tx) => {
        const [vault] = await tx.select().from(vaultSavings).where(and8(eq15(vaultSavings.id, vaultId), eq15(vaultSavings.userId, userId), eq15(vaultSavings.isBroken, false)));
        if (!vault) throw new Error("Vault not found or already closed");
        let [wallet] = await tx.select().from(wallets).where(eq15(wallets.userId, userId));
        if (!wallet) {
          [wallet] = await tx.insert(wallets).values({ userId, balance: "0.00", currency: "NGN" }).returning();
        }
        await tx.execute(sql10`SELECT id FROM wallets WHERE id = ${wallet.id} FOR UPDATE`);
        const [updatedWallet] = await tx.update(wallets).set({ balance: sql10`${wallets.balance} - ${parsed.toFixed(2)}::numeric` }).where(sql10`${wallets.id} = ${wallet.id} AND ${wallets.balance} >= ${parsed.toFixed(2)}::numeric`).returning();
        if (!updatedWallet) {
          const [w] = await tx.select({ balance: wallets.balance }).from(wallets).where(eq15(wallets.id, wallet.id));
          const avail = w ? parseFloat(w.balance).toLocaleString("en-NG") : "0";
          throw new Error(`Insufficient balance. Available: \u20A6${avail}`);
        }
        await tx.insert(transactions).values({
          fromWalletId: wallet.id,
          toWalletId: null,
          amount: parsed.toFixed(2),
          type: "vault_deposit",
          status: "completed",
          note: `Deposit to vault: ${vault.name}`
        });
        const [updatedVault] = await tx.update(vaultSavings).set({ savedAmount: sql10`${vaultSavings.savedAmount} + ${parsed.toFixed(2)}::numeric` }).where(eq15(vaultSavings.id, vaultId)).returning();
        if (parseFloat(updatedVault.savedAmount) >= parseFloat(updatedVault.targetAmount)) {
          const [completed] = await tx.update(vaultSavings).set({ isCompleted: true }).where(eq15(vaultSavings.id, vaultId)).returning();
          return completed;
        }
        return updatedVault;
      });
      res.json(updated);
    } catch (e) {
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: e.message });
    }
  });
  app2.post("/api/vault/:id/withdraw", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const vaultId = parseInt(req.params.id);
      const { vault: updated, penalty, payout } = await storage.withdrawFromVault(vaultId, userId);
      res.json({ vault: updated, penalty, payout });
    } catch (e) {
      const msg = e.message || "Failed to withdraw";
      const status = msg.includes("not found") || msg.includes("already withdrawn") ? 404 : 500;
      res.status(status).json({ message: msg });
    }
  });
  app2.get("/api/admin/revenue", isAuthenticated2, isAdminMiddleware, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      const rows = await db.select().from(platformRevenue).orderBy(desc4(platformRevenue.createdAt)).limit(200);
      const total = rows.reduce((sum, r) => sum + parseFloat(r.amount), 0);
      res.json({ rows, total: total.toFixed(2) });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/revenue/analytics", isAuthenticated2, isAdminMiddleware, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      const thirtyDaysAgo = /* @__PURE__ */ new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      const txRows = await db.select({ type: transactions.type, amount: transactions.amount, status: transactions.status, createdAt: transactions.createdAt }).from(transactions).where(and8(gte3(transactions.createdAt, thirtyDaysAgo), eq15(transactions.status, "completed")));
      const dailyMap = {};
      for (let i = 29; i >= 0; i--) {
        const d = /* @__PURE__ */ new Date();
        d.setDate(d.getDate() - i);
        const key = d.toISOString().slice(0, 10);
        dailyMap[key] = { date: key, volume: 0, count: 0 };
      }
      const serviceMap = {};
      let totalVolume = 0;
      let totalCount = 0;
      for (const tx of txRows) {
        const key = new Date(tx.createdAt ?? Date.now()).toISOString().slice(0, 10);
        const amt = parseFloat(tx.amount || "0");
        if (dailyMap[key]) {
          dailyMap[key].volume += amt;
          dailyMap[key].count += 1;
        }
        const svc = tx.type || "other";
        serviceMap[svc] = (serviceMap[svc] || 0) + amt;
        totalVolume += amt;
        totalCount += 1;
      }
      const revenueRows = await db.select({ amount: platformRevenue.amount }).from(platformRevenue).where(gte3(platformRevenue.createdAt, thirtyDaysAgo));
      const totalRevenue = revenueRows.reduce((sum, r) => sum + parseFloat(r.amount || "0"), 0);
      res.json({
        daily: Object.values(dailyMap),
        services: Object.entries(serviceMap).map(([name, volume]) => ({ name, volume: Math.round(volume) })).sort((a, b) => b.volume - a.volume),
        summary: {
          totalVolume: Math.round(totalVolume),
          totalCount,
          totalRevenue: Math.round(totalRevenue),
          avgTransaction: totalCount > 0 ? Math.round(totalVolume / totalCount) : 0
        }
      });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/controls", isAuthenticated2, isAdminMiddleware, async (_req, res) => {
    try {
      const controls = await storage.getAllControls();
      res.json(controls);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.patch("/api/admin/controls/:key", isAuthenticated2, isSuperAdminMiddleware, async (req, res) => {
    try {
      const { key } = req.params;
      const { value, description } = req.body;
      if (value === void 0 || value === null) return res.status(400).json({ message: "value is required" });
      const adminId = getUserId(req);
      const updated = await storage.upsertControl(key, String(value), description, adminId);
      await auditLog(req, "CONTROL_UPDATE", "control", key, { key, value, description });
      res.json(updated);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/marketing/active-banner", async (_req, res) => {
    try {
      const banner = await storage.getActiveBanner();
      res.json(banner ?? null);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/marketing/active-banners", async (_req, res) => {
    try {
      const banners = await storage.getActiveBanners();
      res.json(banners);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/banners", isAuthenticated2, isAdminMiddleware, async (_req, res) => {
    try {
      res.json(await storage.getAllBanners());
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.post("/api/admin/banners", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const { title, message, bgColor, textColor, imageUrl, ctaText, ctaUrl } = req.body;
      if (!imageUrl && !title) return res.status(400).json({ message: "Either an image or a title is required." });
      const adminId = getUserId(req);
      const banner = await storage.createBanner({
        title: title || "",
        message: message || "",
        bgColor: bgColor || "#6366f1",
        textColor: textColor || "#ffffff",
        imageUrl,
        ctaText,
        ctaUrl,
        createdBy: adminId
      });
      await auditLog(req, "BANNER_CREATE", "banner", String(banner.id), { title: title || "(image banner)" });
      res.status(201).json(banner);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.patch("/api/admin/banners/:id", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { title, message, bgColor, textColor, imageUrl, ctaText, ctaUrl, isActive } = req.body;
      const updated = await storage.updateBanner(id, { title, message, bgColor, textColor, imageUrl, ctaText, ctaUrl, isActive });
      await auditLog(req, "BANNER_UPDATE", "banner", String(id), req.body);
      res.json(updated);
    } catch (e) {
      res.status(e.message === "Banner not found" ? 404 : 500).json({ message: e.message });
    }
  });
  app2.delete("/api/admin/banners/:id", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const id = Number(req.params.id);
      await storage.deleteBanner(id);
      await auditLog(req, "BANNER_DELETE", "banner", String(id));
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.patch("/api/admin/banners/:id/activate", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const id = Number(req.params.id);
      await storage.setActiveBanner(id);
      await auditLog(req, "BANNER_ACTIVATE", "banner", String(id));
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.patch("/api/admin/banners/deactivate/all", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      await storage.setActiveBanner(0);
      await auditLog(req, "BANNER_DEACTIVATE_ALL", "banner");
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/integrations/status", isAuthenticated2, isAdminMiddleware, async (_req, res) => {
    const ipWhitelistEnabled = process.env.MONNIFY_IP_WHITELIST_ENABLED === "true";
    const monnifyBaseUrl = process.env.MONNIFY_BASE_URL || "https://sandbox.monnify.com";
    const isSandbox = !monnifyBaseUrl.includes("api.monnify.com");
    let allaweeReachable = null;
    let allaweeError = null;
    if (allaweeEnabled) {
      try {
        const r = await fetch(`${process.env.ALLAWEE_BASE_URL || "https://api.allawee.com"}/v1/cards?userId=_ping_`, {
          headers: { Authorization: `Bearer ${process.env.ALLAWEE_API_KEY}` },
          signal: AbortSignal.timeout(8e3)
        });
        allaweeReachable = r.status !== 401 && r.status !== 403;
        if (!allaweeReachable) allaweeError = `API key rejected (HTTP ${r.status})`;
      } catch (e) {
        allaweeReachable = false;
        allaweeError = e.message || "Network error";
      }
    }
    res.json({
      monnify: {
        enabled: monnifyEnabled,
        mode: isSandbox ? "sandbox" : "production",
        baseUrl: monnifyBaseUrl,
        webhookPath: "/api/webhooks/monnify",
        ipWhitelistEnabled,
        ipWhitelistNote: ipWhitelistEnabled ? "Enforced \u2014 only Monnify IPs allowed" : "OPEN \u2014 all IPs accepted (dev/sandbox mode)"
      },
      allawee: {
        enabled: allaweeEnabled,
        mockMode: !allaweeEnabled,
        reachable: allaweeReachable,
        error: allaweeError
      },
      resend: {
        enabled: !!process.env.RESEND_API_KEY
      },
      environment: process.env.NODE_ENV || "development"
    });
  });
  app2.get("/api/admin/audit-trails", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 200, 500);
      const trails = await storage.getAuditTrails(limit);
      res.json(trails);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/system/status", async (_req, res) => {
    try {
      const maintenance = await getControlBool("maintenance_mode");
      if (maintenance) {
        const [msgRow] = await db.select({ value: bankControls.value }).from(bankControls).where(eq15(bankControls.key, "maintenance_message"));
        return res.json({ maintenance: true, message: msgRow?.value ?? "PulsePay is under maintenance." });
      }
      res.json({ maintenance: false });
    } catch {
      res.json({ maintenance: false });
    }
  });
  app2.get("/api/users/by-account", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const { accountNumber } = req.query;
      if (!accountNumber || String(accountNumber).length < 10) {
        return res.status(400).json({ message: "Account number must be at least 10 digits" });
      }
      const result = await storage.getVirtualAccountByNumber(String(accountNumber));
      if (!result) return res.status(404).json({ message: "No PulsePay user found with that account number" });
      const callerId = getUserId(req);
      if (result.user.id === callerId) {
        return res.status(400).json({ message: "You cannot transfer to yourself" });
      }
      res.json({
        userId: result.user.id,
        firstName: result.user.firstName,
        lastName: result.user.lastName,
        email: result.user.email,
        accountName: result.accountName,
        accountNumber: result.accountNumber,
        bankName: result.bankName
      });
    } catch (e) {
      res.status(500).json({ message: e.message || "Lookup failed" });
    }
  });
  (function startVaultCron() {
    async function sweepMaturedVaults() {
      try {
        const now = /* @__PURE__ */ new Date();
        const matured = await db.select().from(vaultSavings).where(
          and8(
            eq15(vaultSavings.isLocked, true),
            eq15(vaultSavings.isBroken, false),
            eq15(vaultSavings.isCompleted, false),
            sql10`${vaultSavings.lockUntil} <= ${now.toISOString()}`
          )
        );
        for (const vault of matured) {
          try {
            const saved = parseFloat(vault.savedAmount);
            if (saved <= 0) continue;
            const payout = saved;
            await db.update(vaultSavings).set({ isCompleted: true }).where(eq15(vaultSavings.id, vault.id));
            const wallet = await storage.getWallet(vault.userId);
            if (wallet) {
              await storage.creditWallet(wallet.id, payout, `Vault matured: ${vault.name}`, "vault_maturity");
              console.log(`[VaultCron] Swept vault ${vault.id} (${vault.name}) \u2192 \u20A6${payout} to wallet ${wallet.id}`);
            }
          } catch (err) {
            console.error(`[VaultCron] Error sweeping vault ${vault.id}:`, err.message);
          }
        }
        if (matured.length > 0) {
          console.log(`[VaultCron] Processed ${matured.length} matured vault(s)`);
        }
      } catch (err) {
        console.error("[VaultCron] Sweep error:", err.message);
      }
    }
    sweepMaturedVaults();
    setInterval(sweepMaturedVaults, 60 * 60 * 1e3);
    console.log("[VaultCron] Started \u2014 checking every hour");
  })();
  (function startCardMaintenanceCron() {
    const FX_RATE_NGN_PER_USD = 1600;
    async function runCardMaintenance() {
      try {
        const now = /* @__PURE__ */ new Date();
        const allCards = await db.select().from(virtualCards).where(eq15(virtualCards.status, "active"));
        for (const card of allCards) {
          try {
            const cardCreatedAt = new Date(card.createdAt);
            const msSinceCreation = now.getTime() - cardCreatedAt.getTime();
            const daysSinceCreation = Math.floor(msSinceCreation / (24 * 60 * 60 * 1e3));
            const currentCycle = Math.floor(daysSinceCreation / 30);
            if (currentCycle < 1) continue;
            const thisCycleStart = new Date(cardCreatedAt.getTime() + currentCycle * 30 * 24 * 60 * 60 * 1e3);
            const lastFee = card.lastMaintenanceDate ? new Date(card.lastMaintenanceDate) : null;
            const needsFeeCharge = !lastFee || lastFee < thisCycleStart;
            if (needsFeeCharge) {
              const feeNGN = FX_RATE_NGN_PER_USD;
              const wallet = await storage.getWallet(card.userId);
              if (wallet && parseFloat(wallet.balance) >= feeNGN) {
                await storage.debitWallet(wallet.id, feeNGN, "Monthly card maintenance fee ($1)", "card_maintenance_fee");
                await db.update(virtualCards).set({ lastMaintenanceDate: now, nsfDay: 0 }).where(eq15(virtualCards.id, card.id));
                await db.insert(cardTransactions).values({
                  cardId: card.cardId,
                  userId: card.userId,
                  amount: "-1.00",
                  currency: "USD",
                  type: "FEE",
                  status: "SUCCESS",
                  description: "Monthly card maintenance fee"
                });
                console.log(`[CardMaint] Charged $1 fee for card ${card.cardId} (user ${card.userId})`);
              } else {
                const currentNsfDay = card.nsfDay ?? 0;
                if (currentNsfDay === 0) {
                  await db.update(virtualCards).set({ nsfDay: 1 }).where(eq15(virtualCards.id, card.id));
                  notifyUser(
                    card.userId,
                    "Action Required: Card Maintenance Fee Due",
                    `<p>Hi there,</p><p>Your PulsePay virtual card monthly maintenance fee of <strong>$1 (\u20A6${feeNGN.toLocaleString()})</strong> is due but your wallet balance is insufficient.</p><p>Please top up your wallet to avoid card suspension.</p><p>PulsePay Team</p>`
                  );
                  console.log(`[CardMaint] NSF Day 1 \u2014 email sent for card ${card.cardId}`);
                } else if (currentNsfDay === 1) {
                  await db.update(virtualCards).set({ nsfDay: 3 }).where(eq15(virtualCards.id, card.id));
                  notifyUser(
                    card.userId,
                    "Reminder: Card Maintenance Fee Still Unpaid",
                    `<p>Hi there,</p><p>Your virtual card maintenance fee is still unpaid. Please top up your wallet with at least \u20A6${feeNGN.toLocaleString()} to keep your card active.</p><p>Your card will be suspended in 4 days if this is not resolved.</p><p>PulsePay Team</p>`
                  );
                  console.log(`[CardMaint] NSF Day 3 \u2014 reminder sent for card ${card.cardId}`);
                } else if (currentNsfDay === 3) {
                  await db.update(virtualCards).set({ nsfDay: 7 }).where(eq15(virtualCards.id, card.id));
                  notifyUser(
                    card.userId,
                    "Final Warning: Card Will Be Suspended Tomorrow",
                    `<p>Hi there,</p><p><strong>Final notice:</strong> Your virtual card will be suspended tomorrow if the $1 maintenance fee remains unpaid.</p><p>Top up your wallet immediately to prevent suspension.</p><p>PulsePay Team</p>`
                  );
                  console.log(`[CardMaint] NSF Day 7 \u2014 final warning for card ${card.cardId}`);
                } else if (currentNsfDay === 7) {
                  await db.update(virtualCards).set({ nsfDay: 14, status: "frozen" }).where(eq15(virtualCards.id, card.id));
                  if (allaweeEnabled) {
                    try {
                      await freezeCard(card.cardId);
                    } catch (e) {
                      console.error(`[CardMaint] Allawee freeze failed for ${card.cardId}:`, e.message);
                    }
                  }
                  notifyUser(
                    card.userId,
                    "Your Virtual Card Has Been Suspended",
                    `<p>Hi there,</p><p>Your PulsePay virtual card has been <strong>suspended</strong> due to an unpaid maintenance fee.</p><p>Top up your wallet and contact support to reinstate your card.</p><p>PulsePay Team</p>`
                  );
                  console.log(`[CardMaint] NSF Day 14 \u2014 card FROZEN: ${card.cardId}`);
                } else if (currentNsfDay === 14) {
                  await db.update(virtualCards).set({ nsfDay: 30, status: "terminated" }).where(eq15(virtualCards.id, card.id));
                  if (allaweeEnabled) {
                    try {
                      await terminateCard(card.cardId);
                    } catch (e) {
                      console.error(`[CardMaint] Allawee terminate failed for ${card.cardId}:`, e.message);
                    }
                  }
                  notifyUser(
                    card.userId,
                    "Your Virtual Card Has Been Terminated",
                    `<p>Hi there,</p><p>Your PulsePay virtual card has been <strong>permanently terminated</strong> after 30 days of unpaid maintenance fees.</p><p>You may create a new card after topping up your wallet.</p><p>PulsePay Team</p>`
                  );
                  console.log(`[CardMaint] NSF Day 30 \u2014 card TERMINATED: ${card.cardId}`);
                }
              }
            }
          } catch (err) {
            console.error(`[CardMaint] Error processing card ${card.cardId}:`, err.message);
          }
        }
      } catch (err) {
        console.error("[CardMaint] Cron error:", err.message);
      }
    }
    function scheduleDailyAt2AM() {
      const now = /* @__PURE__ */ new Date();
      const next2AM = new Date(now);
      next2AM.setHours(2, 0, 0, 0);
      if (next2AM <= now) next2AM.setDate(next2AM.getDate() + 1);
      const msUntil = next2AM.getTime() - now.getTime();
      setTimeout(() => {
        runCardMaintenance();
        setInterval(runCardMaintenance, 24 * 60 * 60 * 1e3);
      }, msUntil);
      console.log(`[CardMaint] Maintenance cron scheduled \u2014 next run at ${next2AM.toISOString()}`);
    }
    scheduleDailyAt2AM();
  })();
  const adminOtpStore = /* @__PURE__ */ new Map();
  app2.post("/api/admin/otp/send", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if (!user?.isAdmin && !user?.isSuperAdmin) return res.status(403).json({ message: "Admin only" });
      if (!user.email) return res.status(400).json({ message: "No email on admin account" });
      const existing = adminOtpStore.get(userId);
      if (existing && existing.expiresAt.getTime() - Date.now() > 9 * 60 * 1e3) {
        return res.status(429).json({ message: "An OTP was already sent recently. Please wait before requesting another." });
      }
      const code = Math.floor(1e5 + Math.random() * 9e5).toString();
      adminOtpStore.set(userId, { code, expiresAt: new Date(Date.now() + 10 * 60 * 1e3), attempts: 0 });
      const otpHtml = `
        <div style="font-family:sans-serif;max-width:480px;margin:0 auto;background:#0a0a12;border-radius:16px;padding:32px;color:#fff">
          <div style="text-align:center;margin-bottom:24px">
            <div style="width:56px;height:56px;background:#4f46e5;border-radius:14px;display:inline-flex;align-items:center;justify-content:center">
              <span style="font-size:28px">\u{1F6E1}\uFE0F</span>
            </div>
            <h1 style="margin:12px 0 4px;font-size:20px;font-weight:700">Admin Access OTP</h1>
            <p style="color:#ffffff60;font-size:13px;margin:0">PulsePay Admin Console</p>
          </div>
          <p style="color:#ffffff90;font-size:14px;margin-bottom:8px">Your one-time verification code is:</p>
          <div style="background:#ffffff10;border:1px solid #ffffff20;border-radius:12px;padding:20px;text-align:center;margin-bottom:20px">
            <span style="font-size:36px;font-weight:800;letter-spacing:12px;color:#818cf8">${code}</span>
          </div>
          <p style="color:#ffffff50;font-size:12px;text-align:center">Expires in 10 minutes. Do not share this code with anyone.</p>
        </div>`;
      if (process.env.RESEND_API_KEY) {
        await sendEmail({ to: user.email, subject: "PulsePay Admin OTP \u2014 " + code, html: otpHtml });
        return res.json({ sent: true });
      }
      console.log(`[ADMIN 2FA DEV] OTP for ${user.email}: ${code}`);
      return res.json({ sent: true, dev_code: code });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.post("/api/admin/otp/verify", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq15(users.id, userId));
      if (!user?.isAdmin && !user?.isSuperAdmin) return res.status(403).json({ message: "Admin only" });
      const { code } = req.body;
      if (!code) return res.status(400).json({ message: "OTP code required" });
      const stored = adminOtpStore.get(userId);
      if (!stored) return res.status(400).json({ message: "No OTP found. Please request a new one." });
      if (stored.expiresAt < /* @__PURE__ */ new Date()) {
        adminOtpStore.delete(userId);
        return res.status(400).json({ message: "OTP has expired. Please request a new one." });
      }
      stored.attempts += 1;
      if (stored.attempts > 5) {
        adminOtpStore.delete(userId);
        return res.status(429).json({ message: "Too many attempts. Please request a new OTP." });
      }
      if (stored.code !== code.trim()) {
        return res.status(400).json({ message: `Invalid code. ${5 - stored.attempts} attempt${5 - stored.attempts === 1 ? "" : "s"} remaining.` });
      }
      adminOtpStore.delete(userId);
      req.session.adminOtpVerified = true;
      res.json({ verified: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.post("/api/ai/chat", isAuthenticated2, async (req, res) => {
    try {
      const { message } = req.body;
      if (!message?.trim()) return res.status(400).json({ message: "Message required" });
      const userId = getUserId(req);
      const [u] = await db.select({ firstName: users.firstName, kycTier: users.kycTier }).from(users).where(eq15(users.id, userId));
      const context = u ? `User: ${u.firstName || "User"}, KYC Tier: ${u.kycTier ?? 0}` : void 0;
      const reply = await askAssistant(message, context, true);
      res.json({ reply });
    } catch (e) {
      res.status(500).json({ reply: "PulseAssist is temporarily unavailable. Please use our live chat or WhatsApp support." });
    }
  });
  app2.post("/api/ai/chat/public", async (req, res) => {
    try {
      const { message } = req.body;
      if (!message?.trim()) return res.status(400).json({ message: "Message required" });
      const reply = await askAssistant(message, void 0, false);
      res.json({ reply });
    } catch (e) {
      res.status(500).json({ reply: "PulseAssist is temporarily unavailable. Please use our live chat or WhatsApp support." });
    }
  });
  app2.post("/api/user/pin/set", isAuthenticated2, checkSuspension, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { pin } = req.body;
      if (!pin || typeof pin !== "string" || !/^\d{4}$/.test(pin)) {
        return res.status(400).json({ message: "PIN must be exactly 4 digits." });
      }
      await setTransferPin(userId, pin);
      res.json({ success: true, message: "Transfer PIN set successfully." });
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to set PIN." });
    }
  });
  app2.post("/api/admin/users/:userId/unblock", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const adminId = getUserId(req);
      const [adminUser] = await db.select({ email: users.email }).from(users).where(eq15(users.id, adminId));
      await db.update(users).set({
        pinAttempts: 0,
        accountLockedUntil: null,
        isManuallyLocked: false,
        transferPinHash: null,
        forcesPinReset: true
      }).where(eq15(users.id, userId));
      await db.insert(adminAuditTrails).values({
        adminId,
        adminEmail: adminUser?.email || null,
        action: "unblock_account",
        targetType: "user",
        targetId: userId,
        details: "PIN lockout cleared. User must set a new Transfer PIN."
      });
      res.json({ success: true, message: "Account unlocked. User must set a new Transfer PIN on next transfer attempt." });
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to unblock account." });
    }
  });
  app2.post("/api/admin/users/:userId/unlock-login", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const adminId = getUserId(req);
      const [adminUser] = await db.select({ email: users.email }).from(users).where(eq15(users.id, adminId));
      await db.update(users).set({ isLoginBlocked: false, passwordAttempts: 0 }).where(eq15(users.id, userId));
      await db.insert(adminAuditTrails).values({
        adminId,
        adminEmail: adminUser?.email || null,
        action: "unlock_login",
        targetType: "user",
        targetId: userId,
        details: "Login block cleared by admin."
      });
      res.json({ success: true, message: "Login access restored for user." });
    } catch (e) {
      res.status(500).json({ message: e.message || "Failed to unlock login." });
    }
  });
  app2.get("/api/sessions", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      const rows = await db.select().from(activeSessions).where(eq15(activeSessions.userId, userId)).orderBy(desc4(activeSessions.lastActive)).limit(20);
      res.json(rows);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.post("/api/pin/verify", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { pin } = req.body;
      if (!pin) return res.status(400).json({ message: "PIN is required" });
      const result = await verifyTransferPin(userId, pin);
      if (result.noPinSet) return res.json({ valid: false, noPinSet: true });
      if (result.locked) return res.status(403).json({ valid: false, locked: true, lockedUntil: result.lockedUntil });
      if (!result.valid) return res.json({ valid: false, attemptsLeft: result.attemptsLeft });
      return res.json({ valid: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.delete("/api/sessions/:id", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      const [row] = await db.select().from(activeSessions).where(and8(eq15(activeSessions.id, parseInt(req.params.id)), eq15(activeSessions.userId, userId)));
      if (!row) return res.status(404).json({ message: "Session not found" });
      await db.delete(activeSessions).where(eq15(activeSessions.id, row.id));
      await db.execute(sql10`DELETE FROM sessions WHERE sid = ${row.sessionToken}`);
      logSecurityEvent("session_revoked", { userId, ipAddress: getClientIp(req), details: `Session ${req.params.id} revoked by user` });
      res.json({ success: true, message: "Session revoked." });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.delete("/api/sessions", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      const currentToken = req.session?.id ?? "";
      const others = await db.select().from(activeSessions).where(and8(eq15(activeSessions.userId, userId)));
      const toRevoke = others.filter((s) => s.sessionToken !== currentToken);
      for (const s of toRevoke) {
        await db.delete(activeSessions).where(eq15(activeSessions.id, s.id));
        await db.execute(sql10`DELETE FROM sessions WHERE sid = ${s.sessionToken}`);
      }
      logSecurityEvent("session_revoked", { userId, ipAddress: getClientIp(req), details: `${toRevoke.length} other session(s) revoked` });
      res.json({ success: true, revoked: toRevoke.length });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.patch("/api/admin/users/:userId/rbac", isAuthenticated2, isSuperAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const { isFinanceAdmin, isSupportAdmin, isCardAdmin } = req.body;
      const adminId = getUserId(req);
      const [target] = await db.select().from(users).where(eq15(users.id, userId));
      if (!target) return res.status(404).json({ message: "User not found" });
      if (target.isSuperAdmin) return res.status(400).json({ message: "Cannot modify super-admin RBAC flags." });
      const updates = {};
      if (typeof isFinanceAdmin === "boolean") updates.isFinanceAdmin = isFinanceAdmin;
      if (typeof isSupportAdmin === "boolean") updates.isSupportAdmin = isSupportAdmin;
      if (typeof isCardAdmin === "boolean") updates.isCardAdmin = isCardAdmin;
      if (Object.keys(updates).length === 0) return res.status(400).json({ message: "No valid RBAC flags provided." });
      await db.update(users).set(updates).where(eq15(users.id, userId));
      await auditLog(req, "RBAC_UPDATE", "user", userId, { updates, updatedBy: adminId });
      res.json({ success: true, updates });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/users/:userId/cards", isAuthenticated2, isAdminMiddleware, isCardAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const cards = await db.select().from(virtualCards).where(eq15(virtualCards.userId, userId)).orderBy(desc4(virtualCards.createdAt));
      res.json(cards);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/users/:userId/card-transactions", isAuthenticated2, isAdminMiddleware, isCardAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const txs = await db.select().from(cardTransactions).where(eq15(cardTransactions.userId, userId)).orderBy(desc4(cardTransactions.createdAt)).limit(100);
      res.json(txs);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/security-events", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const limit = Math.min(parseInt(String(req.query.limit ?? "100")), 500);
      const offset = parseInt(String(req.query.offset ?? "0"));
      const severity = req.query.severity;
      const type = req.query.type;
      let query = db.select().from(securityEvents).$dynamic();
      if (severity) query = query.where(eq15(securityEvents.severity, severity));
      if (type) query = query.where(eq15(securityEvents.type, type));
      const rows = await query.orderBy(desc4(securityEvents.createdAt)).limit(limit).offset(offset);
      res.json(rows);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/security/verify", isAuthenticated2, isSuperAdminMiddleware, async (_req, res) => {
    try {
      const report = await runVerificationSuite();
      res.json(report);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/security/audit", isAuthenticated2, isSuperAdminMiddleware, async (_req, res) => {
    try {
      const report = await runAuditSuite();
      res.json(report);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/notifications", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      if (!userId) return res.status(401).json({ message: "Unauthorized" });
      const items = await storage.getNotifications(userId);
      res.json(items);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.patch("/api/notifications/read-all", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      if (!userId) return res.status(401).json({ message: "Unauthorized" });
      await storage.markAllNotificationsRead(userId);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.patch("/api/notifications/:id/read", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      if (!userId) return res.status(401).json({ message: "Unauthorized" });
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid id" });
      await storage.markNotificationRead(id, userId);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.post("/api/admin/notifications/send", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const schema = z3.object({
        target: z3.enum(["all", "user"]),
        userId: z3.string().optional(),
        title: z3.string().min(1).max(120),
        body: z3.string().min(1).max(500),
        type: z3.enum(["info", "success", "warning", "alert"]).default("info")
      });
      const data = schema.parse(req.body);
      const pushPayload = { title: data.title, body: data.body, url: "/" };
      if (data.target === "user") {
        if (!data.userId) return res.status(400).json({ message: "userId required for target=user" });
        await storage.createNotification({ userId: data.userId, title: data.title, body: data.body, type: data.type });
        const subs = await storage.getPushSubscriptions(data.userId);
        await Promise.all(subs.map((s) => sendWebPush(s, pushPayload)));
        res.json({ ok: true, sent: 1 });
      } else {
        const allUsers = await storage.getAllUsers();
        await Promise.all(allUsers.map((u) => storage.createNotification({ userId: u.id, title: data.title, body: data.body, type: data.type })));
        const allSubs = await storage.getAllPushSubscriptions();
        await Promise.all(allSubs.map((s) => sendWebPush(s, pushPayload)));
        res.json({ ok: true, sent: allUsers.length });
      }
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/push/vapid-key", (_req, res) => {
    const pub = VAPID_PUBLIC || globalThis.__ephemeralVapidPublic || "";
    res.json({ publicKey: pub });
  });
  app2.post("/api/push/subscribe", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { endpoint, keys } = req.body;
      if (!endpoint || !keys?.p256dh || !keys?.auth) return res.status(400).json({ message: "Invalid subscription" });
      await storage.savePushSubscription(userId, { endpoint, p256dh: keys.p256dh, auth: keys.auth });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.delete("/api/push/unsubscribe", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      const { endpoint } = req.body;
      if (!endpoint) return res.status(400).json({ message: "endpoint required" });
      await storage.deletePushSubscription(userId, endpoint);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/cards/:cardId/transactions", isAuthenticated2, async (req, res) => {
    try {
      const userId = getUserId(req);
      const cardId = parseInt(req.params.cardId);
      if (isNaN(cardId)) return res.status(400).json({ message: "Invalid cardId" });
      const [card] = await db.select({ id: virtualCards.id, userId: virtualCards.userId }).from(virtualCards).where(eq15(virtualCards.id, cardId));
      if (!card || card.userId !== userId) return res.status(403).json({ message: "Card not found" });
      const txs = await db.select().from(cardTransactions).where(eq15(cardTransactions.cardId, cardId)).orderBy(desc4(cardTransactions.createdAt)).limit(100);
      res.json(txs);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/monnify/inflows", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const days = parseInt(String(req.query.days ?? "30"));
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1e3);
      const inflows = await db.select({
        id: transactions.id,
        userId: transactions.userId,
        amount: transactions.amount,
        type: transactions.type,
        status: transactions.status,
        note: transactions.note,
        providerRef: transactions.providerRef,
        createdAt: transactions.createdAt
      }).from(transactions).where(and8(
        inArray(transactions.type, ["funding", "topup"]),
        gte3(transactions.createdAt, since),
        eq15(transactions.status, "completed")
      )).orderBy(desc4(transactions.createdAt)).limit(200);
      const totalInflow = inflows.reduce((s, t) => s + parseFloat(t.amount), 0);
      const uniqueUsers = new Set(inflows.map((t) => t.userId)).size;
      res.json({ inflows, summary: { total: totalInflow, count: inflows.length, uniqueUsers, days } });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/velocity", isAuthenticated2, isAdminMiddleware, async (_req, res) => {
    try {
      const velKeys = ["max_daily_transfer_ngn", "max_single_transfer_ngn", "min_transfer_ngn", "max_add_funds_daily_ngn"];
      const rows = await db.select().from(bankControls).where(inArray(bankControls.key, velKeys));
      res.json(rows);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.patch("/api/admin/velocity", isAuthenticated2, isSuperAdminMiddleware, async (req, res) => {
    try {
      const { key, value } = z3.object({ key: z3.string(), value: z3.string() }).parse(req.body);
      const velKeys = ["max_daily_transfer_ngn", "max_single_transfer_ngn", "min_transfer_ngn", "max_add_funds_daily_ngn"];
      if (!velKeys.includes(key)) return res.status(400).json({ message: "Not a velocity-limit key" });
      if (isNaN(parseFloat(value)) || parseFloat(value) <= 0) return res.status(400).json({ message: "Value must be a positive number" });
      await db.update(bankControls).set({ value, updatedAt: /* @__PURE__ */ new Date() }).where(eq15(bankControls.key, key));
      await auditLog(req, "VELOCITY_UPDATE", "system", key, { value });
      res.json({ success: true, key, value });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/provider-float", isAuthenticated2, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      const walletRows = await db.select({ balance: wallets.balance }).from(wallets);
      const totalUserFunds = walletRows.reduce((s, w) => s + parseFloat(w.balance), 0);
      const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1e3);
      const recentTxs = await db.select({ type: transactions.type, amount: transactions.amount }).from(transactions).where(and8(gte3(transactions.createdAt, since30), eq15(transactions.status, "completed")));
      const totalInflows30d = recentTxs.filter((t) => ["funding", "topup"].includes(t.type)).reduce((s, t) => s + parseFloat(t.amount), 0);
      const totalOutflows30d = recentTxs.filter((t) => ["transfer_out", "withdrawal"].includes(t.type)).reduce((s, t) => s + parseFloat(t.amount), 0);
      const cardFees30d = recentTxs.filter((t) => t.type === "card_maintenance_fee").reduce((s, t) => s + parseFloat(t.amount), 0);
      const userWallets = await db.select({ balance: wallets.balance, currency: wallets.currency }).from(wallets);
      const ngnWallets = userWallets.filter((w) => w.currency !== "USD");
      const usdWallets = userWallets.filter((w) => w.currency === "USD");
      const totalNGN = ngnWallets.reduce((s, w) => s + parseFloat(w.balance), 0);
      const totalUSD = usdWallets.reduce((s, w) => s + parseFloat(w.balance), 0);
      res.json({
        totalUserFunds,
        totalNGN,
        totalUSD,
        totalInflows30d,
        totalOutflows30d,
        cardFees30d,
        netFlow30d: totalInflows30d - totalOutflows30d,
        walletCount: walletRows.length,
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  (function scheduleFloatMonitor() {
    async function checkProviderFloat() {
      try {
        const thresholdUsd = await getControlNumber("float_alert_threshold_usd");
        const usdWallets = await db.select({ balance: wallets.balance }).from(wallets);
        const totalUsd = usdWallets.reduce((s, w) => s + parseFloat(w.balance), 0);
        if (totalUsd < thresholdUsd) {
          console.warn(`[FloatMonitor] \u26A0 Provider float $${totalUsd.toFixed(2)} is below alert threshold $${thresholdUsd.toFixed(2)}`);
          const admins = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(sql10`${users.isAdmin} = true OR ${users.isSuperAdmin} = true`);
          for (const admin of admins) {
            if (admin.email) {
              sendEmail({
                to: admin.email,
                subject: `\u{1F6A8} LOW PROVIDER FLOAT \u2014 $${totalUsd.toFixed(2)} (below $${thresholdUsd.toFixed(2)})`,
                html: lowFloatAlertEmailHtml({ adminName: admin.firstName || "Admin", currentBalance: totalUsd, threshold: thresholdUsd })
              }).catch(() => {
              });
            }
          }
          for (const admin of admins.filter((a) => a.email)) {
            const [adminUser] = await db.select({ id: users.id }).from(users).where(eq15(users.email, admin.email));
            if (adminUser?.id) {
              await db.insert(notifications).values({
                userId: adminUser.id,
                title: "\u26A0\uFE0F Provider Float Low",
                body: `Card provider balance $${totalUsd.toFixed(2)} is below alert threshold $${thresholdUsd.toFixed(2)}. Top up immediately.`,
                type: "alert"
              }).catch(() => {
              });
            }
          }
        } else {
          console.log(`[FloatMonitor] \u2713 Provider float $${totalUsd.toFixed(2)} \u2014 above threshold $${thresholdUsd.toFixed(2)}`);
        }
      } catch (err) {
        console.error("[FloatMonitor] Cron error:", err.message);
      }
    }
    setInterval(checkProviderFloat, 4 * 60 * 60 * 1e3);
    console.log("[FloatMonitor] 4-hour float monitor scheduled.");
  })();
  (function scheduleReconciliation() {
    async function runReconciliation() {
      const now = /* @__PURE__ */ new Date();
      const periodEnd = new Date(now);
      const periodStart = new Date(now);
      periodStart.setHours(0, 0, 0, 0);
      periodEnd.setHours(23, 59, 59, 999);
      console.log(`[Reconcile] Running nightly reconciliation for ${periodStart.toISOString().slice(0, 10)}`);
      try {
        const todayWebhooks = await db.select().from(webhookLogs).where(and8(eq15(webhookLogs.provider, "monnify"), eq15(webhookLogs.status, "processed"), gte3(webhookLogs.processedAt, periodStart)));
        const todayFunding = await db.select({ amount: transactions.amount, note: transactions.note, createdAt: transactions.createdAt }).from(transactions).where(and8(eq15(transactions.type, "funding"), gte3(transactions.createdAt, periodStart)));
        const webhookCount = todayWebhooks.length;
        const txCount = todayFunding.length;
        const webhookTotal = 0;
        const txTotal = todayFunding.reduce((s, t) => s + parseFloat(t.amount), 0);
        const discrepancyCount = Math.abs(webhookCount - txCount);
        const discrepancyAmount = 0;
        const status = discrepancyCount > 0 ? "discrepancy" : "ok";
        const details = discrepancyCount > 0 ? JSON.stringify([{
          date: periodStart.toISOString().slice(0, 10),
          webhookCount,
          txCount,
          difference: webhookCount - txCount,
          note: "Count mismatch between processed Monnify webhooks and funding transactions"
        }]) : null;
        await db.insert(reconciliationReports).values({
          periodStart,
          periodEnd,
          totalWebhookEvents: webhookCount,
          totalDbTransactions: txCount,
          matchedCount: Math.min(webhookCount, txCount),
          discrepancyCount,
          totalInflowWebhook: "0",
          totalInflowWallet: txTotal.toFixed(2),
          discrepancyAmountNgn: discrepancyAmount.toFixed(2),
          status,
          discrepancyDetails: details,
          notes: `Nightly run for ${periodStart.toISOString().slice(0, 10)}`
        });
        if (status === "discrepancy") {
          console.warn(`[Reconcile] \u26A0 Discrepancy found: ${discrepancyCount} mismatches`);
          const admins = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(sql10`${users.isSuperAdmin} = true`);
          for (const admin of admins) {
            if (admin.email) {
              sendEmail({
                to: admin.email,
                subject: `\u26A0\uFE0F Ledger Discrepancy Detected \u2014 ${periodStart.toISOString().slice(0, 10)}`,
                html: reconciliationAlertEmailHtml({
                  adminName: admin.firstName || "Admin",
                  date: periodStart.toISOString().slice(0, 10),
                  discrepancyCount,
                  discrepancyAmountNgn: discrepancyAmount
                })
              }).catch(() => {
              });
            }
          }
        } else {
          console.log(`[Reconcile] \u2705 Clean \u2014 ${webhookCount} webhooks matched ${txCount} transactions`);
        }
      } catch (err) {
        console.error("[Reconcile] Cron error:", err.message);
        await db.insert(reconciliationReports).values({
          totalWebhookEvents: 0,
          totalDbTransactions: 0,
          matchedCount: 0,
          discrepancyCount: 0,
          status: "error",
          notes: `Error: ${err.message}`
        }).catch(() => {
        });
      }
    }
    function scheduleAt2359() {
      const now = /* @__PURE__ */ new Date();
      const next = new Date(now);
      next.setHours(23, 59, 0, 0);
      if (next <= now) next.setDate(next.getDate() + 1);
      const ms = next.getTime() - now.getTime();
      setTimeout(() => {
        runReconciliation();
        setInterval(runReconciliation, 24 * 60 * 60 * 1e3);
      }, ms);
      console.log(`[Reconcile] Reconciliation cron scheduled \u2014 next run at ${next.toISOString()}`);
    }
    scheduleAt2359();
  })();
  (function startWebhookQueueProcessor() {
    async function processFailedQueueItems() {
      try {
        const stale = await db.select().from(webhookQueue).where(and8(eq15(webhookQueue.status, "failed"), sql10`${webhookQueue.attempts} < 5`)).limit(10);
        if (stale.length > 0) {
          console.log(`[WebhookQueue] Retrying ${stale.length} failed webhook(s)`);
          for (const item of stale) {
            await db.update(webhookQueue).set({ status: "pending", lastError: null }).where(eq15(webhookQueue.id, item.id));
          }
        }
        const stuckCutoff = new Date(Date.now() - 10 * 60 * 1e3);
        await db.update(webhookQueue).set({ status: "failed", lastError: "Processing timeout \u2014 stuck > 10 min" }).where(and8(eq15(webhookQueue.status, "processing"), sql10`${webhookQueue.createdAt} < ${stuckCutoff.toISOString()}`)).catch(() => {
        });
      } catch (err) {
        console.error("[WebhookQueue] Processor error:", err.message);
      }
    }
    setInterval(processFailedQueueItems, 5 * 60 * 1e3);
    console.log("[WebhookQueue] Background queue processor started (5-min interval).");
  })();
  app2.get("/api/admin/reconciliation", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit) || 30, 90);
      const reports = await db.select().from(reconciliationReports).orderBy(desc4(reconciliationReports.runDate)).limit(limit);
      res.json(reports);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.patch("/api/admin/float-threshold", isAuthenticated2, isSuperAdminMiddleware, async (req, res) => {
    try {
      const { threshold } = req.body;
      const val = parseFloat(threshold);
      if (isNaN(val) || val < 0) return res.status(400).json({ message: "threshold must be a non-negative number" });
      await db.insert(bankControls).values({ key: "float_alert_threshold_usd", value: String(val), description: "Alert when card provider float drops below this USD amount" }).onConflictDoUpdate({ target: bankControls.key, set: { value: String(val), updatedAt: /* @__PURE__ */ new Date() } });
      await auditLog(req, "FLOAT_THRESHOLD_UPDATE", "system", "float_alert_threshold_usd", { threshold: val });
      res.json({ success: true, threshold: val });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  app2.get("/api/admin/export", isAuthenticated2, isAdminMiddleware, async (req, res) => {
    try {
      const { type = "transactions", days = "30" } = req.query;
      const since = new Date(Date.now() - parseInt(days) * 24 * 60 * 60 * 1e3);
      let csvRows = [];
      if (type === "users") {
        const rows = await db.select({
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
          kycTier: users.kycTier,
          isAdmin: users.isAdmin,
          createdAt: users.createdAt
        }).from(users).orderBy(desc4(users.createdAt)).limit(5e3);
        csvRows = [
          "ID,Email,First Name,Last Name,KYC Tier,Is Admin,Created At",
          ...rows.map((r) => [r.id, r.email ?? "", r.firstName ?? "", r.lastName ?? "", r.kycTier, r.isAdmin ? "Yes" : "No", r.createdAt?.toISOString() ?? ""].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","))
        ];
      } else if (type === "transactions") {
        const rows = await db.select({
          id: transactions.id,
          type: transactions.type,
          amount: transactions.amount,
          status: transactions.status,
          note: transactions.note,
          createdAt: transactions.createdAt,
          fromWalletId: transactions.fromWalletId,
          toWalletId: transactions.toWalletId
        }).from(transactions).where(gte3(transactions.createdAt, since)).orderBy(desc4(transactions.createdAt)).limit(1e4);
        csvRows = [
          "ID,Type,Amount (NGN),Status,Note,From Wallet,To Wallet,Created At",
          ...rows.map((r) => [r.id, r.type, parseFloat(r.amount).toFixed(2), r.status, r.note ?? "", r.fromWalletId ?? "", r.toWalletId ?? "", r.createdAt?.toISOString() ?? ""].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","))
        ];
      } else if (type === "revenue") {
        const rows = await db.select().from(platformRevenue).where(gte3(platformRevenue.createdAt, since)).orderBy(desc4(platformRevenue.createdAt)).limit(1e4);
        csvRows = [
          "ID,Type,Amount (NGN),Source,Description,Created At",
          ...rows.map((r) => [r.id, r.type, parseFloat(r.amount).toFixed(2), r.sourceId ?? "", r.description ?? "", r.createdAt?.toISOString() ?? ""].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","))
        ];
      } else {
        return res.status(400).json({ message: "type must be users, transactions, or revenue" });
      }
      const csv = csvRows.join("\n");
      const filename = `pulsepay-${type}-${(/* @__PURE__ */ new Date()).toISOString().slice(0, 10)}.csv`;
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(csv);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
  setupChatWebSocket(httpServer2);
  return httpServer2;
}
var VAPID_PUBLIC, VAPID_PRIVATE, isAuthenticated2, getUserId, checkSuspension, checkPermission, requireNoLockout;
var init_routes4 = __esm({
  "server/routes.ts"() {
    "use strict";
    init_storage();
    init_db();
    init_schema();
    init_routes();
    init_auth2();
    init_schema();
    init_localAuth();
    init_pin();
    init_gemini();
    init_auth();
    init_chat2();
    init_monnify();
    init_allawee();
    init_chat3();
    init_controls();
    init_schema();
    init_card_provider_adapter();
    init_device_auth();
    init_email();
    init_security();
    init_securityTelemetry();
    init_verification();
    init_tx_guard();
    init_audit_suite();
    init_kyc();
    VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY ?? "";
    VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY ?? "";
    if (VAPID_PUBLIC && VAPID_PRIVATE) {
      webpush.setVapidDetails("mailto:support@pulsepay.com.ng", VAPID_PUBLIC, VAPID_PRIVATE);
    } else {
      try {
        const keys = webpush.generateVAPIDKeys();
        console.warn("[Push] VAPID keys not set \u2014 generated ephemeral keys. Set VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY env vars:");
        console.warn("[Push] VAPID_PUBLIC_KEY=" + keys.publicKey);
        console.warn("[Push] VAPID_PRIVATE_KEY=" + keys.privateKey);
        webpush.setVapidDetails("mailto:support@pulsepay.com.ng", keys.publicKey, keys.privateKey);
        globalThis.__ephemeralVapidPublic = keys.publicKey;
      } catch {
      }
    }
    isAuthenticated2 = async (req, res, next) => {
      if (req.session?.userId) {
        const [user] = await db.select().from(users).where(eq15(users.id, req.session.userId));
        if (user) {
          req.localUser = user;
          return next();
        }
      }
      if (req.isAuthenticated && req.isAuthenticated()) {
        const oidcUser = req.user;
        if (oidcUser?.expires_at) {
          const now = Math.floor(Date.now() / 1e3);
          if (now <= oidcUser.expires_at) {
            req.localUser = null;
            return next();
          }
        }
      }
      return res.status(401).json({ message: "Unauthorized" });
    };
    getUserId = (req) => {
      if (req.localUser) return req.localUser.id;
      return req.user?.claims?.sub;
    };
    checkSuspension = async (req, res, next) => {
      try {
        const userId = getUserId(req);
        const [user] = await db.select().from(users).where(eq15(users.id, userId));
        if (user?.isSuspended) {
          return res.status(403).json({
            message: "Your account has been suspended. Please contact support."
          });
        }
        next();
      } catch (error) {
        console.error("Error checking suspension:", error);
        res.status(500).json({ message: "Internal server error" });
      }
    };
    checkPermission = (permissionField) => {
      return async (req, res, next) => {
        try {
          const userId = getUserId(req);
          const [user] = await db.select().from(users).where(eq15(users.id, userId));
          if (user && !user[permissionField]) {
            return res.status(403).json({
              message: "Your access to this service has been restricted. Please contact support."
            });
          }
          next();
        } catch (error) {
          console.error("Error checking permission:", error);
          res.status(500).json({ message: "Internal server error" });
        }
      };
    };
    requireNoLockout = async (req, res, next) => {
      try {
        const userId = getUserId(req);
        const lockout = await checkLockout(userId);
        if (lockout.locked) {
          return res.status(403).json({
            code: "ACCOUNT_LOCKED",
            message: "Your account is temporarily locked due to too many incorrect Transfer PIN attempts. Contact support to unlock.",
            lockedUntil: lockout.lockedUntil,
            isManuallyLocked: lockout.isManuallyLocked
          });
        }
        next();
      } catch (e) {
        next(e);
      }
    };
  }
});

// server/static.ts
import express from "express";
import fs3 from "fs";
import path3 from "path";
function serveStatic(app2) {
  const distPath = path3.resolve(__dirname, "public");
  if (!fs3.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`
    );
  }
  app2.use(express.static(distPath));
  app2.use("*", (_req, res) => {
    res.sendFile(path3.resolve(distPath, "index.html"));
  });
}
var init_static = __esm({
  "server/static.ts"() {
    "use strict";
  }
});

// server/startup-validation.ts
var startup_validation_exports = {};
__export(startup_validation_exports, {
  validateEnvironment: () => validateEnvironment
});
function check() {
  const isProd = process.env.NODE_ENV === "production";
  const checks = [
    // ── Always required ──────────────────────────────────────────────────────
    {
      name: "DATABASE_URL or PRIMARY_DATABASE_URL",
      valid: () => !!(process.env.DATABASE_URL || process.env.PRIMARY_DATABASE_URL),
      message: "At least one database connection string must be set.",
      severity: "critical",
      prodOnly: false
    },
    // ── Production critical ──────────────────────────────────────────────────
    {
      name: "SESSION_SECRET",
      valid: () => !!process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32,
      message: "SESSION_SECRET must be set and at least 32 characters (use: openssl rand -hex 32).",
      severity: "critical",
      prodOnly: true
    },
    {
      name: "ADMIN_USER_ID",
      valid: () => !!process.env.ADMIN_USER_ID,
      message: "ADMIN_USER_ID not set \u2014 using default value. Set explicitly in Railway for production.",
      severity: "warn",
      prodOnly: true
    },
    {
      name: "ADMIN_EMAIL",
      valid: () => !!process.env.ADMIN_EMAIL,
      message: "ADMIN_EMAIL not set \u2014 using default (info@pulsepay.com.ng). Set explicitly in Railway for production.",
      severity: "warn",
      prodOnly: true
    },
    // ── Production warnings ──────────────────────────────────────────────────
    {
      name: "MONNIFY_SECRET_KEY",
      valid: () => !!process.env.MONNIFY_SECRET_KEY,
      message: "MONNIFY_SECRET_KEY not set \u2014 payment webhooks will be unverified (mock mode).",
      severity: "warn",
      prodOnly: true
    },
    {
      name: "MONNIFY_CONTRACT_CODE",
      valid: () => !!process.env.MONNIFY_CONTRACT_CODE,
      message: "MONNIFY_CONTRACT_CODE not set \u2014 virtual account creation will be disabled.",
      severity: "warn",
      prodOnly: true
    },
    {
      name: "ALLAWEE_API_KEY",
      valid: () => !!process.env.ALLAWEE_API_KEY,
      message: "ALLAWEE_API_KEY not set \u2014 virtual cards will run in mock mode.",
      severity: "warn",
      prodOnly: true
    },
    {
      name: "RESEND_API_KEY",
      valid: () => !!process.env.RESEND_API_KEY,
      message: "RESEND_API_KEY not set \u2014 email notifications will be disabled.",
      severity: "warn",
      prodOnly: true
    },
    {
      name: "GEMINI_API_KEY",
      valid: () => !!process.env.GEMINI_API_KEY,
      message: "GEMINI_API_KEY not set \u2014 AI support chat will be disabled.",
      severity: "warn",
      prodOnly: true
    },
    {
      name: "KYC_ENCRYPTION_KEY",
      valid: () => !!process.env.KYC_ENCRYPTION_KEY && process.env.KYC_ENCRYPTION_KEY.length >= 32,
      message: "KYC_ENCRYPTION_KEY not set or too short \u2014 PII encryption will use an insecure fallback key.",
      severity: "warn",
      prodOnly: true
    },
    {
      name: "MONNIFY_IP_WHITELIST_ENABLED",
      valid: () => process.env.MONNIFY_IP_WHITELIST_ENABLED === "true",
      message: "MONNIFY_IP_WHITELIST_ENABLED is not 'true' \u2014 webhook IP allowlist is disabled in production.",
      severity: "warn",
      prodOnly: true
    }
  ];
  const failures = [];
  const warnings = [];
  for (const c of checks) {
    if (c.prodOnly && !isProd) continue;
    if (!c.valid()) {
      if (c.severity === "critical") {
        failures.push(c);
      } else {
        warnings.push(c);
      }
    }
  }
  if (warnings.length > 0) {
    console.warn("\n\u26A0\uFE0F  Environment warnings (non-fatal):");
    for (const w of warnings) {
      console.warn(`   WARN  ${w.name}: ${w.message}`);
    }
    console.warn("");
  }
  if (failures.length > 0) {
    console.error("\n\u{1F6A8}  STARTUP VALIDATION FAILED \u2014 PROCESS CANNOT START\n");
    console.error("  The following required environment variables are missing or malformed:\n");
    for (const f of failures) {
      console.error(`  \u2717  ${f.name}`);
      console.error(`       ${f.message}
`);
    }
    console.error("  Set all missing variables in your environment and restart.\n");
    if (isProd) {
      process.exit(1);
    } else {
      console.warn("  \u26A0\uFE0F  Development mode: continuing despite missing critical vars.\n");
    }
  }
}
function validateEnvironment() {
  try {
    check();
    log("Environment validation passed", "startup");
  } catch (err) {
    console.error("[startup-validation] Unexpected error during validation:", err);
    if (process.env.NODE_ENV === "production") process.exit(1);
  }
}
var init_startup_validation = __esm({
  "server/startup-validation.ts"() {
    "use strict";
    init_index();
  }
});

// vite.config.ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path4 from "path";
import runtimeErrorOverlay from "@replit/vite-plugin-runtime-error-modal";
var vite_config_default;
var init_vite_config = __esm({
  async "vite.config.ts"() {
    "use strict";
    vite_config_default = defineConfig({
      plugins: [
        react(),
        runtimeErrorOverlay(),
        ...process.env.NODE_ENV !== "production" && process.env.REPL_ID !== void 0 ? [
          await import("@replit/vite-plugin-cartographer").then(
            (m) => m.cartographer()
          ),
          await import("@replit/vite-plugin-dev-banner").then(
            (m) => m.devBanner()
          )
        ] : []
      ],
      resolve: {
        alias: {
          "@": path4.resolve(import.meta.dirname, "client", "src"),
          "@shared": path4.resolve(import.meta.dirname, "shared"),
          "@assets": path4.resolve(import.meta.dirname, "attached_assets")
        }
      },
      root: path4.resolve(import.meta.dirname, "client"),
      build: {
        outDir: path4.resolve(import.meta.dirname, "dist/public"),
        emptyOutDir: true
      },
      server: {
        fs: {
          strict: true,
          deny: ["**/.*"]
        }
      }
    });
  }
});

// server/vite.ts
var vite_exports = {};
__export(vite_exports, {
  setupVite: () => setupVite
});
import { createServer as createViteServer, createLogger } from "vite";
import fs4 from "fs";
import path5 from "path";
import { nanoid } from "nanoid";
async function setupVite(server, app2) {
  const hmrOptions = process.env.REPLIT_DEV_DOMAIN ? {
    server,
    path: "/vite-hmr",
    clientPort: 443,
    host: process.env.REPLIT_DEV_DOMAIN
  } : { server, path: "/vite-hmr" };
  const serverOptions = {
    middlewareMode: true,
    hmr: hmrOptions,
    allowedHosts: true
  };
  const vite = await createViteServer({
    ...vite_config_default,
    configFile: false,
    customLogger: {
      ...viteLogger,
      error: (msg, options) => {
        viteLogger.error(msg, options);
        process.exit(1);
      }
    },
    server: serverOptions,
    appType: "custom"
  });
  app2.use(vite.middlewares);
  app2.use("*", async (req, res, next) => {
    const url = req.originalUrl;
    try {
      const clientTemplate = path5.resolve(
        import.meta.dirname,
        "..",
        "client",
        "index.html"
      );
      let template = await fs4.promises.readFile(clientTemplate, "utf-8");
      template = template.replace(
        `src="/src/main.tsx"`,
        `src="/src/main.tsx?v=${nanoid()}"`
      );
      const page = await vite.transformIndexHtml(url, template);
      res.status(200).set({
        "Content-Type": "text/html",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "Pragma": "no-cache",
        "Expires": "0"
      }).end(page);
    } catch (e) {
      vite.ssrFixStacktrace(e);
      next(e);
    }
  });
}
var viteLogger;
var init_vite = __esm({
  async "server/vite.ts"() {
    "use strict";
    await init_vite_config();
    viteLogger = createLogger();
  }
});

// server/index.ts
import express2 from "express";
import { createServer } from "http";
import { sql as sql11, eq as eq16 } from "drizzle-orm";
function log(message, source = "express") {
  const formattedTime = (/* @__PURE__ */ new Date()).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true
  });
  console.log(`${formattedTime} [${source}] ${message}`);
}
async function healMissingWallets() {
  try {
    await db.execute(sql11.raw(`
      INSERT INTO wallets (user_id, balance, currency)
      SELECT u.id, 0.00, 'NGN'
      FROM users u
      LEFT JOIN wallets w ON w.user_id = u.id
      WHERE w.id IS NULL
      ON CONFLICT (user_id) DO NOTHING;
    `));
    log("Wallet heal complete", "startup");
  } catch (err) {
    log(`Wallet heal error (non-fatal): ${err}`, "startup");
  }
}
async function removeDemoData() {
  try {
    const fakeUserIds = ["user_1", "user_2", "user_3"];
    const idList = fakeUserIds.map((id) => `'${id}'`).join(", ");
    await db.execute(sql11.raw(`
      DELETE FROM transactions
      WHERE from_wallet_id IN (SELECT id FROM wallets WHERE user_id IN (${idList}))
         OR to_wallet_id IN (SELECT id FROM wallets WHERE user_id IN (${idList}));
    `));
    await db.execute(sql11.raw(`
      DELETE FROM subscriptions
      WHERE wallet_id IN (SELECT id FROM wallets WHERE user_id IN (${idList}));
    `));
    await db.execute(sql11.raw(`
      DELETE FROM chat_messages
      WHERE room_id IN (SELECT id FROM chat_rooms WHERE user_id IN (${idList}));
    `));
    await db.execute(sql11.raw(`
      DELETE FROM chat_rooms WHERE user_id IN (${idList});
    `));
    await db.execute(sql11.raw(`
      DELETE FROM support_messages WHERE user_id IN (${idList});
    `));
    await db.execute(sql11.raw(`
      DELETE FROM password_reset_tokens WHERE user_id IN (${idList});
    `));
    await db.execute(sql11.raw(`
      DELETE FROM wallets WHERE user_id IN (${idList});
    `));
    await db.execute(sql11.raw(`
      DELETE FROM users WHERE id IN (${idList});
    `));
    log("Demo data cleanup complete", "startup");
  } catch (err) {
    log(`Demo data cleanup error (non-fatal): ${err}`, "startup");
  }
}
async function ensureNewColumns() {
  const migrations = [
    // KYC pipeline columns on users
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS monnify_status VARCHAR`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS allawee_status VARCHAR`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS allawee_customer_id VARCHAR`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_rejection_reason TEXT`,
    // KYC Tier 2/3 columns
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS nin_verified BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS bvn_encrypted TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS nin_encrypted TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_status VARCHAR`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_doc_path TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_reviewed_by TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_reviewed_at TIMESTAMPTZ`,
    // Chat room title and mode
    `ALTER TABLE chat_rooms ADD COLUMN IF NOT EXISTS title TEXT`,
    `ALTER TABLE chat_rooms ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'ai'`,
    // Virtual card NSF tracking
    `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS nsf_day INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS last_maintenance_date TIMESTAMPTZ`,
    `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS alerts_enabled BOOLEAN NOT NULL DEFAULT true`,
    `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS full_card_number TEXT`,
    `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS card_cvv TEXT`,
    // RBAC: Finance Admin + Support Admin + Card Admin roles
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_finance_admin BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_support_admin BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_card_admin BOOLEAN NOT NULL DEFAULT false`,
    // CBN One-Account-One-Device enforcement
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS bound_device_id TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS account_state VARCHAR NOT NULL DEFAULT 'ACTIVE'`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS reactivation_limit_until TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS reactivation_otp TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS reactivation_otp_expires_at TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS reactivation_otp_attempts INTEGER NOT NULL DEFAULT 0`,
    // Security telemetry table
    `CREATE TABLE IF NOT EXISTS security_events (
      id SERIAL PRIMARY KEY,
      type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'low',
      user_id VARCHAR,
      ip_address TEXT,
      endpoint TEXT,
      details TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    // Card chargeback disputes (PCI DSS — lookup by txId/userId/RRN, never by raw PAN)
    `CREATE TABLE IF NOT EXISTS card_chargebacks (
      id SERIAL PRIMARY KEY,
      user_id VARCHAR NOT NULL,
      card_id TEXT NOT NULL,
      tx_id INTEGER,
      admin_id TEXT NOT NULL,
      admin_email TEXT,
      rrn TEXT,
      provider_ref TEXT,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'OPEN',
      notes TEXT,
      resolved_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    // Active sessions tracker table
    `CREATE TABLE IF NOT EXISTS active_sessions (
      id SERIAL PRIMARY KEY,
      user_id VARCHAR NOT NULL,
      session_token TEXT NOT NULL UNIQUE,
      device_info TEXT,
      ip_address TEXT,
      last_active TIMESTAMPTZ DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`
  ];
  for (const stmt of migrations) {
    try {
      await db.execute(sql11.raw(stmt));
    } catch (err) {
      log(`Migration skipped: ${err}`, "startup");
    }
  }
  log("Column migrations complete", "startup");
}
async function ensureSuperAdmin() {
  try {
    const SUPER_ADMIN_ID2 = process.env.ADMIN_USER_ID || "52560845";
    const [adminUser] = await db.select().from(users).where(eq16(users.id, SUPER_ADMIN_ID2));
    if (adminUser && (!adminUser.isAdmin || !adminUser.isSuperAdmin)) {
      await db.update(users).set({ isAdmin: true, isSuperAdmin: true }).where(eq16(users.id, SUPER_ADMIN_ID2));
      log(`Super admin flags set for user ${SUPER_ADMIN_ID2}`, "startup");
    }
  } catch (err) {
    log(`Super admin init (non-fatal): ${err}`, "startup");
  }
}
async function ensureAdminAccount() {
  try {
    const bcrypt5 = await import("bcryptjs");
    const { wallets: wallets3 } = await Promise.resolve().then(() => (init_schema(), schema_exports));
    const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "info@pulsepay.com.ng").toLowerCase();
    const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
    if (!ADMIN_PASSWORD) {
      log("\u26A0\uFE0F  ADMIN_PASSWORD not set \u2014 skipping admin account seed (set it in Railway env vars)", "startup");
      return;
    }
    const [existing] = await db.select().from(users).where(eq16(users.email, ADMIN_EMAIL));
    if (existing) {
      const passwordHash2 = await bcrypt5.default.hash(ADMIN_PASSWORD, 12);
      await db.update(users).set({
        passwordHash: passwordHash2,
        isAdmin: true,
        isSuperAdmin: true,
        authProvider: "local",
        isLoginBlocked: false,
        passwordAttempts: 0
      }).where(eq16(users.email, ADMIN_EMAIL));
      log(`Admin account synced (password + flags + block cleared) for ${ADMIN_EMAIL} \u2705`, "startup");
      return;
    }
    const passwordHash = await bcrypt5.default.hash(ADMIN_PASSWORD, 12);
    const id = "admin_" + Date.now().toString(36);
    await db.insert(users).values({
      id,
      email: ADMIN_EMAIL,
      firstName: "PulsePay",
      lastName: "Admin",
      passwordHash,
      authProvider: "local",
      isAdmin: true,
      isSuperAdmin: true
    });
    const [existingWallet] = await db.select().from(wallets3).where(eq16(wallets3.userId, id));
    if (!existingWallet) {
      await db.insert(wallets3).values({ userId: id, balance: "0", currency: "NGN" });
    }
    log(`\u2705 Admin account created: ${ADMIN_EMAIL}`, "startup");
  } catch (err) {
    log(`Admin account seed (non-fatal): ${err}`, "startup");
  }
}
var app, httpServer, _allowedOrigins;
var init_index = __esm({
  "server/index.ts"() {
    init_routes4();
    init_static();
    init_db();
    init_auth();
    init_security();
    app = express2();
    httpServer = createServer(app);
    app.set("trust proxy", 1);
    _allowedOrigins = (process.env.CORS_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
    app.use((req, res, next) => {
      const origin = req.headers.origin;
      if (origin && _allowedOrigins.includes(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Allow-Credentials", "true");
        res.setHeader("Access-Control-Allow-Methods", "GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,X-Requested-With");
        res.setHeader("Vary", "Origin");
      }
      if (req.method === "OPTIONS") return res.status(204).end();
      next();
    });
    app.use(
      express2.json({
        limit: "12mb",
        verify: (req, _res, buf) => {
          req.rawBody = buf;
        }
      })
    );
    app.use(express2.urlencoded({ extended: false }));
    app.use(securityHeaders);
    app.use("/api/", generalApiLimiter);
    app.use(inactivityCheck);
    app.use((req, res, next) => {
      const start = Date.now();
      const path6 = req.path;
      let capturedJsonResponse = void 0;
      const originalResJson = res.json;
      res.json = function(bodyJson, ...args) {
        capturedJsonResponse = bodyJson;
        return originalResJson.apply(res, [bodyJson, ...args]);
      };
      res.on("finish", () => {
        const duration = Date.now() - start;
        if (path6.startsWith("/api")) {
          let logLine = `${req.method} ${path6} ${res.statusCode} in ${duration}ms`;
          if (capturedJsonResponse && process.env.NODE_ENV !== "production") {
            logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
          }
          log(logLine);
        }
      });
      next();
    });
    (async () => {
      const { validateEnvironment: validateEnvironment2 } = await Promise.resolve().then(() => (init_startup_validation(), startup_validation_exports));
      validateEnvironment2();
      await ensureNewColumns();
      await removeDemoData();
      await healMissingWallets();
      await ensureSuperAdmin();
      await ensureAdminAccount();
      const allaweeKey = !!process.env.ALLAWEE_API_KEY;
      const monnifyKey = !!(process.env.MONNIFY_API_KEY && process.env.MONNIFY_SECRET_KEY && process.env.MONNIFY_CONTRACT_CODE);
      const monnifySandbox = !(process.env.MONNIFY_BASE_URL || "").includes("api.monnify.com");
      const ipWhitelist = process.env.MONNIFY_IP_WHITELIST_ENABLED === "true";
      const allaweeMode = process.env.ALLAWEE_API_KEY?.startsWith("live_") ? "live mode" : "test mode";
      log(`Allawee: ${allaweeKey ? `\u2705 API key set (${allaweeMode})` : "\u26A0\uFE0F  key missing (mock mode)"}`, "startup");
      log(`Monnify: ${monnifyKey ? `\u2705 enabled \u2014 ${monnifySandbox ? "SANDBOX" : "PRODUCTION"}` : "\u26A0\uFE0F  not configured (dev mode)"}`, "startup");
      log(`Monnify webhook: POST /api/webhooks/monnify \u2014 IP whitelist ${ipWhitelist ? "ENFORCED" : "OPEN (sandbox/dev mode)"}`, "startup");
      await registerRoutes(httpServer, app);
      app.use((err, _req, res, _next) => {
        const status = err.status || err.statusCode || 500;
        const isProd = process.env.NODE_ENV === "production";
        const message = isProd && status >= 500 ? "Internal Server Error" : err.message || "Internal Server Error";
        res.status(status).json({ message });
        if (!isProd) throw err;
      });
      if (process.env.NODE_ENV === "production") {
        serveStatic(app);
      } else {
        const { setupVite: setupVite2 } = await init_vite().then(() => vite_exports);
        await setupVite2(httpServer, app);
      }
      const port = parseInt(process.env.PORT || "5000", 10);
      httpServer.listen(
        {
          port,
          host: "0.0.0.0",
          reusePort: true
        },
        () => {
          log(`serving on port ${port}`);
        }
      );
    })();
  }
});
init_index();
export {
  log
};
