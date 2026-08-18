import { describe, expect, it } from "vitest";
import {
  BCRYPT_COST,
  LOCKOUT_DURATION_MS,
  MAX_FAILED_LOGINS,
  MIN_PASSWORD_LENGTH,
  afterFailedLogin,
  afterSuccessfulLogin,
  checkPassword,
  hashPassword,
  isLockedOut,
  needsRehash,
  verifyPassword,
} from "./password.js";

describe("hashing", () => {
  it("round-trips a correct password", async () => {
    const hash = await hashPassword("correct horse battery staple");
    expect(await verifyPassword("correct horse battery staple", hash)).toBe(true);
  });

  it("rejects a wrong password", async () => {
    const hash = await hashPassword("correct horse battery staple");
    expect(await verifyPassword("Correct horse battery staple", hash)).toBe(false);
  });

  it("uses cost 12, matching the consumer platform", async () => {
    const hash = await hashPassword("a-valid-password-here");
    expect(hash.split("$")[2]).toBe(String(BCRYPT_COST));
  });

  it("salts, so the same password hashes differently each time", async () => {
    const a = await hashPassword("a-valid-password-here");
    const b = await hashPassword("a-valid-password-here");
    expect(a).not.toBe(b);
    expect(await verifyPassword("a-valid-password-here", a)).toBe(true);
    expect(await verifyPassword("a-valid-password-here", b)).toBe(true);
  });

  it("distinguishes passwords that differ only beyond bcrypt's 72-byte limit", async () => {
    // THE reason for pre-hashing with SHA-256. Plain bcrypt ignores everything
    // past 72 bytes, so without it these two would be the same password.
    const base = "x".repeat(80);
    const hash = await hashPassword(`${base}FIRST`);
    expect(await verifyPassword(`${base}SECOND`, hash)).toBe(false);
    expect(await verifyPassword(`${base}FIRST`, hash)).toBe(true);
  });

  it("handles a password containing a NUL byte", async () => {
    // Plain bcrypt truncates at the first NUL, which would make everything after
    // it irrelevant. The digest step removes that too.
    const hash = await hashPassword("prefix\u0000secret-suffix");
    expect(await verifyPassword("prefix\u0000other-suffix", hash)).toBe(false);
    expect(await verifyPassword("prefix\u0000secret-suffix", hash)).toBe(true);
  });

  it("handles unicode passphrases", async () => {
    const hash = await hashPassword("ìgbàgbọ́-àdúrà-ìfẹ́-2026");
    expect(await verifyPassword("ìgbàgbọ́-àdúrà-ìfẹ́-2026", hash)).toBe(true);
  });

  it("has no length ceiling in practice", async () => {
    const long = "word ".repeat(150);
    const hash = await hashPassword(long);
    expect(await verifyPassword(long, hash)).toBe(true);
  });
});

describe("verification against a missing hash", () => {
  it("returns false for a null or undefined hash", async () => {
    // An invited user has no password yet, and a login attempt for an unknown
    // address reaches this function too.
    expect(await verifyPassword("anything-at-all", null)).toBe(false);
    expect(await verifyPassword("anything-at-all", undefined)).toBe(false);
    expect(await verifyPassword("anything-at-all", "")).toBe(false);
  });

  it("still performs a real bcrypt comparison, so timing does not reveal the account", async () => {
    // A short-circuit would answer in microseconds for a non-existent account
    // while a real one took ~250ms — a reliable oracle for enumerating who has an
    // account. The bound is deliberately loose: the assertion is "this did real
    // work", not a precise duration.
    const realHash = await hashPassword("a-valid-password-here");

    const timeOf = async (fn: () => Promise<unknown>): Promise<number> => {
      const started = process.hrtime.bigint();
      await fn();
      return Number(process.hrtime.bigint() - started) / 1e6;
    };

    const missing = await timeOf(() => verifyPassword("a-valid-password-here", null));
    const present = await timeOf(() => verifyPassword("wrong-password-here", realHash));

    expect(missing).toBeGreaterThan(present * 0.25);
  });
});

