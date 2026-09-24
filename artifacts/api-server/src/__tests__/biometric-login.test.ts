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
    expect(digest).toHaveLength(64);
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
    expect(BIOMETRIC_TOKEN_TTL_MS).toBe(90 * 24 * 60 * 60 * 1000);
  });
});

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
      expect(enroll).toContain("isLocalAuthenticated");
      expect(enroll).toContain("requireRecentActivity");
    });

    it("refuses an account that is not in good standing", () => {
      expect(enroll).toContain("user.isSuspended");
      expect(enroll).toContain("user.isLoginBlocked");
      expect(enroll).toContain("user.requiresFacialVerification");
      expect(enroll).toContain("!user.isVerified");
    });

    it("refuses a device that is not the bound one", () => {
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
      expect(login).toContain("authLimiter");
    });

    it("answers every failure identically", () => {
      expect(login).toContain("const refuse = ()");

      const bodies = login.match(/code: "BIOMETRIC_TOKEN_INVALID"/g) ?? [];
      expect(bodies).toHaveLength(1);

      const calls = login.match(/refuse\(\);/g) ?? [];
      expect(calls.length).toBeGreaterThanOrEqual(3);

      const otherUnauthorised = login.match(/status\(401\)/g) ?? [];
      expect(otherUnauthorised).toHaveLength(1);
    });

    it("re-runs the post-password checks an ordinary login runs", () => {
      expect(login).toContain("user.isSuspended");
      expect(login).toContain("user.isLoginBlocked");
      expect(login).toContain("user.requiresFacialVerification");
      expect(login).toContain("!user.isVerified");
    });

    it("revokes the credential when it refuses for account state", () => {
      const stateBranch = login.slice(login.indexOf("user.isSuspended"));
      expect(stateBranch).toContain("revokeBiometricToken(user.id)");
    });

    it("re-checks the ACCOUNT's device binding, not only the token's", () => {
      expect(login).toContain("user.boundDeviceId && user.boundDeviceId !== deviceId");
    });

    it("regenerates the session before assigning userId", () => {
      const regenAt = login.indexOf("regenerateSession(req)");
      const assignAt = login.indexOf("req.session.userId = user.id");
      expect(regenAt).toBeGreaterThan(0);
      expect(assignAt).toBeGreaterThan(regenAt);
    });

    it("returns the ROTATED token so the credential keeps working", () => {
      expect(login).toContain("biometricToken: outcome.rotated.token");
    });
  });

  describe("revocation", () => {
    it("is reachable by the customer", () => {
      expect(source).toContain('app.post("/api/auth/biometric/revoke"');
    });

    it("happens automatically on any sensitive credential change", () => {
      const hold = readFileSync(join(import.meta.dirname, "..", "transferHold.ts"), "utf8");
      expect(hold).toContain("revokeBiometricToken(userId");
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
    expect(migration).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS[\s\S]*biometric_token_hash/);
    expect(migration).toContain("WHERE biometric_token_hash IS NOT NULL");
  });
});
