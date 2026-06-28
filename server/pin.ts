/**
 * Transfer PIN verification helpers for PulsePay security system.
 * 4-digit PIN, bcrypt-hashed, 4-attempt lockout → 24h freeze.
 */
import bcrypt from "bcryptjs";
import { db } from "./db";
import { users } from "@shared/models/auth";
import { eq } from "drizzle-orm";

/** Set (or replace) a user's Transfer PIN. Clears lockout and forcesPinReset flag. */
export async function setTransferPin(userId: string, pin: string): Promise<void> {
  const hash = await bcrypt.hash(pin, 12);
  await db
    .update(users)
    .set({
      transferPinHash: hash,
      pinAttempts: 0,
      accountLockedUntil: null,
      isManuallyLocked: false,
      forcesPinReset: false,
    })
    .where(eq(users.id, userId));
}

export interface PinVerifyResult {
  valid: boolean;
  locked: boolean;
  attemptsLeft?: number;
  lockedUntil?: Date;
  noPinSet?: boolean;
}

/**
 * Verify a user's Transfer PIN.
 * - Checks existing lockout first.
 * - Wrong PIN increments attempts; at 4 → locks account for 24h.
 * - Correct PIN resets attempt counter.
 * 
 * CRITICAL: This function is called by both transfer endpoints and card verification.
 * Always returns structured result object — never throws.
 */
export async function verifyTransferPin(userId: string, pin: string): Promise<PinVerifyResult> {
  try {
    const [u] = await db
      .select({
        transferPinHash: users.transferPinHash,
        pinAttempts: users.pinAttempts,
        accountLockedUntil: users.accountLockedUntil,
        isManuallyLocked: users.isManuallyLocked,
      })
      .from(users)
      .where(eq(users.id, userId));

    // User not found
    if (!u) {
      return { valid: false, locked: false };
    }

    // Check if account is already locked (time-based or manual)
    const timeLocked = !!u.accountLockedUntil && u.accountLockedUntil > new Date();
    if (u.isManuallyLocked || timeLocked) {
      return { 
        valid: false, 
        locked: true, 
        lockedUntil: u.accountLockedUntil ?? undefined 
      };
    }

    // No PIN set yet
    if (!u.transferPinHash) {
      return { valid: false, locked: false, noPinSet: true };
    }

    // Compare provided PIN with stored hash
    const match = await bcrypt.compare(pin, u.transferPinHash);

    if (match) {
      // Correct PIN: reset attempt counter
      await db
        .update(users)
        .set({ pinAttempts: 0 })
        .where(eq(users.id, userId));
      return { valid: true, locked: false };
    }

    // Wrong PIN: increment attempts and check for lockout threshold
    const newAttempts = (u.pinAttempts ?? 0) + 1;
    
    if (newAttempts >= 4) {
      // Lock account for 24 hours
      const lockedUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);
      await db
        .update(users)
        .set({ 
          pinAttempts: newAttempts,  // Keep tracking attempts while locked
          accountLockedUntil: lockedUntil, 
          isManuallyLocked: false 
        })
        .where(eq(users.id, userId));
      return { valid: false, locked: true, lockedUntil };
    }

    // Still has attempts left
    await db
      .update(users)
      .set({ pinAttempts: newAttempts })
      .where(eq(users.id, userId));
    
    return { 
      valid: false, 
      locked: false, 
      attemptsLeft: 4 - newAttempts 
    };
  } catch (error) {
    console.error("[verifyTransferPin] Unexpected error:", error);
    // Return safe default on any error
    return { valid: false, locked: false };
  }
}

/** Quick lockout check — no PIN verification. Used by non-transfer financial routes. */
export async function checkLockout(userId: string): Promise<{ locked: boolean; lockedUntil?: Date; isManuallyLocked?: boolean }> {
  try {
    const [u] = await db
      .select({ 
        accountLockedUntil: users.accountLockedUntil, 
        isManuallyLocked: users.isManuallyLocked 
      })
      .from(users)
      .where(eq(users.id, userId));

    if (!u) return { locked: false };

    const timeLocked = !!u.accountLockedUntil && u.accountLockedUntil > new Date();
    if (u.isManuallyLocked || timeLocked) {
      return { 
        locked: true, 
        lockedUntil: u.accountLockedUntil ?? undefined, 
        isManuallyLocked: u.isManuallyLocked 
      };
    }
    return { locked: false };
  } catch (error) {
    console.error("[checkLockout] Unexpected error:", error);
    return { locked: false };
  }
}