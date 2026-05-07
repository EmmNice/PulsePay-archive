import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { db } from "./db";
import { subscriptions, supportMessages, chatRooms, chatMessages, transactions } from "@shared/schema";
import { eq, desc, and } from "drizzle-orm";
import { api } from "@shared/routes";
import { z } from "zod";
import { setupAuth } from "./replit_integrations/auth";
import { insertSupportMessageSchema } from "@shared/schema";
import { registerLocalAuthRoutes } from "./localAuth";
import { users } from "@shared/models/auth";
import bcrypt from "bcryptjs";
import { setupChatWebSocket } from "./chat";
import {
  createOrGetCustomer,
  createDedicatedAccount,
  fetchExistingDVA,
  verifyWebhookSignature,
} from "./paystack";

// Unified auth middleware — works for both local session and Replit OIDC
const isAuthenticated = async (req: any, res: any, next: any) => {
  // 1. Local session auth
  if (req.session?.userId) {
    const [user] = await db.select().from(users).where(eq(users.id, req.session.userId));
    if (user) {
      req.localUser = user;
      return next();
    }
  }
  // 2. Replit OIDC auth
  if (req.isAuthenticated && req.isAuthenticated()) {
    const oidcUser = req.user as any;
    if (oidcUser?.expires_at) {
      const now = Math.floor(Date.now() / 1000);
      if (now <= oidcUser.expires_at) {
        req.localUser = null; // will be resolved per-route
        return next();
      }
    }
  }
  return res.status(401).json({ message: "Unauthorized" });
};

// Get the resolved user ID from either auth method
const getUserId = (req: any): string => {
  if (req.localUser) return req.localUser.id;
  return req.user?.claims?.sub;
};

// Check if user is suspended — blocks protected actions
const checkSuspension = async (req: any, res: any, next: any) => {
  try {
    const userId = getUserId(req);
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (user?.isSuspended) {
      return res.status(403).json({
        message: "Your account has been suspended. Please contact support.",
      });
    }
    next();
  } catch (error) {
    console.error("Error checking suspension:", error);
    res.status(500).json({ message: "Internal server error" });
  }
};

