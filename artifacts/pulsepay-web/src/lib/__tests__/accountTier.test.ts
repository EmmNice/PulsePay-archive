/**
 * A customer holding the Ultimate grant must not be told they are on Pro Tier.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported as: "when someone is verified they still remain in Pro tier instead of moving to our
 * Ultimate".
 *
 * Ultimate is a compliance-approved LIMITS GRANT on top of Tier 3, not a fifth tier — it raises the
 * daily ceiling from ₦2,000,000 to as much as ₦5,000,000. The server has always applied it
 * correctly; the two customer-facing screens each mapped `kycTier` straight to a label, so a granted
 * customer read "Tier 3 · Pro Tier" and, on Account, "Maximum limits unlocked" — at the exact moment
 * their limits had been raised beyond that maximum.
 *
 * The same class of defect was already fixed twice server-side (the Fin assistant and the support
 * context), which is why this is pinned rather than left to a third recurrence.
 */
import { describe, it, expect } from "vitest";

import { accountStanding, hasUltimateGrant, ULTIMATE_LABEL, TIER_LABELS } from "../accountTier";

const granted = { kycTier: 3, premiumVipDailyNgn: 5_000_000, premiumVipPerTxnNgn: 2_000_000 };

describe("the Ultimate grant is recognised", () => {
  it("reports Ultimate instead of the Tier 3 name", () => {
    const s = accountStanding(granted);
    expect(s.isUltimate).toBe(true);
    expect(s.label).toBe(ULTIMATE_LABEL);
    expect(s.headline).toBe("Ultimate");
    /*
     * THE bug: the granted customer must never read as the plain Tier 3 name anywhere on the card.
     * Asserted against `TIER_LABELS[3]` rather than the literal, so a rename of that tier — it has
     * been renamed once already, from "Pro Tier" to "Premium" — cannot quietly un-assert this.
     */
    expect(s.headline).not.toContain(TIER_LABELS[3]);
    expect(s.label).not.toBe(TIER_LABELS[3]);
  });

  it("drops the tier badge, so nothing implies Ultimate IS a tier", () => {
    /*
     * "Tier 3" beside "Ultimate" invites exactly the reading this fix removes — and the server's
     * `tierNaming.test.ts` already asserts the upgrade label is not any tier's name.
     */
    expect(accountStanding(granted).badge).toBeNull();
  });

  it("stops claiming maximum limits are already unlocked", () => {
    /*
     * The false sentence. Account.tsx said "Maximum limits unlocked" for tier 3, which was wrong in
     * both directions: wrong for a granted customer (they are above it) and wrong for an ungranted
     * one (Ultimate is still available to them).
     */
    expect(accountStanding(granted).next).not.toMatch(/maximum limits unlocked/i);
    expect(accountStanding({ kycTier: 3 }).next).toMatch(/ultimate/i);
  });

  it("accepts either grant column on its own", () => {
    // An approval may raise the daily ceiling without touching the per-transaction one.
    expect(hasUltimateGrant({ kycTier: 3, premiumVipDailyNgn: 5_000_000 })).toBe(true);
    expect(hasUltimateGrant({ kycTier: 3, premiumVipPerTxnNgn: 2_000_000 })).toBe(true);
  });
});

describe("the grant only counts at Tier 3, exactly as the server applies it", () => {
  it("ignores premium_vip values below Tier 3", () => {
    /*
     * Mirrors `applyPremiumVip`, which returns the base limits unless tier === 3. A stale or pending
     * grant row on a tier-2 customer must not present an entitlement they do not have — the screen
     * would promise limits the server would refuse.
     */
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
    // The header renders before /api/auth/user resolves; a throw here would blank the page.
    expect(accountStanding(undefined).label).toBe(TIER_LABELS[0]);
    expect(accountStanding(null).tier).toBe(0);
    expect(hasUltimateGrant({ kycTier: 3, premiumVipDailyNgn: "abc" })).toBe(false);
  });
});

describe("the server's effectiveLimits.label is the source of truth", () => {
  /*
   * `GET /api/auth/user` returns a label resolved by the same `limitsFor` that enforces the limits.
   * Preferring it means the badge cannot disagree with what the customer can actually spend — and it
   * is why this bug was web-only: mobile already read this field.
   */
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
    // An older cached /api/auth/user response predates effectiveLimits.
    expect(accountStanding(granted).isUltimate).toBe(true);
  });
});

describe("the ungranted tiers keep the names that were asked for", () => {
  it.each([
    [0, "Basic"],
    [1, "Standard"],
    // Swapped on 2026-09-11: Tier 2 was "Premium" and Tier 3 "Pro Tier", so verifying your NIN read
    // as a demotion. The ladder now rises with the limits: Basic → Standard → Pro → Premium.
    [2, "Pro"],
    [3, "Premium"],
  ])("tier %i is %s", (tier, label) => {
    const s = accountStanding({ kycTier: tier });
    expect(s.label).toBe(label);
    expect(s.headline).toBe(`Tier ${tier} · ${label}`);
    expect(s.badge).toBe(`Tier ${tier}`);
  });
});
