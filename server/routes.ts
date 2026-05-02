import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { db } from "./db";
import { subscriptions, supportMessages } from "@shared/schema";
import { eq } from "drizzle-orm";
import { api } from "@shared/routes";
import { z } from "zod";
import { setupAuth, registerAuthRoutes } from "./replit_integrations/auth";
import { isAuthenticated } from "./replit_integrations/auth";
import { insertSupportMessageSchema } from "@shared/schema";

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

  // app.post(api.transactions.send.path, isAuthenticated, async (req: any, res) => {
  //   const userId = req.user.claims.sub;
  //   const input = api.transactions.send.input.parse(req.body);
  //   const amount = parseFloat(input.amount);
  //   
  //   // 1. Get sender wallet
  //   const senderWallet = await getOrCreateWallet(userId);
  //   if (parseFloat(senderWallet.balance) < amount) {
  //     return res.status(400).json({ message: "Insufficient funds" });
  //   }
  //
  //   // 2. Find receiver wallet
  //   // We need to look up the user by email first
  //   const [receiverUser] = await storage.searchUsers(input.toEmail);
  //   if (!receiverUser) {
  //     return res.status(400).json({ message: "User not found" });
  //   }
  //   
  //   // Prevent sending to self
  //   if (receiverUser.id === userId) {
  //     return res.status(400).json({ message: "Cannot send money to yourself" });
  //   }
  //
  //   const receiverWallet = await getOrCreateWallet(receiverUser.id);
  //
  //   // 3. Create Transaction
  //   const tx = await storage.createTransaction({
  //     fromWalletId: senderWallet.id,
  //     toWalletId: receiverWallet.id,
  //     amount: input.amount, // Store as string/numeric
  //     type: "transfer",
  //     status: "completed",
  //     note: input.note,
  //   });
  //
  //   // 4. Update Balances
  //   await storage.updateBalance(senderWallet.id, -amount);
  //   await storage.updateBalance(receiverWallet.id, amount);
  //
  //   res.status(201).json(tx);
  // });

  app.post(api.transactions.airtime.path, isAuthenticated, async (req: any, res) => {
    const userId = req.user.claims.sub;
    const input = api.transactions.airtime.input.parse(req.body);
    const amount = parseFloat(input.amount);
    const discountedAmount = amount * 0.95;
    
    const wallet = await getOrCreateWallet(userId);
    // Removed balance check for direct pay simulation

    const tx = await storage.createTransaction({
      fromWalletId: wallet.id,
      toWalletId: null,
      amount: discountedAmount.toString(),
      type: "airtime",
      status: "completed",
      note: `Airtime top-up (${input.network}) for ${input.phoneNumber}`,
    });

    // Update wallet balance - keeping balance for history/stats if needed, 
    // but the user said "no wallet deduction", however transactions usually need a balance.
    // Given "no wallet deduction", we might still want to track the "spending" if the card still exists.
    // If we want it to be purely simulation without balance impact:
    // await storage.updateBalance(wallet.id, -discountedAmount);

    res.status(201).json(tx);
  });

  app.post(api.transactions.data.path, isAuthenticated, async (req: any, res) => {
    const userId = req.user.claims.sub;
    const input = api.transactions.data.input.parse(req.body);
    const amount = parseFloat(input.amount);
    
    const wallet = await getOrCreateWallet(userId);
    
    const tx = await storage.createTransaction({
      fromWalletId: wallet.id,
      toWalletId: null,
      amount: amount.toString(),
      type: "topup",
      status: "completed",
      note: `Data top-up (${input.network} - ${input.planId}) for ${input.phoneNumber}`,
    });

    res.status(201).json(tx);
  });

  app.post(api.transactions.electricity.path, isAuthenticated, async (req: any, res) => {
    const userId = req.user.claims.sub;
    const input = api.transactions.electricity.input.parse(req.body);
    const amount = parseFloat(input.amount);
    
    const wallet = await getOrCreateWallet(userId);

    const token = Math.floor(1000 + Math.random() * 9000) + "-" + 
                  Math.floor(1000 + Math.random() * 9000) + "-" + 
                  Math.floor(1000 + Math.random() * 9000) + "-" + 
                  Math.floor(1000 + Math.random() * 9000);

    const tx = await storage.createTransaction({
      fromWalletId: wallet.id,
      toWalletId: null,
      amount: amount.toString(),
      type: "topup",
      status: "completed",
      note: `Electricity Bill (${input.disco}) for Meter: ${input.meterNumber}${input.type === 'prepaid' ? `. Token: ${token}` : ''}`,
    });

    res.status(201).json(tx);
  });

  app.post("/api/wallet/fund", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      const { amount } = req.body;
      
      if (!amount || isNaN(parseFloat(amount))) {
        return res.status(400).json({ message: "Invalid amount" });
      }

      const wallet = await getOrCreateWallet(userId);
      const fundAmount = parseFloat(amount);
      
      const tx = await storage.createTransaction({
        fromWalletId: null,
        toWalletId: wallet.id,
        amount: fundAmount.toString(),
        type: "topup",
        status: "completed",
        note: "Wallet funding via Card Payment",
      });

      await storage.updateBalance(wallet.id, fundAmount);

      res.status(200).json(tx);
    } catch (error: any) {
      console.error("Error funding wallet:", error);
      res.status(500).json({ message: error.message || "Internal server error" });
    }
  });

  // app.post(api.transactions.fund.path, isAuthenticated, async (req: any, res) => {
  //   const userId = req.user.claims.sub;
  //   const input = api.transactions.fund.input.parse(req.body);
  //   const amount = parseFloat(input.amount);
  //   
  //   const wallet = await getOrCreateWallet(userId);
  //   const tx = await storage.createTransaction({
  //     fromWalletId: null,
  //     toWalletId: wallet.id,
  //     amount: amount.toString(),
  //     type: "topup",
  //     status: "completed",
  //     note: `Wallet funding via ${input.method}`,
  //   });
  //
  //   await storage.updateBalance(wallet.id, amount);
  //   res.status(201).json(tx);
  // });

  // app.post(api.transactions.request.path, isAuthenticated, async (req: any, res) => {
  //   const userId = req.user.claims.sub;
  //   const input = api.transactions.request.input.parse(req.body);
  //   
  //   const requesterWallet = await getOrCreateWallet(userId);
  //   
  //   // Find who we are requesting FROM
  //   const [fromUser] = await storage.searchUsers(input.fromEmail);
  //   if (!fromUser) {
  //     return res.status(400).json({ message: "User not found" });
  //   }
  //
  //   const fromWallet = await getOrCreateWallet(fromUser.id);
  //
  //   // Create Request Transaction (status: pending)
  //   const tx = await storage.createTransaction({
  //     fromWalletId: fromWallet.id, // Money WOULD come from them
  //     toWalletId: requesterWallet.id, // Money WOULD go to requester
  //     amount: input.amount,
  //     type: "request",
  //     status: "pending",
  //     note: input.note,
  //   });
  //
  //   res.status(201).json(tx);
  // });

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
    
    console.log("Creating subscription. Raw body:", req.body);
    
    let input;
    try {
      input = api.subscriptions.create.input.parse(req.body);
    } catch (e: any) {
      console.error("Zod validation failed for subscription create:", e.errors);
      return res.status(400).json({ 
        message: "Validation failed", 
        errors: e.errors
      });
    }

    const nextPaymentDate = new Date(input.nextPaymentDate);
    if (isNaN(nextPaymentDate.getTime())) {
      return res.status(400).json({ message: "Invalid date format" });
    }

    const amountNum = parseFloat(input.amount);
    const walletBalance = parseFloat(wallet.balance);

    if (walletBalance < amountNum) {
      return res.status(400).json({ message: "Insufficient funds for initial payment" });
    }

    console.log("Wallet balance:", walletBalance, "Subscription amount:", amountNum);

    // Create the subscription
    const sub = await storage.createSubscription({
      ...input,
      nextPaymentDate,
      walletId: wallet.id,
      isActive: true,
    });

    console.log("Processing initial payment deduction...");
    // Record a transaction for the initial deduction
    await storage.createTransaction({
      fromWalletId: wallet.id,
      toWalletId: null,
      amount: input.amount,
      type: "subscription",
      status: "completed",
      note: `Paid ${input.name} subscription`,
    });

    // Update wallet balance
    await storage.updateBalance(wallet.id, -amountNum);

    // Update next payment date for the subscription
    const nextDate = new Date(nextPaymentDate);
    if (input.frequency === 'weekly') nextDate.setDate(nextDate.getDate() + 7);
    else if (input.frequency === 'monthly') nextDate.setMonth(nextDate.getMonth() + 1);
    else if (input.frequency === 'yearly') nextDate.setFullYear(nextDate.getFullYear() + 1);

    console.log("Updating next payment date to:", nextDate);
    await db.update(subscriptions)
      .set({ nextPaymentDate: nextDate })
      .where(eq(subscriptions.id, sub.id));

    res.status(201).json(sub);
  });

  app.delete(api.subscriptions.cancel.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    await storage.cancelSubscription(id);
    res.status(200).send();
  });

  // --- Admin Routes ---
  const SUPER_ADMIN_ID = process.env.ADMIN_USER_ID || "52560845";

  const isAdmin = async (req: any, res: any, next: any) => {
    if (!req.user) return res.status(401).json({ message: "Unauthorized" });
    const userId = req.user.claims.sub;
    if (userId === SUPER_ADMIN_ID) return next();
    const userRecord = await storage.getUserById(userId);
    if (!userRecord?.isAdmin) return res.status(403).json({ message: "Forbidden" });
    next();
  };

  const isSuperAdmin = (req: any, res: any, next: any) => {
    if (!req.user) return res.status(401).json({ message: "Unauthorized" });
    if (req.user.claims.sub !== SUPER_ADMIN_ID) return res.status(403).json({ message: "Forbidden" });
    next();
  };

  app.get("/api/admin/stats", isAuthenticated, isAdmin, async (_req, res) => {
    const stats = await storage.getAdminStats();
    res.json(stats);
  });

  app.get("/api/admin/users", isAuthenticated, isAdmin, async (_req, res) => {
    const allUsers = await storage.getAllUsers();
    res.json(allUsers);
  });

  app.get("/api/admin/transactions", isAuthenticated, isAdmin, async (_req, res) => {
    const allTxs = await storage.getAllTransactions();
    res.json(allTxs);
  });

  app.get("/api/admin/support", isAuthenticated, isAdmin, async (_req, res) => {
    const msgs = await storage.getAllSupportMessages();
    res.json(msgs);
  });

  // Role management — super admin only
  app.patch("/api/admin/users/:id/role", isAuthenticated, isSuperAdmin, async (req: any, res) => {
    const { id } = req.params;
    const { isAdmin: makeAdmin } = req.body;
    if (id === SUPER_ADMIN_ID) return res.status(400).json({ message: "Cannot change super admin role" });
    await storage.setAdminRole(id, !!makeAdmin);
    res.json({ success: true });
  });

  app.post("/api/support", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      const data = insertSupportMessageSchema.parse({
        ...req.body,
        userId,
        email: req.user.claims.email || ""
      });
      const message = await storage.createSupportMessage(data);
      res.status(201).json(message);
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: error.errors[0].message });
      } else {
        res.status(500).json({ message: "Internal server error" });
      }
    }
  });

  return httpServer;
}