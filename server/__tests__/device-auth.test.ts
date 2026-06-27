import { describe, it, expect, vi } from "vitest";

// Mock DB and dependencies
vi.mock("../db", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
  },
}));

vi.mock("@shared/schema", () => ({
  users: { id: "id" },
  activeSessions: { userId: "user_id", sessionToken: "session_token" },
}));

vi.mock("@shared/models/auth", () => ({
  users: { id: "id" },
  sessions: {},
}));

vi.mock("../email", () => ({
  sendEmail: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../securityTelemetry", () => ({
  logSecurityEvent: vi.fn().mockResolvedValue(undefined),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

import {
  maskEmail,
  deviceVerificationEmailHtml,
  CBN_REACTIVATION_DAILY_LIMIT,
  CBN_REACTIVATION_HOURS,
} from "../device-auth";

describe("Device Auth Module", () => {
  describe("maskEmail", () => {
    it("should mask a standard email address", () => {
      const masked = maskEmail("john@gmail.com");
      expect(masked).toBe("j***@gmail.com");
    });

    it("should handle single-character local part", () => {
      const masked = maskEmail("a@example.com");
      expect(masked).toBe("a***@example.com");
    });

    it("should handle long local part", () => {
      const masked = maskEmail("verylongemail@domain.com");
      expect(masked).toBe("v***@domain.com");
    });

    it("should return original if no @ symbol", () => {
      const masked = maskEmail("noemailhere");
      expect(masked).toBe("noemailhere");
    });

    it("should handle email with subdomain", () => {
      const masked = maskEmail("user@mail.example.co.ng");
      expect(masked).toBe("u***@mail.example.co.ng");
    });
  });

  describe("deviceVerificationEmailHtml", () => {
    it("should include the user's first name", () => {
      const html = deviceVerificationEmailHtml("Emmanuel", "123456");
      expect(html).toContain("Emmanuel");
    });

    it("should include the OTP code", () => {
      const html = deviceVerificationEmailHtml("User", "654321");
      expect(html).toContain("654321");
    });

    it("should include CBN regulatory notice", () => {
      const html = deviceVerificationEmailHtml("Test", "111111");
      expect(html).toContain("CBN");
      expect(html).toContain("₦20,000");
    });

    it("should include PulsePay branding", () => {
      const html = deviceVerificationEmailHtml("User", "000000");
      expect(html).toContain("PulsePay");
    });

    it("should include expiry notice", () => {
      const html = deviceVerificationEmailHtml("User", "123456");
      expect(html).toContain("minutes");
    });

    it("should include support link", () => {
      const html = deviceVerificationEmailHtml("User", "123456");
      expect(html).toContain("pulsepay.com.ng/support");
    });

    it("should include device verification context", () => {
      const html = deviceVerificationEmailHtml("User", "123456");
      expect(html).toContain("New Device Verification");
      expect(html).toContain("device switch");
    });
  });

  describe("CBN constants", () => {
    it("should have reactivation daily limit of 20,000", () => {
      expect(CBN_REACTIVATION_DAILY_LIMIT).toBe(20_000);
    });

    it("should have reactivation window of 24 hours", () => {
      expect(CBN_REACTIVATION_HOURS).toBe(24);
    });
  });
});
