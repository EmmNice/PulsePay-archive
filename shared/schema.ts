import { pgTable, text, serial, integer, boolean, timestamp, numeric, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { users } from "./models/auth";
import { relations } from "drizzle-orm";

export * from "./models/auth";

// Wallets table - one per user (UNIQUE on user_id enforced at DB level)
export const wallets = pgTable("wallets", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull().unique().references(() => users.id),
  balance: numeric("balance", { precision: 10, scale: 2 }).default("0.00").notNull(),
  currency: text("currency").default("NGN").notNull(),
});

// Transactions table
export const transactions = pgTable("transactions", {
  id: serial("id").primaryKey(),
  fromWalletId: integer("from_wallet_id").references(() => wallets.id),
  toWalletId: integer("to_wallet_id").references(() => wallets.id),
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  type: text("type").notNull(), // 'subscription', 'topup', 'airtime', 'data', 'electricity', 'cable'
  status: text("status").default("completed").notNull(), // 'completed', 'pending', 'failed'
  note: text("note"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Subscriptions table
export const subscriptions = pgTable("subscriptions", {
  id: serial("id").primaryKey(),
  walletId: integer("wallet_id").notNull().references(() => wallets.id),
  name: text("name").notNull(),
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  frequency: text("frequency").default("monthly").notNull(),
  nextPaymentDate: timestamp("next_payment_date").notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

// Relations
export const walletsRelations = relations(wallets, ({ one, many }) => ({
  user: one(users, {
    fields: [wallets.userId],
    references: [users.id],
  }),
  outgoingTransactions: many(transactions, { relationName: "fromWallet" }),
  incomingTransactions: many(transactions, { relationName: "toWallet" }),
  subscriptions: many(subscriptions),
}));

// Live Chat
export const chatRooms = pgTable("chat_rooms", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  status: text("status").default("open").notNull(), // 'open' | 'closed'
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const chatMessages = pgTable("chat_messages", {
  id: serial("id").primaryKey(),
  roomId: integer("room_id").notNull().references(() => chatRooms.id),
  senderId: varchar("sender_id").notNull(),
  senderName: text("sender_name").notNull(),
  isAdmin: boolean("is_admin").default(false).notNull(),
  message: text("message").notNull(),
  isRead: boolean("is_read").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

export type ChatRoom = typeof chatRooms.$inferSelect;
export type ChatMessage = typeof chatMessages.$inferSelect;

// Password Reset Tokens
export const passwordResetTokens = pgTable("password_reset_tokens", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  token: varchar("token", { length: 128 }).notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  used: boolean("used").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

export type PasswordResetToken = typeof passwordResetTokens.$inferSelect;

// Support Messages
export const supportMessages = pgTable("support_messages", {
  id: serial("id").primaryKey(),
  userId: text("user_id").references(() => users.id), // optional — non-logged-in users can submit
  name: text("name").notNull(),
  email: text("email").notNull(),
  phone: text("phone"),
  subject: text("subject").notNull(),
  message: text("message").notNull(),
  status: text("status").default("open").notNull(), // 'open' | 'resolved'
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertSupportMessageSchema = createInsertSchema(supportMessages)
  .omit({ id: true, createdAt: true, status: true, resolvedAt: true })
  .extend({
    userId: z.string().nullable().optional(),
    name: z.string().min(1, "Name is required"),
    email: z.string().email("Valid email required"),
    phone: z.string().optional(),
    subject: z.string().min(1, "Subject is required"),
    message: z.string().min(1, "Message is required"),
  });
export type SupportMessage = typeof supportMessages.$inferSelect;
export type InsertSupportMessage = z.infer<typeof insertSupportMessageSchema>;

export const transactionsRelations = relations(transactions, ({ one }) => ({
  fromWallet: one(wallets, {
    fields: [transactions.fromWalletId],
    references: [wallets.id],
    relationName: "fromWallet",
  }),
  toWallet: one(wallets, {
    fields: [transactions.toWalletId],
    references: [wallets.id],
    relationName: "toWallet",
  }),
}));

export const subscriptionsRelations = relations(subscriptions, ({ one }) => ({
  wallet: one(wallets, {
    fields: [subscriptions.walletId],
    references: [wallets.id],
  }),
}));

// Paystack virtual accounts — one per user
export const virtualAccounts = pgTable("virtual_accounts", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull().unique().references(() => users.id),
  paystackCustomerCode: text("paystack_customer_code").notNull(),
  paystackCustomerId: text("paystack_customer_id"),
  accountNumber: text("account_number").notNull(),
  accountName: text("account_name").notNull(),
  bankName: text("bank_name").notNull(),
  bankCode: text("bank_code").default("").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

export type VirtualAccount = typeof virtualAccounts.$inferSelect;
export const insertVirtualAccountSchema = createInsertSchema(virtualAccounts).omit({ id: true, createdAt: true });
export type InsertVirtualAccount = z.infer<typeof insertVirtualAccountSchema>;

// Paystack webhook events — for idempotency (prevent double-crediting)
export const paystackEvents = pgTable("paystack_events", {
  id: serial("id").primaryKey(),
  reference: text("reference").notNull().unique(),
  event: text("event").notNull(),
  amount: numeric("amount", { precision: 10, scale: 2 }),
  processed: boolean("processed").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

export type PaystackEvent = typeof paystackEvents.$inferSelect;

// Schemas
export const insertWalletSchema = createInsertSchema(wallets).omit({ id: true });
export const insertTransactionSchema = createInsertSchema(transactions).omit({ id: true, createdAt: true });

// Custom Insert Schema for Subscriptions to handle string dates from client
export const insertSubscriptionSchema = createInsertSchema(subscriptions, {
  nextPaymentDate: z.string().or(z.date()),
}).omit({ id: true, createdAt: true });

// Types
export type Wallet = typeof wallets.$inferSelect;
export type Transaction = typeof transactions.$inferSelect;
export type Subscription = typeof subscriptions.$inferSelect;

export type InsertTransaction = z.infer<typeof insertTransactionSchema>;
export type InsertSubscription = z.infer<typeof insertSubscriptionSchema>;
