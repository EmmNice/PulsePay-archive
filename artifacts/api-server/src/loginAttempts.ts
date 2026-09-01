/**
 * Failed-login counting, keyed by email rather than by account.
 *
 * ## The problem this solves
 *
 * The product requirement is that a wrong password answers with how many tries
 * are left: "Invalid password. 3 attempts remaining." The previous code
 * deliberately refused to send that, and the comment explaining why was right —
 * a countdown that only appears for real accounts turns the login endpoint into an
 * account-existence oracle. An attacker submits one wrong password per address and
 * reads the response: a number means the address is registered, no number means it
 * is not. That is a list of your customers, obtainable without a single successful
 * login.
 *
 * The way out is not to withhold the number. It is to make the number uniform:
 * count failures for EVERY email that is tried, whether or not an account exists,
 * so an unknown address produces an identical countdown and an identical block at
 * the same threshold. There is then nothing in the response to distinguish the two
 * cases, and the customer still gets their remaining-attempts message.
 *
 * ## Why the email is hashed
 *
 * This table would otherwise accumulate a plaintext list of every address anyone
 * has tried to sign in as — including typos of real customers' addresses, which is
 * exactly the kind of by-product that turns a database read into a privacy
 * incident. The hash is keyed with SESSION_SECRET so the table cannot be attacked
 * offline with a dictionary of likely addresses.
 *
 * ## Relationship to `users.passwordAttempts`
 *
 * Both are maintained on every failure and both are cleared on success. The user
 * row stays authoritative for whether a REAL account is blocked, because that is
 * account state and belongs with the account; this table is authoritative for the
 * number shown to the caller, because it is the only counter that exists for an
 * address with no account. They share one threshold and one duration, declared
 * here, so they cannot drift apart.
 */
import crypto from "node:crypto";

import { pool } from "./db.js";

/** Consecutive wrong passwords before sign-in is locked. */
export const LOGIN_ATTEMPT_LIMIT = 5;

/**
 * How long sign-in stays locked.
 *
 * Twenty-four hours, per the security brief. This was thirty minutes, chosen as a
 * cooling-off period that a customer who simply mistyped would wait out. A day is
 * a different trade: it makes online guessing worthless, and it is only tolerable
 * because there are two recovery paths that do not require waiting — a password
 * reset by email, and, once the window lapses, a facial check.
 */
export const LOGIN_BLOCK_DURATION_MS = 24 * 60 * 60 * 1000;

export interface LoginAttemptState {
  /** Failures recorded against this email. */
  attempts: number;
  /** Tries left before the block. Zero when blocked. */
  attemptsRemaining: number;
  /** Set while sign-in for this email is locked. */
  blockedUntil: Date | null;
  /** Convenience: whether the block is currently in force. */
  blocked: boolean;
}

function hashEmail(email: string): string {
  const normalised = email.trim().toLowerCase();
  /*
   * SESSION_SECRET is guaranteed present in production (oidcAuth throws without
   * it) and is generated ephemerally in development. A per-process fallback there
   * is fine: the counter is not a security boundary on its own, and a restart
   * resetting development counters is not a defect.
   */
  const key = process.env.SESSION_SECRET ?? "pulsepay-dev-login-counter";
  return crypto.createHmac("sha256", key).update(normalised).digest("hex");
}

function toState(row: { attempts: number | string; blocked_until: Date | string | null } | undefined): LoginAttemptState {
  const attempts = Number(row?.attempts ?? 0);
  const blockedUntilRaw = row?.blocked_until ?? null;
  const blockedUntil = blockedUntilRaw ? new Date(blockedUntilRaw) : null;
  const blocked = !!blockedUntil && blockedUntil.getTime() > Date.now();
  return {
    attempts,
    attemptsRemaining: blocked ? 0 : Math.max(0, LOGIN_ATTEMPT_LIMIT - attempts),
    blockedUntil: blocked ? blockedUntil : null,
    blocked,
  };
}

/**
 * Record one failed password attempt and report the resulting state.
 *
 * The increment and the block decision are a single statement so that concurrent
 * guesses cannot both read the same counter and write the same value back — the
 * same reason `countFailedPasswordAttempt` does its increment in SQL. The
 * `blocked_until` is set by the same statement that crosses the threshold, so
 * there is no window in which the attempts are spent but no block is recorded.
 *
 * Fails OPEN on a database error, returning a state that neither blocks nor
 * discloses: a counter whose store is unreachable must not take sign-in down for
 * everyone, and the per-account counter on the user row is unaffected.
 */
