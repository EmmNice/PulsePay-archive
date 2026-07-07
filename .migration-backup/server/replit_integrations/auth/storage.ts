import { users, type User, type UpsertUser } from "../../../shared/models/auth";
import { wallets } from "../../../shared/schema";
import { db } from "../../db";
import { eq } from "drizzle-orm";

const SUPER_ADMIN_ID = process.env.ADMIN_USER_ID || "52560845";

// Interface for auth storage operations
// (IMPORTANT) These user operations are mandatory for Replit Auth.
export interface IAuthStorage {
  getUser(id: string): Promise<User | undefined>;
  upsertUser(user: UpsertUser): Promise<User>;
}

class AuthStorage implements IAuthStorage {
  async getUser(id: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.id, id));
    return user;
  }

  async upsertUser(userData: UpsertUser): Promise<User> {
    const isSuperAdmin = userData.id === SUPER_ADMIN_ID;
    const [user] = await db
      .insert(users)
      .values({
        ...userData,
        isAdmin: isSuperAdmin,
        isSuperAdmin: isSuperAdmin,
        authProvider: "replit",
      })
      .onConflictDoUpdate({
        target: users.id,
        set: {
          email: userData.email,
          firstName: userData.firstName,
          lastName: userData.lastName,
          profileImageUrl: userData.profileImageUrl,
          updatedAt: new Date(),
          // Auto-grant admin flags for super admin on every Replit login
          ...(isSuperAdmin ? { isAdmin: true, isSuperAdmin: true } : {}),
        },
      })
      .returning();

    // Ensure this OIDC user has a wallet (idempotent — ON CONFLICT DO NOTHING)
    await db
      .insert(wallets)
      .values({ userId: user.id, balance: "0.00", currency: "NGN" })
      .onConflictDoNothing();

    return user;
  }
}

export const authStorage = new AuthStorage();
