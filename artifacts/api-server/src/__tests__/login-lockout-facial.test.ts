/**
 * The 5-attempt / 24-hour login lockout, and the facial gate that follows it.
 *
 * ## The two things that changed, and the tension between them
 *
 * **Duration.** The block was 30 minutes and self-healing: once it lapsed, the next
 * correct password signed the caller in. That treats the passage of time as evidence
 * about identity, and it is not — five wrong passwords means somebody was guessing,
 * and a day later the person typing the right password may well be the guesser who
 * eventually found it. So the lock is 24 hours, and clearing it no longer restores
 * password-only access on its own.
 *
 * **Attempts remaining.** The product needs "Invalid password. 3 attempts remaining."
 * The previous code deliberately refused to send it, and the reasoning was correct: a
 * countdown that appears only for real accounts is an account-existence oracle. One
 * wrong password per address, and the response tells you which addresses are
 * registered.
 *
 * Withholding the number was the safe answer to that. Counting failures for EVERY
 * address tried — real or not — is the better one, because then the two responses are
 * identical and the customer still gets their countdown. That is what
 * `loginAttempts.ts` does, and the oracle tests below are the ones that keep it
 * honest.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET ??= "a-test-session-secret-long-enough-to-sign-with";

const client = new PGlite();

/**
 * loginAttempts.ts talks to `pool` directly (node-postgres style), not through
 * Drizzle, so the mock exposes a `query` that forwards to PGlite. Parameter
 * placeholders and the `rows` shape are the same.
 */
vi.mock("../db", () => ({
  pool: {
    query: (text: string, params?: unknown[]) => client.query(text, params as any[]),
  },
  get db() {
    throw new Error("this suite does not use the Drizzle client");
  },
}));

const {
  LOGIN_ATTEMPT_LIMIT,
  LOGIN_BLOCK_DURATION_MS,
  clearLoginAttempts,
  failedPasswordMessage,
  peekLoginAttempts,
  recordFailedLogin,
} = await import("../loginAttempts");

