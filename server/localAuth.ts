import type { Express } from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { db } from "./db";
import { users } from "@shared/models/auth";
import { passwordResetTokens } from "@shared/schema";
import { eq, and, gt } from "drizzle-orm";
import { storage } from "./storage";

function generateId() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export function registerLocalAuthRoutes(app: Express) {
  // Sign up
  app.post("/api/auth/signup", async (req: any, res) => {
    try {
      const { email, password, firstName, lastName, phone } = req.body;

      if (!email || !password || !firstName) {
        return res.status(400).json({ message: "Email, password, and first name are required" });
      }
      if (password.length < 6) {
        return res.status(400).json({ message: "Password must be at least 6 characters" });
      }

      const [existing] = await db.select().from(users).where(eq(users.email, email.toLowerCase().trim()));
      if (existing) {
        return res.status(409).json({ message: "An account with this email already exists" });
      }

      const passwordHash = await bcrypt.hash(password, 12);
      const id = generateId();

      const [user] = await db.insert(users).values({
        id,
        email: email.toLowerCase().trim(),
        firstName: firstName.trim(),
        lastName: lastName?.trim() || null,
        phone: phone?.trim() || null,
        passwordHash,
        authProvider: "local",
        isAdmin: false,
        isSuperAdmin: false,
      }).returning();

      // Create wallet for new user
      await storage.createWallet(user.id);

      // Log them in immediately
      req.session.userId = user.id;
      req.session.authProvider = "local";

      const { passwordHash: _, ...safeUser } = user;
      res.status(201).json(safeUser);
    } catch (err: any) {
      console.error("Signup error:", err);
      res.status(500).json({ message: "Signup failed. Please try again." });
    }
  });

  // Login
  app.post("/api/auth/login", async (req: any, res) => {
    try {
      const { email, password } = req.body;
      if (!email || !password) {
        return res.status(400).json({ message: "Email and password are required" });
      }

      const [user] = await db.select().from(users).where(eq(users.email, email.toLowerCase().trim()));
      if (!user || !user.passwordHash) {
        return res.status(401).json({ message: "Invalid email or password" });
      }

      const valid = await bcrypt.compare(password, user.passwordHash);
      if (!valid) {
        return res.status(401).json({ message: "Invalid email or password" });
      }

      if (user.isSuspended) {
        return res.status(403).json({
          message: `Your account has been suspended${user.suspendedReason ? ": " + user.suspendedReason : ". Please contact support."}`,
        });
      }

      req.session.userId = user.id;
      req.session.authProvider = "local";

      const { passwordHash: _, ...safeUser } = user;
      res.json(safeUser);
    } catch (err: any) {
      console.error("Login error:", err);
      res.status(500).json({ message: "Login failed. Please try again." });
    }
  });

  // Forgot password — generates token and sends email (or returns dev link)
  app.post("/api/auth/forgot-password", async (req: any, res) => {
    try {
      const { email } = req.body;
      if (!email) return res.status(400).json({ message: "Email is required" });

      const [user] = await db.select().from(users).where(eq(users.email, email.toLowerCase().trim()));

      // Always respond the same way — don't reveal if email exists
      if (!user || !user.passwordHash) {
        return res.json({ message: "If that email exists, a reset link has been sent." });
      }

      // Invalidate old tokens for this user
      await db.update(passwordResetTokens)
        .set({ used: true })
        .where(and(eq(passwordResetTokens.userId, user.id), eq(passwordResetTokens.used, false)));

      // Generate secure token
      const token = crypto.randomBytes(40).toString("hex");
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

      await db.insert(passwordResetTokens).values({ userId: user.id, token, expiresAt, used: false });

      const baseUrl = process.env.REPL_SLUG
        ? `https://${process.env.REPL_SLUG}.${process.env.REPL_OWNER}.repl.co`
        : `http://localhost:5000`;
      const resetLink = `${baseUrl}/reset-password?token=${token}`;

      // Send email via Resend if API key is configured
      const resendKey = process.env.RESEND_API_KEY;
      if (resendKey) {
        try {
          await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${resendKey}` },
            body: JSON.stringify({
              from: "PayPulse <noreply@paypulse.app>",
              to: [user.email!],
              subject: "Reset your PayPulse password",
              html: `
                <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px;">
                  <h2 style="color:#1d4ed8;">Reset your password</h2>
                  <p>Hi ${user.firstName || "there"},</p>
                  <p>We received a request to reset your PayPulse password. Click the button below to set a new one. This link expires in <strong>1 hour</strong>.</p>
                  <a href="${resetLink}" style="display:inline-block;margin:24px 0;padding:12px 28px;background:#1d4ed8;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Reset Password</a>
                  <p style="color:#6b7280;font-size:13px;">If you didn't request this, you can safely ignore this email.</p>
                </div>
              `,
            }),
          });
        } catch (emailErr) {
          console.error("Email send error:", emailErr);
        }
        return res.json({ message: "If that email exists, a reset link has been sent." });
      }

      // Dev mode — no email service configured, return the link directly
      console.log(`[DEV] Password reset link: ${resetLink}`);
      return res.json({
        message: "If that email exists, a reset link has been sent.",
        dev_link: resetLink,
      });
    } catch (err: any) {
      console.error("Forgot password error:", err);
      res.status(500).json({ message: "Something went wrong. Please try again." });
    }
  });

  // Reset password — validates token and sets new password
  app.post("/api/auth/reset-password", async (req: any, res) => {
    try {
      const { token, newPassword } = req.body;
      if (!token || !newPassword) return res.status(400).json({ message: "Token and new password are required" });
      if (newPassword.length < 8) return res.status(400).json({ message: "Password must be at least 8 characters" });

      const [record] = await db.select().from(passwordResetTokens)
        .where(and(
          eq(passwordResetTokens.token, token),
          eq(passwordResetTokens.used, false),
          gt(passwordResetTokens.expiresAt, new Date()),
        ));

      if (!record) {
        return res.status(400).json({ message: "This reset link is invalid or has expired. Please request a new one." });
      }

      const hashed = await bcrypt.hash(newPassword, 12);
      await db.update(users).set({ passwordHash: hashed, updatedAt: new Date() }).where(eq(users.id, record.userId));
      await db.update(passwordResetTokens).set({ used: true }).where(eq(passwordResetTokens.id, record.id));

      res.json({ message: "Password reset successfully." });
    } catch (err: any) {
      console.error("Reset password error:", err);
      res.status(500).json({ message: "Something went wrong. Please try again." });
    }
  });

  // Local logout
  app.post("/api/auth/logout", (req: any, res) => {
    req.session.destroy(() => {
      res.clearCookie("connect.sid");
      res.json({ success: true });
    });
  });

  // Get current local user
  app.get("/api/auth/me", async (req: any, res) => {
    try {
      if (!req.session?.userId) {
        return res.status(401).json({ message: "Not authenticated" });
      }
      const [user] = await db.select().from(users).where(eq(users.id, req.session.userId));
      if (!user) return res.status(401).json({ message: "User not found" });
      const { passwordHash: _, ...safeUser } = user;
      res.json(safeUser);
    } catch (err) {
      res.status(500).json({ message: "Internal server error" });
    }
  });
}

// Middleware: works for BOTH Replit OAuth and local session
export const isLocalAuthenticated = async (req: any, res: any, next: any) => {
  // Local session auth
  if (req.session?.userId) {
    const [user] = await db.select().from(users).where(eq(users.id, req.session.userId));
    if (user) {
      req.localUser = user;
      return next();
    }
  }
  return res.status(401).json({ message: "Unauthorized" });
};
