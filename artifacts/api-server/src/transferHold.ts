/**
 * Cool-off hold on outgoing money after a sensitive credential change.
 *
 * ## Why a hold, and why an unconditional one
 *
 * Account takeover follows a predictable order: get in, change the credential that
 * would let the owner back in or that authorises payments, then move the money.
 * Every individual step in that sequence looks like something a legitimate customer
 * does. The sequence is what is suspicious, and the cheapest way to break it is to
 * put time between the last step and the one before it.
 *
 * The hold is applied every time rather than only on a risk score, because a score
 * good enough to decide this correctly does not exist, and a control that only
 * fires on suspicion is a control an attacker can test their way around. It is
 * proportionate because it is narrow: it stops outgoing transfers and nothing else.
 * The customer can still sign in, see their balance, read their statements, buy
 * airtime — every reversible or self-directed action stays available.
 *
 * ## Where it is enforced
 *
 * `limits.evaluateSpend`, alongside the KYC tier ceilings and the CBN reactivation
 * cap. That is deliberately the same place, because a restriction enforced in a
 * route is a restriction some other route forgets: `evaluateSpend` runs in the
 * pre-flight middleware AND again inside the debit transaction, so a hold cannot be
 * outrun by a request that was already in flight when it was applied.
 */
import { eq, sql } from "drizzle-orm";

import { users } from "@workspace/db";

import { db } from "./db.js";
import { logSecurityEvent } from "./securityTelemetry.js";
import { revokeBiometricToken } from "./biometricAuth.js";
import { revokeTxnBiometricToken } from "./biometricPin.js";

/**
 * How long outgoing transfers are held.
 *
 * Twelve hours, not twenty-four. The brief allowed either. Twelve is chosen because
 * it is long enough to span the window in which a takeover is acted on, and short
 * enough that a customer who changed their own password in the morning can pay
 * someone that evening. A day would push more legitimate customers into support
 * than it would stop attackers, and a control people routinely need lifted stops
 * being applied.
 */
export const TRANSFER_HOLD_DURATION_MS = 12 * 60 * 60 * 1000;

/** What triggered a hold. Used verbatim in the customer-facing explanation. */
export const TRANSFER_HOLD_REASON = {
  PIN_CHANGED: "PIN_CHANGED",
  PIN_RESET: "PIN_RESET",
  PASSWORD_CHANGED: "PASSWORD_CHANGED",
  PHONE_CHANGED: "PHONE_CHANGED",
} as const;

export type TransferHoldReason = (typeof TRANSFER_HOLD_REASON)[keyof typeof TRANSFER_HOLD_REASON];

const REASON_COPY: Record<TransferHoldReason, string> = {
  PIN_CHANGED: "your transaction PIN was changed",
  PIN_RESET: "your transaction PIN was reset",
  PASSWORD_CHANGED: "your password was changed",
  PHONE_CHANGED: "your phone number was changed",
};

/**
 * Apply a hold.
 *
 * Extends an existing hold rather than replacing it, and never shortens one: two
 * credential changes in quick succession is a more suspicious pattern than one, so
 * the second must not be able to end the first one's window early. `GREATEST` does
 * this in SQL so two concurrent changes cannot race to the shorter value.
 */
