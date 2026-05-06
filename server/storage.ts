import { db } from "./db";
import {
  wallets,
  transactions,
  subscriptions,
  supportMessages,
  virtualAccounts,
  paystackEvents,
  type Wallet,
  type Transaction,
  type Subscription,
  type InsertTransaction,
  type InsertSubscription,
  type SupportMessage,
  type InsertSupportMessage,
  type VirtualAccount,
  type InsertVirtualAccount,
} from "@shared/schema";
import { eq, desc, sql, or, and, lte } from "drizzle-orm";
import { users } from "@shared/models/auth";

export interface IStorage {
  // Wallet
  getWallet(userId: string): Promise<Wallet | undefined>;
  createWallet(userId: string): Promise<Wallet>;
  updateBalance(walletId: number, amountChange: number): Promise<Wallet>;
  debitWallet(walletId: number, amount: number, note: string, type?: string): Promise<{ wallet: Wallet; transaction: Transaction }>;
  creditWallet(walletId: number, amount: number, note: string, type?: string): Promise<{ wallet: Wallet; transaction: Transaction }>;
  searchUsers(query: string): Promise<{ id: string, email: string | null, firstName: string | null, lastName: string | null, profileImageUrl: string | null }[]>;

  // Transactions
  createTransaction(transaction: InsertTransaction): Promise<Transaction>;
  getTransactions(walletId: number): Promise<Transaction[]>;

  // Subscriptions
  createSubscription(subscription: InsertSubscription): Promise<Subscription>;
  getSubscriptions(walletId: number): Promise<Subscription[]>;
  cancelSubscription(id: number): Promise<void>;
  processRecurringPayments(): Promise<void>;

  // Virtual Accounts (Paystack DVA)
  getVirtualAccount(userId: string): Promise<VirtualAccount | undefined>;
  getVirtualAccountByCustomerCode(customerCode: string): Promise<VirtualAccount | undefined>;
  createVirtualAccount(data: InsertVirtualAccount): Promise<VirtualAccount>;

  // Paystack Webhook Events (idempotency)
  isPaystackEventProcessed(reference: string): Promise<boolean>;
  recordPaystackEvent(reference: string, event: string, amount: number): Promise<void>;

  // Support
  createSupportMessage(message: InsertSupportMessage): Promise<SupportMessage>;
  updateSupportMessageStatus(id: number, status: "open" | "resolved"): Promise<SupportMessage>;

  // Admin
  getAllUsers(): Promise<{ id: string; email: string | null; firstName: string | null; lastName: string | null; profileImageUrl: string | null; phone: string | null; createdAt: Date | null; balance: string; isAdmin: boolean; isSuperAdmin: boolean; isSuspended: boolean; suspendedReason: string | null }[]>;
  getAllTransactions(): Promise<Transaction[]>;
  getAllSupportMessages(): Promise<SupportMessage[]>;
  getAdminStats(): Promise<{ totalUsers: number; totalTransactions: number; totalVolume: string; totalSupportMessages: number }>;
  setAdminRole(userId: string, isAdmin: boolean): Promise<void>;
  setSuperAdminRole(userId: string, isSuperAdmin: boolean): Promise<void>;
  getUserById(userId: string): Promise<{ isAdmin: boolean; isSuperAdmin: boolean } | undefined>;
}

export class DatabaseStorage implements IStorage {
  async getWallet(userId: string): Promise<Wallet | undefined> {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
    return wallet;
  }

  async createWallet(userId: string): Promise<Wallet> {
    const [wallet] = await db
      .insert(wallets)
      .values({ userId, balance: "0.00", currency: "NGN" })
      .returning();
    return wallet;
  }

  async updateBalance(walletId: number, amountChange: number): Promise<Wallet> {
    // DB-level guard: only update if resulting balance >= 0
    const [wallet] = await db
      .update(wallets)
      .set({
        balance: sql`${wallets.balance} + ${amountChange.toFixed(2)}`,
      })
      .where(
        amountChange < 0
          ? sql`${wallets.id} = ${walletId} AND (${wallets.balance} + ${amountChange.toFixed(2)}) >= 0`
          : eq(wallets.id, walletId)
      )
      .returning();
    if (!wallet) {
      throw new Error("Insufficient balance or wallet not found");
    }
    return wallet;
  }

