import { describe, expect, it } from "vitest";

import {
  classifyPsbDiagnosticMessage,
  livePsbDiagnosticAuthorized,
  safePsbDiagnosticResponseCode,
  safePsbDiagnosticStatus,
  safeVtpassDiagnosticStatus,
} from "../psb-live-diagnostic.js";

describe("one-time live 9PSB diagnostic authorization", () => {
  const future = "2099-01-01T00:00:00.000Z";

  it("fails closed for absent, wrong, expired, or malformed credentials", () => {
    expect(livePsbDiagnosticAuthorized("", "x", future)).toBe(false);
    expect(livePsbDiagnosticAuthorized("expected", "wrong", future)).toBe(false);
    expect(livePsbDiagnosticAuthorized("expected", "expected", "invalid")).toBe(false);
    expect(livePsbDiagnosticAuthorized("expected", "expected", "2020-01-01T00:00:00.000Z")).toBe(false);
  });

  it("accepts the exact token only before its expiry", () => {
    expect(livePsbDiagnosticAuthorized("expected", "expected", future)).toBe(true);
  });
});

describe("PII-free provider verdict categories", () => {
  it("classifies exact provider reasons without returning their prose", () => {
    expect(classifyPsbDiagnosticMessage("Duplicate Slip/Instrument No. detected")).toBe("duplicate-reference");
    expect(classifyPsbDiagnosticMessage("Insufficient balance")).toBe("insufficient-provider-balance");
    expect(classifyPsbDiagnosticMessage("Debit account is blocked")).toBe("debit-account-rejected");
    expect(classifyPsbDiagnosticMessage("Invalid phone number")).toBe("destination-rejected");
    expect(classifyPsbDiagnosticMessage("transaction reference should be between 18 - 25 characters")).toBe("reference-rejected");
    expect(classifyPsbDiagnosticMessage("Unauthorized token")).toBe("authentication-rejected");
  });

  it("allowlists status and response-code values instead of reflecting provider text", () => {
    expect(safePsbDiagnosticStatus("success")).toBe("SUCCESS");
    expect(safePsbDiagnosticStatus("customer@example.com")).toBe("OTHER");
    expect(safePsbDiagnosticStatus("")).toBe("UNKNOWN");
    expect(safePsbDiagnosticResponseCode("300")).toBe("300");
    expect(safePsbDiagnosticResponseCode("customer@example.com")).toBe("OTHER");
    expect(safePsbDiagnosticResponseCode(undefined)).toBeNull();
    expect(safeVtpassDiagnosticStatus("delivered")).toBe("DELIVERED");
    expect(safeVtpassDiagnosticStatus("initiated")).toBe("INITIATED");
    expect(safeVtpassDiagnosticStatus("reversed")).toBe("REVERSED");
    expect(safeVtpassDiagnosticStatus("customer@example.com")).toBe("OTHER");
  });
});
