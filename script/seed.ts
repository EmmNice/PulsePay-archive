import { db } from "../server/db";
import { users } from "../shared/models/auth";
import { wallets, transactions, subscriptions } from "../shared/schema";
import { eq } from "drizzle-orm";

async function seed() {
  console.log("Seeding database...");

  // Create demo users
  const demoUsers = [
    {
      id: "user_1",
      email: "alice@example.com",
      firstName: "Alice",
      lastName: "Smith",
      profileImageUrl: "https://api.dicebear.com/7.x/avataaars/svg?seed=Alice",
    },
    {
      id: "user_2",
      email: "bob@example.com",
      firstName: "Bob",
      lastName: "Jones",
      profileImageUrl: "https://api.dicebear.com/7.x/avataaars/svg?seed=Bob",
    },
    {
      id: "user_3",
      email: "charlie@example.com",
      firstName: "Charlie",
      lastName: "Brown",
      profileImageUrl: "https://api.dicebear.com/7.x/avataaars/svg?seed=Charlie",
    }
  ];

  for (const u of demoUsers) {
    await db.insert(users).values(u).onConflictDoNothing();
    
    // Create wallets
    await db.insert(wallets).values({
      userId: u.id,
      balance: "1500.00",
      currency: "USD"
    }).onConflictDoNothing();
  }

  // Get wallet IDs
  const [wallet1] = await db.select().from(wallets).where(eq(wallets.userId, "user_1"));
  const [wallet2] = await db.select().from(wallets).where(eq(wallets.userId, "user_2"));

  if (wallet1 && wallet2) {
    // Create transactions
    await db.insert(transactions).values([
      {
        fromWalletId: wallet2.id,
        toWalletId: wallet1.id,
        amount: "50.00",
        type: "transfer",
        status: "completed",
        note: "Dinner split",
        createdAt: new Date(Date.now() - 86400000 * 2) // 2 days ago
      },
      {
        fromWalletId: wallet1.id,
        toWalletId: wallet2.id,
        amount: "25.00",
        type: "transfer",
        status: "completed",
        note: "Movie tickets",
        createdAt: new Date(Date.now() - 86400000 * 1) // 1 day ago
      }
    ]);

    // Create subscriptions
    await db.insert(subscriptions).values([
      {
        walletId: wallet1.id,
        name: "Netflix",
        amount: "15.99",
        frequency: "monthly",
        nextPaymentDate: new Date(Date.now() + 86400000 * 10),
        isActive: true
      },
      {
        walletId: wallet1.id,
        name: "Spotify",
        amount: "9.99",
        frequency: "monthly",
        nextPaymentDate: new Date(Date.now() + 86400000 * 5),
        isActive: true
      }
    ]);
  }

  console.log("Seeding complete!");
}

seed().catch(console.error);