  // Atomic debit: balance check + balance update + transaction record in one DB transaction.
  // Throws "Insufficient balance" if funds are not enough — no partial state ever written.
  async debitWallet(
    walletId: number,
    amount: number,
    note: string,
    type = "debit",
  ): Promise<{ wallet: Wallet; transaction: Transaction }> {
    if (amount <= 0) throw new Error("Debit amount must be greater than zero");

    return await db.transaction(async (tx) => {
      // Single atomic UPDATE: subtracts only when balance >= amount (DB-enforced)
      const [updated] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} - ${amount.toFixed(2)}::numeric` })
        .where(sql`${wallets.id} = ${walletId} AND ${wallets.balance} >= ${amount.toFixed(2)}::numeric`)
        .returning();

      if (!updated) {
        // Distinguish "wallet missing" from "insufficient funds"
        const [existing] = await tx
          .select({ balance: wallets.balance })
          .from(wallets)
          .where(eq(wallets.id, walletId));
        if (!existing) throw new Error("Wallet not found");
        const available = parseFloat(existing.balance).toLocaleString("en-NG");
        throw new Error(`Insufficient balance. Available: ₦${available}`);
      }

      const [record] = await tx
        .insert(transactions)
        .values({
          fromWalletId: walletId,
          toWalletId: null,
          amount: amount.toFixed(2),
          type,
          status: "completed",
          note,
        })
        .returning();

      return { wallet: updated, transaction: record };
    });
  }

  // Atomic credit: balance update + transaction record in one DB transaction.
  async creditWallet(
    walletId: number,
    amount: number,
    note: string,
    type = "credit",
  ): Promise<{ wallet: Wallet; transaction: Transaction }> {
    if (amount <= 0) throw new Error("Credit amount must be greater than zero");

    return await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} + ${amount.toFixed(2)}::numeric` })
        .where(eq(wallets.id, walletId))
        .returning();

      if (!updated) throw new Error("Wallet not found");

      const [record] = await tx
        .insert(transactions)
        .values({
          fromWalletId: null,
          toWalletId: walletId,
          amount: amount.toFixed(2),
          type,
          status: "completed",
          note,
        })
        .returning();

