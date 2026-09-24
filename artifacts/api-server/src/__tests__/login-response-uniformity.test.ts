import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(import.meta.dirname, "..", "localAuth.ts"), "utf8");

const loginHandler = (() => {
  const start = source.indexOf('app.post("/api/auth/login"');
  expect(start, "the login route should exist").toBeGreaterThan(0);
  const end = source.indexOf('app.post("/api/auth/', start + 10);
  return source.slice(start, end > start ? end : undefined);
})();

describe("failed-password responses are indistinguishable", () => {
  it("every INVALID_CREDENTIALS body carries exactly code, message and attemptsRemaining", () => {
    const bodies = loginHandler.match(/code: "INVALID_CREDENTIALS",[\s\S]{0,300}?\}\);/g) ?? [];
    expect(bodies.length).toBe(2);
    for (const body of bodies) {
      expect(body).toContain("message:");
      expect(body).toContain("attemptsRemaining:");
      expect(body).not.toContain("userId");
      expect(body).not.toContain("maskedEmail");
      expect(body).not.toContain("email:");
      expect(body).not.toContain("isAdmin");
    }
  });

  it("has no admin-only response branch", () => {
    expect(loginHandler).not.toContain('json({ message: "Invalid email or password" })');
    expect(loginHandler).not.toContain("Admin failed login attempt");
  });

  it("does not reset an administrator's attempt counter before checking the password", () => {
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
    const recoveries = loginHandler.match(/recovery: "[a-z_]+"/g) ?? [];
    expect(recoveries.length).toBeGreaterThan(0);
    const blockRecoveries = (loginHandler.match(/code: "LOGIN_BLOCKED",[\s\S]{0,400}?\}\);/g) ?? [])
      .map((body) => body.match(/recovery: "([a-z_]+)"/)?.[1])
      .filter(Boolean);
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
    const postAuth = loginHandler.slice(compareAt);
    const facialBlock = postAuth.slice(postAuth.indexOf("if (facialOwed)"));
    const blockEnd = facialBlock.indexOf("\n      }");
    expect(facialBlock.slice(0, blockEnd)).toContain("return;");
    expect(postAuth.indexOf("if (facialOwed)")).toBeLessThan(postAuth.indexOf("req.session.userId = user.id"));
  });
});

describe("sibling endpoints do not reintroduce the oracle", () => {
  it("verify-phone answers an unknown address the same way it answers a wrong code", () => {
    const handler = source.slice(
      source.indexOf('app.post("/api/auth/verify-phone"'),
      source.indexOf('app.post("/api/auth/login"'),
    );
    expect(handler.length).toBeGreaterThan(100);
    expect(handler).not.toContain('status(404).json({ message: "No account found." })');
    expect(handler).toContain('code: "INCORRECT"');
  });
});
