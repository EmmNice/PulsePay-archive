import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DecryptionError,
  KeyConfigurationError,
  decryptSecret,
  encryptSecret,
  hashApiKeySecret,
  hashToken,
  parseEncryptionKey,
  randomToken,
  secretsMatch,
} from "./secrets.js";

const key = randomBytes(32);
const otherKey = randomBytes(32);

describe("key parsing", () => {
  it("accepts a 32-byte key as hex or base64", () => {
    expect(parseEncryptionKey(key.toString("hex"))).toEqual(key);
    expect(parseEncryptionKey(key.toString("base64"))).toEqual(key);
  });

  it("tolerates surrounding whitespace", () => {
    // A key pasted into a hosting dashboard routinely arrives with a newline.
    expect(parseEncryptionKey(`  ${key.toString("base64")}\n`)).toEqual(key);
  });

  it("rejects a key of the wrong length rather than padding it", () => {
    // Silently stretching a short key is worse than refusing to start, because
    // the resulting weakness is invisible.
    expect(() => parseEncryptionKey(randomBytes(16).toString("hex"))).toThrow(
      KeyConfigurationError,
    );
    expect(() => parseEncryptionKey(randomBytes(64).toString("base64"))).toThrow(
      KeyConfigurationError,
    );
  });

  it("rejects an empty key", () => {
    expect(() => parseEncryptionKey("")).toThrow(KeyConfigurationError);
    expect(() => parseEncryptionKey("   ")).toThrow(KeyConfigurationError);
  });

  it("rejects an all-zero key", () => {
    // A placeholder that reached a deployment. It encrypts fine, which is the problem.
    expect(() => parseEncryptionKey(Buffer.alloc(32).toString("hex"))).toThrow(
      /all zero bytes/,
    );
  });

  it("names the variable and how to generate a key in its error", () => {
    // The error a deploy engineer sees at 2am should tell them what to run.
    expect(() => parseEncryptionKey("short", "COLLECT_ENCRYPTION_KEY")).toThrow(
      /COLLECT_ENCRYPTION_KEY.*openssl rand/s,
    );
  });
});

describe("encryption round trip", () => {
  it("recovers the plaintext", () => {
    const envelope = encryptSecret("JBSWY3DPEHPK3PXP", "mfa_secret", key);
    expect(decryptSecret(envelope, "mfa_secret", key)).toBe("JBSWY3DPEHPK3PXP");
  });

  it("handles unicode and long values", () => {
    const value = `${"ẹ".repeat(200)} — Ada Obí`;
    const envelope = encryptSecret(value, "director_bvn", key);
    expect(decryptSecret(envelope, "director_bvn", key)).toBe(value);
  });

  it("produces a different ciphertext every time", () => {
    // A fresh IV per encryption. Deterministic ciphertext would reveal that two
    // users share a secret, or that a value has not changed.
    const a = encryptSecret("same-value", "mfa_secret", key);
    const b = encryptSecret("same-value", "mfa_secret", key);
    expect(a.equals(b)).toBe(false);
    expect(decryptSecret(a, "mfa_secret", key)).toBe(decryptSecret(b, "mfa_secret", key));
  });

  it("carries a version byte so the scheme can be rotated", () => {
    expect(encryptSecret("x", "mfa_secret", key)[0]).toBe(1);
  });

  it("rejects an unknown envelope version instead of guessing", () => {
    const envelope = encryptSecret("x", "mfa_secret", key);
    envelope[0] = 99;
    expect(() => decryptSecret(envelope, "mfa_secret", key)).toThrow(/version 99/);
  });
});

