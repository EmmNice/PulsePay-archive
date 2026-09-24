import { describe, expect, it } from "vitest";

import {
  classifyProviderIssuanceStatus,
  normalizeProviderCardStatus,
} from "../status";

const SWERV_LADDER = ["PENDING", "APPROVED", "ACTIVE", "FAILED", "FREEZE", "TERMINATE"] as const;

describe("every status Swerv sends is understood by one classifier or the other", () => {
  it.each(SWERV_LADDER)("%s resolves", (status) => {
    const settled = normalizeProviderCardStatus(status);
    const stage = classifyProviderIssuanceStatus(status);
    expect(
      settled !== null || stage !== null,
      `${status} is unrecognised by both classifiers — the card's state would go unchanged`,
    ).toBe(true);
  });
});

describe("the terminal pair, which is what made this urgent", () => {
  it("FREEZE freezes the card", () => {
    expect(normalizeProviderCardStatus("FREEZE")).toBe("frozen");
  });

  it("TERMINATE terminates the card", () => {
    expect(normalizeProviderCardStatus("TERMINATE")).toBe("terminated");
  });

  it("still accepts the past-participle spellings it always did", () => {
    expect(normalizeProviderCardStatus("FROZEN")).toBe("frozen");
    expect(normalizeProviderCardStatus("TERMINATED")).toBe("terminated");
  });

  it("tolerates the separators and casing a provider might vary", () => {
    for (const v of ["freeze", "  FREEZE ", "Freeze", "TERMINATE", "terminate"]) {
      expect(normalizeProviderCardStatus(v)).not.toBeNull();
    }
  });
});

describe("the issuance ladder is not mistaken for a settled state", () => {
  it("APPROVED is NOT active", () => {
    expect(normalizeProviderCardStatus("APPROVED")).toBeNull();
    expect(classifyProviderIssuanceStatus("APPROVED")).toBe("provisioning");
  });

  it("PENDING is provisioning, not a settled state", () => {
    expect(normalizeProviderCardStatus("PENDING")).toBeNull();
    expect(classifyProviderIssuanceStatus("PENDING")).toBe("provisioning");
  });

  it("FAILED is its own outcome and NOT terminated", () => {
    expect(classifyProviderIssuanceStatus("FAILED")).toBe("failed");
    expect(normalizeProviderCardStatus("FAILED")).toBeNull();
  });

  it("reports a fully issued card as issued, whatever its settled state", () => {
    for (const v of ["ACTIVE", "FREEZE", "TERMINATE"]) {
      expect(classifyProviderIssuanceStatus(v)).toBe("issued");
    }
  });
});

describe("it still refuses to guess", () => {
  it.each(["", "  ", "banana", "PARTIALLY_ACTIVE", "unknown"])(
    "returns null for %o rather than inventing a state",
    (v) => {
      expect(normalizeProviderCardStatus(v)).toBeNull();
      expect(classifyProviderIssuanceStatus(v)).toBeNull();
    },
  );

  it.each([null, undefined, 42, {}, []])("returns null for the non-string %o", (v) => {
    expect(normalizeProviderCardStatus(v)).toBeNull();
    expect(classifyProviderIssuanceStatus(v)).toBeNull();
  });
});
