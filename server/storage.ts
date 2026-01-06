import { db } from "./db";
import {
  wallets,
  transactions,
  subscriptions,
  type Wallet,
  type Transaction,
  type Subscription,
  type InsertTransaction,
  type InsertSubscription,
} from "@shared/schema";
import { eq, desc, sql, or } from "drizzle-orm";
import { users } from "@shared/models/auth";

export interface IStorage {
  // Wallet
  getWallet(userId: string): Promise<Wallet | undefined>;
  createWallet(userId: string): Promise<Wallet>;
  updateBalance(walletId: number, amountChange: number): Promise<Wallet>;
  searchUsers(query: string): Promise<{ id: string, email: string | null, firstName: string | null, lastName: string | null, profileImageUrl: string | null }[]>;

  // Transactions
  createTransaction(transaction: InsertTransaction): Promise<Transaction>;
  getTransactions(walletId: number): Promise<Transaction[]>;

  // Subscriptions
  createSubscription(subscription: InsertSubscription): Promise<Subscription>;
  getSubscriptions(walletId: number): Promise<Subscription[]>;
  cancelSubscription(id: number): Promise<void>;
}

export class DatabaseStorage implements IStorage {
  async getWallet(userId: string): Promise<Wallet | undefined> {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
    return wallet;
  }

  async createWallet(userId: string): Promise<Wallet> {
    const [wallet] = await db
      .insert(wallets)
      .values({ userId, balance: "1000.00", currency: "USD" })
      .returning();
    return wallet;
  }

  async updateBalance(walletId: number, amountChange: number): Promise<Wallet> {
    // Note: Concurrency should be handled with transactions for real apps.
    // For this MVP, using sql increment.
    const [wallet] = await db
      .update(wallets)
      .set({
        balance: sql`${wallets.balance} + ${amountChange.toFixed(2)}`,
      })
      .where(eq(wallets.id, walletId))
      .returning();
    return wallet;
  }

  async searchUsers(query: string): Promise<{ id: string, email: string | null, firstName: string | null, lastName: string | null, profileImageUrl: string | null }[]> {
    // Simple search by email or partial match
    // Note: 'ilike' is specific to Postgres
    return await db.select({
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
  }

  async createTransaction(transaction: InsertTransaction): Promise<Transaction> {
    const [tx] = await db.insert(transactions).values(transaction).returning();
    return tx;
  }

  async getTransactions(walletId: number): Promise<Transaction[]> {
    return await db
      .select({
        id: transactions.id,
        fromWalletId: transactions.fromWalletId,
        toWalletId: transactions.toWalletId,
        amount: transactions.amount,
        type: transactions.type,
        status: transactions.status,
        note: transactions.note,
        createdAt: transactions.createdAt,
        fromWallet: { user: users },
        toWallet: { user: users }
      })
      .from(transactions)
      .leftJoin(wallets, eq(transactions.fromWalletId, wallets.id)) // Join to get sender wallet
      // This is tricky with single join. For MVP, just getting raw txs or simple join.
      // Let's simplify and just return transactions first, handling joins in a more complex query if needed or separate.
      // Actually, let's keep it simple: just fetch transactions where from or to is walletId
      .where(
        or(
          eq(transactions.fromWalletId, walletId),
          eq(transactions.toWalletId, walletId)
        )
      )
      .orderBy(desc(transactions.createdAt));
      // Joins for user details would be better but requires aliasing tables which Drizzle supports but is verbose.
      // For now, let's just return the transaction data.
  }

  async createSubscription(subscription: InsertSubscription): Promise<Subscription> {
    const [sub] = await db.insert(subscriptions).values(subscription).returning();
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
}

export const storage = new DatabaseStorage();
