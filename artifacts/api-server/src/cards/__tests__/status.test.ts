import { describe, it, expect } from "vitest";

import { normalizeProviderCardStatus, canTransition, isUsable } from "../status";

describe("normalizeProviderCardStatus", () => {
  it("maps the provider's active vocabulary", () => {
    for (const raw of ["active", "ACTIVE", "Activated", "live", "enabled", "unblocked"]) {
      expect(normalizeProviderCardStatus(raw)).toBe("active");
    }
  });

  it("maps block-like values onto frozen", () => {
    for (const raw of ["blocked", "BLOCK", "suspended", "locked", "inactive", "disabled", "paused"]) {
      expect(normalizeProviderCardStatus(raw)).toBe("frozen");
    }
  });

  it("maps end-of-life values onto terminated", () => {
    for (const raw of ["terminated", "cancelled", "canceled", "closed", "deleted", "expired", "revoked"]) {
      expect(normalizeProviderCardStatus(raw)).toBe("terminated");
    }
  });

  it("tolerates spacing and casing variations", () => {
    expect(normalizeProviderCardStatus("  Un-Blocked ")).toBe("active");
  });

  it("returns null for unknown vocabulary rather than guessing", () => {
    for (const raw of ["weird_state", "", "pending_review", "0", "unknown"]) {
      expect(normalizeProviderCardStatus(raw)).toBeNull();
    }
  });

  it("returns null for non-string input", () => {
    for (const raw of [undefined, null, 42, {}, []]) {
      expect(normalizeProviderCardStatus(raw)).toBeNull();
    }
  });
});

describe("canTransition", () => {
  it("refuses to move a terminated card back to a usable state", () => {
    expect(canTransition("terminated", "active")).toBe(false);
    expect(canTransition("terminated", "frozen")).toBe(false);
  });

  it("treats re-terminating a terminated card as allowed (idempotent)", () => {
    expect(canTransition("terminated", "terminated")).toBe(true);
  });

  it("allows normal transitions between live states", () => {
    expect(canTransition("active", "frozen")).toBe(true);
    expect(canTransition("frozen", "active")).toBe(true);
    expect(canTransition("active", "terminated")).toBe(true);
    expect(canTransition("frozen", "terminated")).toBe(true);
  });
});

describe("isUsable", () => {
  it("treats only an active card as spendable", () => {
    expect(isUsable("active")).toBe(true);
    expect(isUsable("frozen")).toBe(false);
    expect(isUsable("terminated")).toBe(false);
  });
});
