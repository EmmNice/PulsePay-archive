/**
 * Transfer PIN verification helpers for PulsePay security system.
 * 4-digit PIN, bcrypt-hashed, 4-attempt lockout → 24h freeze.
 */
import bcrypt from "bcryptjs";
import { db } from "./db";
import { users } from "@workspace/db";
import { eq, sql } from "drizzle-orm";

/** Wrong PINs allowed before the account is locked for a day. */
export const MAX_PIN_ATTEMPTS = 4;

/** How long the account stays locked once the attempts are spent. */
export const PIN_LOCK_DURATION_MS = 24 * 60 * 60 * 1000;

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
 * - Refuses outright while the account is locked.
 * - Wrong PIN spends an attempt; at MAX_PIN_ATTEMPTS → locks the account for 24h.
 * - Correct PIN resets the attempt counter.
 *
 * ## Why the attempt is claimed before the PIN is checked
 *
 * This function used to read `pin_attempts`, call bcrypt, then write
 * `pin_attempts + 1`. bcrypt at cost 12 takes something like a third of a
 * second, so the gap between that read and that write was enormous — and every
 * guess that arrived inside it read the same counter and wrote the same value
 * back. Ten simultaneous wrong PINs left the counter at 1.
 *
 * The four-attempt lockout is the only thing that makes a four-digit PIN safe: it
 * is what stands between a stolen session and 10,000 guesses. Being able to hold
 * the counter at 1 indefinitely removed it, leaving the PIN space walkable at
 * whatever rate the rate limiter permits — hours, not centuries.
 *
 * So the counter is now advanced by the database, in one conditional statement,
 * BEFORE any comparison happens. A guess that cannot claim an attempt never
 * reaches bcrypt. Claiming first also fails safe: a process that dies
 * mid-verification has already spent the attempt rather than silently refunding it.
 */
export async function verifyTransferPin(userId: string, pin: string): Promise<PinVerifyResult> {
  const claim = await db.execute(sql`
    UPDATE users
       SET pin_attempts = pin_attempts + 1
     WHERE id = ${userId}
       AND transfer_pin_hash IS NOT NULL
       AND is_manually_locked = false
       AND (account_locked_until IS NULL OR account_locked_until <= now())
       AND pin_attempts < ${MAX_PIN_ATTEMPTS}
    RETURNING transfer_pin_hash AS hash, pin_attempts AS attempts
  `);
  const claimed = claim.rows[0] as { hash: string; attempts: number | string } | undefined;

  // Nothing was claimed. Read-only from here, so working out why cannot itself
  // burn an attempt.
  if (!claimed) return await explainRefusal(userId);

  const attempts = Number(claimed.attempts);
  const match = await bcrypt.compare(pin, claimed.hash);

  if (match) {
    await db.update(users).set({ pinAttempts: 0 }).where(eq(users.id, userId));
    return { valid: true, locked: false };
  }

  if (attempts >= MAX_PIN_ATTEMPTS) return await lockAccount(userId);

  return { valid: false, locked: false, attemptsLeft: MAX_PIN_ATTEMPTS - attempts };
}

/** Spend the last attempt: lock for 24 hours and reset the counter. */
async function lockAccount(userId: string): Promise<PinVerifyResult> {
  const lockedUntil = new Date(Date.now() + PIN_LOCK_DURATION_MS);
  await db
    .update(users)
    .set({ pinAttempts: 0, accountLockedUntil: lockedUntil, isManuallyLocked: false })
    .where(eq(users.id, userId));
  return { valid: false, locked: true, lockedUntil };
}

/**
 * Why the conditional UPDATE matched no row: no such user, no PIN configured,
 * already locked, or the attempt budget is spent.
 */
async function explainRefusal(userId: string): Promise<PinVerifyResult> {
  const [u] = await db
    .select({
      transferPinHash: users.transferPinHash,
      pinAttempts: users.pinAttempts,
      accountLockedUntil: users.accountLockedUntil,
      isManuallyLocked: users.isManuallyLocked,
    })
    .from(users)
    .where(eq(users.id, userId));

  if (!u) return { valid: false, locked: false };
  if (!u.transferPinHash) return { valid: false, locked: false, noPinSet: true };

  const timeLocked = !!u.accountLockedUntil && u.accountLockedUntil > new Date();
  if (u.isManuallyLocked || timeLocked) {
    return { valid: false, locked: true, lockedUntil: u.accountLockedUntil ?? undefined };
  }

  // Attempts spent but no lock recorded — a process died between claiming the
  // last attempt and writing the lock. Finish the job rather than leaving the
  // customer permanently unable to spend with nothing explaining why.
  if ((u.pinAttempts ?? 0) >= MAX_PIN_ATTEMPTS) return await lockAccount(userId);

  // Should not happen: no PIN missing, not locked, budget left, yet the UPDATE
  // matched nothing. Refuse rather than guess.
  return { valid: false, locked: false };
}

/** Quick lockout check — no PIN verification. Used by non-transfer financial routes. */
export async function checkLockout(userId: string): Promise<{ locked: boolean; lockedUntil?: Date; isManuallyLocked?: boolean }> {
  const [u] = await db
    .select({ accountLockedUntil: users.accountLockedUntil, isManuallyLocked: users.isManuallyLocked })
    .from(users)
    .where(eq(users.id, userId));

  if (!u) return { locked: false };

  const timeLocked = !!u.accountLockedUntil && u.accountLockedUntil > new Date();
  if (u.isManuallyLocked || timeLocked) {
    return { locked: true, lockedUntil: u.accountLockedUntil ?? undefined, isManuallyLocked: u.isManuallyLocked };
  }
  return { locked: false };
}
