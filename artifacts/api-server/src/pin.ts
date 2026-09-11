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

/**
 * How far back a wrong PIN still counts against the budget.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The defect this fixes
 *
 * There was no window. `pin_attempts` was cleared only by a correct PIN, by the lock being written, or
 * by a PIN reset — no cron, no decay, and login did not touch it. Wrong attempts therefore accumulated
 * for the lifetime of the account.
 *
 * A customer reported being locked out of money-out without having got a single TRANSFER PIN wrong,
 * and they were right. The budget of four is shared by about fifteen endpoints, and several of them
 * move no money at all:
 *
 *   • `POST /api/pin/verify` — fired by the mobile Cards-tab gate on every entry to the tab
 *   • `POST /api/cards/:id/pin/set` — setting a CARD PIN is authorised with the TRANSACTION PIN
 *   • `POST /api/cards/:id/reveal`, `PATCH /api/cards/:id/controls` — viewing a card, toggling a setting
 *   • biometric and passkey enrolment
 *   • `POST /api/user/pin/set` — the OLD-PIN check when changing the PIN
 *
 * So the attempts a customer perceives (the transfer screen) are a strict subset of what was counted,
 * and with no expiry the subset was cumulative over months. Their own timeline was: set a card PIN,
 * mistype the confirming transaction PIN, and be told money-out is paused.
 *
 * ## Why 24 hours EXACTLY, and why it concedes nothing
 *
 * This is the part worth being careful about, because a shorter window would be a real security
 * regression and it would look like a kindness.
 *
 * The four-attempt lockout is the only thing that makes a 4-digit PIN safe — it is what stands between
 * a stolen session and 10,000 guesses. But note what the lock ALREADY does: `lockAccount` sets
 * `pin_attempts = 0` and `account_locked_until = now + 24h`. So an attacker who spends all four
 * already receives a **fresh budget of four every 24 hours**, automatically, and always has.
 *
 * A 24-hour window therefore grants an attacker exactly the rate they already had: four guesses per
 * day, about 7 years to walk a 4-digit space. Nothing changes for them.
 *
 * A 30-minute window would have been much worse than it sounds. An attacker who stops at THREE never
 * trips the lock, so a short window would hand them three guesses per half hour — 144 a day instead of
 * four, cutting the walk from years to weeks. The window has to be at least the lock duration for the
 * lock to remain the binding constraint, and there is no reason to make it longer.
 *
 * What changes is only for the legitimate owner: a mistype from last Tuesday no longer counts toward
 * today's four.
 */
export const PIN_ATTEMPT_WINDOW_MS = PIN_LOCK_DURATION_MS;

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
/**
 * What the PIN is being checked FOR.
 *
 * `money` authorises value leaving the account and is refused outright while the 24-hour lock is in
 * force. `read` authorises nothing but SEEING something already owned — today, opening the card
 * section to look at card numbers and balances — and is deliberately not refused by that lock.
 *
 * ## Why `read` exists, and why it is not a hole
 *
 * Reported, and correct: *"saying I can't enter my pin is wrong because I am not doing transactions
 * … since fingerprint opens the card then pin should also open it. Being locked out means you are
 * restricted from transactions."*
 *
 * The lock's purpose is to stop a stolen session walking a 4-digit space to MOVE money. Applying it
 * to a read-only privacy screen bought nothing and cost the customer sight of their own cards for a
 * day — and it was already inconsistent, because the device biometric opened that same screen while
 * locked. A control that one credential honours and another ignores is not a control; it is a bug
 * wearing one.
 *
 * What `read` does NOT relax, and this is the part that matters:
 *
 *   • It still claims an attempt BEFORE comparing, through the identical conditional UPDATE. The
 *     four-attempt budget is what makes four digits safe and it applies here unchanged.
 *   • Four wrong reads still lock the account, so the view gate cannot be used as an unmetered
 *     oracle.
 *   • A correct read clears the attempt counter but NEVER `account_locked_until`, so money-out stays
 *     locked for its full 24 hours. Looking is not authorising.
 *   • `is_manually_locked` is still absolute. An account an operator has frozen shows nobody
 *     anything.
 *   • Card CREDENTIALS remain separately gated on the server (`/reveal`, `/fund`, `/withdraw`,
 *     termination). This decides entry to a privacy screen, not access to a PAN.
 */
export type PinPurpose = "money" | "read";

/**
 * Verify a PIN for a money action. Refused while the account is locked.
 *
 * Kept as its own exported name with an unchanged signature so every money call site is untouched by
 * the introduction of `read`, and so a grep for the money path stays meaningful.
 */
export async function verifyTransferPin(userId: string, pin: string): Promise<PinVerifyResult> {
  return await verifyPin(userId, pin, "money");
}

