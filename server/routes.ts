import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { db } from "./db";
import { subscriptions } from "@shared/schema";
import { eq } from "drizzle-orm";
import { api } from "@shared/routes";
import { z } from "zod";
import { setupAuth, registerAuthRoutes } from "./replit_integrations/auth";
import { isAuthenticated } from "./replit_integrations/auth";

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // Auth setup
  await setupAuth(app);
  registerAuthRoutes(app);

  // Helper to get or create wallet for logged in user
  const getOrCreateWallet = async (userId: string) => {
    let wallet = await storage.getWallet(userId);
    if (!wallet) {
      wallet = await storage.createWallet(userId);
    }
    return wallet;
  };

  // --- Wallet Routes ---

  app.get(api.wallet.get.path, isAuthenticated, async (req: any, res) => {
    const userId = req.user.claims.sub;
    const wallet = await getOrCreateWallet(userId);
    res.json({ ...wallet, user: req.user }); // Return wallet + user info
  });

  app.get(api.wallet.searchUsers.path, isAuthenticated, async (req, res) => {
    const { q } = req.query;
    if (typeof q !== 'string' || !q) return res.json([]);
    const users = await storage.searchUsers(q);
    res.json(users);
  });

  // --- Transaction Routes ---

  app.get(api.transactions.list.path, isAuthenticated, async (req: any, res) => {
    const userId = req.user.claims.sub;
    const wallet = await getOrCreateWallet(userId);
    const txs = await storage.getTransactions(wallet.id);
    res.json(txs);
  });

  app.post(api.transactions.send.path, isAuthenticated, async (req: any, res) => {
    const userId = req.user.claims.sub;
    const input = api.transactions.send.input.parse(req.body);
    const amount = parseFloat(input.amount);
    
    // 1. Get sender wallet
    const senderWallet = await getOrCreateWallet(userId);
    if (parseFloat(senderWallet.balance) < amount) {
      return res.status(400).json({ message: "Insufficient funds" });
    }

    // 2. Find receiver wallet
    // We need to look up the user by email first
    const [receiverUser] = await storage.searchUsers(input.toEmail);
    if (!receiverUser) {
      return res.status(400).json({ message: "User not found" });
    }
    
    // Prevent sending to self
    if (receiverUser.id === userId) {
      return res.status(400).json({ message: "Cannot send money to yourself" });
    }

    const receiverWallet = await getOrCreateWallet(receiverUser.id);

    // 3. Create Transaction
    const tx = await storage.createTransaction({
      fromWalletId: senderWallet.id,
      toWalletId: receiverWallet.id,
      amount: input.amount, // Store as string/numeric
      type: "transfer",
      status: "completed",
      note: input.note,
    });

    // 4. Update Balances
    await storage.updateBalance(senderWallet.id, -amount);
    await storage.updateBalance(receiverWallet.id, amount);

    res.status(201).json(tx);
  });

  app.post(api.transactions.request.path, isAuthenticated, async (req: any, res) => {
    const userId = req.user.claims.sub;
    const input = api.transactions.request.input.parse(req.body);
    
    const requesterWallet = await getOrCreateWallet(userId);
    
    // Find who we are requesting FROM
    const [fromUser] = await storage.searchUsers(input.fromEmail);
    if (!fromUser) {
      return res.status(400).json({ message: "User not found" });
    }

    const fromWallet = await getOrCreateWallet(fromUser.id);

    // Create Request Transaction (status: pending)
    const tx = await storage.createTransaction({
      fromWalletId: fromWallet.id, // Money WOULD come from them
      toWalletId: requesterWallet.id, // Money WOULD go to requester
      amount: input.amount,
      type: "request",
      status: "pending",
      note: input.note,
    });

    res.status(201).json(tx);
  });

  // --- Subscription Routes ---

  // Check and process payments every hour (or whenever app starts)
  storage.processRecurringPayments();
  setInterval(() => storage.processRecurringPayments(), 1000 * 60 * 60);

  app.get(api.subscriptions.list.path, isAuthenticated, async (req: any, res) => {
    const userId = req.user.claims.sub;
    const wallet = await getOrCreateWallet(userId);
    const subs = await storage.getSubscriptions(wallet.id);
    res.json(subs);
  });

  app.post(api.subscriptions.create.path, isAuthenticated, async (req: any, res) => {
    const userId = req.user.claims.sub;
    const wallet = await getOrCreateWallet(userId);
    
    const body = { ...req.body };
    console.log("Creating subscription. Raw body:", body);
    
    let nextPaymentDate: Date;
    try {
      if (!body.nextPaymentDate) {
        throw new Error("nextPaymentDate is required");
      }
      // Force conversion to Date object
      nextPaymentDate = new Date(body.nextPaymentDate);
      if (isNaN(nextPaymentDate.getTime())) {
        throw new Error("Invalid date format");
      }
    } catch (e: any) {
      console.error("Date parsing failed:", body.nextPaymentDate, e.message);
      return res.status(400).json({ message: e.message });
    }
    
    // We bypass the global Zod validation for this route to avoid the string/date conflict
    const input = {
      name: body.name as string,
      amount: body.amount as string,
      frequency: body.frequency as string,
      nextPaymentDate
    };

    console.log("Validated input for subscription:", input);

    const amountNum = parseFloat(input.amount);
    const walletBalance = parseFloat(wallet.balance);

    console.log("Wallet balance:", walletBalance, "Subscription amount:", amountNum);

    // Create the subscription using the internal storage method
    // which handles the insertion into the database
    const sub = await storage.createSubscription({
      ...input,
      walletId: wallet.id,
      isActive: true,
      nextPaymentDate: input.nextPaymentDate,
    });

    console.log("Subscription created in DB:", sub);

    // Check if the next payment date is today or in the past
    const paymentDate = new Date(input.nextPaymentDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    if (paymentDate <= today) {
      if (walletBalance >= amountNum) {
        console.log("Processing initial payment deduction...");
        // Record a transaction for the initial deduction
        await storage.createTransaction({
          fromWalletId: wallet.id,
          toWalletId: null,
          amount: input.amount,
          type: "subscription",
          status: "completed",
          note: `Initial payment for ${input.name} subscription`,
        });

        // Update wallet balance
        await storage.updateBalance(wallet.id, -amountNum);

        // Update next payment date for the subscription
        const nextDate = new Date(paymentDate);
        if (input.frequency === 'weekly') nextDate.setDate(nextDate.getDate() + 7);
        else if (input.frequency === 'monthly') nextDate.setMonth(nextDate.getMonth() + 1);
        else if (input.frequency === 'yearly') nextDate.setFullYear(nextDate.getFullYear() + 1);

        console.log("Updating next payment date to:", nextDate);
        await db.update(subscriptions)
          .set({ nextPaymentDate: nextDate })
          .where(eq(subscriptions.id, sub.id));
      } else {
        console.log("Insufficient funds for initial deduction, but subscription created.");
      }
    }

    res.status(201).json(sub);
  });

  app.delete(api.subscriptions.cancel.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    await storage.cancelSubscription(id);
    res.status(200).send();
  });

  return httpServer;
}
