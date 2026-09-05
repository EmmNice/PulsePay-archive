/**
 * One decision, one implementation: may this request move money out of a wallet?
 *
 * ## Why this module exists
 *
 * The transfer-PIN check was written out longhand at each money-out endpoint.
 * Duplication is how the external-transfer copy came to look like this:
 *
 *     if (pinResult2.locked) // Send account locked email alert
 *     try { ...email... } catch {}
 *     { res.status(403).json({ code: "ACCOUNT_LOCKED", ... }); return; }
 *     if (!pinResult2.valid && !pinResult2.noPinSet) { ...401 WRONG_PIN... }
 *
 * The `if` has no braces, so a trailing comment swallowed its body and the
 * `try/catch` became the entire consequent. The bare block on the next line then
 * ran *unconditionally*: every external transfer that supplied a PIN — correct or
 * not — answered `403 ACCOUNT_LOCKED`, and the real wrong-PIN check below it was
 * unreachable. A correct PIN could not complete a transfer, and the only way to
 * reach the debit at all was to omit the PIN field entirely.
 *
 * Which exposed the second, worse problem. Every one of these hand-written blocks
 * treated `noPinSet` as permission to proceed:
 *
 *     if (!pinResult.valid && !pinResult.noPinSet) { ...reject... }
 *
 * So an account with no `transferPinHash` moved money with **no PIN verification
 * of any kind** — and the bill endpoints (airtime, data, electricity, cable) and
 * card funding never called the PIN check at all, only `requireNoLockout`. A
 * stolen session was therefore enough to drain a wallet through airtime top-ups.
 *
 * ## The decisions encoded here
 *
 * **No PIN set is a refusal, not a pass.** `PIN_SETUP_REQUIRED` is returned so the
 * client can route the customer to set one. This is deliberately a behaviour
 * change for accounts that never set a PIN: they keep full access to their funds,
 * but must set a PIN once before spending. "Unset" silently meaning "unprotected"
 * is the vulnerability.
 *
 * **Locked is checked before wrong-PIN**, so a locked account cannot be probed,
 * and `verifyTransferPin` is not called at all in that case — otherwise every
 * probe would keep extending the lockout.
 *
 * **Nothing here writes to the response.** Callers receive a value and decide.
 * That is what makes the outcome testable without an HTTP server, and it is why
 * a mangled `if` cannot silently change the meaning of a rejection again.
 */
import { users } from "@workspace/db";
import { eq } from "drizzle-orm";

import { db } from "./db.js";
import { sendEmail, accountLockedEmailHtml } from "./email.js";
import { checkLockout, verifyTransferPin } from "./pin.js";
import { consumeTxnBiometricGrant, type TxnBiometricScope } from "./biometricPin.js";
import { consumeWebauthnGrant, type WebauthnScope } from "./webauthn.js";

export interface PinGateRejection {
  status: number;
  body: {
    code: string;
    message: string;
    lockedUntil?: Date;
    isManuallyLocked?: boolean;
    attemptsLeft?: number;
    /**
     * When the money-out restriction lifts.
     *
     * Same value as `lockedUntil`, under the name that describes what it does.
     * `accountLockedUntil` has only ever gated debits — sign-in does not read it —
     * so "account locked" overstated it and "transfers restricted" is accurate.
     * Both are sent so existing clients keep working.
     */
    transfersRestrictedUntil?: Date;
  };
}

export type PinGateOutcome = { ok: true } | ({ ok: false } & PinGateRejection);

/** Codes the client is expected to branch on. Exported so tests cannot drift. */
export const PIN_GATE_CODES = {
  locked: "ACCOUNT_LOCKED",
  setupRequired: "PIN_SETUP_REQUIRED",
  required: "PIN_REQUIRED",
  wrong: "WRONG_PIN",
} as const;