export async function applyTransferHold(
  userId: string,
  reason: TransferHoldReason,
  opts: { now?: Date; ip?: string | null } = {},
): Promise<Date> {
  const now = opts.now ?? new Date();
  const until = new Date(now.getTime() + TRANSFER_HOLD_DURATION_MS);

  const [updated] = await db
    .update(users)
    .set({
      transferHoldUntil: sql`GREATEST(COALESCE(${users.transferHoldUntil}, ${until.toISOString()}::timestamp), ${until.toISOString()}::timestamp)`,
      transferHoldReason: reason,
    })
    .where(eq(users.id, userId))
    .returning({ transferHoldUntil: users.transferHoldUntil });

  const effective = updated?.transferHoldUntil ? new Date(updated.transferHoldUntil) : until;

  /*
   * A credential change also revokes biometric quick sign-in.
   *
   * This is the right hook because it is already the ONE place all four sensitive
   * credential changes converge — PIN change, PIN reset, password change, phone
   * change. Hanging the revocation off each call site instead would mean four
   * chances to forget, and the fifth credential change added later would silently
   * not be covered.
   *
   * Why it must happen at all: the biometric token stands in for the password (see
   * biometricAuth.ts). Somebody who recovers an account — the legitimate remedy
   * for a takeover — must not leave a live password-free credential on a handset
   * they do not hold. Changing the password would otherwise lock the attacker out
   * of the password path while leaving quick sign-in working on their device,
   * which inverts the whole point of the reset.
   *
   * Best-effort, deliberately: the hold itself is the control that breaks the
   * change-credential-then-drain sequence, and it has already been applied. A
   * failure to clear a convenience credential must not throw away that hold. It is
   * logged loudly instead.
   */
  await revokeBiometricToken(userId, now).catch((err) => {
    console.error(
      `[TransferHold] Failed to revoke biometric sign-in for ${userId} after ${reason} — ` +
        "quick sign-in may still be live on a previously enrolled device:",
      err,
    );
  });

  /*
   * And it revokes biometric authorisation of the TRANSACTION PIN.
   *
   * A separate credential, so a separate revocation — and this one matters more
   * than the sign-in token above, because it is a shortcut to the money-out gate
   * rather than to the password.
   *
   * The sequence it exists to stop: somebody takes over an account and resets the
   * transaction PIN. The reset applies this hold, so they cannot spend for twelve
   * hours — but if the real customer's handset still holds a live biometric payment
   * credential, the reset has changed the PIN out from under them while leaving a
   * way to spend that never needed the PIN at all. Revoking it means a PIN change
   * genuinely means "nothing can spend from this wallet until somebody proves they
   * know the new PIN".
   *
   * Also the right behaviour for the innocent case. A customer who deliberately
   * changes their PIN expects the old authorisation to stop being good, and the
   * cost of being right about that is one PIN entry to re-enable Face ID.
   *
   * Best-effort for the same reason: the hold is the control, and it is already
   * applied. Failing to clear a shortcut must not discard the hold. Logged loudly.
   */
  await revokeTxnBiometricToken(userId, now).catch((err) => {
    console.error(
      `[TransferHold] Failed to revoke biometric PIN authorisation for ${userId} after ${reason} — ` +
        "Face ID may still authorise payments on a previously enrolled device:",
      err,
    );
  });

  await logSecurityEvent("transfer_hold_applied", {
    userId,
    ipAddress: opts.ip ?? null,
    details: `Outgoing transfers held until ${effective.toISOString()} because ${REASON_COPY[reason]}`,
  }).catch(() => {});

  return effective;
}

/** Lift a hold. Administrative use only — there is no customer-facing path. */
export async function clearTransferHold(userId: string): Promise<void> {
  await db
    .update(users)
    .set({ transferHoldUntil: null, transferHoldReason: null })
    .where(eq(users.id, userId));
}

export interface TransferHoldState {
  held: boolean;
  until: Date | null;
  reason: TransferHoldReason | null;
  /** Customer-facing explanation. Null when not held. */
  message: string | null;
}

/**
 * Turn stored columns into a decision. Pure, so `evaluateSpend` can call it without
 * doing its own I/O and tests can exercise every branch without a database.
 */
export function evaluateTransferHold(
  input: { transferHoldUntil: Date | string | null; transferHoldReason: string | null },
  now: Date = new Date(),
): TransferHoldState {
  const until = input.transferHoldUntil ? new Date(input.transferHoldUntil) : null;
  if (!until || until.getTime() <= now.getTime()) {
    return { held: false, until: null, reason: null, message: null };
  }

  const reason = (input.transferHoldReason ?? null) as TransferHoldReason | null;
  const because = reason && REASON_COPY[reason] ? REASON_COPY[reason] : "your security details were changed";
  const hours = Math.max(1, Math.ceil((until.getTime() - now.getTime()) / (60 * 60 * 1000)));

  return {
    held: true,
    until,
    reason,
    message:
      `For your security, transfers are paused for ${hours} more hour${hours === 1 ? "" : "s"} because ${because}. ` +
      `You can still receive money, pay bills and buy airtime.`,
  };
}

/** Read the current hold for one customer. */
export async function transferHoldFor(userId: string, now: Date = new Date()): Promise<TransferHoldState> {
  const [row] = await db
    .select({
      transferHoldUntil: users.transferHoldUntil,
      transferHoldReason: users.transferHoldReason,
    })
    .from(users)
    .where(eq(users.id, userId));

  if (!row) return { held: false, until: null, reason: null, message: null };
  return evaluateTransferHold(row, now);
}