describe("policy", () => {
  it("accepts a reasonable password", () => {
    expect(checkPassword("correct horse battery staple")).toEqual({ acceptable: true });
  });

  it("rejects passwords shorter than the minimum", () => {
    const result = checkPassword("short");
    expect(result.acceptable).toBe(false);
    if (!result.acceptable) {
      expect(result.reason).toBe("too_short");
      // The message must state the requirement, not just that it failed.
      expect(result.message).toContain(String(MIN_PASSWORD_LENGTH));
    }
  });

  it("rejects whitespace-only input before the length check", () => {
    const result = checkPassword("               ");
    expect(result.acceptable).toBe(false);
    if (!result.acceptable) expect(result.reason).toBe("whitespace_only");
  });

  it("rejects a single repeated character", () => {
    const result = checkPassword("aaaaaaaaaaaaaaaa");
    expect(result.acceptable).toBe(false);
    if (!result.acceptable) expect(result.reason).toBe("single_character");
  });

  it("rejects the passwords that actually get tried first", () => {
    for (const common of ["password1234", "Password1234", "qwerty123456", "pulsepay1234"]) {
      const result = checkPassword(common);
      expect(result.acceptable, common).toBe(false);
      if (!result.acceptable) expect(result.reason).toBe("too_common");
    }
  });

  it("rejects a password containing the email local part", () => {
    const result = checkPassword("adaobi-is-my-password", "adaobi@example.com");
    expect(result.acceptable).toBe(false);
    if (!result.acceptable) expect(result.reason).toBe("contains_email");
  });

  it("ignores a very short email local part, which would reject too much", () => {
    // Refusing every password containing "ab" would be unusable.
    expect(checkPassword("absolutely-fine-password", "ab@example.com")).toEqual({
      acceptable: true,
    });
  });

  it("rejects absurdly long input, to bound hashing work", () => {
    const result = checkPassword("x".repeat(2000));
    expect(result.acceptable).toBe(false);
    if (!result.acceptable) expect(result.reason).toBe("too_long");
  });
});

describe("rehashing", () => {
  it("flags a hash produced at a weaker cost", () => {
    // Lets the login path transparently upgrade a hash when the cost is raised,
    // without forcing a password reset.
    expect(needsRehash("$2b$10$abcdefghijklmnopqrstuv")).toBe(true);
    expect(needsRehash("$2b$12$abcdefghijklmnopqrstuv")).toBe(false);
    expect(needsRehash("$2b$14$abcdefghijklmnopqrstuv")).toBe(false);
  });

  it("flags an unparseable hash rather than trusting it", () => {
    expect(needsRehash("not-a-bcrypt-hash")).toBe(true);
    expect(needsRehash("")).toBe(true);
  });
});

describe("lockout", () => {
  const now = new Date("2026-08-18T10:00:00Z");

  it("locks after the configured number of failures", () => {
    let state = { failedLoginCount: 0, lockedUntil: null as Date | null };
    for (let i = 1; i < MAX_FAILED_LOGINS; i++) {
      state = afterFailedLogin(state, now);
      expect(isLockedOut(state, now), `after ${i} failures`).toBe(false);
    }
    state = afterFailedLogin(state, now);
    expect(state.failedLoginCount).toBe(MAX_FAILED_LOGINS);
    expect(isLockedOut(state, now)).toBe(true);
  });

  it("expires the lock after the configured duration", () => {
    let state = { failedLoginCount: MAX_FAILED_LOGINS - 1, lockedUntil: null as Date | null };
    state = afterFailedLogin(state, now);
    expect(isLockedOut(state, new Date(now.getTime() + LOCKOUT_DURATION_MS - 1000))).toBe(true);
    expect(isLockedOut(state, new Date(now.getTime() + LOCKOUT_DURATION_MS + 1000))).toBe(false);
  });

  it("clears the counter only on full success", () => {
    expect(afterSuccessfulLogin()).toEqual({ failedLoginCount: 0, lockedUntil: null });
  });

  it("treats a null lockedUntil as not locked", () => {
    expect(isLockedOut({ failedLoginCount: 99, lockedUntil: null }, now)).toBe(false);
  });
});