export interface PinGateOptions {
  /**
   * The customer authorised this debit with Face ID / Touch ID / fingerprint,
   * proven by a grant this request already consumed.
   *
   * MUST be the result of `consumeTxnBiometricGrant` (see biometricPin.ts) and
   * never a flag a client can set. The whole reason it arrives as a boolean is
   * that the verification belongs at the request boundary, where the session and
   * the device id live; the decision belongs here, where the lockout does.
   *
   * Deliberately accepted AFTER the lockout and after the "no PIN configured"
   * check, never before. A biometric that got round the 24-hour money-out pause
   * would void the pause for precisely the customers most likely to have
   * biometrics enabled, which is most of them.
   */
  biometricAuthorized?: boolean;
  /**
   * The web equivalent: this request proved a WebAuthn/passkey grant, from
   * `consumeWebauthnAuthorization` (see webauthn.ts). Same rules as
   * `biometricAuthorized` — MUST come from a consumed grant, never a client
   * literal, and is checked at the identical point in the sequence below for
   * the identical reason. Kept as a separate field rather than folding into
   * `biometricAuthorized` because the two are verified through entirely
   * different mechanisms (a device secret vs a WebAuthn assertion) and a bug
   * that conflated them would be harder to reason about than two named,
   * independently-testable options.
   */
  webauthnAuthorized?: boolean;
}

/**
 * Decide whether `userId` may be debited, given the PIN supplied (if any).
 *
 * Order matters and is asserted by tests: lockout, then presence of a configured
 * PIN, then a biometric authorisation if one was proven, then presence of a
 * submitted PIN, then correctness.
 */
export async function checkPinForDebit(
  userId: string,
  submittedPin: unknown,
  opts: PinGateOptions = {},
): Promise<PinGateOutcome> {
  // 1. Locked accounts are refused without touching the PIN, so probing cannot
  //    extend the lock and a locked account leaks nothing about its PIN.
  const lockout = await checkLockout(userId);
  if (lockout.locked) {
    return {
      ok: false,
      status: 403,
      body: {
        code: PIN_GATE_CODES.locked,
        /*
         * The copy says what the restriction actually is.
         *
         * "Your account is locked" was wrong in a way that generated support
         * tickets: sign-in has never been affected by this lock, only money-out.
         * A customer reading the old message reasonably concluded they had been
         * shut out of the app and contacted support, when they could have signed
         * in and checked their balance the whole time.
         */
        message: lockout.isManuallyLocked
          ? "Outgoing transactions are restricted on this account. Please contact support."
          : "Too many incorrect PIN attempts. Money-out transactions are paused for 24 hours. " +
            "You can still sign in, check your balance and view your transaction history.",
        lockedUntil: lockout.lockedUntil,
        // The same instant under the name the security brief uses. One column, two
        // names, no second source of truth to drift.
        transfersRestrictedUntil: lockout.lockedUntil,
        isManuallyLocked: lockout.isManuallyLocked,
      },
    };
  }

  // 2. No PIN configured → refuse. Previously this was treated as permission.
  const [rec] = await db
    .select({ transferPinHash: users.transferPinHash })
    .from(users)
    .where(eq(users.id, userId));
  if (!rec?.transferPinHash) {
    return {
      ok: false,
      status: 403,
      body: {
        code: PIN_GATE_CODES.setupRequired,
        message:
          "Set your 4-digit transaction PIN before sending money. Your funds are safe — this is a one-time setup.",
      },
    };
  }

  /*
   * 3. Biometric authorisation, if this request proved one.
   *
   * Placed HERE and not earlier is the whole design:
   *
   *   • After the lockout, so Face ID cannot walk past a 24-hour money-out pause.
   *     Putting it first would have made the pause unenforceable on any phone with
   *     biometrics — which is the phone almost every customer has.
   *   • After the configured-PIN check, so an account with no transaction PIN
   *     cannot acquire a way to spend without ever setting one. Enrolment already
   *     requires the PIN, so this is belt and braces against a PIN being cleared
   *     while a credential is still live.
   *
   * And it deliberately does NOT touch the attempt counter. There is nothing to
   * count: a grant is single-use and dies on first presentation, correct or not,
   * so there is no guessing budget to spend. Incrementing `pinAttempts` on a
   * biometric payment would let a bad grant push a customer towards a lockout they
   * did nothing to earn.
   */
  if (opts.biometricAuthorized === true) return { ok: true };
  // Same point, same reasoning, for a web passkey grant instead of a mobile
  // biometric one.
  if (opts.webauthnAuthorized === true) return { ok: true };

  // 4. A PIN exists but none was supplied.
  const pin = typeof submittedPin === "string" ? submittedPin.trim() : "";
  if (!pin) {
    return {
      ok: false,
      status: 400,
      body: { code: PIN_GATE_CODES.required, message: "Your transaction PIN is required." },
    };
  }

  // 5. Verify. This is the only path that increments the attempt counter.
  const result = await verifyTransferPin(userId, pin);

  // A wrong PIN that tripped the threshold locks the account inside
  // verifyTransferPin, so `locked` here means "this attempt locked it".
  if (result.locked) {
    void notifyAccountLocked(userId, result.lockedUntil);
    return {
      ok: false,
      status: 403,
      body: {
        code: PIN_GATE_CODES.locked,
        message:
          "Too many incorrect PIN attempts. Money-out transactions are paused for 24 hours. " +
          "You can still sign in, check your balance and view your transaction history.",
        lockedUntil: result.lockedUntil,
        transfersRestrictedUntil: result.lockedUntil,
      },
    };
  }

  if (!result.valid) {
    const left = result.attemptsLeft ?? 0;
    return {
      ok: false,
      status: 401,
      body: {
        code: PIN_GATE_CODES.wrong,
        message: `Incorrect transaction PIN. ${left} attempt${left === 1 ? "" : "s"} remaining.`,
        attemptsLeft: left,
      },
    };
  }

  return { ok: true };
}

