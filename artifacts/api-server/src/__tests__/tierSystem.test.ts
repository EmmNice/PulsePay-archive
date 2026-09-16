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
  TIER_VELOCITY,
  UNLIMITED,
  balanceCapFor,
  effectiveTierOf,
  limitsFor,
  normalizeTier,
  parseTierCode,
  tierAtLeast,
  tierCodeFromLevel,
  tierLevelOf,
  tierLimitsFor,
  velocityFor,
} = await import("../limits");

/** The legacy grant shape, at the only values ever issued (Godson's row in production). */
const GRANT = { dailyNgn: 5_000_000, perTxnNgn: 5_000_000, balanceUncapped: true };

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


describe("resolving the tier a customer is actually on", () => {
  it("prefers the tier PulsePay set over the tier the provider reports", () => {
    // The whole point of the column: an admin decision outranks the provider's verification level.
    expect(effectiveTierOf({ kycTier: 3, effectiveTier: "TIER_2" })).toBe("TIER_2");
    expect(effectiveTierOf({ kycTier: 2, effectiveTier: "TIER_3_PREMIUM" })).toBe("TIER_3_PREMIUM");
  });

  it("follows the provider tier when PulsePay has set none", () => {
    /*
     * This is the state of every row in production the moment the column is added, so it is the
     * behaviour that has to be unchanged. A row that omits the field entirely resolves the same way as
     * one that carries NULL — that equivalence is what lets callers adopt the column one at a time
     * instead of all at once.
     */
    expect(effectiveTierOf({ kycTier: 2, effectiveTier: null })).toBe("TIER_2");
    expect(effectiveTierOf({ kycTier: 2 })).toBe("TIER_2");
    expect(effectiveTierOf({ kycTier: 0 })).toBe("TIER_0");
  });

  it("falls back to the provider tier on an unreadable code, not to the strictest one", () => {
    /*
     * Direction matters more than the value. A typo, a half-finished migration or a code written by a
     * newer deployment must leave the customer where the provider says they are. Resolving it to
     * TIER_0 instead would freeze a fully verified customer's money on a data error.
     */
    expect(effectiveTierOf({ kycTier: 3, effectiveTier: "TIER_4" })).toBe("TIER_3");
    expect(effectiveTierOf({ kycTier: 3, effectiveTier: "" })).toBe("TIER_3");
    expect(limitsFor({ tier: 3, effectiveTier: "not a tier" })).toEqual(tierLimitsFor("TIER_3"));
  });

  it("treats no row at all as unverified", () => {
    // A missing user is not a licence to move money. Absent row ⇒ floor, absent COLUMN ⇒ provider tier.
    expect(effectiveTierOf(null)).toBe("TIER_0");
    expect(effectiveTierOf(undefined)).toBe("TIER_0");
  });
});

describe("an admin tier change is real, not cosmetic", () => {
  it("downgrades a provider-Tier-3 customer to Tier 2 limits immediately", () => {
    /*
     * The requirement in one assertion: "Tier 3 → Tier 2 must immediately enforce Tier 2
     * restrictions". `kyc_tier` still says 3 — it is the provider's fact and no provider was called —
     * and yet the limits are Tier 2's. Nothing had to be recomputed, expired or reconciled for that to
     * be true, which is why it takes effect on the very next debit.
     */
    expect(limitsFor({ tier: 3, effectiveTier: "TIER_2" })).toEqual(tierLimitsFor("TIER_2"));
  });

  it("beats a live Premium grant, so a downgrade cannot be undone by a stale row", () => {
    /*
     * THE defect that motivated the whole change, pinned from the other side.
     *
     * A customer at provider Tier 3 holding an approved grant is on ₦5,000,000. Downgrade them and the
     * grant row is still there — nothing deletes it. If the grant were consulted independently of the
     * tier, the downgrade would be undone by a row nobody looked at, and the account would keep
     * spending at ₦5m while every screen said Tier 2. It resolves to Tier 2 because the grant is gated
     * on the RESOLVED tier, not on the stored provider one.
     */
    const downgraded = limitsFor({ tier: 3, effectiveTier: "TIER_2", premiumVip: GRANT });
    expect(downgraded).toEqual(tierLimitsFor("TIER_2"));
    expect(downgraded.daily).toBe(200_000);
    expect(balanceCapFor(3, null, GRANT, "TIER_2")).toBe(tierLimitsFor("TIER_2").balanceCap);
  });

  it("promotes to Premium without the provider tier moving at all", () => {
    /*
     * The upgrade direction, and the reason Premium is not a fourth value of `kyc_tier`: this customer
     * is on ₦5,000,000 while the column 9PSB is shown still reads 2. Premium is PulsePay's decision
     * layered on the provider's, and the two facts stay separately true.
     */
    expect(limitsFor({ tier: 2, effectiveTier: "TIER_3_PREMIUM" })).toEqual(
      tierLimitsFor("TIER_3_PREMIUM"),
    );
    expect(balanceCapFor(2, null, null, "TIER_3_PREMIUM")).toBeUndefined();
  });

  it("does not let an admin tier lift a business account's ceiling, or lower it", () => {
    // A verified business is unlimited by account TYPE. The tier column must not become a way to
    // narrow that silently, nor a second place that decides it.
    for (const code of TIER_CODES) {
      expect(limitsFor({ tier: 1, effectiveTier: code, accountType: "BUSINESS" }).daily).toBe(
        UNLIMITED,
      );
    }
  });
});

