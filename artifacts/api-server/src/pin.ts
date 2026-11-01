import bcrypt from "bcryptjs";
import { db } from "./db";
import { users } from "@workspace/db";
import { eq, sql } from "drizzle-orm";

export const MAX_PIN_ATTEMPTS = 4;

export const PIN_LOCK_DURATION_MS = 24 * 60 * 60 * 1000;

export const PIN_ATTEMPT_WINDOW_MS = PIN_LOCK_DURATION_MS;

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

/**
 * What a customer must prove to set a transaction PIN, and whether transfers then pause.
 *
 * The PIN is the second factor on every money-out route, so setting it is itself a money decision.
 *
 *   - Changing a PIN they know: prove the current PIN.
 *   - No current PIN to prove — a first PIN, or one cleared by a forced reset: prove the account
 *     password. This used to need only the session, so anyone holding an open session on an account
 *     without a PIN could set their own and send the balance away.
 *   - No password on the account (single sign-on): use the emailed-code reset instead.
 *
 * Transfers pause for 12 hours after a change and after a forced reset. A forced reset clears the old
 * PIN, so it used to look like a first PIN and get no pause — after a lockout or a reported compromise,
 * the events that most call for one. A genuinely first PIN gets no pause: the password is its
 * protection, and a new customer should not wait half a day for their first transfer.
 */
/*
 * Two proofs, and only two. PulsePay has no SSO: every customer registers with an email and a
 * password, so a first PIN (or one after a forced reset) is always proven with that password.
 */
export type PinSetProof = "CURRENT_PIN" | "PASSWORD";

export interface PinSetRequirement {
  proof: PinSetProof;
  /**
   * Always `PIN_CHANGED` when a pause applies — never `PIN_RESET`. `PIN_RESET` means an emailed-code
   * recovery, where no session is trusted and every one is ended. A PIN set here is proven inside a
   * live session (current PIN or password), so that session is kept and the others are ended.
   */
  holdReason: "PIN_CHANGED" | null;
}

export function pinSetRequirement(account: {
  hasExistingPin: boolean;
  forcesPinReset: boolean;
}): PinSetRequirement {
  if (account.hasExistingPin && !account.forcesPinReset) {
    return { proof: "CURRENT_PIN", holdReason: "PIN_CHANGED" };
  }
  const holdReason = account.forcesPinReset ? "PIN_CHANGED" : null;
  return { proof: "PASSWORD", holdReason };
}

export interface PinVerifyResult {
  valid: boolean;
  locked: boolean;
  attemptsLeft?: number;
  lockedUntil?: Date;
  noPinSet?: boolean;
  /**
   * The customer entered their DURESS PIN (src/security/). `valid` is also true, so that nothing an
   * onlooker can see differs from a correct PIN, and the DURESS restriction has ALREADY been
   * activated (committed) before this returns, so any money-out the caller then attempts is refused
   * by the gate and inside the debit transaction. Callers that act on a PIN themselves must check
   * this and answer with the duress cover (security/policy.ts DURESS_COVER).
   */
  duress?: boolean;
}

export type PinPurpose = "money" | "read";

/** Where a PIN was entered. Recorded on a duress incident for the security review. */
export interface PinCallContext {
  via?: string;
  ip?: string | null;
  deviceId?: string | null;
  userAgent?: string | null;
}

export async function verifyTransferPin(userId: string, pin: string, ctx: PinCallContext = {}): Promise<PinVerifyResult> {
  return await verifyPin(userId, pin, "money", ctx);
}

export async function verifyPinForRead(userId: string, pin: string, ctx: PinCallContext = {}): Promise<PinVerifyResult> {
  return await verifyPin(userId, pin, "read", ctx);
}