/**
 * Turn a biometric grant nonce on the request into the boolean `checkPinForDebit`
 * takes — the one place a client-supplied value becomes a proven authorisation.
 *
 * ## Why the verification lives here and the decision lives there
 *
 * Everything needed to VERIFY a grant is request-shaped: the session that holds
 * its hash, and the device id header the grant is bound to. Everything needed to
 * DECIDE whether a verified grant is sufficient is account-shaped: the lockout,
 * whether a PIN is configured at all. Splitting them this way means
 * `checkPinForDebit` stays callable with plain values in a test, and it means a
 * handler cannot accidentally opt into biometrics by passing a truthy literal —
 * the only way to get `true` is to have consumed a real grant.
 *
 * ## Absent is not an error
 *
 * A request with no nonce simply gets `false`, and the PIN path runs as it always
 * has. That is deliberate: the PIN must remain reachable no matter what happens to
 * the biometric machinery, because it is the fallback the customer is promised
 * when Face ID fails, when the phone has no biometric hardware, and when their
 * face is not recognised in the dark. A biometric feature that can BLOCK a payment
 * is worse than no biometric feature.
 *
 * A nonce that is present and wrong also gets `false` rather than an error. The
 * grant is destroyed either way (see `consumeTxnBiometricGrant`), and the customer
 * is asked for their PIN — a real refusal, arrived at without a separate failure
 * mode for the client to handle.
 */
export function consumeBiometricAuthorization(req: any, scope: TxnBiometricScope): boolean {
  const nonce = req?.body?.biometricAuthorization;
  // Nothing presented: do not touch the session at all. Reading and clearing here
  // would destroy a live grant belonging to a request the customer is still
  // completing, whenever any unrelated PIN-gated call went through first.
  if (typeof nonce !== "string" || nonce.trim() === "") return false;

  const deviceId =
    typeof req?.headers?.["x-device-id"] === "string"
      ? (req.headers["x-device-id"] as string).trim()
      : undefined;

  /*
   * The amount this request is actually trying to move.
   *
   * Compared against the amount the grant was minted for, so a grant authorised for
   * one figure cannot be spent on another. Passed straight from the request body: the
   * comparison is only meaningful if this is the value the route will act on, so
   * reading it from anywhere else — a re-derived total, a rounded display value —
   * would make the check pass while ceasing to mean anything.
   *
   * When the grant carries no amount, this is ignored. See
   * `TxnBiometricGrantRecord.amount` in biometricPin.ts.
   */
  const rawAmount = Number(req?.body?.amount);
  const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : null;

  const result = consumeTxnBiometricGrant(req?.session, nonce, scope, deviceId, new Date(), amount);
  return result.ok;
}

