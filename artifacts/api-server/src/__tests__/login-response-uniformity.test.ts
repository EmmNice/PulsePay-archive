/**
 * The login endpoint must not reveal which addresses have accounts.
 *
 * ## Why this file exists
 *
 * `/api/auth/login` is the only unauthenticated endpoint an attacker can query
 * about an arbitrary email address, so it is where account enumeration is won or
 * lost. Enumeration is not a theoretical concern for a bank: knowing that an
 * address banks with PulsePay is the fact that makes a credential-stuffing run or
 * a phishing campaign worth mounting, and it narrows a password-spraying attack
 * from the whole internet to a confirmed customer list.
 *
 * The handler already equalises TIMING (a dummy bcrypt comparison in the
 * unknown-account branch, so both paths burn ~250ms at cost 12) and already
 * counts failures per-email whether or not an account exists. That work is
 * pointless if the response BODIES differ, and three of them did:
 *
 *   1. Administrators got a bare `{ message }` where everyone else got
 *      `{ code, message, attemptsRemaining }` — so one request with any wrong
 *      password identified an admin address.
 *   2. The lockout-threshold response added `lockedUntil` and
 *      `requiresFacialVerification`, neither of which an address with no account
 *      can produce — so five requests classified any address with certainty.
 *   3. `FACIAL_VERIFICATION_REQUIRED` was answered BEFORE the password was
 *      checked, and it carries `userId` and `maskedEmail` — so guessing the
 *      address of a previously-locked account yielded its internal id for free.
 *
 * These are source-level assertions rather than live HTTP calls, deliberately.
 * The property is "no reachable code path emits a distinguishable body", which is
 * a statement about every branch of the handler; a request-based test can only
 * demonstrate the branches it manages to reach, and the branches hardest to reach
 * from a test (a lockout threshold, an expired lock with a facial requirement)
 * are exactly the ones that carried the leaks. The response-shape tests in
 * login-lockout-facial.test.ts cover the same handler from the same angle.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(import.meta.dirname, "..", "localAuth.ts"), "utf8");

/** The body of the login handler, so sibling endpoints cannot satisfy an assertion. */
const loginHandler = (() => {
  const start = source.indexOf('app.post("/api/auth/login"');
  expect(start, "the login route should exist").toBeGreaterThan(0);
  const end = source.indexOf('app.post("/api/auth/', start + 10);
  return source.slice(start, end > start ? end : undefined);
})();

describe("failed-password responses are indistinguishable", () => {
  it("every INVALID_CREDENTIALS body carries exactly code, message and attemptsRemaining", () => {
    const bodies = loginHandler.match(/code: "INVALID_CREDENTIALS",[\s\S]{0,300}?\}\);/g) ?? [];
    // One for the unknown address, one for the wrong password on a real account.
    expect(bodies.length).toBe(2);
    for (const body of bodies) {
      expect(body).toContain("message:");
      expect(body).toContain("attemptsRemaining:");
      // Anything account-specific here would be the tell.
      expect(body).not.toContain("userId");
      expect(body).not.toContain("maskedEmail");
      expect(body).not.toContain("email:");
      expect(body).not.toContain("isAdmin");
    }
  });

  it("has no admin-only response branch", () => {
    /*
     * The removed code was:
     *   if (user.isAdmin || user.isSuperAdmin) {
     *     logSecurityEvent("failed_login", ...);
     *     res.status(401).json({ message: "Invalid email or password" });
     *   }
     * A response shape no other account could produce, and no counter increment.
     */
    expect(loginHandler).not.toContain('json({ message: "Invalid email or password" })');
    expect(loginHandler).not.toContain("Admin failed login attempt");
  });

  it("does not reset an administrator's attempt counter before checking the password", () => {
    // The old pre-password write made the threshold unreachable for admins.
    expect(loginHandler).not.toMatch(/set\(\{ isLoginBlocked: false, passwordAttempts: 0, loginBlockedUntil: null \}\)[\s\S]{0,80}?isAdmin/);
    const beforeCompare = loginHandler.slice(0, loginHandler.indexOf("await bcrypt.compare(password, user.passwordHash)"));
    expect(beforeCompare).not.toMatch(/isAdmin \|\| user\.isSuperAdmin\) &&/);
  });

  it("counts the failure on both the known and unknown branch", () => {
    const perEmail = loginHandler.match(/recordFailedLogin\(normalisedEmail\)/g) ?? [];
    expect(perEmail.length).toBe(2);
  });
});

