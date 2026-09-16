/**
 * The tier system: four first-class tiers in one ordered set.
 *
 * `TIER_3_PREMIUM` is a tier, and these tests are what stop it drifting back into being an add-on.
 * The grant model it replaces produced a customer-visible defect within a day of a real tier change —
 * an account reconciled from Tier 3 to Tier 2 kept its grant row, so one part of the product said
 * "Ultimate, ₦5,000,000" while the money path enforced Tier 2. Two concepts for one fact, and two
 * concepts can disagree. A tier cannot disagree with itself.
 *
 * See docs/tier-system.md.
 */
import { describe, expect, it } from "vitest";

/*
 * `limits.ts` reaches `db.ts` transitively through `transferHold.ts`, which throws at import without
 * a connection string. Set before the dynamic import, the same way the sibling limits tests do — the
 * tier model itself is pure and touches no database.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  ACCOUNT_UPGRADE_LABEL,
  REGULATORY_TIER_CEILINGS,
  TIER_CODES,
  TIER_LIMITS,
  TIER_LIMITS_BY_CODE,
  TIER_RANK,
  UNLIMITED,
  normalizeTier,
  parseTierCode,
  tierAtLeast,
  tierCodeFromLevel,
  tierLevelOf,
  tierLimitsFor,
} = await import("../limits");

describe("the set of tiers", () => {
  it("has exactly the four the brief names, plus the unverified floor", () => {
    expect(TIER_CODES).toEqual(["TIER_0", "TIER_1", "TIER_2", "TIER_3", "TIER_3_PREMIUM"]);
  });

  it("is ordered, with Premium above Tier 3", () => {
    const ranks = TIER_CODES.map((c) => TIER_RANK[c]);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(TIER_RANK.TIER_3_PREMIUM).toBeGreaterThan(TIER_RANK.TIER_3);
  });

  it("compares by rank, so a Premium customer is never refused what Tier 3 may do", () => {
    /*
     * The failure this guards: `tier === "TIER_3"` written somewhere as a permission check. That
     * excludes the tier ABOVE Tier 3, so the customer with the highest standing is the one refused —
     * and it would read as correct to anyone skimming it.
     */
    expect(tierAtLeast("TIER_3_PREMIUM", "TIER_3")).toBe(true);
    expect(tierAtLeast("TIER_3_PREMIUM", "TIER_1")).toBe(true);
    expect(tierAtLeast("TIER_3", "TIER_3")).toBe(true);
    expect(tierAtLeast("TIER_2", "TIER_3")).toBe(false);
  });
});

describe("Tier 3 Premium's limits", () => {
  it("allows ₦5,000,000 a day and ₦5,000,000 in one transfer", () => {
    const premium = tierLimitsFor("TIER_3_PREMIUM");
    expect(premium.daily).toBe(5_000_000);
    expect(premium.perTransaction).toBe(5_000_000);
  });

  it("has no balance ceiling", () => {
    // What `premium_vip_balance_uncapped` used to express, now a property of the tier itself.
    expect(tierLimitsFor("TIER_3_PREMIUM").balanceCap).toBe(UNLIMITED);
  });

  it("sits exactly at the licensed ceiling, not above it", () => {
    /*
     * ₦5,000,000 is `REGULATORY_TIER_CEILINGS[3]` — the licensed maximum for a fully verified
     * individual. A tier configured above its own regulatory ceiling would be unlicensed money
     * movement, found by an examiner rather than by us.
     */
    const premium = tierLimitsFor("TIER_3_PREMIUM");
    expect(premium.daily).toBe(REGULATORY_TIER_CEILINGS[3].daily);
    expect(premium.perTransaction).toBe(REGULATORY_TIER_CEILINGS[3].perTransaction);
  });

  it("is strictly more than Tier 3, which is what makes it a tier above it", () => {
    const three = tierLimitsFor("TIER_3");
    const premium = tierLimitsFor("TIER_3_PREMIUM");
    expect(premium.daily).toBeGreaterThan(three.daily);
    expect(premium.perTransaction).toBeGreaterThan(three.perTransaction);
    expect(premium.balanceCap).toBeGreaterThan(three.balanceCap);
  });

  it("is called Ultimate to customers, from one place", () => {
    // Tier 3 is already "Premium" to customers; two Premiums in one list would be unreadable.
    expect(tierLimitsFor("TIER_3_PREMIUM").label).toBe(ACCOUNT_UPGRADE_LABEL);
    expect(tierLimitsFor("TIER_3").label).toBe("Premium");
  });
});

describe("the numeric table is derived, not a second copy", () => {
  it("returns the very same objects as the tier table", () => {
    /*
     * Identity, not equality. A numeric table cannot express Premium at all, so a system holding one
     * table that can and one that cannot would answer differently depending on which a caller reached
     * for — which is the shape of the defect this work removes.
     */
    expect(TIER_LIMITS[0]).toBe(TIER_LIMITS_BY_CODE.TIER_0);
    expect(TIER_LIMITS[1]).toBe(TIER_LIMITS_BY_CODE.TIER_1);
    expect(TIER_LIMITS[2]).toBe(TIER_LIMITS_BY_CODE.TIER_2);
    expect(TIER_LIMITS[3]).toBe(TIER_LIMITS_BY_CODE.TIER_3);
  });

  it("maps provider level 3 to Tier 3 and never to Premium", () => {
    // A provider verification grants Tier 3. Premium is PulsePay's own decision on top of it.
    expect(tierCodeFromLevel(3)).toBe("TIER_3");
    expect(TIER_CODES.map((c) => tierCodeFromLevel(TIER_RANK[c]))).not.toContain("TIER_3_PREMIUM");
  });

  it("reports Premium outward as level 3, so no provider is ever sent a 4", () => {
    /*
     * `users.kyc_tier` feeds 9PSB payloads and provider comparisons. A value they have no concept of
     * does not belong in a field they are shown — which is the reason Premium is not a fourth value of
     * that column.
     */
    expect(tierLevelOf("TIER_3_PREMIUM")).toBe(3);
    expect(tierLevelOf("TIER_2")).toBe(2);
    for (const code of TIER_CODES) {
      expect(tierLevelOf(code)).toBeLessThanOrEqual(3);
      expect(tierLevelOf(code)).toBe(normalizeTier(tierLevelOf(code)));
    }
  });
});

describe("reading a stored tier code", () => {
  it("accepts every code, and forgives case and whitespace", () => {
    expect(parseTierCode("TIER_3_PREMIUM")).toBe("TIER_3_PREMIUM");
    expect(parseTierCode(" tier_2 ")).toBe("TIER_2");
  });

  it("reads an unknown or absent value as NO internal tier, never as Tier 0", () => {
    /*
     * The important direction. Null means "follow the provider tier", which is the state the account
     * was in before anybody set one. Defaulting a typo or a value from a future version to the
     * STRICTEST tier would freeze a customer's money on a data error — the same failure as an
     * unrecognised transaction status being treated as settled, in reverse.
     */
    for (const raw of [null, undefined, "", "   ", "TIER_4", "PREMIUM", "ultimate", "3"]) {
      expect(parseTierCode(raw as string | null), String(raw)).toBeNull();
    }
  });
});
