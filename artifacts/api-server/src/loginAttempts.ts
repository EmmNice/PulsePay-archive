import crypto from "node:crypto";

import { pool } from "./db.js";

export const LOGIN_ATTEMPT_LIMIT = 5;

export const LOGIN_BLOCK_DURATION_MS = 24 * 60 * 60 * 1000;

export interface LoginAttemptState {
  attempts: number;
  attemptsRemaining: number;
  blockedUntil: Date | null;
  blocked: boolean;
}

function hashEmail(email: string): string {
  const normalised = email.trim().toLowerCase();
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

export async function clearLoginAttempts(email: string): Promise<void> {
  try {
    await pool.query(`DELETE FROM login_attempt_counters WHERE email_hash = $1`, [hashEmail(email)]);
  } catch (err: any) {
    console.error("[LoginAttempts] Failed to clear attempts:", err?.message ?? err);
  }
}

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