/**
 * The web equivalent of `consumeBiometricAuthorization`: turns a WebAuthn
 * grant nonce on the request into the boolean `checkPinForDebit` takes.
 *
 * Reads `req.body.webauthnAuthorization` rather than `biometricAuthorization`
 * — a deliberately different field name, so a client cannot get the wrong
 * grant type consumed by accident and so the two mechanisms are visibly
 * distinct in every request log and every test.
 */
export function consumeWebauthnAuthorization(req: any, scope: WebauthnScope): boolean {
  const nonce = req?.body?.webauthnAuthorization;
  if (typeof nonce !== "string" || nonce.trim() === "") return false;

  const result = consumeWebauthnGrant(req?.session, nonce, scope);
  return result.ok;
}

/**
 * Tell the customer their account was locked.
 *
 * Best-effort and deliberately not awaited by the caller's decision: a mail
 * failure must not turn a correct refusal into a 500. `sendEmail` never throws,
 * but the surrounding reads can.
 */
async function notifyAccountLocked(userId: string, lockedUntil?: Date): Promise<void> {
  try {
    const [u] = await db
      .select({ email: users.email, firstName: users.firstName })
      .from(users)
      .where(eq(users.id, userId));
    if (!u?.email) return;
    const when = new Date(lockedUntil ?? Date.now() + 86_400_000).toLocaleString("en-NG", {
      timeZone: "Africa/Lagos",
    });
    await sendEmail({
      to: u.email,
      subject: "Your PulsePay Account Has Been Locked",
      html: accountLockedEmailHtml(u.firstName || "there", "Too many incorrect PIN attempts.", when),
    });
  } catch {
    /* best effort */
  }
}

/**
 * Express middleware form, for the endpoints that debit without any PIN check
 * today (bills, card funding).
 *
 * Reads the PIN from `req.body.pin`, or a biometric grant nonce from
 * `req.body.biometricAuthorization`. Placed after `isAuthenticated` so
 * `getUserId` is resolvable, and before any handler that moves money.
 *
 * `scope` is what the grant must have been minted for. It is a parameter rather
 * than something read from the request because the SERVER has to decide what an
 * endpoint authorises — a client naming its own scope would make scoping
 * decorative.
 */
export function requirePinForDebit(
  getUserId: (req: any) => string | undefined,
  scope: TxnBiometricScope = "transfer",
) {
  return async (req: any, res: any, next: any): Promise<void> => {
    const userId = getUserId(req);
    if (!userId) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }
    /*
     * Both platforms hit this same route, so both grant types are checked
     * here. `scope`'s string values are identical between
     * `TxnBiometricScope` (mobile) and `WebauthnScope` (web) by design — see
     * webauthn.ts's note on why the two unions are declared separately rather
     * than shared, despite matching today.
     */
    const outcome = await checkPinForDebit(userId, req.body?.pin, {
      biometricAuthorized: consumeBiometricAuthorization(req, scope),
      webauthnAuthorized: consumeWebauthnAuthorization(req, scope as unknown as WebauthnScope),
    });
    if (!outcome.ok) {
      res.status(outcome.status).json(outcome.body);
      return;
    }
    /*
     * Record that the PIN was just proven, for the idle step-up check.
     *
     * `requireRecentActivity` (security.ts) refuses a payment on a session that has
     * been idle for more than five minutes. Without this stamp, entering the PIN
     * would satisfy the gate and then the retry would be refused again by the idle
     * check — an unresolvable loop. Stamped here rather than in the idle middleware
     * because this is the only place a PIN is actually verified.
     */
    if (req.session) req.session.stepUpVerifiedAt = Date.now();
    next();
  };
}
