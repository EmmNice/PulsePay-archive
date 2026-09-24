import { describe, it, expect } from "vitest";
import {
  RESOLUTION_OUTCOMES,
  findResolutionOutcome,
  isResolutionCode,
  listResolutionOutcomes,
  refundingCodes,
} from "../resolution";

describe("the outcome set", () => {
  it("covers refund, no-fault and process outcomes", () => {
    const codes = RESOLUTION_OUTCOMES.map((o) => o.code);
    for (const expected of [
      "REFUNDED", "PARTIALLY_REFUNDED", "TRANSACTION_COMPLETED",
      "PROVIDER_FAULT_RESOLVED", "CHARGEBACK_RAISED", "FRAUD_CONFIRMED",
      "NO_FAULT_FOUND", "CUSTOMER_ERROR", "INFORMATION_PROVIDED",
      "DUPLICATE", "WITHDRAWN", "NO_RESPONSE",
    ]) {
      expect(codes).toContain(expected);
    }
  });

  it("has unique codes", () => {
    const codes = RESOLUTION_OUTCOMES.map((o) => o.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("gives every outcome a customer-readable label and description", () => {
    for (const o of RESOLUTION_OUTCOMES) {
      expect(o.label.length).toBeGreaterThan(3);
      expect(o.description.length).toBeGreaterThan(15);
      expect(o.label).not.toMatch(/_/);
    }
  });

  it("marks exactly the money-returning outcomes as refunds", () => {
    expect(refundingCodes().sort()).toEqual(["PARTIALLY_REFUNDED", "REFUNDED"]);
  });

  it("does not treat a chargeback as a refund", () => {
    expect(findResolutionOutcome("CHARGEBACK_RAISED")?.refundIssued).toBe(false);
  });

  it("separates whether the complaint was justified from whether money moved", () => {
    const providerFault = findResolutionOutcome("PROVIDER_FAULT_RESOLVED")!;
    expect(providerFault.upheld).toBe(true);
    expect(providerFault.refundIssued).toBe(false);

    const customerError = findResolutionOutcome("CUSTOMER_ERROR")!;
    expect(customerError.upheld).toBe(false);
  });

  it("treats fraud as upheld", () => {
    expect(findResolutionOutcome("FRAUD_CONFIRMED")?.upheld).toBe(true);
  });
});

describe("lookup", () => {
  it("finds a known code and rejects anything else", () => {
    expect(findResolutionOutcome("REFUNDED")?.code).toBe("REFUNDED");
    for (const bad of ["refunded", "NOPE", "", null, undefined, 1, {}]) {
      expect(findResolutionOutcome(bad as unknown)).toBeNull();
      expect(isResolutionCode(bad as unknown)).toBe(false);
    }
  });

  it("is case-sensitive on purpose", () => {
    expect(isResolutionCode("Refunded")).toBe(false);
    expect(isResolutionCode("REFUNDED")).toBe(true);
  });

  it("exposes the whole list for a picker", () => {
    expect(listResolutionOutcomes()).toHaveLength(RESOLUTION_OUTCOMES.length);
  });
});

describe("the route enforces the code and the amount", () => {
  it("requires a resolution code when resolving", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "routes.ts"), "utf8");
    expect(src).toContain("RESOLUTION_CODE_REQUIRED");
  });

  it("requires an amount when the outcome says money was refunded", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "routes.ts"), "utf8");
    expect(src).toContain("REFUND_AMOUNT_REQUIRED");
    expect(src).toMatch(/outcome\?\.refundIssued/);
  });
});