describe("the grant holders the migration deliberately did not touch", () => {
  it("leaves a dormant grant dormant", () => {
    /*
     * Godson's row in production today: provider Tier 2, holding an approved ₦5,000,000 grant. The
     * grant is NOT in effect, because grants have always been gated on Tier 3. The migration promotes
     * only grants that are in effect (`kyc_tier = 3`), so his `effective_tier` stays NULL — a data
     * migration must not be the thing that raises somebody's limits.
     */
    expect(limitsFor({ tier: 2, premiumVip: GRANT })).toEqual(tierLimitsFor("TIER_2"));
  });

  it("still honours that grant if the provider later verifies them to Tier 3", () => {
    /*
     * Pinned because I got this wrong out loud and want the code to be the thing that answers it.
     *
     * I claimed the narrow migration cost dormant grant holders their automatic resume at Tier 3. It
     * does not. `limitsFor` still consults the grant for any row with no internal tier, so the day
     * 9PSB verifies Godson to Tier 3 he lands on ₦5,000,000 exactly as he would have before this
     * change. The migration's narrowness therefore costs nothing — it declines to CHANGE anybody's
     * limits, which is not the same as taking something away.
     *
     * This is also the assertion that must fail loudly when `applyPremiumVip` is finally deleted: at
     * that point the remaining grant holders need real `effective_tier` values first.
     */
    expect(limitsFor({ tier: 3, premiumVip: GRANT })).toEqual(tierLimitsFor("TIER_3_PREMIUM"));
    expect(balanceCapFor(3, null, GRANT)).toBeUndefined();
  });

  it("gives the tier and the grant the same answer, so neither can contradict the other", () => {
    /*
     * The two routes to ₦5,000,000 — a Premium tier and a legacy grant — must be indistinguishable in
     * their effect, or the migration is a behaviour change for whoever it moves. Equality across all
     * four fields including the label, because the label is what the customer is shown.
     */
    expect(limitsFor({ tier: 3, premiumVip: GRANT })).toEqual(
      limitsFor({ tier: 3, effectiveTier: "TIER_3_PREMIUM" }),
    );
  });
});


