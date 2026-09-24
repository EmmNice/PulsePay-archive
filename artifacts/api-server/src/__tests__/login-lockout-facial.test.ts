import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET ??= "a-test-session-secret-long-enough-to-sign-with";

const client = new PGlite();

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
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24.01);
  });

  it("sets the block in the same statement that crosses the threshold", async () => {
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT - 1; i += 1) await recordFailedLogin(REAL);
    const row = (await counterRows())[0];
    expect(row.blocked_until).toBeNull();

    await recordFailedLogin(REAL);
    expect((await counterRows())[0].blocked_until).not.toBeNull();
  });

  it("holds the block steady on further attempts rather than extending it for ever", async () => {
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i += 1) await recordFailedLogin(REAL);
    const first = (await peekLoginAttempts(REAL)).blockedUntil!;

    await recordFailedLogin(REAL);
    await recordFailedLogin(REAL);
    const after = (await peekLoginAttempts(REAL)).blockedUntil!;
    expect(after.getTime()).toBe(first.getTime());
  });

  it("starts a fresh count after a lapsed block, not a resumed one", async () => {
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i += 1) await recordFailedLogin(REAL);
    await client.query(`UPDATE login_attempt_counters SET blocked_until = now() - interval '1 minute'`);

    const state = await recordFailedLogin(REAL);
    expect(state.blocked).toBe(false);
    expect(state.attempts).toBe(1);
    expect(state.attemptsRemaining).toBe(LOGIN_ATTEMPT_LIMIT - 1);
  });

  it("counts concurrent failures without losing any", async () => {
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
    const broken = await client.query(`DROP TABLE login_attempt_counters`);
    expect(broken).toBeDefined();

    const state = await recordFailedLogin(REAL);
    expect(state.blocked).toBe(false);
    expect(state.attemptsRemaining).toBe(LOGIN_ATTEMPT_LIMIT);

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
    const calls = source.match(/recordFailedLogin\(/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  it("returns attemptsRemaining from both branches", () => {
    const returns = source.match(/attemptsRemaining: \w+\.attemptsRemaining/g) ?? [];
    expect(returns.length).toBeGreaterThanOrEqual(2);
  });

  it("requires a facial check ONLY when the customer can pass one", () => {
    expect(source).toContain("FacialVerificationService.canVerify");
    expect(source).toContain("facialPossible ? { requiresFacialVerification: true } : {}");
  });

  it("sends an identical block body whether or not the account exists", () => {
    const blockBodies = source.match(/code: "LOGIN_BLOCKED",[\s\S]{0,400}?\}\);/g) ?? [];
    expect(blockBodies.length).toBeGreaterThanOrEqual(2);
    for (const body of blockBodies) {
      expect(body).not.toContain("lockedUntil:");
      expect(body).not.toContain("requiresFacialVerification:");
    }
  });

  it("refuses password-only sign-in once the lock lapses, if a facial check is required", () => {
    expect(source).toContain("FACIAL_VERIFICATION_REQUIRED");
    expect(source).toContain("user.requiresFacialVerification && !user.isAdmin");
  });

  it("only discloses userId AFTER the password has been verified", () => {
    const compareAt = source.indexOf("const valid = user.passwordHash ? await bcrypt.compare");
    expect(compareAt).toBeGreaterThan(0);

    const facialResponseAt = source.indexOf('code: "FACIAL_VERIFICATION_REQUIRED"');
    expect(facialResponseAt).toBeGreaterThan(compareAt);

    const preAuth = source.slice(0, compareAt);
    expect(preAuth).toContain('facialOwed = "after_lockout"');
    expect(preAuth).not.toContain('code: "FACIAL_VERIFICATION_REQUIRED"');
  });

  it("gives administrators no exemption from the login lockout", () => {
    expect(source).not.toContain("Admin failed login attempt");
    expect(source).not.toMatch(
      /isAdmin \|\| user\.isSuperAdmin\) \{[\s\S]{0,200}?set\(\{ isLoginBlocked: false/,
    );

    const invalidBodies = source.match(/code: "INVALID_CREDENTIALS",[\s\S]{0,240}?\}\);/g) ?? [];
    expect(invalidBodies.length).toBeGreaterThanOrEqual(2);
    for (const body of invalidBodies) {
      expect(body).toContain("attemptsRemaining");
    }
  });

  it("does not clear the facial requirement on a password reset", () => {
    const resetBlock = source.slice(
      source.indexOf('app.post("/api/auth/reset-password"'),
      source.indexOf('app.get("/api/auth/facial-verification/status"'),
    );
    expect(resetBlock).not.toContain("requiresFacialVerification: false");
  });

  it("clears the per-email counter on a completed password reset", () => {
    expect(source).toContain("if (resetEmail) await clearLoginAttempts(resetEmail)");
  });
});
