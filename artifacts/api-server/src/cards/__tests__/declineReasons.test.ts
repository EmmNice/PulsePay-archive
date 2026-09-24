import { describe, it, expect } from "vitest";
import {
  DEFAULT_PROTECTION_CATEGORIES,
  FAILURE_CATEGORIES,
  NEVER_BILLABLE,
  actionFor,
  classifyFailureReason,
  countsTowardsProtection,
  customerMessageFor,
  determineBillability,
  isFailureCategory,
  type FailureCategory,
} from "../declineReasons.js";

describe("classifying the provider's reason", () => {
  it.each([
    ["Insufficient funds", "INSUFFICIENT_FUNDS"],
    ["insufficient balance on card", "INSUFFICIENT_FUNDS"],
    ["NSF", "INSUFFICIENT_FUNDS"],
    ["Not enough funds available", "INSUFFICIENT_FUNDS"],
    ["Invalid card details", "INVALID_DETAILS"],
    ["Wrong CVV supplied", "INVALID_DETAILS"],
    ["incorrect pin", "INVALID_DETAILS"],
    ["AVS mismatch", "INVALID_DETAILS"],
    ["Do not honour", "INVALID_DETAILS"],
    ["Card expired", "EXPIRED_CARD"],
    ["expiry date has passed", "EXPIRED_CARD"],
    ["Unsupported merchant", "UNSUPPORTED_MERCHANT"],
    ["merchant not supported for this card", "UNSUPPORTED_MERCHANT"],
    ["Blocked MCC", "UNSUPPORTED_MERCHANT"],
    ["Timeout", "TIMEOUT"],
    ["Request timed out", "TIMEOUT"],
    ["issuer unavailable", "TIMEOUT"],
    ["Card limit exceeded", "LIMIT_EXCEEDED"],
    ["exceeds limit for this card", "LIMIT_EXCEEDED"],
    ["daily limit reached", "LIMIT_EXCEEDED"],
    ["Suspected fraud", "FRAUD"],
    ["fraud-related decline", "FRAUD"],
    ["Card reported stolen", "FRAUD"],
    ["Pick up card", "FRAUD"],
  ])("maps %o to %s", (raw, expected) => {
    expect(classifyFailureReason(raw)).toBe(expected);
  });

  it("matches on substrings, so a provider rewording does not break the mapping", () => {
    expect(classifyFailureReason("DECLINED: insufficient funds on the card at 14:02")).toBe(
      "INSUFFICIENT_FUNDS",
    );
  });

  it("is case-insensitive", () => {
    expect(classifyFailureReason("INSUFFICIENT FUNDS")).toBe("INSUFFICIENT_FUNDS");
    expect(classifyFailureReason("iNsUfFiCiEnT")).toBe("INSUFFICIENT_FUNDS");
  });

  it("reads a limit breach as LIMIT_EXCEEDED, not a shortage", () => {
    expect(classifyFailureReason("Transaction exceeds limit")).toBe("LIMIT_EXCEEDED");
    expect(classifyFailureReason("velocity limit")).toBe("LIMIT_EXCEEDED");
  });

  it("prefers FRAUD over a co-occurring generic word", () => {
    expect(classifyFailureReason("Blocked by issuer — suspected fraud")).toBe("FRAUD");
  });

  it.each(["", "   ", "wobble", "reason unavailable", undefined, null, 42, {}])(
    "returns OTHER for %o rather than guessing",
    (raw) => {
      expect(classifyFailureReason(raw)).toBe("OTHER");
    },
  );

  it("never returns a category outside the declared set", () => {
    for (const raw of ["insufficient", "fraud", "wobble", "", "timeout"]) {
      expect(isFailureCategory(classifyFailureReason(raw))).toBe(true);
    }
  });
});

describe("billability is evidence-based, never inferred from a status", () => {
  it("is UNKNOWN with no charge evidence — and UNKNOWN means no fee", () => {
    expect(determineBillability("INSUFFICIENT_FUNDS", {})).toBe("UNKNOWN");
    expect(determineBillability("INSUFFICIENT_FUNDS", { providerCharges: 0 })).toBe("UNKNOWN");
    expect(determineBillability("INSUFFICIENT_FUNDS", { providerCharges: null })).toBe("UNKNOWN");
  });

  it("is BILLABLE when Swerv reported a charge on the transaction", () => {
    expect(determineBillability("INSUFFICIENT_FUNDS", { providerCharges: 0.5 })).toBe("BILLABLE");
  });

  it("is BILLABLE on an explicit CARD_DECLINE_FEE charge event", () => {
    expect(
      determineBillability("INSUFFICIENT_FUNDS", { chargeType: "CARD_DECLINE_FEE" }),
    ).toBe("BILLABLE");
    expect(
      determineBillability("INSUFFICIENT_FUNDS", { chargeType: " card_decline_fee " }),
    ).toBe("BILLABLE");
  });

  it("ignores an unrelated charge type", () => {
    expect(
      determineBillability("INSUFFICIENT_FUNDS", { chargeType: "CROSS_BORDER_FEE" }),
    ).toBe("UNKNOWN");
  });

  it.each(NEVER_BILLABLE)(
    "refuses to bill %s even when Swerv reports a charge",
    (category) => {
      expect(determineBillability(category, { providerCharges: 0.5 })).toBe("NOT_BILLABLE");
      expect(determineBillability(category, { chargeType: "CARD_DECLINE_FEE" })).toBe(
        "NOT_BILLABLE",
      );
    },
  );

  it("never bills the customer for a timeout", () => {
    expect(determineBillability("TIMEOUT", { providerCharges: 99 })).toBe("NOT_BILLABLE");
  });

  it("never bills the customer for being protected from fraud", () => {
    expect(determineBillability("FRAUD", { chargeType: "CARD_DECLINE_FEE" })).toBe("NOT_BILLABLE");
  });

  it("never bills for an unclassified failure", () => {
    expect(determineBillability("OTHER", { providerCharges: 0.5 })).toBe("NOT_BILLABLE");
  });

  it("ignores a nonsensical charge figure", () => {
    for (const charges of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(determineBillability("INSUFFICIENT_FUNDS", { providerCharges: charges })).toBe(
        "UNKNOWN",
      );
    }
  });
});

