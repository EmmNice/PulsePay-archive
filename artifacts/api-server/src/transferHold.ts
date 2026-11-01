/**
 * Cool-off hold on outgoing transfers after a sensitive credential change.
 *
 * Takeovers change a credential and then move money, so the hold always applies,
 * not only on a risk score. It blocks outgoing transfers only; everything else works.
 * Enforced in `limits.evaluateSpend`, which runs in the pre-flight middleware and
 * again inside the debit transaction, so an in-flight request cannot outrun it.
 */
import { eq, ne, and, sql } from "drizzle-orm";

import { users, activeSessions } from "@workspace/db";

import { db } from "./db.js";
import { logSecurityEvent } from "./securityTelemetry.js";
import { revokeBiometricToken } from "./biometricAuth.js";
import { revokeTxnBiometricToken } from "./biometricPin.js";
import { revokeWebauthnCredential } from "./webauthn.js";
import { notifyUser } from "./notifications/notifyUser.js";
import { revokeFamiliesForUserExceptSession } from "./refreshTokenStore.js";

/**
 * How long outgoing transfers are held. Twelve hours covers the window in which a
 * takeover is acted on without blocking a genuine customer for a whole day.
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
 * Destroy a customer's sessions, all of them or all but `keepSid`.
 *
 * The only place sessions are destroyed. Both `sessions` (the cookie store) and
 * `active_sessions` (the "where you're signed in" list) must be cleared together.
 * Callers use `applyTransferHold` or `revokeSessionsForSecurityAction`;
 * `transfer-hold-session-revocation.test.ts` checks this SQL exists nowhere else.
 */
async function destroySessions(userId: string, keepSid: string | null, reason: string): Promise<void> {
  if (keepSid) {
    await db.execute(
      sql`DELETE FROM sessions WHERE sess->>'userId' = ${userId} AND sid != ${keepSid}`,
    );
    await db
      .delete(activeSessions)
      .where(and(eq(activeSessions.userId, userId), ne(activeSessions.sessionToken, keepSid)));
  } else {
    await db.execute(sql`DELETE FROM sessions WHERE sess->>'userId' = ${userId}`);
    await db.delete(activeSessions).where(eq(activeSessions.userId, userId));
  }
  // Refresh tokens can rebuild a session, so they have to go too.
  await revokeFamiliesForUserExceptSession(userId, keepSid, reason);
}

/**
 * Revoke every session for a customer because of an administrative security
 * action, without applying a transfer hold.
 *
 * Used for suspension, where a transfer hold would be misleading. `checkSuspension`
 * only runs on routes that attach it, so live sessions must be revoked as well.
 */
export async function revokeSessionsForSecurityAction(
  userId: string,
  opts: { ip?: string | null; details: string },
): Promise<void> {
  try {
    await destroySessions(userId, null, "security_action");
    await logSecurityEvent("session_revoked", {
      userId,
      ipAddress: opts.ip ?? null,
      details: opts.details,
    });
  } catch (err) {
    /*
     * Logged but non-fatal: the caller has already committed the suspension, and
     * `checkSuspension` still refuses the surviving cookie where it is attached.
     */
    console.error(
      `[TransferHold] Failed to revoke sessions for ${userId} (${opts.details}) — ` +
        "a session opened before this action may still be live:",
      err,
    );
  }
}

/** End every session and refresh token of a user except `keepSid` (the request making the change). */
export async function endOtherSessions(userId: string, keepSid: string | null, reason: string): Promise<void> {
  try {
    await destroySessions(userId, keepSid, reason);
  } catch (err) {
    console.error(`[TransferHold] endOtherSessions failed for ${userId} (${reason}):`, err);
  }
}

/**
 * Apply a hold. Never shortens an existing hold; `GREATEST` in SQL stops two
 * concurrent changes racing to the shorter value.
 */
export async function applyTransferHold(
  userId: string,
  reason: TransferHoldReason,
  opts: {
    now?: Date;
    ip?: string | null;
    /**
     * The session making this change, kept alive while every other session is
     * destroyed. Omit it for recovery flows such as `PIN_RESET`, where proof of
     * email access does not prove the current session is the owner's, so every
     * session is destroyed.
     */
    currentSid?: string | null;
  } = {},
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
   * A credential change revokes every other session. A change made from an
   * authenticated session keeps that session (`currentSid`). A reset needs only
   * inbox access, so callers omit `currentSid` and every session is revoked.
   * Doing this here covers every credential-change path in one place.
   */
  try {
    await destroySessions(userId, opts.currentSid ?? null, `credential_change:${reason}`);
    await logSecurityEvent("session_revoked", {
      userId,
      ipAddress: opts.ip ?? null,
      details: opts.currentSid
        ? `Other sessions revoked after ${REASON_COPY[reason]}`
        : `All sessions revoked after ${REASON_COPY[reason]}`,
    });
  } catch (err) {
    // A failure here must not undo the hold applied above, but a surviving session
    // after a reset is a security gap, so log it loudly.
    console.error(
      `[TransferHold] Failed to revoke sessions for ${userId} after ${reason} — ` +
        "a session opened before this change may still be live:",
      err,
    );
  }

  /*
   * Revoke biometric quick sign-in, which stands in for the password (see
   * biometricAuth.ts), so a recovered account leaves no password-free credential on
   * an attacker's handset. Best-effort: the hold is already applied.
   */
  await revokeBiometricToken(userId, now).catch((err) => {
    console.error(
      `[TransferHold] Failed to revoke biometric sign-in for ${userId} after ${reason} — ` +
        "quick sign-in may still be live on a previously enrolled device:",
      err,
    );
  });

  /*
   * Revoke biometric authorisation of the transaction PIN, so nothing can spend
   * until someone proves the new PIN. Best-effort: the hold is already applied.
   */
  await revokeTxnBiometricToken(userId, now).catch((err) => {
    console.error(
      `[TransferHold] Failed to revoke biometric PIN authorisation for ${userId} after ${reason} — ` +
        "Face ID may still authorise payments on a previously enrolled device:",
      err,
    );
  });

  /*
   * Revoke the web passkey too, the web's shortcut to the transaction PIN.
   */
  await revokeWebauthnCredential(userId, now).catch((err) => {
    console.error(
      `[TransferHold] Failed to revoke WebAuthn credential for ${userId} after ${reason} — ` +
        "a registered passkey may still authorise payments on the web:",
      err,
    );
  });

  await logSecurityEvent("transfer_hold_applied", {
    userId,
    ipAddress: opts.ip ?? null,
    details: `Outgoing transfers held until ${effective.toISOString()} because ${REASON_COPY[reason]}`,
  }).catch(() => {});

  /*
   * Tell the customer biometrics were switched off, so it does not look like lost
   * settings. Sent after the security event and not awaited, so a failure cannot affect
   * the hold. `dedupeKey` uses the reason and hold expiry, so retries notify once.
   */
  void notifyUser({
    userId,
    type: "warning",
    category: "SECURITY",
    iconType: "shield",
    channelId: "security",
    title: "Biometric sign-in and payment approval disabled",
    body:
      `Because ${REASON_COPY[reason]}, we switched off fingerprint and Face ID for signing in ` +
      `and for approving payments. Nothing is wrong with your account. Turn them back on in ` +
      `Security whenever you like — it takes one PIN entry.`,
    data: { url: "/security" },
    dedupeKey: `transfer-hold-${userId}-${reason}-${effective.getTime()}`,
  }).catch(() => {});

  return effective;
}

/** Lift a hold. Admin use only; there is no customer-facing path. */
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

/** Turn stored columns into a decision. Pure, so `evaluateSpend` does no extra I/O. */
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