      return { wallet: updated, transaction: record };
    });
  }

  async searchUsers(query: string): Promise<{ id: string, email: string | null, firstName: string | null, lastName: string | null, profileImageUrl: string | null }[]> {
    const results = await db.select({
      id: users.id,
      email: users.email,
      firstName: users.firstName,
      lastName: users.lastName,
      profileImageUrl: users.profileImageUrl
    })
      .from(users)
      .where(
        or(
          sql`${users.email} ILIKE ${'%' + query + '%'}`,
          sql`${users.firstName} ILIKE ${'%' + query + '%'}`
        )
      )
      .limit(10);
    return results;
  }

  async createTransaction(transaction: InsertTransaction): Promise<Transaction> {
    const [tx] = await db.insert(transactions).values(transaction).returning();
    return tx;
  }

  async getTransactions(walletId: number): Promise<Transaction[]> {
    const results = await db
      .select({
        transaction: transactions,
      })
      .from(transactions)
      .where(
        or(
          eq(transactions.fromWalletId, walletId),
          eq(transactions.toWalletId, walletId)
        )
      )
      .orderBy(desc(transactions.createdAt));

    return results.map(r => r.transaction);
  }

  async createSubscription(subscription: InsertSubscription): Promise<Subscription> {
    const nextPaymentDate = typeof subscription.nextPaymentDate === 'string' 
      ? new Date(subscription.nextPaymentDate) 
      : subscription.nextPaymentDate;
      
    const [sub] = await db.insert(subscriptions).values([{
      ...subscription,
      nextPaymentDate: nextPaymentDate
    }]).returning();
    return sub;
  }

  async getSubscriptions(walletId: number): Promise<Subscription[]> {
    return await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.walletId, walletId))
      .orderBy(desc(subscriptions.createdAt));
  }

  async cancelSubscription(id: number): Promise<void> {
    await db.update(subscriptions).set({ isActive: false }).where(eq(subscriptions.id, id));
  }

  async processRecurringPayments(): Promise<void> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const activeSubscriptions = await db.select().from(subscriptions)
      .where(and(
        eq(subscriptions.isActive, true),
        lte(subscriptions.nextPaymentDate, today)
      ));

    for (const sub of activeSubscriptions) {
      const wallet = await db.select().from(wallets).where(eq(wallets.id, sub.walletId)).limit(1);
      if (!wallet[0]) continue;

      const amount = parseFloat(sub.amount);
      const balance = parseFloat(wallet[0].balance);

      if (balance >= amount) {
        // 1. Create transaction
        await db.insert(transactions).values({
          fromWalletId: sub.walletId,
          toWalletId: null,
          amount: sub.amount,
          type: "subscription",
          status: "completed",
          note: `Paid ${sub.name} subscription`,
        });

        // 2. Update balance
        await db.update(wallets)
          .set({ balance: (balance - amount).toFixed(2) })
          .where(eq(wallets.id, sub.walletId));

        // 3. Update next payment date
        const nextDate = new Date(sub.nextPaymentDate);
        if (sub.frequency === 'weekly') nextDate.setDate(nextDate.getDate() + 7);
        else if (sub.frequency === 'monthly') nextDate.setMonth(nextDate.getMonth() + 1);
        else if (sub.frequency === 'yearly') nextDate.setFullYear(nextDate.getFullYear() + 1);

        await db.update(subscriptions)
          .set({ nextPaymentDate: nextDate })
          .where(eq(subscriptions.id, sub.id));
      }
    }
  }

  async getVirtualAccount(userId: string): Promise<VirtualAccount | undefined> {
    const [va] = await db.select().from(virtualAccounts).where(eq(virtualAccounts.userId, userId));
    return va;
  }

  async getVirtualAccountByCustomerCode(customerCode: string): Promise<VirtualAccount | undefined> {
    const [va] = await db.select().from(virtualAccounts).where(eq(virtualAccounts.paystackCustomerCode, customerCode));
    return va;
  }

  async createVirtualAccount(data: InsertVirtualAccount): Promise<VirtualAccount> {
    const [va] = await db.insert(virtualAccounts).values(data).returning();
    return va;
  }

  async isPaystackEventProcessed(reference: string): Promise<boolean> {
    const [row] = await db.select({ id: paystackEvents.id }).from(paystackEvents).where(eq(paystackEvents.reference, reference));
    return !!row;
  }

  async recordPaystackEvent(reference: string, event: string, amount: number): Promise<void> {
    await db.insert(paystackEvents).values({
      reference,
      event,
      amount: amount.toFixed(2),
      processed: true,
    }).onConflictDoNothing();
  }

  async createSupportMessage(message: InsertSupportMessage): Promise<SupportMessage> {
    const [msg] = await db.insert(supportMessages).values([message]).returning();
    return msg;
  }

  async updateSupportMessageStatus(id: number, status: "open" | "resolved"): Promise<SupportMessage> {
    const [msg] = await db.update(supportMessages)
      .set({ status, resolvedAt: status === "resolved" ? new Date() : null })
      .where(eq(supportMessages.id, id))
      .returning();
    return msg;
  }

  async getAllUsers(): Promise<{ id: string; email: string | null; firstName: string | null; lastName: string | null; profileImageUrl: string | null; phone: string | null; createdAt: Date | null; balance: string; isAdmin: boolean; isSuperAdmin: boolean; isSuspended: boolean; suspendedReason: string | null }[]> {
    // One wallet per user (UNIQUE constraint enforced at DB level) — simple LEFT JOIN
    const rows = await db
      .select({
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
        balance: sql<string>`coalesce(${wallets.balance}::text, '0.00')`,
      })
      .from(users)
      .leftJoin(wallets, eq(wallets.userId, users.id))
      .orderBy(desc(users.createdAt));

    return rows;
  }

  async setAdminRole(userId: string, isAdmin: boolean): Promise<void> {
    await db.update(users).set({ isAdmin }).where(eq(users.id, userId));
  }

  async setSuperAdminRole(userId: string, isSuperAdmin: boolean): Promise<void> {
    await db.update(users).set({ isSuperAdmin, isAdmin: isSuperAdmin ? true : undefined }).where(eq(users.id, userId));
  }

  async getUserById(userId: string): Promise<{ isAdmin: boolean; isSuperAdmin: boolean } | undefined> {
    const [user] = await db.select({ isAdmin: users.isAdmin, isSuperAdmin: users.isSuperAdmin }).from(users).where(eq(users.id, userId));
    return user;
  }

  async getAllTransactions(): Promise<Transaction[]> {
    return await db
      .select()
      .from(transactions)
      .orderBy(desc(transactions.createdAt))
      .limit(500);
  }

  async getAllSupportMessages(): Promise<SupportMessage[]> {
    return await db
      .select()
      .from(supportMessages)
      .orderBy(desc(supportMessages.createdAt));
  }

  async getAdminStats(): Promise<{ totalUsers: number; totalTransactions: number; totalVolume: string; totalSupportMessages: number }> {
    const [userCount] = await db.select({ count: sql<number>`count(*)` }).from(users);
    const [txCount] = await db.select({ count: sql<number>`count(*)`, volume: sql<string>`coalesce(sum(amount), 0)` }).from(transactions);
    const [msgCount] = await db.select({ count: sql<number>`count(*)` }).from(supportMessages);

    return {
      totalUsers: Number(userCount?.count ?? 0),
      totalTransactions: Number(txCount?.count ?? 0),
      totalVolume: Number(txCount?.volume ?? 0).toFixed(2),
      totalSupportMessages: Number(msgCount?.count ?? 0),
    };
  }
}

export const storage = new DatabaseStorage();