describe("what counts towards the freeze", () => {
  it("counts an eligible category unless PulsePay refuses to bill for it", () => {
    expect(countsTowardsProtection("INSUFFICIENT_FUNDS", "BILLABLE")).toBe(true);
    expect(countsTowardsProtection("INSUFFICIENT_FUNDS", "UNKNOWN")).toBe(true);
    expect(countsTowardsProtection("INSUFFICIENT_FUNDS", "NOT_BILLABLE")).toBe(false);
  });

  it("never counts a category PulsePay refuses to bill for, even if configured to", () => {
    const misconfigured: FailureCategory[] = ["TIMEOUT", "FRAUD", "OTHER"];
    for (const category of misconfigured) {
      expect(
        countsTowardsProtection(category, "NOT_BILLABLE", misconfigured),
        category,
      ).toBe(false);
    }
  });

  it("does not require a fee to have been charged in order to protect the card", () => {
    expect(countsTowardsProtection("INSUFFICIENT_FUNDS", "UNKNOWN")).toBe(true);
    expect(determineBillability("INSUFFICIENT_FUNDS", {})).toBe("UNKNOWN");
  });

  it("counts only insufficient funds by default", () => {
    expect(DEFAULT_PROTECTION_CATEGORIES).toEqual(["INSUFFICIENT_FUNDS"]);
  });

  it.each(
    FAILURE_CATEGORIES.filter((c) => c !== "INSUFFICIENT_FUNDS"),
  )("does not count %s by default, even if billable", (category) => {
    expect(countsTowardsProtection(category as FailureCategory, "BILLABLE")).toBe(false);
  });

  it("honours a configured category list", () => {
    const configured: FailureCategory[] = ["INSUFFICIENT_FUNDS", "LIMIT_EXCEEDED"];
    expect(countsTowardsProtection("LIMIT_EXCEEDED", "BILLABLE", configured)).toBe(true);
    expect(countsTowardsProtection("EXPIRED_CARD", "BILLABLE", configured)).toBe(false);
  });

  it("counts nothing when the configured list is empty", () => {
    for (const category of FAILURE_CATEGORIES) {
      expect(countsTowardsProtection(category, "BILLABLE", [])).toBe(false);
    }
  });
});

describe("the action a failure calls for", () => {
  it("routes fraud to security review, not the counter", () => {
    expect(actionFor("FRAUD", "NOT_BILLABLE")).toBe("SECURITY_REVIEW");
    expect(actionFor("FRAUD", "BILLABLE")).toBe("SECURITY_REVIEW");
  });

  it("counts an eligible billable failure", () => {
    expect(actionFor("INSUFFICIENT_FUNDS", "BILLABLE")).toBe("COUNT_TOWARDS_FREEZE");
  });

  it("counts an eligible failure that carried no charge evidence", () => {
    expect(actionFor("INSUFFICIENT_FUNDS", "UNKNOWN")).toBe("COUNT_TOWARDS_FREEZE");
  });

  it("does nothing beyond recording for everything else", () => {
    expect(actionFor("TIMEOUT", "NOT_BILLABLE")).toBe("NONE");
    expect(actionFor("EXPIRED_CARD", "BILLABLE")).toBe("NONE");
    expect(actionFor("OTHER", "NOT_BILLABLE")).toBe("NONE");
  });

  it("never sends three unrelated technical errors towards a freeze", () => {
    for (const category of ["TIMEOUT", "INVALID_DETAILS", "OTHER"] as FailureCategory[]) {
      expect(actionFor(category, determineBillability(category, {}))).toBe("NONE");
    }
  });
});

describe("what the customer is told", () => {
  it("gives every category its own message", () => {
    const messages = FAILURE_CATEGORIES.map(customerMessageFor);
    expect(new Set(messages).size).toBe(FAILURE_CATEGORIES.length);
  });

  it("never reports a fraud decline as an empty balance", () => {
    const fraud = customerMessageFor("FRAUD").toLowerCase();
    expect(fraud).not.toContain("balance");
    expect(fraud).not.toContain("insufficient");
    expect(fraud).not.toContain("top up");
    expect(fraud).toMatch(/security|precaution/);
  });

  it("does not tell a fraud-declined customer which control fired", () => {
    const fraud = customerMessageFor("FRAUD").toLowerCase();
    expect(fraud).not.toMatch(/limit|velocity|merchant|amount|threshold/);
  });

  it("tells an insufficient-funds customer the one thing that fixes it", () => {
    expect(customerMessageFor("INSUFFICIENT_FUNDS").toLowerCase()).toContain("top up");
  });

  it("reassures the customer they were not charged for a timeout or an unknown failure", () => {
    expect(customerMessageFor("TIMEOUT").toLowerCase()).toContain("haven't been charged");
    expect(customerMessageFor("OTHER").toLowerCase()).toContain("haven't been charged");
  });

  it("tells an unsupported-merchant customer their card and balance are fine", () => {
    const message = customerMessageFor("UNSUPPORTED_MERCHANT").toLowerCase();
    expect(message).toMatch(/nothing is wrong/);
  });
});
