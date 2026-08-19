/**
 * Biometric quick sign-in — the credential, and the ways it must refuse.
 *
 * See biometricAuth.ts for the design. The short version: a phone's biometric
 * check authenticates the holder to the DEVICE, and a boolean from a client is a
 * claim rather than evidence, so turning "Face ID succeeded" into a PulsePay
 * session requires a real device-bound credential that this server can verify.
 * These tests pin the properties that make that credential safe to hold.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { hashBiometricToken, safeHashEquals, BIOMETRIC_TOKEN_TTL_MS } = await import("../biometricAuth.js");

describe("token hashing", () => {
  it("stores a hash, never the token", () => {
    const token = "a".repeat(64);
    const digest = hashBiometricToken(token);
    expect(digest).not.toBe(token);
    expect(digest).toHaveLength(64); // SHA-256 hex
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic, so a presented token can be looked up by its hash", () => {
    expect(hashBiometricToken("abc")).toBe(hashBiometricToken("abc"));
  });

  it("separates different tokens", () => {
    expect(hashBiometricToken("abc")).not.toBe(hashBiometricToken("abd"));
  });
});

describe("safeHashEquals", () => {
  it("matches identical digests", () => {
    const d = hashBiometricToken("x");
    expect(safeHashEquals(d, d)).toBe(true);
  });

  it("rejects different digests of the same length", () => {
    expect(safeHashEquals(hashBiometricToken("x"), hashBiometricToken("y"))).toBe(false);
  });

  it("rejects a length mismatch without throwing", () => {
    /*
     * `timingSafeEqual` THROWS on unequal lengths, and an exception escaping into a
     * request handler would itself be a signal. Length is fixed and public for
     * SHA-256 hex, so answering false immediately reveals nothing.
     */
    expect(() => safeHashEquals("short", hashBiometricToken("x"))).not.toThrow();
    expect(safeHashEquals("short", hashBiometricToken("x"))).toBe(false);
  });

  it("rejects non-strings rather than throwing", () => {
    expect(safeHashEquals(undefined as unknown as string, "x")).toBe(false);
    expect(safeHashEquals("x", null as unknown as string)).toBe(false);
  });
});

describe("token lifetime", () => {
  it("is 90 days", () => {
    /*
     * Rotation restarts this on every sign-in, so an active customer never reaches
     * it. It bites a device that has gone quiet — which is the one to distrust.
     */
    expect(BIOMETRIC_TOKEN_TTL_MS).toBe(90 * 24 * 60 * 60 * 1000);
  });
});

/**
 * The route-level guarantees, read from source.
 *
 * Asserted this way because the property is "no reachable path through these
 * handlers turns a token into a session without re-running the checks an ordinary
 * login runs" — a statement about every branch. The branches that matter most
 * (a suspension imposed after enrolment, a device rebound by an admin) are the
 * hardest to drive from a request-level test and the most costly to get wrong.
 */