// Check specific permission — blocks partial restriction
const checkPermission = (permissionField: keyof typeof users.$inferSelect) => {
  return async (req: any, res: any, next: any) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (user && !user[permissionField]) {
        return res.status(403).json({
          message: "Your access to this service has been restricted. Please contact support.",
        });
      }
      next();
    } catch (error) {
      console.error("Error checking permission:", error);
      res.status(500).json({ message: "Internal server error" });
    }
  };
};

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // Auth setup (Replit OIDC + session middleware)
  await setupAuth(app);

  // Register local email/password auth routes
  registerLocalAuthRoutes(app);

  // Unified /api/auth/user endpoint — works for both auth systems
  app.get("/api/auth/user", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) return res.status(404).json({ message: "User not found" });
      
      // Force logout if user is suspended
      if (user.isSuspended) {
        // Destroy the local session if it exists
        if (req.session?.userId) {
          req.session.destroy((err: any) => {
            if (err) console.error("Session destroy error:", err);
          });
        }
        return res.status(401).json({ message: "Your account has been suspended. Please contact support." });
      }
      
      const { passwordHash: _, ...safeUser } = user as any;
      res.json(safeUser);
    } catch (error) {
      console.error("Error fetching user:", error);
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });

  // Replit OIDC callback/logout still needed
  // (setupAuth registers /api/login, /api/callback, /api/logout)

  // Helper to get or create wallet for logged in user
  const getOrCreateWallet = async (userId: string) => {
    let wallet = await storage.getWallet(userId);
    if (!wallet) {
      wallet = await storage.createWallet(userId);
    }
    return wallet;
  };

  // --- Wallet Routes ---

  app.get(api.wallet.get.path, isAuthenticated, checkSuspension, async (req: any, res) => {
    const userId = getUserId(req);
    const wallet = await getOrCreateWallet(userId);
    res.json({ ...wallet, user: req.user });
  });

  app.get(api.wallet.searchUsers.path, isAuthenticated, checkSuspension, async (req, res) => {
    const { q } = req.query;
    if (typeof q !== 'string' || !q) return res.json([]);
    const usersResult = await storage.searchUsers(q);
    res.json(usersResult);
  });

  // --- Transaction Routes ---

  app.get(api.transactions.list.path, isAuthenticated, checkSuspension, async (req: any, res) => {
    const userId = getUserId(req);
    const wallet = await getOrCreateWallet(userId);
    const txs = await storage.getTransactions(wallet.id);
    res.json(txs);
  });

  app.post(api.transactions.airtime.path, isAuthenticated, checkSuspension, checkPermission("canBuyAirtime"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.airtime.input.parse(req.body);
      const amount = parseFloat(input.amount);
      const discountedAmount = parseFloat((amount * 0.95).toFixed(2));

      const wallet = await getOrCreateWallet(userId);
      const { transaction } = await storage.debitWallet(
        wallet.id,
        discountedAmount,
        `Airtime top-up (${input.network}) for ${input.phoneNumber}`,
        "airtime",
      );
      res.status(201).json(transaction);
    } catch (err: any) {
      const status = err.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: err.message || "Failed to process airtime" });
    }
  });

  app.post(api.transactions.data.path, isAuthenticated, checkSuspension, checkPermission("canBuyData"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.data.input.parse(req.body);
      const amount = parseFloat(input.amount);

      const wallet = await getOrCreateWallet(userId);
      const { transaction } = await storage.debitWallet(
        wallet.id,
        amount,
        `Data bundle (${input.network} - ${input.planId}) for ${input.phoneNumber}`,
        "data",
      );
      res.status(201).json(transaction);
    } catch (err: any) {
      const status = err.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: err.message || "Failed to process data purchase" });
    }
  });

  app.post(api.transactions.electricity.path, isAuthenticated, checkSuspension, checkPermission("canPayElectricity"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.electricity.input.parse(req.body);
      const amount = parseFloat(input.amount);

      const token = Math.floor(1000 + Math.random() * 9000) + "-" +
                    Math.floor(1000 + Math.random() * 9000) + "-" +
                    Math.floor(1000 + Math.random() * 9000) + "-" +
                    Math.floor(1000 + Math.random() * 9000);

      const wallet = await getOrCreateWallet(userId);
      const { transaction } = await storage.debitWallet(
        wallet.id,
        amount,
        `Electricity Bill (${input.disco}) for Meter: ${input.meterNumber}${input.type === 'prepaid' ? `. Token: ${token}` : ''}`,
        "electricity",
      );
      res.status(201).json(transaction);
    } catch (err: any) {
      const status = err.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: err.message || "Failed to process electricity payment" });
    }
  });

  // --- Paystack Virtual Account Routes ---

  // GET /api/virtual-account — returns the user's DVA, creating it on first call
  app.get("/api/virtual-account", isAuthenticated, checkSuspension, checkPermission("canFundWallet"), async (req: any, res) => {
    try {
      const userId = getUserId(req);

      // Return cached virtual account if it exists
      const existing = await storage.getVirtualAccount(userId);
      if (existing) return res.json(existing);

      // Look up user details needed for Paystack customer creation
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) return res.status(404).json({ message: "User not found" });

      const email = user.email ?? `${userId}@pulsepay.app`;
      const firstName = user.firstName ?? "PulsePay";
      const lastName = user.lastName ?? "User";
      const phone = user.phone ?? null;

      console.log(`[DVA] Setting up virtual account for user ${userId} — phone: ${phone ?? "MISSING"}`);

      // 1. Create (or retrieve + update) a Paystack customer with name, email AND phone
      const { customerCode, customerId } = await createOrGetCustomer(email, firstName, lastName, phone);

      // 2. Try to create a new dedicated virtual account; fall back to fetching an existing one
      let dva;
      try {
        dva = await createDedicatedAccount(customerCode);
      } catch (dvaErr: any) {
        console.log(`[DVA] createDedicatedAccount failed (${(dvaErr as Error).message}), trying fetchExistingDVA…`);
        // DVA already exists for this customer — fetch it instead
        dva = await fetchExistingDVA(customerCode);
        if (!dva) throw dvaErr;
      }

      // 3. Persist to DB
      const virtualAccount = await storage.createVirtualAccount({
        userId,
        paystackCustomerCode: customerCode,
        paystackCustomerId: customerId,
        accountNumber: dva.accountNumber,
        accountName: dva.accountName,
        bankName: dva.bankName,
        bankCode: dva.bankCode,
      });

      res.json(virtualAccount);
    } catch (err: any) {
      console.error("Virtual account creation error:", err);
      res.status(500).json({ message: err.message || "Failed to set up virtual account" });
    }
  });

  // POST /api/webhooks/paystack — Paystack sends payment notifications here
  // No auth middleware — Paystack calls this directly; we verify via HMAC signature
  app.post("/api/webhooks/paystack", async (req: any, res) => {
    const signature = req.headers["x-paystack-signature"] as string | undefined;
    const rawBody = req.rawBody as Buffer | undefined;

    if (!signature || !rawBody) {
      return res.status(400).json({ message: "Missing signature or body" });
    }

    if (!verifyWebhookSignature(rawBody, signature)) {
      console.warn("Paystack webhook: invalid signature");
      return res.status(400).json({ message: "Invalid signature" });
    }

    // Respond 200 immediately — Paystack requires a fast acknowledgement
    res.status(200).json({ message: "OK" });

    // Process asynchronously so we don't block the response
    setImmediate(async () => {
      try {
        const event = req.body;
        if (event.event !== "charge.success") return;

        const data = event.data;
        if (data?.channel !== "dedicated_nuban") return;

        const reference: string = data.reference;
        const amountKobo: number = data.amount; // Paystack sends amount in kobo
        const amountNaira = amountKobo / 100;
        const customerCode: string = data.customer?.customer_code;

        if (!reference || !customerCode || amountNaira <= 0) {
          console.warn("Paystack webhook: missing required fields", { reference, customerCode, amountNaira });
          return;
        }

        // Idempotency — skip if this reference was already processed
        const alreadyProcessed = await storage.isPaystackEventProcessed(reference);
        if (alreadyProcessed) {
          console.log(`Paystack webhook: duplicate reference ${reference}, skipping`);
          return;
        }

        // Record first to prevent race conditions (UNIQUE constraint on reference)
        await storage.recordPaystackEvent(reference, event.event, amountNaira);

        // Find the user via their stored virtual account
        const virtualAccount = await storage.getVirtualAccountByCustomerCode(customerCode);
        if (!virtualAccount) {
          console.error(`Paystack webhook: no virtual account found for customer ${customerCode}`);
          return;
        }

        const wallet = await storage.getWallet(virtualAccount.userId);
        if (!wallet) {
          console.error(`Paystack webhook: no wallet found for user ${virtualAccount.userId}`);
          return;
        }

        await storage.creditWallet(
          wallet.id,
          amountNaira,
          `Wallet funded via bank transfer (Ref: ${reference})`,
          "topup",
        );

        console.log(`✅ Paystack DVA: ₦${amountNaira.toLocaleString()} credited to user ${virtualAccount.userId} (ref: ${reference})`);
      } catch (err) {
        console.error("Paystack webhook processing error:", err);
      }
    });
  });

  // --- Subscription Routes ---

  storage.processRecurringPayments();
  setInterval(() => storage.processRecurringPayments(), 1000 * 60 * 60);

  app.get(api.subscriptions.list.path, isAuthenticated, checkSuspension, async (req: any, res) => {
    const userId = getUserId(req);
    const wallet = await getOrCreateWallet(userId);
    const subs = await storage.getSubscriptions(wallet.id);
    res.json(subs);
  });

  app.post(api.subscriptions.create.path, isAuthenticated, checkSuspension, checkPermission("canUseWallet"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const wallet = await getOrCreateWallet(userId);

      let input;
      try {
        input = api.subscriptions.create.input.parse(req.body);
      } catch (e: any) {
        console.error("Zod validation failed for subscription create:", e.errors);
        return res.status(400).json({ message: "Validation failed", errors: e.errors });
      }

      const nextPaymentDate = new Date(input.nextPaymentDate);
      if (isNaN(nextPaymentDate.getTime())) {
        return res.status(400).json({ message: "Invalid date format" });
      }

      const amountNum = parseFloat(input.amount);

      // Create subscription record first, then atomically debit
      const sub = await storage.createSubscription({
        ...input,
        nextPaymentDate,
        walletId: wallet.id,
        isActive: true,
      });

      // Atomic debit — throws "Insufficient balance" if funds are not enough
      await storage.debitWallet(
        wallet.id,
        amountNum,
        `Paid ${input.name} subscription`,
        "subscription",
      );

      // Advance next payment date
      const nextDate = new Date(nextPaymentDate);
      if (input.frequency === "weekly") nextDate.setDate(nextDate.getDate() + 7);
      else if (input.frequency === "monthly") nextDate.setMonth(nextDate.getMonth() + 1);
      else if (input.frequency === "yearly") nextDate.setFullYear(nextDate.getFullYear() + 1);

      await db.update(subscriptions)
        .set({ nextPaymentDate: nextDate })
        .where(eq(subscriptions.id, sub.id));

      res.status(201).json(sub);
    } catch (err: any) {
      const status = err.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: err.message || "Failed to create subscription" });
    }
  });

  app.delete(api.subscriptions.cancel.path, isAuthenticated, checkSuspension, async (req, res) => {
    const id = parseInt(req.params.id);
    await storage.cancelSubscription(id);
    res.status(200).send();
  });

  // --- Admin Routes ---
  const SUPER_ADMIN_ID = process.env.ADMIN_USER_ID || "52560845";

  const isAdminMiddleware = async (req: any, res: any, next: any) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    if (userId === SUPER_ADMIN_ID) return next();
    const userRecord = await storage.getUserById(userId);
    if (!userRecord?.isAdmin) return res.status(403).json({ message: "Forbidden" });
    next();
  };

  const isSuperAdminMiddleware = async (req: any, res: any, next: any) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    const userRecord = await storage.getUserById(userId);
    if (!userRecord?.isSuperAdmin) return res.status(403).json({ message: "You do not have permission to access this section." });
    next();
  };

  app.get("/api/admin/stats", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    const stats = await storage.getAdminStats();
    res.json(stats);
  });

  app.get("/api/admin/users", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    const allUsers = await storage.getAllUsers();
    res.json(allUsers);
  });

  app.get("/api/admin/transactions", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    const allTxs = await storage.getAllTransactions();
    res.json(allTxs);
  });

  app.get("/api/admin/support", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    const msgs = await storage.getAllSupportMessages();
    res.json(msgs);
  });

  app.patch("/api/admin/support/:id/status", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const { status } = req.body;
      if (!["open", "resolved"].includes(status)) {
        return res.status(400).json({ message: "Invalid status" });
      }
      const msg = await storage.updateSupportMessageStatus(id, status);
      res.json(msg);
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Failed to update status" });
    }
  });

  app.patch("/api/admin/users/:id/role", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const requesterId = getUserId(req);
      const { id } = req.params;
      const { isAdmin: makeAdmin } = req.body;
      
      // Prevent changing super admin
      const targetUser = await storage.getUserById(id);
      if (!targetUser) return res.status(404).json({ message: "User not found" });
      if (targetUser.isSuperAdmin) return res.status(400).json({ message: "Cannot change super admin role" });
      
      // Prevent removing all admins (ensure at least one super admin exists)
      if (!makeAdmin) {
        // Check if trying to remove admin from the user
        const allUsers = await storage.getAllUsers();
        const otherAdmins = allUsers.filter(u => u.isSuperAdmin || (u.isAdmin && u.id !== id));
        if (otherAdmins.length === 0) {
          return res.status(400).json({ message: "Cannot remove the last admin" });
        }
      }
      
      // Log the admin action
      const action = makeAdmin ? "GRANT_ADMIN" : "REVOKE_ADMIN";
      console.log(`[AUDIT] Admin action: ${action} | Target: ${id} | Requester: ${requesterId} | Timestamp: ${new Date().toISOString()}`);
      
      await storage.setAdminRole(id, !!makeAdmin);
      res.json({ success: true, action: makeAdmin ? "granted" : "revoked" });
    } catch (err: any) {
      console.error("Error updating admin role:", err);
      res.status(500).json({ message: err.message || "Failed to update role" });
    }
  });

  app.post(api.transactions.cable.path, isAuthenticated, checkSuspension, checkPermission("canPayCableTV"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.cable.input.parse(req.body);
      const amount = parseFloat(input.amount);

      const wallet = await getOrCreateWallet(userId);
      const { transaction } = await storage.debitWallet(
        wallet.id,
        amount,
        `${input.provider} (${input.planName}) for IUC: ${input.smartcardNumber}`,
        "cable",
      );
      res.status(201).json(transaction);
    } catch (err: any) {
      const status = err.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: err.message || "Failed to process cable TV payment" });
    }
  });

  // Admin: suspend / unsuspend a user
  app.patch("/api/admin/users/:userId/suspend", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const { suspend, reason } = req.body;
      const adminId = getUserId(req);
      const SUPER_ADMIN_ID = "52560845";
      if (userId === SUPER_ADMIN_ID) return res.status(403).json({ message: "Cannot suspend super admin" });
      const [updated] = await db
        .update(users)
        .set({ isSuspended: !!suspend, suspendedReason: suspend ? (reason || null) : null, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning();
      if (!updated) return res.status(404).json({ message: "User not found" });
      
      // Audit log
      console.log(`[AUDIT] SUSPENSION | Action: ${suspend ? "SUSPEND" : "UNSUSPEND"} | Target: ${userId} | Reason: ${reason || "N/A"} | Admin: ${adminId} | Timestamp: ${new Date().toISOString()}`);
      
      // If suspending, invalidate all sessions for this user
      // Note: In a production system with distributed sessions, you'd delete from a sessions table
      // For now, the next /api/auth/user call will force them out
      
      const { passwordHash: _, ...safeUser } = updated as any;
      res.json(safeUser);
    } catch (e: any) {
      res.status(500).json({ message: e.message || "Failed to update suspension" });
    }
  });

  // Admin: update user permissions (partial restrictions)
  app.patch("/api/admin/users/:userId/permissions", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const { canBuyAirtime, canBuyData, canPayElectricity, canPayCableTV, canFundWallet, canUseWallet, restrictionReason } = req.body;
      const SUPER_ADMIN_ID = "52560845";
      if (userId === SUPER_ADMIN_ID) return res.status(403).json({ message: "Cannot restrict super admin" });

      const updateData: any = { updatedAt: new Date() };
      if (typeof canBuyAirtime === "boolean") updateData.canBuyAirtime = canBuyAirtime;
      if (typeof canBuyData === "boolean") updateData.canBuyData = canBuyData;
      if (typeof canPayElectricity === "boolean") updateData.canPayElectricity = canPayElectricity;
      if (typeof canPayCableTV === "boolean") updateData.canPayCableTV = canPayCableTV;
      if (typeof canFundWallet === "boolean") updateData.canFundWallet = canFundWallet;
      if (typeof canUseWallet === "boolean") updateData.canUseWallet = canUseWallet;
      if (typeof restrictionReason === "string") updateData.restrictionReason = restrictionReason || null;

      const [updated] = await db
        .update(users)
        .set(updateData)
        .where(eq(users.id, userId))
        .returning();

      if (!updated) return res.status(404).json({ message: "User not found" });
      const { passwordHash: _, ...safeUser } = updated as any;
      const adminId = getUserId(req);
      console.log(`[AUDIT] PERMISSIONS | Action: UPDATE_PERMISSIONS | Target: ${userId} | Permissions: ${JSON.stringify(req.body).slice(0, 100)} | Admin: ${adminId} | Timestamp: ${new Date().toISOString()}`);
      res.json(safeUser);
    } catch (e: any) {
      res.status(500).json({ message: e.message || "Failed to update permissions" });
    }
  });

  // Admin: refund a transaction (atomic credit back to wallet)
  app.post("/api/admin/transactions/:txId/refund", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const txId = Number(req.params.txId);
      const [tx] = await db.select().from(transactions).where(eq(transactions.id, txId));
      if (!tx) return res.status(404).json({ message: "Transaction not found" });
      if (!tx.fromWalletId) return res.status(400).json({ message: "No wallet to refund to" });

      // Atomic: credit wallet + create refund transaction record
      const { transaction: refundTx } = await storage.creditWallet(
        tx.fromWalletId,
        parseFloat(tx.amount),
        `Refund for transaction #${txId}`,
        "credit",
      );

      // Mark original transaction as refunded
      await db
        .update(transactions)
        .set({ status: "failed", note: (tx.note || "") + " [Refunded]" })
        .where(eq(transactions.id, txId));

      res.json({ refundTransaction: refundTx });
    } catch (e: any) {
      res.status(500).json({ message: e.message || "Failed to process refund" });
    }
  });

  // Admin: get full user detail (profile + wallet + transactions)
  app.get("/api/admin/users/:userId/details", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const [userRow] = await db.select().from(users).where(eq(users.id, userId));
      if (!userRow) return res.status(404).json({ message: "User not found" });
      const { passwordHash: _, ...safeUser } = userRow as any;

      const wallet = await storage.getWallet(userId);
      const txs = wallet ? await storage.getTransactions(wallet.id) : [];
      const [chatRoom] = await db.select().from(chatRooms).where(eq(chatRooms.userId, userId)).limit(1);

      res.json({ user: safeUser, wallet: wallet || null, transactions: txs, chatRoom: chatRoom || null });
    } catch (e: any) {
      res.status(500).json({ message: e.message || "Failed to fetch user details" });
    }
  });

  // Admin: adjust user wallet balance (atomic credit or debit)
  app.patch("/api/admin/users/:userId/balance", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const { amount, note } = req.body;
      const adminId = getUserId(req);
      const parsed = parseFloat(amount);
      
      // Validate: amount must be number, not zero
      if (isNaN(parsed) || parsed === 0) return res.status(400).json({ message: "Invalid amount: must be a non-zero number" });
      if (Math.abs(parsed) > 999999999) return res.status(400).json({ message: "Amount exceeds maximum allowed" });

      let wallet = await storage.getWallet(userId);
      if (!wallet) wallet = await storage.createWallet(userId);

      if (parsed > 0) {
        // Credit: add funds atomically
        const { wallet: updated, transaction: tx } = await storage.creditWallet(
          wallet.id,
          parsed,
          note?.trim() || "Admin credit",
          "credit",
        );
        console.log(`[AUDIT] BALANCE_ADJUSTMENT | Action: CREDIT | User: ${userId} | Amount: ₦${parsed.toFixed(2)} | Note: ${note?.trim() || "N/A"} | Admin: ${adminId} | Timestamp: ${new Date().toISOString()}`);
        return res.json({ wallet: updated, transaction: tx });
      } else {
        // Debit: remove funds atomically — throws "Insufficient balance" if not enough
        const { wallet: updated, transaction: tx } = await storage.debitWallet(
          wallet.id,
          Math.abs(parsed),
          note?.trim() || "Admin debit",
          "debit",
        );
        console.log(`[AUDIT] BALANCE_ADJUSTMENT | Action: DEBIT | User: ${userId} | Amount: ₦${Math.abs(parsed).toFixed(2)} | Note: ${note?.trim() || "N/A"} | Admin: ${adminId} | Timestamp: ${new Date().toISOString()}`);
        return res.json({ wallet: updated, transaction: tx });
      }
    } catch (e: any) {
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      res.status(status).json({ message: e.message || "Failed to adjust balance" });
    }
  });

  // Admin: update transaction status
  app.patch("/api/admin/transactions/:txId/status", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const { status } = req.body;
      if (!["pending", "completed", "failed"].includes(status)) {
        return res.status(400).json({ message: "Invalid status" });
      }
      const [tx] = await db
        .update(transactions)
        .set({ status })
        .where(eq(transactions.id, Number(req.params.txId)))
        .returning();
      if (!tx) return res.status(404).json({ message: "Transaction not found" });
      res.json(tx);
    } catch (e: any) {
      res.status(500).json({ message: e.message || "Failed to update transaction" });
    }
  });

  // --- Profile Update Route ---
  app.patch("/api/auth/profile", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { firstName, lastName, phone } = req.body;

      const updateData: Record<string, string> = {};
      if (typeof firstName === "string" && firstName.trim()) updateData.firstName = firstName.trim();
      if (typeof lastName === "string") updateData.lastName = lastName.trim();
      if (typeof phone === "string") updateData.phone = phone.trim();

      if (Object.keys(updateData).length === 0) {
        return res.status(400).json({ message: "No valid fields to update" });
      }

      const [updated] = await db
        .update(users)
        .set({ ...updateData, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning();

      const { passwordHash: _, ...safeUser } = updated as any;
      res.json(safeUser);
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Failed to update profile" });
    }
  });

  // --- Change Password Route ---
  app.patch("/api/auth/password", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { currentPassword, newPassword } = req.body;

      if (!currentPassword || !newPassword) {
        return res.status(400).json({ message: "Current and new password are required" });
      }
      if (newPassword.length < 8) {
        return res.status(400).json({ message: "New password must be at least 8 characters" });
      }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user || !user.passwordHash) {
        return res.status(400).json({ message: "Password change is not available for this account type" });
      }

      const valid = await bcrypt.compare(currentPassword, user.passwordHash);
      if (!valid) {
        return res.status(400).json({ message: "Current password is incorrect" });
      }

      const hashed = await bcrypt.hash(newPassword, 10);
      await db.update(users).set({ passwordHash: hashed, updatedAt: new Date() }).where(eq(users.id, userId));
      res.json({ message: "Password updated successfully" });
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Failed to change password" });
    }
  });

  // Support messages — allows both authenticated and unauthenticated users
  app.post("/api/support", async (req: any, res) => {
    try {
      const userId = req.session?.userId || req.user?.claims?.sub || req.body.userId || null;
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
        userId,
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

  // Admin: update chat room status (open | pending | resolved | reopened)
  app.patch("/api/admin/chat/rooms/:roomId/status", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const { status } = req.body;
      if (!["open", "pending", "resolved", "reopened"].includes(status)) {
        return res.status(400).json({ message: "Invalid status. Use: open, pending, resolved, reopened" });
      }
      const [updated] = await db
        .update(chatRooms)
        .set({ status, updatedAt: new Date() })
        .where(eq(chatRooms.id, Number(req.params.roomId)))
        .returning();
      if (!updated) return res.status(404).json({ message: "Chat room not found" });
      res.json(updated);
    } catch (e) {
      res.status(500).json({ message: "Failed to update ticket status" });
    }
  });

  // ── Live Chat REST ──────────────────────────────────────────

  // GET /api/chat/rooms — all rooms for logged-in user (newest first)
  app.get("/api/chat/rooms", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const rooms = await db.select().from(chatRooms)
        .where(eq(chatRooms.userId, userId))
        .orderBy(desc(chatRooms.updatedAt));
      res.json(rooms);
    } catch (e) {
      res.status(500).json({ message: "Failed to fetch rooms" });
    }
  });

  // POST /api/chat/rooms — always create a fresh room (new ticket)
  app.post("/api/chat/rooms", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [room] = await db.insert(chatRooms).values({ userId, status: "open" }).returning();
      res.json(room);
    } catch (e) {
      res.status(500).json({ message: "Failed to create chat room" });
    }
  });

  // GET /api/chat/rooms/:id/messages — messages for a specific room (ownership enforced)
  app.get("/api/chat/rooms/:id/messages", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const roomId = parseInt(req.params.id);
      const [room] = await db.select().from(chatRooms)
        .where(and(eq(chatRooms.id, roomId), eq(chatRooms.userId, userId)));
      if (!room) return res.status(403).json({ message: "Not found" });
      const msgs = await db.select().from(chatMessages)
        .where(eq(chatMessages.roomId, roomId))
        .orderBy(chatMessages.createdAt)
        .limit(200);
      res.json(msgs);
    } catch (e) {
      res.status(500).json({ message: "Failed to fetch messages" });
    }
  });

  // POST /api/chat/rooms/:id/reopen — user reopens a resolved ticket
  app.post("/api/chat/rooms/:id/reopen", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const roomId = parseInt(req.params.id);
      const [room] = await db.select().from(chatRooms)
        .where(and(eq(chatRooms.id, roomId), eq(chatRooms.userId, userId)));
      if (!room) return res.status(403).json({ message: "Not found" });
      if (room.status !== "resolved") return res.status(400).json({ message: "Ticket is not resolved" });
      const [updated] = await db.update(chatRooms)
        .set({ status: "reopened", updatedAt: new Date() })
        .where(eq(chatRooms.id, roomId))
        .returning();
      // Insert system message so admin sees the reopen notification in the thread
      await db.insert(chatMessages).values({
        roomId,
        senderId: userId,
        senderName: "System",
        isAdmin: false,
        message: "⚠️ This ticket was reopened by the user. They still need help with this issue.",
        isRead: false,
      });
      res.json(updated);
    } catch (e) {
      res.status(500).json({ message: "Failed to reopen ticket" });
    }
  });

  // Legacy alias kept for backward compatibility
  app.post("/api/chat/room", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const existing = await db.select().from(chatRooms)
        .where(and(eq(chatRooms.userId, userId)))
        .orderBy(desc(chatRooms.updatedAt))
        .limit(1);
      const active = existing.find(r => ["open", "pending", "reopened"].includes(r.status));
      if (active) return res.json(active);
      const [room] = await db.insert(chatRooms).values({ userId, status: "open" }).returning();
      res.json(room);
    } catch (e) {
      res.status(500).json({ message: "Failed to get/create chat room" });
    }
  });

  // Admin: list all rooms with meta (lastMessage + unreadCount)
  app.get("/api/admin/chat/rooms", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      const baseRooms = await db.select({
        id: chatRooms.id,
        userId: chatRooms.userId,
        status: chatRooms.status,
        updatedAt: chatRooms.updatedAt,
        createdAt: chatRooms.createdAt,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
      }).from(chatRooms).leftJoin(users, eq(chatRooms.userId, users.id)).orderBy(desc(chatRooms.updatedAt));

      const result = [];
      for (const r of baseRooms) {
        const [lastMsg] = await db.select().from(chatMessages)
          .where(eq(chatMessages.roomId, r.id)).orderBy(desc(chatMessages.createdAt)).limit(1);
        const unread = await db.select().from(chatMessages)
          .where(and(eq(chatMessages.roomId, r.id), eq(chatMessages.isAdmin, false), eq(chatMessages.isRead, false)));
        result.push({ ...r, lastMessage: lastMsg || null, unreadCount: unread.length });
      }
      res.json(result);
    } catch (e) {
      res.status(500).json({ message: "Failed to fetch rooms" });
    }
  });

  // Admin: get room messages
  app.get("/api/admin/chat/rooms/:roomId/messages", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const msgs = await db.select().from(chatMessages)
        .where(eq(chatMessages.roomId, Number(req.params.roomId)))
        .orderBy(chatMessages.createdAt)
        .limit(200);
      res.json(msgs);
    } catch (e) {
      res.status(500).json({ message: "Failed to fetch messages" });
    }
  });

  // Set up WebSocket chat server
  setupChatWebSocket(httpServer);

  return httpServer;
}
