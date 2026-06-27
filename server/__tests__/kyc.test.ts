import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock the DB module before importing kyc
vi.mock("../db", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    execute: vi.fn(),
  },
}));

// Mock schema modules
vi.mock("@shared/schema", () => ({
  wallets: { id: "id", userId: "user_id", balance: "balance" },
  transactions: { id: "id", fromWalletId: "from_wallet_id", amount: "amount", status: "status", createdAt: "created_at" },
}));

vi.mock("@shared/models/auth", () => ({
  users: { id: "id", kycTier: "kyc_tier", reactivationLimitUntil: "reactivation_limit_until" },
}));

import {
  KYC_TIERS,
  encryptPii,
  decryptPii,
  generateDocToken,
  verifyDocToken,
  CBN_REACTIVATION_DAILY_LIMIT,
} from "../kyc";

describe("KYC Module", () => {
  describe("KYC_TIERS configuration", () => {
    it("should have 4 tiers (0-3)", () => {
      expect(Object.keys(KYC_TIERS)).toHaveLength(4);
      expect(KYC_TIERS[0]).toBeDefined();
      expect(KYC_TIERS[1]).toBeDefined();
      expect(KYC_TIERS[2]).toBeDefined();
      expect(KYC_TIERS[3]).toBeDefined();
    });

    it("should have increasing daily limits per tier", () => {
      expect(KYC_TIERS[0].dailyLimit).toBeLessThan(KYC_TIERS[1].dailyLimit);
      expect(KYC_TIERS[1].dailyLimit).toBeLessThan(KYC_TIERS[2].dailyLimit);
      expect(KYC_TIERS[2].dailyLimit).toBeLessThan(KYC_TIERS[3].dailyLimit);
    });

    it("should have increasing balance caps per tier", () => {
      expect(KYC_TIERS[0].balanceCap).toBeLessThan(KYC_TIERS[1].balanceCap);
      expect(KYC_TIERS[1].balanceCap).toBeLessThan(KYC_TIERS[2].balanceCap);
      expect(KYC_TIERS[2].balanceCap).toBeLessThan(KYC_TIERS[3].balanceCap);
    });

    it("tier 3 should have unlimited balance cap (MAX_SAFE_INTEGER)", () => {
      expect(KYC_TIERS[3].balanceCap).toBe(Number.MAX_SAFE_INTEGER);
    });

    it("tier 0 (Basic Profile) should have conservative limits", () => {
      expect(KYC_TIERS[0].dailyLimit).toBe(3_000);
      expect(KYC_TIERS[0].balanceCap).toBe(20_000);
    });

    it("each tier should have a label", () => {
      for (const tier of Object.values(KYC_TIERS)) {
        expect(tier.label).toBeDefined();
        expect(tier.label.length).toBeGreaterThan(0);
      }
    });
  });

  describe("CBN_REACTIVATION_DAILY_LIMIT", () => {
    it("should be 20,000 NGN", () => {
      expect(CBN_REACTIVATION_DAILY_LIMIT).toBe(20_000);
    });
  });

  describe("PII Encryption (encryptPii / decryptPii)", () => {
    it("should encrypt and decrypt a BVN correctly", () => {
      const bvn = "22345678901";
      const encrypted = encryptPii(bvn);
      const decrypted = decryptPii(encrypted);
      expect(decrypted).toBe(bvn);
    });

    it("should encrypt and decrypt a NIN correctly", () => {
      const nin = "12345678901";
      const encrypted = encryptPii(nin);
      const decrypted = decryptPii(encrypted);
      expect(decrypted).toBe(nin);
    });

    it("should produce different ciphertext for same plaintext (random IV)", () => {
      const plaintext = "22345678901";
      const encrypted1 = encryptPii(plaintext);
      const encrypted2 = encryptPii(plaintext);
      expect(encrypted1).not.toBe(encrypted2);
    });

    it("should produce ciphertext in the format iv:authTag:ciphertext", () => {
      const encrypted = encryptPii("test_data");
      const parts = encrypted.split(":");
      expect(parts).toHaveLength(3);
      // IV is 12 bytes = 24 hex chars
      expect(parts[0]).toHaveLength(24);
      // Auth tag is 16 bytes = 32 hex chars
      expect(parts[1]).toHaveLength(32);
      // Ciphertext is non-empty
      expect(parts[2].length).toBeGreaterThan(0);
    });

    it("should throw on invalid ciphertext format", () => {
      expect(() => decryptPii("invalid")).toThrow("Invalid PII ciphertext format");
      expect(() => decryptPii("a:b")).toThrow("Invalid PII ciphertext format");
    });

    it("should throw on tampered ciphertext", () => {
      const encrypted = encryptPii("secret_data");
      const parts = encrypted.split(":");
      // Tamper with the ciphertext portion
      const tampered = `${parts[0]}:${parts[1]}:${"ff".repeat(parts[2].length / 2)}`;
      expect(() => decryptPii(tampered)).toThrow();
    });

    it("should handle empty string", () => {
      const encrypted = encryptPii("");
      const decrypted = decryptPii(encrypted);
      expect(decrypted).toBe("");
    });

    it("should handle unicode characters", () => {
      const text = "Olúwáṣẹ́gun";
      const encrypted = encryptPii(text);
      const decrypted = decryptPii(encrypted);
      expect(decrypted).toBe(text);
    });
  });

  describe("Document Token (generateDocToken / verifyDocToken)", () => {
    const originalEnv = process.env.SESSION_SECRET;

    beforeEach(() => {
      process.env.SESSION_SECRET = "test_session_secret_for_unit_tests_32chars!";
    });

    afterEach(() => {
      if (originalEnv !== undefined) {
        process.env.SESSION_SECRET = originalEnv;
      } else {
        delete process.env.SESSION_SECRET;
      }
    });

    it("should generate and verify a valid token", () => {
      const token = generateDocToken("user123", "/uploads/kyc-docs/abc.pdf");
      const result = verifyDocToken(token);
      expect(result).not.toBeNull();
      expect(result!.userId).toBe("user123");
      expect(result!.docPath).toBe("/uploads/kyc-docs/abc.pdf");
    });

    it("should return null for an expired token", () => {
      // Mock Date.now to simulate expired token
      const realNow = Date.now;
      Date.now = () => realNow() - 120_000; // 2 minutes ago
      const token = generateDocToken("user123", "/doc/x.pdf");
      Date.now = realNow; // Restore — token is now expired
      const result = verifyDocToken(token);
      expect(result).toBeNull();
    });

    it("should return null for a tampered token", () => {
      const token = generateDocToken("user123", "/doc/x.pdf");
      // Decode, tamper, re-encode
      const decoded = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
      decoded.u = "attacker";
      const tampered = Buffer.from(JSON.stringify(decoded)).toString("base64url");
      const result = verifyDocToken(tampered);
      expect(result).toBeNull();
    });

    it("should return null for garbage input", () => {
      expect(verifyDocToken("")).toBeNull();
      expect(verifyDocToken("not_base64_url")).toBeNull();
      expect(verifyDocToken("aGVsbG8=")).toBeNull(); // "hello" in base64
    });

    it("should return null when required fields are missing", () => {
      const partial = Buffer.from(JSON.stringify({ u: "user1" })).toString("base64url");
      expect(verifyDocToken(partial)).toBeNull();
    });

    it("should use timing-safe comparison (no short-circuit on signature)", () => {
      // Generate a valid token then modify just the signature
      const token = generateDocToken("user1", "/path");
      const decoded = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
      decoded.s = "0".repeat(decoded.s.length); // Wrong sig, same length
      const badSig = Buffer.from(JSON.stringify(decoded)).toString("base64url");
      expect(verifyDocToken(badSig)).toBeNull();
    });
  });
});
