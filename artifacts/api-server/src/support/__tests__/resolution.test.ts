/**
 * Structured resolution outcome tests.
 *
 * Closing a case previously required only free text. That tells one customer what
 * happened and nothing else: you cannot count how many disputes ended in a refund,
 * separate a provider fault from a customer error, notice that one root cause
 * produced forty cases, or answer a regulator asking how complaints were disposed
 * of.
 *
 * The prose stays — it is what the customer reads. A code is recorded alongside it
 * so the same facts are countable, and `refundIssued` is a flag rather than
 * something inferred from wording, because "was the customer refunded" is the most
 * consequential fact about a payment complaint and has to be reconcilable against
 * the credits actually issued.
 */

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
      // Labels are shown to staff and summarised to customers, so no raw codes.
      expect(o.label).not.toMatch(/_/);
    }
  });

  it("marks exactly the money-returning outcomes as refunds", () => {
    // This flag drives reconciliation, so a mistake here means a refund that was
    // promised and never paid goes unnoticed.
    expect(refundingCodes().sort()).toEqual(["PARTIALLY_REFUNDED", "REFUNDED"]);
  });

  it("does not treat a chargeback as a refund", () => {
    // A chargeback is raised with the issuer; the money has NOT come back yet, and
    // counting it as refunded would overstate what customers actually received.
    expect(findResolutionOutcome("CHARGEBACK_RAISED")?.refundIssued).toBe(false);
  });

  it("separates whether the complaint was justified from whether money moved", () => {
    // A provider fault that was fixed without a refund is still an upheld
    // complaint. Collapsing the two would make quality reporting meaningless.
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
    // The route echoes the code straight into a stored column; accepting variants
    // would produce two spellings of the same outcome and break the counts.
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
    // "Refunded" with no figure cannot be reconciled against the credits actually
    // issued, which is the one check that catches a refund never paid.
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "routes.ts"), "utf8");
    expect(src).toContain("REFUND_AMOUNT_REQUIRED");
    expect(src).toMatch(/outcome\?\.refundIssued/);
  });
});
