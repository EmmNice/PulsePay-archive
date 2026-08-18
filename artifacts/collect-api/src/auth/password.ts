/**
 * Password hashing and policy.
 *
 * BCRYPT AT COST 12, matching the consumer platform, so operational expectations
 * about login latency carry over.
 *
 * PRE-HASHED WITH SHA-256, WHICH IS NOT DECORATIVE
 *
 *   bcrypt silently ignores everything past the first 72 bytes of its input, and
 *   also truncates at the first NUL byte. Two consequences, both bad:
 *
 *     · A 100-character passphrase and a different 100-character passphrase
 *       sharing their first 72 bytes become the same password.
 *     · Rejecting long passwords instead would penalise exactly the users doing
 *       the right thing.
 *
 *   Hashing to a fixed-width digest first removes both problems: every input
 *   becomes 44 base64 characters, comfortably inside the limit, with no
 *   truncation and no length ceiling. This is the standard remedy.
 *
 *   THE SCHEME CANNOT BE CHANGED CASUALLY. Every stored hash is
 *   `bcrypt(base64(sha256(password)), 12)`. Verifying against a hash produced any
 *   other way will fail, so a change needs a migration that rehashes on next
 *   successful login, not an edit to this file.
 *
 * NOT COMPATIBLE WITH THE CONSUMER PLATFORM'S HASHES, deliberately.
 * `business_users` is a separate identity store; no password is shared between the
 * two products, so there is nothing to stay compatible with.
 */
import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";

export const BCRYPT_COST = 12;

/** Long enough to matter, and stated so the error message can quote it. */
export const MIN_PASSWORD_LENGTH = 12;

/**
 * An upper bound purely to stop a huge body being used as a denial-of-service
 * vector against the hash. Well above any real passphrase.
 */
export const MAX_PASSWORD_LENGTH = 1024;

export type PasswordRejection =
  | "too_short"
  | "too_long"
  | "contains_email"
  | "too_common"
  | "single_character"
  | "whitespace_only";

export type PasswordCheck =
  | { readonly acceptable: true }
  | { readonly acceptable: false; readonly reason: PasswordRejection; readonly message: string };

/**
 * A deliberately small list of the passwords that actually get tried first.
 *
 * Not a substitute for a breach corpus, and not pretending to be one. The point
 * is to reject the handful of values that appear at the top of every credential
 * stuffing list at effectively zero cost. A full corpus check belongs behind a
 * service, and is noted for Phase 14 rather than faked here with a longer array.
 */
const OBVIOUS_PASSWORDS = new Set([
  "password", "password1", "password12", "password123", "password1234",
  "123456789012", "1234567890123", "qwertyuiop12", "letmein12345",
  "welcome12345", "admin1234567", "iloveyou1234", "passw0rd1234",
  "pulsepay1234", "changeme1234", "qwerty123456", "monkey123456",
]);

/**
 * Policy check.
 *
 * Returns a reason rather than throwing, because the caller needs to render it
 * next to a form field, and because the distinct reasons are worth counting in
 * telemetry.
 */
export function checkPassword(password: string, email?: string): PasswordCheck {
  if (password.trim().length === 0) {
    return {
      acceptable: false,
      reason: "whitespace_only",
      message: "Password cannot be only whitespace.",
    };
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return {
      acceptable: false,
      reason: "too_short",
      message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
    };
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return {
      acceptable: false,
      reason: "too_long",
      message: `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`,
    };
  }
  if (new Set(password).size === 1) {
    return {
      acceptable: false,
      reason: "single_character",
      message: "Password cannot be a single repeated character.",
    };
  }
  if (OBVIOUS_PASSWORDS.has(password.toLowerCase())) {
    return {
      acceptable: false,
      reason: "too_common",
      message: "That password is too common. Choose something less predictable.",
    };
  }
  if (email) {
    const localPart = email.split("@")[0]?.toLowerCase();
    if (localPart && localPart.length >= 4 && password.toLowerCase().includes(localPart)) {
      return {
        acceptable: false,
        reason: "contains_email",
        message: "Password must not contain your email address.",
      };
    }
  }
  return { acceptable: true };
}

/** Fixed-width digest of the password, so bcrypt never truncates. */
function prepare(password: string): string {
  return createHash("sha256").update(password, "utf8").digest("base64");
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(prepare(password), BCRYPT_COST);
}

/**
 * A bcrypt hash of a value nobody knows, used to keep timing uniform.
 *
 * Computed lazily on first use and reused, because generating it costs a full
 * bcrypt round.
 */
let dummyHash: string | null = null;
async function getDummyHash(): Promise<string> {
  dummyHash ??= await bcrypt.hash(prepare("password-that-is-never-used"), BCRYPT_COST);
  return dummyHash;
}

/**
 * Verify a password.
 *
 * `storedHash` is nullable because an invited user has no password until they
 * accept, and because a login attempt for an address that does not exist reaches
 * this function too.
 *
 * IN BOTH CASES A REAL BCRYPT COMPARISON STILL RUNS, against a dummy hash. A
 * short-circuit `return false` would make a non-existent account answer in
 * microseconds while a real one took ~250ms, which is a reliable oracle for
 * enumerating who has an account. Doing the work is the fix.
 */
export async function verifyPassword(
  password: string,
  storedHash: string | null | undefined,
): Promise<boolean> {
  if (!storedHash) {
    await bcrypt.compare(prepare(password), await getDummyHash());
    return false;
  }
  return bcrypt.compare(prepare(password), storedHash);
}

/**
 * Whether a stored hash was produced at a weaker cost than current policy.
 *
 * Lets the login path transparently rehash on success when the cost factor is
 * raised later, without forcing a reset.
 */
export function needsRehash(storedHash: string): boolean {
  const cost = Number.parseInt(storedHash.split("$")[2] ?? "", 10);
  return !Number.isFinite(cost) || cost < BCRYPT_COST;
}

// ---------------------------------------------------------------------------
// Lockout policy
// ---------------------------------------------------------------------------

/**
 * Per-account lockout.
 *
 * Throttles credential stuffing against one account. It is NOT protection
 * against a slow spread of attempts across many accounts from one address —
 * that needs per-IP limiting, which is a separate control noted for Phase 14.
 * Recording that distinction here so the gap is not mistaken for coverage.
 */
export const MAX_FAILED_LOGINS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

export interface LockoutState {
  readonly failedLoginCount: number;
  readonly lockedUntil: Date | null;
}

export function isLockedOut(state: LockoutState, now: Date = new Date()): boolean {
  return state.lockedUntil != null && state.lockedUntil.getTime() > now.getTime();
}

/** The next lockout state after a failed attempt. */
export function afterFailedLogin(state: LockoutState, now: Date = new Date()): LockoutState {
  const failedLoginCount = state.failedLoginCount + 1;
  if (failedLoginCount >= MAX_FAILED_LOGINS) {
    return { failedLoginCount, lockedUntil: new Date(now.getTime() + LOCKOUT_DURATION_MS) };
  }
  return { failedLoginCount, lockedUntil: state.lockedUntil };
}

/** Counters reset only on a fully successful login, including the second factor. */
export function afterSuccessfulLogin(): LockoutState {
  return { failedLoginCount: 0, lockedUntil: null };
}