describe("the biometric routes", () => {
  const source = readFileSync(join(import.meta.dirname, "..", "localAuth.ts"), "utf8");

  const handler = (path: string) => {
    const start = source.indexOf(`app.post("${path}"`);
    expect(start, `${path} should exist`).toBeGreaterThan(0);
    const nextPost = source.indexOf("\n  app.post(", start + 10);
    const nextGet = source.indexOf("\n  app.get(", start + 10);
    const ends = [nextPost, nextGet].filter((i) => i > start);
    return source.slice(start, ends.length ? Math.min(...ends) : undefined);
  };

  describe("enrolment", () => {
    const enroll = handler("/api/auth/biometric/enroll");

    it("requires an authenticated session AND a recent one", () => {
      /*
       * This mints a credential that later replaces the password, so it must not be
       * obtainable from a session someone walked up to and found open. Same
       * reasoning the step-up applies to money movement.
       */
      expect(enroll).toContain("isLocalAuthenticated");
      expect(enroll).toContain("requireRecentActivity");
    });

    it("refuses an account that is not in good standing", () => {
      // An account that cannot log in normally must not acquire a credential that
      // skips the password.
      expect(enroll).toContain("user.isSuspended");
      expect(enroll).toContain("user.isLoginBlocked");
      expect(enroll).toContain("user.requiresFacialVerification");
      expect(enroll).toContain("!user.isVerified");
    });

    it("refuses a device that is not the bound one", () => {
      /*
       * Otherwise a session on device A could mint password-free access for device
       * B, contradicting the one-account-one-device rule.
       */
      expect(enroll).toContain("user.boundDeviceId && user.boundDeviceId !== deviceId");
      expect(enroll).toContain("DEVICE_NOT_BOUND");
    });

    it("returns the raw token exactly once and does not log it", () => {
      expect(enroll).toContain("token: issued.token");
      expect(enroll).not.toMatch(/console\.(log|warn|error)\([^)]*issued\.token/);
      expect(enroll).not.toMatch(/details:[^;]*issued\.token/);
    });
  });

  describe("redemption", () => {
    const login = handler("/api/auth/biometric/login");

    it("is rate-limited like the password path", () => {
      // It IS a sign-in path; it must not be a way around that ceiling.
      expect(login).toContain("authLimiter");
    });

    it("answers every failure identically", () => {
      /*
       * Distinguishing "unknown token" from "wrong device" from "expired" tells an
       * attacker which half of a guess was right, and reveals whether a device has
       * ever enrolled. The client's correct reaction to all of them is the same:
       * discard the token, ask for the password.
       */
      expect(login).toContain("const refuse = ()");

      /*
       * Exactly ONE refusal body in the whole handler. That is the property — not
       * how many branches reach it. `redeemBiometricToken` already collapses
       * "invalid", "expired", "device_mismatch" and "not_enrolled" into one
       * outcome, so the handler has three call sites (missing input, redemption
       * failed, user row gone) all emitting the same response.
       */
      const bodies = login.match(/code: "BIOMETRIC_TOKEN_INVALID"/g) ?? [];
      expect(bodies).toHaveLength(1);

      const calls = login.match(/refuse\(\);/g) ?? [];
      expect(calls.length).toBeGreaterThanOrEqual(3);

      /*
       * And no OTHER 401 exists in this handler. A second one would be a second
       * distinguishable shape, which is the thing being prevented — the refusal has
       * to be the only way to fail authentication here.
       */
      const otherUnauthorised = login.match(/status\(401\)/g) ?? [];
      expect(otherUnauthorised).toHaveLength(1);
    });

    it("re-runs the post-password checks an ordinary login runs", () => {
      /*
       * This is what makes the token a SUBSTITUTE for the password rather than a
       * BYPASS. A token issued last month must not carry a customer past a
       * suspension, an unverified email or a facial requirement imposed since.
       */
      expect(login).toContain("user.isSuspended");
      expect(login).toContain("user.isLoginBlocked");
      expect(login).toContain("user.requiresFacialVerification");
      expect(login).toContain("!user.isVerified");
    });

    it("revokes the credential when it refuses for account state", () => {
      // Leaving a live quick-login credential behind would let the customer keep
      // going round the check instead of through the normal login path.
      const stateBranch = login.slice(login.indexOf("user.isSuspended"));
      expect(stateBranch).toContain("revokeBiometricToken(user.id)");
    });

    it("re-checks the ACCOUNT's device binding, not only the token's", () => {
      // An admin or a later login could have rebound the device since enrolment.
      expect(login).toContain("user.boundDeviceId && user.boundDeviceId !== deviceId");
    });

    it("regenerates the session before assigning userId", () => {
      const regenAt = login.indexOf("regenerateSession(req)");
      const assignAt = login.indexOf("req.session.userId = user.id");
      expect(regenAt).toBeGreaterThan(0);
      expect(assignAt).toBeGreaterThan(regenAt);
    });

    it("returns the ROTATED token so the credential keeps working", () => {
      /*
       * Rotation is what makes a captured token unreplayable, so the replacement
       * has to reach the client or quick sign-in would work exactly once.
       */
      expect(login).toContain("biometricToken: outcome.rotated.token");
    });
  });

  describe("revocation", () => {
    it("is reachable by the customer", () => {
      expect(source).toContain('app.post("/api/auth/biometric/revoke"');
    });

    it("happens automatically on any sensitive credential change", () => {
      /*
       * Hooked into `applyTransferHold`, which is already the one place PIN change,
       * PIN reset, password change and phone change all converge — so a fifth
       * credential change added later is covered without anybody remembering.
       *
       * It must happen: recovering an account is the legitimate remedy for a
       * takeover, and it must not leave a live password-free credential on a
       * handset the customer does not hold.
       */
      const hold = readFileSync(join(import.meta.dirname, "..", "transferHold.ts"), "utf8");
      expect(hold).toContain("revokeBiometricToken(userId");
      // Best-effort: the hold is the control that matters and has already been
      // applied, so a failure here must not throw it away.
      expect(hold).toMatch(/revokeBiometricToken\(userId, now\)\.catch\(/);
    });
  });

  describe("the credential never reaches a client", () => {
    it("is denied by the safeUser denylist", () => {
      const safeUser = readFileSync(join(import.meta.dirname, "..", "safeUser.ts"), "utf8");
      const denyList = safeUser.slice(
        safeUser.indexOf("export const SECRET_USER_FIELDS"),
        safeUser.indexOf("export const NON_SECRET_SENSITIVE_LOOKING"),
      );
      expect(denyList).toContain('"biometricTokenHash"');
      expect(denyList).toContain('"biometricTokenDeviceId"');
    });
  });
});

describe("the migration", () => {
  const migration = readFileSync(join(import.meta.dirname, "..", "migrate_biometric_login.ts"), "utf8");

  it("adds every column the schema declares", () => {
    for (const col of [
      "biometric_token_hash",
      "biometric_token_device_id",
      "biometric_token_expires_at",
      "biometric_token_issued_at",
    ]) {
      expect(migration).toContain(col);
    }
  });

  it("is idempotent", () => {
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS");
    expect(migration).toContain("CREATE UNIQUE INDEX IF NOT EXISTS");
  });

  it("indexes the hash UNIQUELY, because that is the lookup key", () => {
    /*
     * Redemption cannot look a token up by user id — the client presents only the
     * token and its device. Without an index that is a sequential scan on every
     * quick sign-in. UNIQUE because `redeemBiometricToken` takes `[row]` off the
     * front of the result set, so two accounts sharing a hash would sign the caller
     * into whichever row Postgres returned first; a constraint violation is a much
     * better failure than a silent wrong-account login.
     */
    expect(migration).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS[\s\S]*biometric_token_hash/);
    expect(migration).toContain("WHERE biometric_token_hash IS NOT NULL");
  });
});