const REAL = "ada@example.com";
const UNKNOWN = "nobody-here@example.com";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE login_attempt_counters (
      email_hash    text PRIMARY KEY,
      attempts      integer NOT NULL DEFAULT 0,
      blocked_until timestamptz,
      first_seen_at timestamptz NOT NULL DEFAULT now(),
      updated_at    timestamptz NOT NULL DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM login_attempt_counters`);
});

afterAll(async () => {
  await client.close();
});

async function counterRows(): Promise<any[]> {
  const r: any = await client.query(`SELECT * FROM login_attempt_counters`);
  return r.rows;
}

describe("the lockout regime", () => {
  it("locks on the fifth consecutive failure, not before", async () => {
    for (let i = 1; i < LOGIN_ATTEMPT_LIMIT; i += 1) {
      const state = await recordFailedLogin(REAL);
      expect(state.blocked).toBe(false);
      expect(state.attempts).toBe(i);
      expect(state.attemptsRemaining).toBe(LOGIN_ATTEMPT_LIMIT - i);
    }

    const final = await recordFailedLogin(REAL);
    expect(final.blocked).toBe(true);
    expect(final.attemptsRemaining).toBe(0);
    expect(final.blockedUntil).toBeInstanceOf(Date);
  });

  it("locks for 24 hours", async () => {
    expect(LOGIN_BLOCK_DURATION_MS).toBe(24 * 60 * 60 * 1000);

    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i += 1) await recordFailedLogin(REAL);
    const state = await peekLoginAttempts(REAL);

    const hours = (state.blockedUntil!.getTime() - Date.now()) / 3_600_000;
    // Allow a little slack for execution time; the point is 24h, not 30 minutes.
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24.01);
  });

  it("sets the block in the same statement that crosses the threshold", async () => {
    /*
     * There must be no window in which the attempts are spent but no block is
     * recorded — that window is what a burst of concurrent guesses exploits.
     */
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT - 1; i += 1) await recordFailedLogin(REAL);
    const row = (await counterRows())[0];
    expect(row.blocked_until).toBeNull();

    await recordFailedLogin(REAL);
    expect((await counterRows())[0].blocked_until).not.toBeNull();
  });

  it("holds the block steady on further attempts rather than extending it for ever", async () => {
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i += 1) await recordFailedLogin(REAL);
    const first = (await peekLoginAttempts(REAL)).blockedUntil!;

    // An attacker still hammering must not be able to lengthen the customer's lock.
    await recordFailedLogin(REAL);
    await recordFailedLogin(REAL);
    const after = (await peekLoginAttempts(REAL)).blockedUntil!;
    expect(after.getTime()).toBe(first.getTime());
  });

  it("starts a fresh count after a lapsed block, not a resumed one", async () => {
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i += 1) await recordFailedLogin(REAL);
    // Rewind the block into the past.
    await client.query(`UPDATE login_attempt_counters SET blocked_until = now() - interval '1 minute'`);

    const state = await recordFailedLogin(REAL);
    expect(state.blocked).toBe(false);
    expect(state.attempts).toBe(1);
    expect(state.attemptsRemaining).toBe(LOGIN_ATTEMPT_LIMIT - 1);
  });

  it("counts concurrent failures without losing any", async () => {
    // The increment is one SQL statement precisely so that parallel guesses cannot
    // read the same counter and write the same value back.
    await Promise.all(Array.from({ length: LOGIN_ATTEMPT_LIMIT }, () => recordFailedLogin(REAL)));
    const state = await peekLoginAttempts(REAL);
    expect(state.blocked).toBe(true);
  });

  it("is cleared by a successful sign-in", async () => {
    await recordFailedLogin(REAL);
    await recordFailedLogin(REAL);
    await clearLoginAttempts(REAL);

    const state = await peekLoginAttempts(REAL);
    expect(state.attempts).toBe(0);
    expect(state.attemptsRemaining).toBe(LOGIN_ATTEMPT_LIMIT);
  });
});

describe("the account-existence oracle this does not create", () => {
  it("counts an unknown address exactly as it counts a real one", async () => {
    const real = await recordFailedLogin(REAL);
    const unknown = await recordFailedLogin(UNKNOWN);

    // Identical shape, identical numbers. There is nothing to compare.
    expect(unknown.attempts).toBe(real.attempts);
    expect(unknown.attemptsRemaining).toBe(real.attemptsRemaining);
    expect(unknown.blocked).toBe(real.blocked);
  });

  it("blocks an unknown address at the same threshold", async () => {
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i += 1) await recordFailedLogin(UNKNOWN);
    const state = await peekLoginAttempts(UNKNOWN);
    expect(state.blocked).toBe(true);
  });

  it("produces the same customer-facing message either way", async () => {
    const real = await recordFailedLogin(REAL);
    const unknown = await recordFailedLogin(UNKNOWN);
    expect(failedPasswordMessage(unknown)).toBe(failedPasswordMessage(real));
  });

  it("never names the account in the message", async () => {
    const state = await recordFailedLogin(REAL);
    const message = failedPasswordMessage(state);
    expect(message).not.toContain(REAL);
    expect(message).not.toContain("ada");
  });

  it("stores no plaintext address, so the table is not a list of who was tried", async () => {
    await recordFailedLogin(REAL);
    const rows = await counterRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].email_hash).not.toContain(REAL);
    expect(rows[0].email_hash).not.toContain("ada");
    expect(rows[0].email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toContain(REAL);
  });

  it("treats an address as the same address regardless of case or padding", async () => {
    await recordFailedLogin(REAL);
    const state = await recordFailedLogin(`  ${REAL.toUpperCase()}  `);
    // Otherwise the counter is trivially reset by changing the capitalisation.
    expect(state.attempts).toBe(2);
    expect(await counterRows()).toHaveLength(1);
  });

  it("keys separate addresses separately", async () => {
    await recordFailedLogin(REAL);
    const other = await recordFailedLogin("someone.else@example.com");
    expect(other.attempts).toBe(1);
    expect(await counterRows()).toHaveLength(2);
  });
});

describe("the message the customer reads", () => {
  it("counts down", () => {
    expect(failedPasswordMessage({ attempts: 1, attemptsRemaining: 4, blockedUntil: null, blocked: false })).toBe(
      "Invalid password. 4 attempts remaining.",
    );
    expect(failedPasswordMessage({ attempts: 2, attemptsRemaining: 3, blockedUntil: null, blocked: false })).toBe(
      "Invalid password. 3 attempts remaining.",
    );
  });

  it("warns explicitly on the last attempt", () => {
    // The consequence is 24 hours, so the last warning has to say so.
    const message = failedPasswordMessage({
      attempts: 4,
      attemptsRemaining: 1,
      blockedUntil: null,
      blocked: false,
    });
    expect(message).toBe("Invalid password. 1 attempt remaining before your account is locked for 24 hours.");
    expect(message).not.toContain("1 attempts");
  });

  it("states the duration once blocked", () => {
    const message = failedPasswordMessage({
      attempts: 5,
      attemptsRemaining: 0,
      blockedUntil: new Date(),
      blocked: true,
    });
    expect(message).toMatch(/24 hours/);
  });
});

describe("failing open when the counter's store is unreachable", () => {
  it("reports a clean state instead of throwing", async () => {
    /*
     * A counter whose store has blinked must not take sign-in down for everybody. The
     * per-account counter on the user row is unaffected and is what actually protects
     * an individual account, so failing open here is bounded.
     */
    const broken = await client.query(`DROP TABLE login_attempt_counters`);
    expect(broken).toBeDefined();

    const state = await recordFailedLogin(REAL);
    expect(state.blocked).toBe(false);
    expect(state.attemptsRemaining).toBe(LOGIN_ATTEMPT_LIMIT);

    // Restore for any later test in this file.
    await client.exec(`
      CREATE TABLE login_attempt_counters (
        email_hash    text PRIMARY KEY,
        attempts      integer NOT NULL DEFAULT 0,
        blocked_until timestamptz,
        first_seen_at timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now()
      );
    `);
  });
});

describe("the login handler's use of all this", () => {
  const source = (() => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    return readFileSync(join(import.meta.dirname, "..", "localAuth.ts"), "utf8");
  })();

  it("counts the unknown-account branch as well as the wrong-password branch", () => {
    // Two call sites, and both must exist — one of them missing is the oracle.
    const calls = source.match(/recordFailedLogin\(/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  it("returns attemptsRemaining from both branches", () => {
    const returns = source.match(/attemptsRemaining: \w+\.attemptsRemaining/g) ?? [];
    expect(returns.length).toBeGreaterThanOrEqual(2);
  });

  it("requires a facial check ONLY when the customer can pass one", () => {
    /*
     * A gate nobody can open is a permanent lockout, so the FLAG is conditional
     * on canVerify.
     *
     * This used to also assert
     *   `recovery: facialPossible ? "facial_verification" : "password_reset"`
     * in the threshold RESPONSE. That assertion has been removed because the
     * behaviour it pinned was itself an account-existence oracle: an address with
     * no account behind it has no facial baseline and so could never produce
     * `"facial_verification"`. Five requests against any address therefore
     * classified it with certainty. The stored flag still varies by capability;
     * the response no longer advertises which way it went.
     */
    expect(source).toContain("FacialVerificationService.canVerify");
    expect(source).toContain("facialPossible ? { requiresFacialVerification: true } : {}");
  });

  it("sends an identical block body whether or not the account exists", () => {
    /*
     * The threshold response must be indistinguishable from the unknown-address
     * one, which can only ever carry these four fields. `lockedUntil` and
     * `requiresFacialVerification` used to appear on the real-account branch and
     * were the whole tell.
     */
    const blockBodies = source.match(/code: "LOGIN_BLOCKED",[\s\S]{0,400}?\}\);/g) ?? [];
    expect(blockBodies.length).toBeGreaterThanOrEqual(2);
    for (const body of blockBodies) {
      expect(body).not.toContain("lockedUntil:");
      expect(body).not.toContain("requiresFacialVerification:");
    }
  });

  it("refuses password-only sign-in once the lock lapses, if a facial check is required", () => {
    expect(source).toContain("FACIAL_VERIFICATION_REQUIRED");
    // Evaluated independently of isLoginBlocked, so a password reset cannot bypass it.
    expect(source).toContain("user.requiresFacialVerification && !user.isAdmin");
  });

  it("only discloses userId AFTER the password has been verified", () => {
    /*
     * The FACIAL_VERIFICATION_REQUIRED response carries `userId` and
     * `maskedEmail`. Both 403s used to be sent from the pre-password lockout
     * block, so anyone who guessed the email address of a previously-locked
     * account got its internal id for free, unauthenticated.
     *
     * The requirement is now recorded into `facialOwed` and answered after
     * `bcrypt.compare` succeeds. Asserted positionally because that ordering IS
     * the fix — the response body alone looks identical either way.
     */
    const compareAt = source.indexOf("const valid = user.passwordHash ? await bcrypt.compare");
    expect(compareAt).toBeGreaterThan(0);

    const facialResponseAt = source.indexOf('code: "FACIAL_VERIFICATION_REQUIRED"');
    expect(facialResponseAt).toBeGreaterThan(compareAt);

    // And the pre-password block only records the decision, never answers it.
    const preAuth = source.slice(0, compareAt);
    expect(preAuth).toContain('facialOwed = "after_lockout"');
    expect(preAuth).not.toContain('code: "FACIAL_VERIFICATION_REQUIRED"');
  });

  it("gives administrators no exemption from the login lockout", () => {
    /*
     * Two exemptions existed and both are gone:
     *
     *   1. A pre-password write that cleared isLoginBlocked/passwordAttempts on
     *      every admin attempt, so the counter reset before it could ever reach
     *      the threshold.
     *   2. A bare `res.status(401).json({ message: "Invalid email or password" })`
     *      in the wrong-password branch, which both skipped the counter AND was a
     *      response shape no other account produced — so one request revealed
     *      whether an address was an administrator's.
     *
     * Together they made the highest-privilege credentials the only ones
     * guessable without limit. /api/auth/verify-password removed the same
     * exemption already.
     */
    expect(source).not.toContain("Admin failed login attempt");
    expect(source).not.toMatch(
      /isAdmin \|\| user\.isSuperAdmin\) \{[\s\S]{0,200}?set\(\{ isLoginBlocked: false/,
    );

    // Every failed-password reply on this endpoint carries the same three fields.
    const invalidBodies = source.match(/code: "INVALID_CREDENTIALS",[\s\S]{0,240}?\}\);/g) ?? [];
    expect(invalidBodies.length).toBeGreaterThanOrEqual(2);
    for (const body of invalidBodies) {
      expect(body).toContain("attemptsRemaining");
    }
  });

  it("does not clear the facial requirement on a password reset", () => {
    /*
     * Resetting the password must not be a way around the facial gate — otherwise the
     * gate is decorative, because the reset link is exactly what an attacker with the
     * mailbox already has.
     */
    const resetBlock = source.slice(
      source.indexOf('app.post("/api/auth/reset-password"'),
      source.indexOf('app.get("/api/auth/facial-verification/status"'),
    );
    expect(resetBlock).not.toContain("requiresFacialVerification: false");
  });

  it("clears the per-email counter on a completed password reset", () => {
    // Otherwise a customer who resets after four failures signs in and is still one
    // failure away from a 24-hour lock.
    expect(source).toContain("if (resetEmail) await clearLoginAttempts(resetEmail)");
  });
});
