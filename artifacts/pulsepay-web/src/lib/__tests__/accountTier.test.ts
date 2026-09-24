import { describe, it, expect } from "vitest";

import { accountStanding, hasUltimateGrant, ULTIMATE_LABEL, TIER_LABELS } from "../accountTier";

const granted = { kycTier: 3, premiumVipDailyNgn: 5_000_000, premiumVipPerTxnNgn: 2_000_000 };

describe("the Ultimate grant is recognised", () => {
  it("reports Ultimate instead of the Tier 3 name", () => {
    const s = accountStanding(granted);
    expect(s.isUltimate).toBe(true);
    expect(s.label).toBe(ULTIMATE_LABEL);
    expect(s.headline).toBe("Ultimate");
    expect(s.headline).not.toContain(TIER_LABELS[3]);
    expect(s.label).not.toBe(TIER_LABELS[3]);
  });

  it("drops the tier badge, so nothing implies Ultimate IS a tier", () => {
    expect(accountStanding(granted).badge).toBeNull();
  });

  it("stops claiming maximum limits are already unlocked", () => {
    expect(accountStanding(granted).next).not.toMatch(/maximum limits unlocked/i);
    expect(accountStanding({ kycTier: 3 }).next).toMatch(/ultimate/i);
  });

  it("accepts either grant column on its own", () => {
    expect(hasUltimateGrant({ kycTier: 3, premiumVipDailyNgn: 5_000_000 })).toBe(true);
    expect(hasUltimateGrant({ kycTier: 3, premiumVipPerTxnNgn: 2_000_000 })).toBe(true);
  });
});

describe("the grant only counts at Tier 3, exactly as the server applies it", () => {
  it("ignores premium_vip values below Tier 3", () => {
    for (const tier of [0, 1, 2]) {
      const s = accountStanding({ tier, kycTier: tier, premiumVipDailyNgn: 5_000_000 });
      expect(s.isUltimate, `tier ${tier} must not read as Ultimate`).toBe(false);
      expect(s.label).toBe(TIER_LABELS[tier]);
    }
  });

  it("treats a zero or absent grant as no grant", () => {
    expect(hasUltimateGrant({ kycTier: 3 })).toBe(false);
    expect(hasUltimateGrant({ kycTier: 3, premiumVipDailyNgn: 0, premiumVipPerTxnNgn: 0 })).toBe(false);
    expect(hasUltimateGrant({ kycTier: 3, premiumVipDailyNgn: null })).toBe(false);
  });

  it("survives a missing or malformed user", () => {
    expect(accountStanding(undefined).label).toBe(TIER_LABELS[0]);
    expect(accountStanding(null).tier).toBe(0);
    expect(hasUltimateGrant({ kycTier: 3, premiumVipDailyNgn: "abc" })).toBe(false);
  });
});

describe("the server's effectiveLimits.label is the source of truth", () => {
  it("takes Ultimate from the server even if the grant columns are absent", () => {
    const s = accountStanding({ kycTier: 3, effectiveLimits: { label: "Ultimate", perTransaction: 5e6, daily: 5e6, balanceCap: null } });
    expect(s.isUltimate).toBe(true);
    expect(s.label).toBe("Ultimate");
    expect(s.badge).toBeNull();
  });

  it("uses the server's wording for ordinary tiers too", () => {
    const s = accountStanding({ kycTier: 2, effectiveLimits: { label: "Pro", perTransaction: 2e5, daily: 2e5, balanceCap: 1e6 } });
    expect(s.label).toBe("Pro");
    expect(s.isUltimate).toBe(false);
  });

  it("still works from the grant columns alone when the field is missing", () => {
    expect(accountStanding(granted).isUltimate).toBe(true);
  });
});

describe("the ungranted tiers keep the names that were asked for", () => {
  it.each([
    [0, "Basic"],
    [1, "Standard"],
    [2, "Pro"],
    [3, "Premium"],
  ])("tier %i is %s", (tier, label) => {
    const s = accountStanding({ kycTier: tier });
    expect(s.label).toBe(label);
    expect(s.headline).toBe(`Tier ${tier} · ${label}`);
    expect(s.badge).toBe(`Tier ${tier}`);
  });
});
