import type { Express } from "express";
import bcrypt from "bcryptjs";
import { db } from "./db";
import { users } from "@shared/models/auth";
import { eq } from "drizzle-orm";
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

      req.session.userId = user.id;
      req.session.authProvider = "local";

      const { passwordHash: _, ...safeUser } = user;
      res.json(safeUser);
    } catch (err: any) {
      console.error("Login error:", err);
      res.status(500).json({ message: "Login failed. Please try again." });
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