/**
 * Verify a PIN for a read-only unlock. Not refused by the money-out lock. See `PinPurpose`.
 *
 * MUST NOT be called from anything that moves value. `pin-read-purpose.test.ts` enforces that.
 */
export async function verifyPinForRead(userId: string, pin: string): Promise<PinVerifyResult> {
  return await verifyPin(userId, pin, "read");
}

async function verifyPin(userId: string, pin: string, purpose: PinPurpose): Promise<PinVerifyResult> {
  /*
   * ── THE ROLLING WINDOW, INSIDE THE SAME SINGLE STATEMENT ────────────────────
   *
   * The window is applied in TWO places here and both are load-bearing:
   *
   *   • the `SET`, where an attempt outside the window restarts the count at 1 rather than adding to a
   *     stale total
   *   • the `WHERE`, where a spent budget whose last failure has aged out is claimable again
   *
   * Doing it in the statement rather than as a read-then-write is not a style choice. The docblock
   * above records why the counter is advanced by the database in one conditional UPDATE: bcrypt at
   * cost 12 takes about a third of a second, and a read-then-write left that whole window open, so ten
   * simultaneous wrong PINs all read the same counter and wrote back the same value — the lockout could
   * be held at 1 indefinitely, which removes the only thing making a 4-digit PIN safe. Expressing the
   * decay as an extra `CASE` inside the same statement keeps that guarantee exactly as it was.
   *
   * `interval '1 millisecond' * ${...}` rather than string-concatenating an interval literal: the
   * window is a TypeScript constant, and multiplying a fixed interval by a bound parameter keeps it a
   * parameter instead of splicing a number into SQL.
   */
  const windowMs = PIN_ATTEMPT_WINDOW_MS;
  /*
   * The ONE condition that differs between the two purposes, isolated here rather than by copying the
   * statement.
   *
   * A `money` check refuses to even compare while the 24-hour lock is in force — that is the lock. A
   * `read` check omits this line only, so a customer whose money-out is paused can still prove who
   * they are to LOOK at their own cards. Everything else about the statement — claiming the attempt
   * before bcrypt, the rolling window, the manual-lock guard, the budget ceiling — is shared, because
   * those are what make a four-digit PIN safe and they apply to both.
   *
   * Expressed as an injected fragment so the two purposes cannot drift: there is one copy of the
   * concurrency-critical UPDATE, and the difference between them is legible in a single place.
   */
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
    RETURNING transfer_pin_hash AS hash, pin_attempts AS attempts
  `);
  const claimed = claim.rows[0] as { hash: string; attempts: number | string } | undefined;

  // Nothing was claimed. Read-only from here, so working out why cannot itself
  // burn an attempt.
  if (!claimed) return await explainRefusal(userId);

  const attempts = Number(claimed.attempts);
  const match = await bcrypt.compare(pin, claimed.hash);

  if (match) {
    /*
     * `pinLastFailedAt` is cleared alongside the counter.
     *
     * Not cosmetic. `explainRefusal` completes a half-written lock when it finds a spent budget, and it
     * now has to decide whether a spent budget is stale — which it does by reading this column. Leaving
     * a timestamp behind after a SUCCESSFUL entry would mean a later refusal saw `attempts = 0` beside a
     * recent failure time, which is a state that should not exist and would be read as "recent
     * failures" by anything added later.
     */
    await db
      .update(users)
      .set({ pinAttempts: 0, pinLastFailedAt: null })
      .where(eq(users.id, userId));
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
    .set({
      pinAttempts: 0,
      // Cleared with the counter: the budget it referred to has been spent and converted into a lock,
      // so the timestamp would only be able to mislead a later staleness check.
      pinLastFailedAt: null,
      accountLockedUntil: lockedUntil,
      isManuallyLocked: false,
    })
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

  /*
   * Attempts spent but no lock recorded — a process died between claiming the last attempt and writing
   * the lock. Finish the job rather than leaving the customer permanently unable to spend with nothing
   * explaining why.
   *
   * Now qualified by the window, and it has to be: this branch is the one place a lock can be written
   * WITHOUT a wrong PIN having just been entered. Without the staleness check it would read a
   * months-old spent budget — exactly the accumulation the window exists to stop — and lock money-out
   * on the customer's next request, having asked them for nothing. That is the reported bug's most
   * confusing shape: a lock arriving with no failed attempt anywhere near it.
   */
  const staleBudget =
    !u.pinLastFailedAt || u.pinLastFailedAt.getTime() <= Date.now() - PIN_ATTEMPT_WINDOW_MS;
  if ((u.pinAttempts ?? 0) >= MAX_PIN_ATTEMPTS && !staleBudget) return await lockAccount(userId);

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