export async function recordFailedLogin(email: string): Promise<LoginAttemptState> {
  const emailHash = hashEmail(email);
  try {
    const result = await pool.query(
      `
      INSERT INTO login_attempt_counters (email_hash, attempts, updated_at)
           VALUES ($1, 1, now())
      ON CONFLICT (email_hash) DO UPDATE
              SET attempts = CASE
                               -- A lapsed block starts a fresh count rather than
                               -- resuming a stale one from days ago.
                               WHEN login_attempt_counters.blocked_until IS NOT NULL
                                AND login_attempt_counters.blocked_until <= now()
                               THEN 1
                               ELSE login_attempt_counters.attempts + 1
                             END,
                  blocked_until = CASE
                                    WHEN login_attempt_counters.blocked_until IS NOT NULL
                                     AND login_attempt_counters.blocked_until > now()
                                    THEN login_attempt_counters.blocked_until
                                    WHEN login_attempt_counters.blocked_until IS NOT NULL
                                     AND login_attempt_counters.blocked_until <= now()
                                    THEN NULL
                                    WHEN login_attempt_counters.attempts + 1 >= $2
                                    THEN now() + ($3 || ' milliseconds')::interval
                                    ELSE NULL
                                  END,
                  updated_at = now()
        RETURNING attempts, blocked_until
      `,
      [emailHash, LOGIN_ATTEMPT_LIMIT, String(LOGIN_BLOCK_DURATION_MS)],
    );
    return toState(result.rows[0]);
  } catch (err: any) {
    console.error("[LoginAttempts] Failed to record attempt:", err?.message ?? err);
    return { attempts: 0, attemptsRemaining: LOGIN_ATTEMPT_LIMIT, blockedUntil: null, blocked: false };
  }
}

/** Current state without recording anything. */
export async function peekLoginAttempts(email: string): Promise<LoginAttemptState> {
  try {
    const result = await pool.query(
      `SELECT attempts, blocked_until FROM login_attempt_counters WHERE email_hash = $1`,
      [hashEmail(email)],
    );
    return toState(result.rows[0]);
  } catch (err: any) {
    console.error("[LoginAttempts] Failed to read attempts:", err?.message ?? err);
    return { attempts: 0, attemptsRemaining: LOGIN_ATTEMPT_LIMIT, blockedUntil: null, blocked: false };
  }
}

/** Clear the counter — a successful sign-in, or a completed password reset. */
export async function clearLoginAttempts(email: string): Promise<void> {
  try {
    await pool.query(`DELETE FROM login_attempt_counters WHERE email_hash = $1`, [hashEmail(email)]);
  } catch (err: any) {
    console.error("[LoginAttempts] Failed to clear attempts:", err?.message ?? err);
  }
}

/**
 * Customer-facing copy for a failed password attempt.
 *
 * One function so that every caller phrases it identically — the login route and
 * the app-unlock route both use it. The message never names the account, so it
 * reads the same for an address with no account behind it.
 */
/**
 * The attempt state for a KNOWN account, derived from the account's own counter.
 *
 * ## Why the displayed number must come from here and not from the per-email row
 *
 * A customer typed a wrong password and was told "2 attempts remaining". They typed another
 * wrong password and were told "2 attempts remaining" again. The number never moved.
 *
 * Two counters advance on a failed login: `users.password_attempts`, which decides whether
 * the account is locked, and the `login_attempt_counters` row, which produced the message.
 * Keeping them "in step" was the intent and nothing enforced it, so they drifted — and the
 * evidence was plain in production: two consecutive failures for one login landed in two
 * DIFFERENT counter rows, one created fresh at 1 and another incremented 2→3 eight seconds
 * later. The per-email row is keyed by `HMAC(SESSION_SECRET, email)` and is not reset by a
 * successful sign-in, so a stale row from a previous month can also be picked up mid-count.
 * `recordFailedLogin` additionally FAILS OPEN to a hard-coded full allowance on any database
 * error, which reports the same number on every attempt by construction.
 *
 * So the number now comes from the counter that actually governs the lock. The message can no
 * longer disagree with the outcome it is warning about — "1 attempt remaining" is true
 * because the next failure is the one that locks the account. The per-email row keeps its
 * real job: rate-limiting attempts against addresses that have no account, where there is no
 * account counter to consult.
 */
export function attemptStateFromAccountCount(
  attempts: number,
  blockedUntil: Date | null = null,
): LoginAttemptState {
  const blocked = blockedUntil !== null && blockedUntil.getTime() > Date.now();
  return {
    attempts,
    attemptsRemaining: blocked ? 0 : Math.max(0, LOGIN_ATTEMPT_LIMIT - attempts),
    blockedUntil,
    blocked,
  };
}

export function failedPasswordMessage(state: LoginAttemptState): string {
  if (state.blocked) {
    return "Too many failed attempts. Sign-in is locked for 24 hours.";
  }
  if (state.attemptsRemaining === 1) {
    return "Invalid password. 1 attempt remaining before your account is locked for 24 hours.";
  }
  return `Invalid password. ${state.attemptsRemaining} attempts remaining.`;
}