describe("the rate a tier may move money at, not just the total", () => {
  /*
   * A REGRESSION THIS WORK CAUSED AND A TEST CAUGHT.
   *
   * `limitsFor` was taught to read `effective_tier`; `velocityFor` was not. A customer promoted to Tier
   * 3 Premium therefore had a ₦5,000,000 daily ceiling and the hourly rate of their PROVIDER tier —
   * ₦100,000 at provider Tier 2, which is the ordinary case, since Premium is granted without the
   * provider tier moving at all. They would be shown ₦5,000,000 and declined on ₦200,000, citing an
   * hourly limit that appears on no screen.
   *
   * That is the identical defect `premiumVipVelocity` exists to remove, reintroduced through the other
   * of the two functions. It was found by the transition test asserting Premium may actually move
   * ₦2,500,000 — a test of what the customer can DO, which a test of the limits table alone could not
   * have caught, because the limits table was already right.
   */
  it("gives a Premium customer an hourly rate they can spend their ceiling through", () => {
    const v = velocityFor({ tier: 2, effectiveTier: "TIER_3_PREMIUM" });
    expect(v.hourlyAmount).toBe(tierLimitsFor("TIER_3_PREMIUM").daily);
    expect(v.hourlyAmount).toBe(5_000_000);
  });

  /*
   * ── A PRE-EXISTING INCONSISTENCY, PINNED RATHER THAN QUIETLY FIXED ───────────
   *
   * The general form of the invariant above — every tier's per-transaction ceiling should fit inside
   * its own hourly rate, or the tier advertises a transfer size it will always refuse — holds for
   * TIER_0, TIER_1, TIER_2 and TIER_3_PREMIUM, and FAILS for plain TIER_3, which offers ₦2,000,000 per
   * transaction at a ₦1,000,000 hourly rate. It is reachable with nothing unusual: a Tier 3 customer's
   * first transfer of the hour at ₦1,500,000 is refused VELOCITY_HOURLY_AMOUNT_EXCEEDED and told about
   * an hourly limit no screen shows them.
   *
   * This predates the tier system — `premiumVipVelocity`'s own docblock describes exactly this failure
   * and fixed it for grant holders only, leaving the tier it was granted on top of still inconsistent.
   *
   * Not fixed here on purpose. Raising `TIER_VELOCITY[3].hourlyAmount` widens a fraud gate for every
   * Tier 3 customer, which is a risk decision and not a refactor, and it is not in the scope of making
   * the tiers one system. So the test asserts what the code ACTUALLY does, including the wrong part:
   * the inconsistency becomes visible and versioned instead of latent, and whoever changes it in either
   * direction has to come here and say so.
   */
  const KNOWN_RATE_BELOW_CEILING: Partial<Record<(typeof TIER_CODES)[number], number>> = {
    TIER_3: 1_000_000,
  };

  it("lets every tier except Tier 3 move its full per-transaction ceiling in one go", () => {
    for (const code of TIER_CODES) {
      const limits = tierLimitsFor(code);
      const v = velocityFor({ tier: 0, effectiveTier: code });
      const known = KNOWN_RATE_BELOW_CEILING[code];
      if (known !== undefined) {
        // Documented gap. Asserted exactly, so closing it fails here and gets read.
        expect(v.hourlyAmount, `${code}: known gap moved`).toBe(known);
        expect(v.hourlyAmount).toBeLessThan(limits.perTransaction);
        continue;
      }
      expect(
        v.hourlyAmount,
        `${code}: hourly rate below its own per-transaction ceiling`,
      ).toBeGreaterThanOrEqual(limits.perTransaction);
    }
  });

  it("does not add a new unspendable ceiling — Premium is not a second Tier 3", () => {
    /*
     * The narrow thing this work IS responsible for. Whatever is decided about Tier 3's rate, the tier
     * introduced here must not ship with the same flaw.
     */
    expect(Object.keys(KNOWN_RATE_BELOW_CEILING)).toEqual(["TIER_3"]);
  });

  it("does not raise the transaction COUNTS with the tier", () => {
    /*
     * Deliberate asymmetry, stated so it is not "fixed". Counts bound an automated drain — a stolen
     * session emptying a wallet in forty rapid transfers — and that risk is worsened, not reduced, by
     * the customer being trusted with a larger sum.
     */
    const premium = velocityFor({ tier: 2, effectiveTier: "TIER_3_PREMIUM" });
    expect(premium.hourlyCount).toBe(TIER_VELOCITY[3].hourlyCount);
    expect(premium.dailyCount).toBe(TIER_VELOCITY[3].dailyCount);
  });

  it("drops a downgraded customer's rate as well as their ceiling", () => {
    // Half a downgrade is a bug: Tier 2 totals with a Tier 3 rate lets a burst through that the
    // ceiling would have caught only in aggregate.
    expect(velocityFor({ tier: 3, effectiveTier: "TIER_2" })).toEqual(TIER_VELOCITY[2]);
    expect(velocityFor({ tier: 3, effectiveTier: "TIER_2", premiumVip: GRANT })).toEqual(
      TIER_VELOCITY[2],
    );
  });
});