describe("lockout responses are indistinguishable", () => {
  it("no LOGIN_BLOCKED body leaks a lock timestamp or a facial capability", () => {
    const bodies = loginHandler.match(/code: "LOGIN_BLOCKED",[\s\S]{0,400}?\}\);/g) ?? [];
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    for (const body of bodies) {
      expect(body).not.toContain("lockedUntil:");
      expect(body).not.toContain("requiresFacialVerification:");
      expect(body).not.toContain("facialPossible");
    }
  });

  it("the threshold response and the unknown-address response agree on recovery", () => {
    /*
     * An address with no account has no facial baseline, so it could only ever say
     * "password_reset". Any other value on the real-account branch is a tell.
     */
    const recoveries = loginHandler.match(/recovery: "[a-z_]+"/g) ?? [];
    expect(recoveries.length).toBeGreaterThan(0);
    const blockRecoveries = (loginHandler.match(/code: "LOGIN_BLOCKED",[\s\S]{0,400}?\}\);/g) ?? [])
      .map((body) => body.match(/recovery: "([a-z_]+)"/)?.[1])
      .filter(Boolean);
    // "support" is the administrator-imposed indefinite block, which is a
    // deliberate operator action rather than a threshold outcome.
    for (const value of blockRecoveries) {
      expect(["password_reset", "support"]).toContain(value);
    }
  });
});

describe("identifiers are disclosed only after authentication", () => {
  const compareAt = loginHandler.indexOf("await bcrypt.compare(password, user.passwordHash)");

  it("the password comparison happens before any facial response", () => {
    expect(compareAt).toBeGreaterThan(0);
    const facialAt = loginHandler.indexOf('code: "FACIAL_VERIFICATION_REQUIRED"');
    expect(facialAt).toBeGreaterThan(compareAt);
  });

  it("nothing before the password check emits userId or maskedEmail", () => {
    const preAuth = loginHandler.slice(0, compareAt);
    expect(preAuth).not.toMatch(/^\s*userId: user\.id,/m);
    expect(preAuth).not.toContain("maskedEmail: maskEmail(");
  });

  it("the facial requirement is recorded pre-password and answered post-password", () => {
    const preAuth = loginHandler.slice(0, compareAt);
    expect(preAuth).toContain('facialOwed = "after_lockout"');
    const postAuth = loginHandler.slice(compareAt);
    expect(postAuth).toContain("if (facialOwed)");
    expect(postAuth).toContain('code: "FACIAL_VERIFICATION_REQUIRED"');
  });

  it("still refuses password-only sign-in when a facial check is owed", () => {
    /*
     * Deferring the response must not weaken the gate. The post-password branch
     * has to RETURN rather than fall through into session creation.
     */
    const postAuth = loginHandler.slice(compareAt);
    const facialBlock = postAuth.slice(postAuth.indexOf("if (facialOwed)"));
    const blockEnd = facialBlock.indexOf("\n      }");
    expect(facialBlock.slice(0, blockEnd)).toContain("return;");
    // And it must be decided before the session is issued.
    expect(postAuth.indexOf("if (facialOwed)")).toBeLessThan(postAuth.indexOf("req.session.userId = user.id"));
  });
});

describe("sibling endpoints do not reintroduce the oracle", () => {
  it("verify-phone answers an unknown address the same way it answers a wrong code", () => {
    /*
     * This returned 404 "No account found." — a one-request account-existence
     * oracle on an unauthenticated endpoint, which made every timing precaution
     * in the login handler moot for anyone willing to use a different route.
     */
    const handler = source.slice(
      source.indexOf('app.post("/api/auth/verify-phone"'),
      source.indexOf('app.post("/api/auth/login"'),
    );
    expect(handler.length).toBeGreaterThan(100);
    expect(handler).not.toContain('status(404).json({ message: "No account found." })');
    expect(handler).toContain('code: "INCORRECT"');
  });
});