describe("tamper and misuse detection", () => {
  it("fails with the wrong key", () => {
    const envelope = encryptSecret("secret", "mfa_secret", key);
    expect(() => decryptSecret(envelope, "mfa_secret", otherKey)).toThrow(DecryptionError);
  });

  it("fails when the ciphertext is altered", () => {
    const envelope = encryptSecret("secret", "mfa_secret", key);
    envelope[envelope.length - 1] ^= 0xff;
    expect(() => decryptSecret(envelope, "mfa_secret", key)).toThrow(DecryptionError);
  });

  it("fails when the authentication tag is altered", () => {
    const envelope = encryptSecret("secret", "mfa_secret", key);
    envelope[14] ^= 0xff; // inside the tag
    expect(() => decryptSecret(envelope, "mfa_secret", key)).toThrow(DecryptionError);
  });

  it("fails when the IV is altered", () => {
    const envelope = encryptSecret("secret", "mfa_secret", key);
    envelope[3] ^= 0xff;
    expect(() => decryptSecret(envelope, "mfa_secret", key)).toThrow(DecryptionError);
  });

  it("refuses to decrypt under a different context", () => {
    // The property that stops ciphertexts being interchangeable between columns.
    // Without it, a known TOTP secret could be moved into a BVN field, or one
    // user's MFA secret onto another user's row, and decrypt perfectly.
    const envelope = encryptSecret("12345678901", "director_bvn", key);
    expect(() => decryptSecret(envelope, "mfa_secret", key)).toThrow(DecryptionError);
    expect(() => decryptSecret(envelope, "director_nin", key)).toThrow(DecryptionError);
    expect(decryptSecret(envelope, "director_bvn", key)).toBe("12345678901");
  });

  it("does not disclose which failure occurred", () => {
    // Distinguishing wrong-key from tampered from wrong-context would hand an
    // attacker a free oracle, and none of the three is separately actionable.
    const envelope = encryptSecret("secret", "mfa_secret", key);
    const wrongKey = (() => {
      try {
        decryptSecret(envelope, "mfa_secret", otherKey);
      } catch (e) {
        return (e as Error).message;
      }
      throw new Error("expected a failure");
    })();
    const wrongContext = (() => {
      try {
        decryptSecret(envelope, "director_bvn", key);
      } catch (e) {
        return (e as Error).message;
      }
      throw new Error("expected a failure");
    })();
    expect(wrongKey).toBe(wrongContext);
  });

  it("rejects a truncated envelope", () => {
    expect(() => decryptSecret(Buffer.alloc(4), "mfa_secret", key)).toThrow(/too short/);
  });

  it("refuses a key of the wrong size on both paths", () => {
    expect(() => encryptSecret("x", "mfa_secret", randomBytes(16))).toThrow(
      KeyConfigurationError,
    );
    expect(() => decryptSecret(Buffer.alloc(64), "mfa_secret", randomBytes(16))).toThrow(
      KeyConfigurationError,
    );
  });
});

describe("token hashing", () => {
  it("is deterministic and fixed width", () => {
    expect(hashToken("abc")).toBe(hashToken("abc"));
    expect(hashToken("abc")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("differs for different inputs", () => {
    expect(hashToken("abc")).not.toBe(hashToken("abd"));
  });

  it("is not reversible to anything useful", () => {
    // Stated as an expectation because the storage design depends on it: the
    // database holds only these digests, so a dump yields no working session.
    expect(hashToken("a-session-token")).not.toContain("session");
  });
});

describe("api key hashing", () => {
  const pepper = "a-sufficiently-long-pepper-value";

  it("depends on the pepper, so a leaked database is not enough", () => {
    expect(hashApiKeySecret("pp_sk_test_abc", pepper)).not.toBe(
      hashApiKeySecret("pp_sk_test_abc", `${pepper}-different`),
    );
  });

  it("is deterministic for lookup by hash", () => {
    expect(hashApiKeySecret("pp_sk_test_abc", pepper)).toBe(
      hashApiKeySecret("pp_sk_test_abc", pepper),
    );
  });

  it("refuses a pepper too short to serve its purpose", () => {
    expect(() => hashApiKeySecret("pp_sk_test_abc", "tooshort")).toThrow(
      KeyConfigurationError,
    );
  });
});

describe("comparison", () => {
  it("matches equal values and rejects different ones", () => {
    expect(secretsMatch("abc", "abc")).toBe(true);
    expect(secretsMatch("abc", "abd")).toBe(false);
  });

  it("handles length mismatches without throwing", () => {
    // timingSafeEqual throws on unequal lengths, which would itself leak. Both
    // sides are digested to a fixed width first.
    expect(secretsMatch("short", "considerably-longer-value")).toBe(false);
    expect(secretsMatch("", "x")).toBe(false);
  });
});

describe("random tokens", () => {
  it("is url-safe, so it survives a cookie and a query string", () => {
    for (let i = 0; i < 100; i++) {
      expect(randomToken()).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });

  it("never repeats", () => {
    const tokens = new Set(Array.from({ length: 5000 }, () => randomToken()));
    expect(tokens.size).toBe(5000);
  });

  it("carries at least 256 bits by default", () => {
    // 32 bytes base64url is 43 characters.
    expect(randomToken().length).toBeGreaterThanOrEqual(43);
  });
});