async function verifyPin(userId: string, pin: string, purpose: PinPurpose, ctx: PinCallContext = {}): Promise<PinVerifyResult> {
  const windowMs = PIN_ATTEMPT_WINDOW_MS;
  const moneyLockGuard =
    purpose === "money"
      ? sql`AND (account_locked_until IS NULL OR account_locked_until <= now())`
      : sql``;
  const claim = await db.execute(sql`
    UPDATE users
       SET pin_attempts = CASE
             WHEN pin_last_failed_at IS NULL
               OR pin_last_failed_at <= now() - (interval '1 millisecond' * ${windowMs})
             THEN 1
             ELSE pin_attempts + 1
           END,
           pin_last_failed_at = now()
     WHERE id = ${userId}
       AND transfer_pin_hash IS NOT NULL
       AND is_manually_locked = false
       ${moneyLockGuard}
       AND (
             pin_attempts < ${MAX_PIN_ATTEMPTS}
             OR pin_last_failed_at IS NULL
             OR pin_last_failed_at <= now() - (interval '1 millisecond' * ${windowMs})
           )
    RETURNING transfer_pin_hash AS hash, duress_pin_hash AS duress_hash, pin_attempts AS attempts
  `);
  const claimed = claim.rows[0] as { hash: string; duress_hash: string | null; attempts: number | string } | undefined;

  if (!claimed) return await explainRefusal(userId);

  const attempts = Number(claimed.attempts);
  /*
   * Both comparisons always run when a duress PIN exists, whichever matches, so the response time
   * does not reveal which PIN was typed. The two hashes can never match the same PIN (setup refuses
   * it both ways), so the order only matters for that impossible case, and the normal PIN wins.
   */
  const [match, duressMatch] = await Promise.all([
    bcrypt.compare(pin, claimed.hash),
    claimed.duress_hash ? bcrypt.compare(pin, claimed.duress_hash) : Promise.resolve(false),
  ]);

  if (match) {
    await db
      .update(users)
      .set({ pinAttempts: 0, pinLastFailedAt: null })
      .where(eq(users.id, userId));
    return { valid: true, locked: false };
  }
  if (duressMatch) {
    // Exactly what a correct PIN does to the counter, then the silent restriction.
    await db
      .update(users)
      .set({ pinAttempts: 0, pinLastFailedAt: null })
      .where(eq(users.id, userId));
    const { activateSecurityRestriction } = await import("./security/restriction.js");
    await activateSecurityRestriction(userId, "DURESS", {
      via: ctx.via ?? `pin:${purpose}`,
      actor: { type: "CUSTOMER", id: userId },
      ip: ctx.ip ?? null,
      deviceId: ctx.deviceId ?? null,
      userAgent: ctx.userAgent ?? null,
    });
    return { valid: true, locked: false, duress: true };
  }

  if (attempts >= MAX_PIN_ATTEMPTS) return await lockAccount(userId);

  return { valid: false, locked: false, attemptsLeft: MAX_PIN_ATTEMPTS - attempts };
}

async function lockAccount(userId: string): Promise<PinVerifyResult> {
  const lockedUntil = new Date(Date.now() + PIN_LOCK_DURATION_MS);
  await db
    .update(users)
    .set({
      pinAttempts: 0,
      pinLastFailedAt: null,
      accountLockedUntil: lockedUntil,
      isManuallyLocked: false,
    })
    .where(eq(users.id, userId));
  return { valid: false, locked: true, lockedUntil };
}

async function explainRefusal(userId: string): Promise<PinVerifyResult> {
  const [u] = await db
    .select({
      transferPinHash: users.transferPinHash,
      pinAttempts: users.pinAttempts,
      pinLastFailedAt: users.pinLastFailedAt,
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

  const staleBudget =
    !u.pinLastFailedAt || u.pinLastFailedAt.getTime() <= Date.now() - PIN_ATTEMPT_WINDOW_MS;
  if ((u.pinAttempts ?? 0) >= MAX_PIN_ATTEMPTS && !staleBudget) return await lockAccount(userId);

  return { valid: false, locked: false };
}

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

/** True when `pin` is this customer's duress PIN. For PIN setup: the two must never be the same. */
export async function matchesDuressPin(userId: string, pin: string): Promise<boolean> {
  const r = await db.execute(sql`SELECT duress_pin_hash FROM users WHERE id = ${userId}`);
  const hash = (r.rows[0] as { duress_pin_hash?: string | null } | undefined)?.duress_pin_hash;
  return !!hash && (await bcrypt.compare(pin, hash));
}

/** The message for a new PIN that collides with the other PIN. Deliberately says nothing about why. */
export const PIN_COLLISION_MESSAGE = "This PIN can't be used. Choose a different 4-digit PIN.";
