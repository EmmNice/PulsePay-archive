import { users, type User, type UpsertUser } from "@workspace/db";
import { wallets } from "@workspace/db";
import { db } from "../../db";
import { eq } from "drizzle-orm";

import { isBootstrapSuperAdmin } from "../../superAdmin";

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
    /*
     * Grants super-admin when the incoming OIDC subject matches the configured
     * break-glass id. This file previously carried its OWN hardcoded fallback,
     * `"52560845"` — a *different* literal from the `"61070832"` used by the
     * route middlewares. Two divergent hardcoded super-admin ids in one codebase
     * is the clearest possible argument for resolving it in one place.
     */
    const isSuperAdmin = isBootstrapSuperAdmin(userData.id);
    const [user] = await db
      .insert(users)
      .values({
        ...userData,
        isAdmin: isSuperAdmin,
        isSuperAdmin: isSuperAdmin,
        authProvider: "oidc",
      })
      .onConflictDoUpdate({
        target: users.id,
        set: {
          email: userData.email,
          firstName: userData.firstName,
          lastName: userData.lastName,
          profileImageUrl: userData.profileImageUrl,
          updatedAt: new Date(),
          ...(isSuperAdmin ? { isAdmin: true, isSuperAdmin: true } : {}),
        },
      })
      .returning();

    // Ensure the user has a wallet (idempotent)
    await db
      .insert(wallets)
      .values({ userId: user.id, balance: "0.00", currency: "NGN" })
      .onConflictDoNothing();

    return user;
  }
}

export const authStorage = new AuthStorage();
