import { describe, it, expect, vi } from "vitest";

// Mock DB
vi.mock("../db", () => ({
  db: {
    insert: vi.fn(() => ({
      values: vi.fn().mockResolvedValue(undefined),
    })),
  },
}));

vi.mock("@shared/schema", () => ({
  securityEvents: {},
}));

import { SEVERITY_MAP, getClientIp } from "../securityTelemetry";
import type { SecurityEventType, Severity } from "../securityTelemetry";

describe("Security Telemetry Module", () => {
  describe("SEVERITY_MAP", () => {
    it("should map all event types to valid severities", () => {
      const validSeverities: Severity[] = ["low", "medium", "high", "critical"];
      for (const [type, severity] of Object.entries(SEVERITY_MAP)) {
        expect(validSeverities).toContain(severity);
      }
    });

    it("should classify privilege_escalation as critical", () => {
      expect(SEVERITY_MAP.privilege_escalation).toBe("critical");
    });

    it("should classify admin_suspicious as critical", () => {
      expect(SEVERITY_MAP.admin_suspicious).toBe("critical");
    });

    it("should classify idor_attempt as critical", () => {
      expect(SEVERITY_MAP.idor_attempt).toBe("critical");
    });

    it("should classify failed_login as low", () => {
      expect(SEVERITY_MAP.failed_login).toBe("low");
    });

    it("should classify webhook_signature_fail as high", () => {
      expect(SEVERITY_MAP.webhook_signature_fail).toBe("high");
    });

    it("should classify api_abuse as high", () => {
      expect(SEVERITY_MAP.api_abuse).toBe("high");
    });

    it("should classify login_blocked as high", () => {
      expect(SEVERITY_MAP.login_blocked).toBe("high");
    });

    it("should classify session_expired as low", () => {
      expect(SEVERITY_MAP.session_expired).toBe("low");
    });

    it("should have entries for all known event types", () => {
      const expectedTypes: SecurityEventType[] = [
        "failed_login",
        "login_blocked",
        "unauthorized_access",
        "forbidden_access",
        "webhook_signature_fail",
        "webhook_replay_attempt",
        "api_abuse",
        "admin_suspicious",
        "admin_forbidden",
        "privilege_escalation",
        "session_expired",
        "idor_attempt",
        "password_policy_violation",
        "terminal_state_violation",
        "session_revoked",
      ];
      for (const type of expectedTypes) {
        expect(SEVERITY_MAP[type]).toBeDefined();
      }
    });
  });

  describe("getClientIp", () => {
    it("should extract IP from X-Forwarded-For header", () => {
      const req = { headers: { "x-forwarded-for": "203.0.113.50" }, ip: "10.0.0.1" };
      expect(getClientIp(req)).toBe("203.0.113.50");
    });

    it("should extract first IP from comma-separated X-Forwarded-For", () => {
      const req = { headers: { "x-forwarded-for": "203.0.113.50, 70.41.3.18, 150.172.238.178" }, ip: "10.0.0.1" };
      expect(getClientIp(req)).toBe("203.0.113.50");
    });

    it("should trim whitespace from forwarded IP", () => {
      const req = { headers: { "x-forwarded-for": "  203.0.113.50  , 70.41.3.18" }, ip: "10.0.0.1" };
      expect(getClientIp(req)).toBe("203.0.113.50");
    });

    it("should fall back to req.ip when no X-Forwarded-For", () => {
      const req = { headers: {}, ip: "192.168.1.100" };
      expect(getClientIp(req)).toBe("192.168.1.100");
    });

    it("should return 'unknown' when no IP is available", () => {
      const req = { headers: {} };
      expect(getClientIp(req)).toBe("unknown");
    });

    it("should handle undefined X-Forwarded-For gracefully", () => {
      const req = { headers: { "x-forwarded-for": undefined }, ip: "127.0.0.1" };
      expect(getClientIp(req)).toBe("127.0.0.1");
    });
  });
});
