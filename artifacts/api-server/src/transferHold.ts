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
 * Destroy a customer's sessions — every one, or every one but `keepSid`.
 *
 * The single implementation of session destruction in the codebase. Both tables
 * matter: `sessions` is the connect-pg-simple store that the cookie resolves
 * against, and `active_sessions` is the record the customer's own "where am I
 * signed in" screen reads. Deleting one without the other either leaves a live
 * cookie or leaves a phantom entry in the UI.
 *
 * Private on purpose. Callers go through `applyTransferHold` (a credential change,
 * which also needs the hold and the biometric revocations) or
 * `revokeSessionsForSecurityAction` (an administrative action, which must not apply
 * a transfer hold). `transfer-hold-session-revocation.test.ts` asserts that this
 * SQL exists nowhere else, because four call sites previously hand-wrote it and the
 * fifth forgot.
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
 * ## Why this is separate from `applyTransferHold`
 *
 * A transfer hold is a *cool-off* on a customer who still has an account they can
 * use. Suspension is not that: a suspended customer is meant to be able to do
 * nothing at all, so a twelve-hour outgoing-transfer window is both irrelevant and
 * misleading — it would expire while the suspension continued, and it would write a
 * `transferHoldReason` describing a credential change that never happened.
 *
 * What suspension DOES share is the session problem. Before this existed, the
 * suspend handler wrote `isSuspended: true` and stopped there, leaving every live
 * cookie for that account working. That was mostly covered by the `checkSuspension`
 * middleware, which re-reads the row per request — but only on the routes that
 * remember to attach it, so enforcement was per-route rather than absolute, and the
 * neighbouring flows in `accountLifecycle.ts` and `device-auth.ts` already revoked
 * sessions for comparable state changes. Closing a session is the difference between
 * "suspended everywhere" and "suspended on the endpoints we listed".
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
     * Loud, and deliberately non-fatal. The state change that prompted this —
     * suspension — has already been committed by the caller, and throwing here would
     * report failure for an action that did take effect, tempting an operator to
     * retry it. `checkSuspension` still refuses the surviving cookie on every route
     * that carries it, so the fallback is the behaviour that existed before.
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
  opts: {
    now?: Date;
    ip?: string | null;
    /**
     * The session making this change, kept alive while every other session for
     * the account is destroyed.
     *
     * Omitted for the two reasons that are never themselves an authenticated
     * request from the account holder — `PIN_RESET` (an emailed/OTP recovery
     * flow) and, historically, a password reset via emailed link — where EVERY
     * session, including whichever one is mid-flow, is destroyed: proof of email
     * access is not proof that the session in front of the browser is the
     * legitimate owner's.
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
   * A credential change kills every OTHER session for the account — and, for
   * the reasons that are not themselves an authenticated action by the account
   * holder, every session including the current one.
   *
   * ## Why this belongs here and not at each call site
   *
   * Before this, three of the four call sites hand-wrote the same two DELETEs
   * (routes.ts's password-change and PIN-set handlers, device-auth.ts's device
   * rebinding) and a FOURTH — PIN reset via OTP — applied the hold and revoked
   * the biometric shortcuts but never touched sessions at all. That is the
   * takeover sequence this whole module exists to break, left half-closed on
   * exactly the credential an attacker is most likely to reach for: PIN reset
   * needs only the victim's email, not their password, and it was the one path
   * that left every other session — including an attacker's — alive afterwards.
   *
   * Duplicating the DELETE at each call site is how that kind of gap happens:
   * four call sites is four chances to remember, and a fifth credential-change
   * flow added later would silently not be covered. This function is already
   * the one place the other three credential-adjacent side effects converge
   * (the hold itself, both biometric revocations), so it is where the fourth
   * belongs too.
   *
   * ## Why the split on `currentSid`
   *
   * A password CHANGE and a PIN CHANGE are actions the account holder takes
   * from an existing, already-authenticated session — the customer is sitting
   * in the app right now, and logging them out of the device they just used to
   * make the change would be a worse experience for no security gain, since
   * that session is exactly as trusted after the change as before it.
   *
   * A PIN RESET and a password RESET are recovery flows reachable with nothing
   * but access to the inbox. Proof of email access is not proof that the
   * request in front of us came from the account owner, so nothing is
   * privileged — every session dies, including whichever one is mid-flow, and
   * the customer signs back in fresh with the new credential. `currentSid`
   * being omitted is what selects this stricter behaviour; it is not an
   * oversight at the call site.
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
    // Best-effort in the sense that a logging or query failure here must not
    // prevent the HOLD — already applied above — from taking effect. It is NOT
    // best-effort in the sense of being unimportant: an attacker's session
    // surviving a PIN reset is exactly the gap this exists to close, so it is
    // logged loudly rather than swallowed silently.
    console.error(
      `[TransferHold] Failed to revoke sessions for ${userId} after ${reason} — ` +
        "a session opened before this change may still be live:",
      err,
    );
  }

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

  /*
   * And the web equivalent: the registered passkey, if any.
   *
   * Same reasoning as the two biometric revocations above, applied to the web
   * platform's own shortcut to the transaction PIN. A PIN reset/change must
   * mean "nothing can spend from this wallet until the NEW PIN is proven" on
   * every platform, not just mobile.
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
   * ── Tell the customer their fingerprint just turned off ────────────────────
   *
   * The three revocations above are correct and stay. What was missing is that they were
   * SILENT, and that is a real defect rather than a rough edge.
   *
   * Reported symptom: "I set my fingerprint for login and transaction, I don't know why it
   * disappeared after I login again." Confirmed against production — the customer's
   * transaction credential was gone server-side while the login one survived. Nothing had
   * malfunctioned: they changed their transaction PIN, which applied this hold, which
   * revoked the shortcut. Exactly as designed, and invisible.
   *
   * From the customer's side an unexplained security setting that switches itself off is
   * worse than the inconvenience. It reads as the app losing their data, which is precisely
   * the impression a bank cannot afford — and the natural response is to stop trusting the
   * toggle rather than to re-enable it.
   *
   * So the hold now says what it turned off and how to get it back. Sent AFTER the security
   * event so the audit record exists even if this fails, and `void`-ed because a missed
   * notification must never be able to discard the hold — the hold is the control.
   *
   * `dedupeKey` is the hold's own expiry plus the reason: two different credential changes
   * legitimately notify twice, but one change cannot notify twice however many times a
   * caller retries.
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
