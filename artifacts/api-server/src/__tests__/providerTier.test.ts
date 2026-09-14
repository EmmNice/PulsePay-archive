/**
 * Comparing the tier we grant against the tier the bank has verified.
 *
 * The production state that motivated this: three customers on tier 3 that no `wallet_upgrade`
 * call had ever been made for, and two on a locally granted tier 2, while the bank reported tier
 * 1 for all five. `wallet_enquiry` had been returning the real answer on every call the whole
 * time; nothing compared it.
 */
import { describe, it, expect } from "vitest";

// The module owns the mirror as well as the comparison, so importing it pulls in `db`.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  parseProviderTier,
  compareTiers,
  describeTierComparison,
  tierNeedsAttention,
  mayGrantTier3,
  describeTierOrder,
} = await import("../kyc/providerTier");

const CHECKED = new Date("2026-09-14T10:00:00.000Z");

describe("parseProviderTier", () => {
  it("reads what wallet_enquiry returns", () => {
    // Their `data.tier` is the string "1".
    expect(parseProviderTier("1")).toBe(1);
    expect(parseProviderTier("2")).toBe(2);
    expect(parseProviderTier("3")).toBe(3);
  });

  it("reads the other vocabulary they use in the upgrade webhook", () => {
    // "Account upgraded to tier2".
    expect(parseProviderTier("tier2")).toBe(2);
    expect(parseProviderTier("TIER3")).toBe(3);
  });

  it("tolerates whitespace", () => {
    expect(parseProviderTier("  2 ")).toBe(2);
    expect(parseProviderTier("tier 2")).toBe(2);
  });

  it("returns null rather than guessing", () => {
    /*
     * A mis-parsed tier would be reported as a discrepancy that does not exist, and would send
     * somebody to the bank about nothing.
     */
    for (const bad of ["", "   ", null, undefined, "unknown", "0", "4", "tier22", "2a", "premium"]) {
      expect(parseProviderTier(bad as any), `parsed ${JSON.stringify(bad)}`).toBeNull();
    }
  });
});

describe("the gap that was invisible", () => {
  it("reports tier 3 here against tier 1 at the bank as ahead", () => {
    const c = compareTiers({ ourTier: 3, providerRaw: "1", checkedAt: CHECKED });
    expect(c.state).toBe("ahead");
    expect(c.ourTier).toBe(3);
    expect(c.providerTier).toBe(1);
    expect(tierNeedsAttention(c)).toBe(true);
  });

  it("says whose limits actually apply", () => {
    /*
     * The part an operator has to understand: our tier controls what we allow, but money moving
     * through the account is subject to the bank's caps, not ours.
     */
    const said = describeTierComparison(compareTiers({ ourTier: 3, providerRaw: "1", checkedAt: CHECKED }));
    expect(said).toContain("tier 1");
    expect(said).toContain("tier 3");
    expect(said).toMatch(/bank's own limits are what apply/i);
  });

  it("reports a genuine match as a match", () => {
    const c = compareTiers({ ourTier: 2, providerRaw: "2", checkedAt: CHECKED });
    expect(c.state).toBe("match");
    expect(tierNeedsAttention(c)).toBe(false);
  });

  it("reports the bank being ahead of us as behind, and does not treat it as a risk", () => {
    /*
     * Not a compliance problem — the customer is simply being held to lower limits than they
     * qualify for. Worth seeing, not worth paging anybody.
     */
    const c = compareTiers({ ourTier: 1, providerRaw: "2", checkedAt: CHECKED });
    expect(c.state).toBe("behind");
    expect(tierNeedsAttention(c)).toBe(false);
    expect(describeTierComparison(c)).toMatch(/lower limits than they qualify for/i);
  });
});

describe("absence of an answer is not an answer", () => {
  it("distinguishes never-asked from they-said-nothing", () => {
    /*
     * Only one of these is a question for the bank. Collapsing them would send an operator to
     * chase the wrong party.
     */
    const never = compareTiers({ ourTier: 3, providerRaw: null, checkedAt: null });
    expect(never.state).toBe("unchecked");
    expect(describeTierComparison(never)).toMatch(/has not been read yet/i);

    const said = compareTiers({ ourTier: 3, providerRaw: "", checkedAt: CHECKED });
    expect(said.state).toBe("unreadable");
  });

  it("treats an unreadable answer as needing attention", () => {
    // We are granting a tier and cannot confirm what the bank holds. That is not a pass.
    const c = compareTiers({ ourTier: 3, providerRaw: "banana", checkedAt: CHECKED });
    expect(c.state).toBe("unreadable");
    expect(tierNeedsAttention(c)).toBe(true);
    expect(describeTierComparison(c)).toContain("banana");
  });

  it("keeps the raw answer for the audit record", () => {
    // The admin screen and the compliance trail both need what was actually said.
    expect(compareTiers({ ourTier: 3, providerRaw: "tier1", checkedAt: CHECKED }).providerRaw).toBe(
      "tier1",
    );
  });
});

describe("a missing tier here is still comparable", () => {
  it("treats a null local tier as 0 rather than throwing", () => {
    const c = compareTiers({ ourTier: null, providerRaw: "1", checkedAt: CHECKED });
    expect(c.ourTier).toBe(0);
    expect(c.state).toBe("behind");
  });
});

describe("tiers are sequential", () => {
  const at = (providerRaw: string | null, checkedAt: Date | null = CHECKED) =>
    mayGrantTier3(compareTiers({ ourTier: 2, providerRaw, checkedAt }));

  it("refuses tier 3 while the bank still has the wallet on tier 1", () => {
    /*
     * The production state. Three customers held tier 3 here while the bank had them on tier 1 —
     * so they had not merely skipped a step, they had skipped the entire tier 2 verification at the
     * institution that holds the money.
     */
    const v = at("1");
    expect(v.ok).toBe(false);
    expect(v.ok === false && v.code).toBe("PROVIDER_BELOW_TIER_2");
    expect(v.providerTier).toBe(1);
  });

  it("allows tier 3 once the bank has granted tier 2", () => {
    const v = at("2");
    expect(v.ok).toBe(true);
    expect(v.providerTier).toBe(2);
  });

  it("allows it when the bank is already at tier 3", () => {
    // Not an error — the bank being ahead is a customer being under-served, not a risk.
    expect(at("3").ok).toBe(true);
  });

  it("accepts the bank's other vocabulary for the same fact", () => {
    // Their upgrade webhook says "tier2" where wallet_enquiry says "2".
    expect(at("tier2").ok).toBe(true);
    expect(at("tier1").ok).toBe(false);
  });

  it("fails closed when the bank's tier cannot be read", () => {
    /*
     * Treating "we could not ask" as permission would turn a provider outage into a route for
     * granting the highest tier we offer. That is the wrong direction to be wrong in.
     */
    for (const [raw, checked] of [
      [null, null],
      ["", CHECKED],
      ["banana", CHECKED],
      ["0", CHECKED],
    ] as Array<[string | null, Date | null]>) {
      const v = at(raw, checked);
      expect(v.ok, `allowed tier 3 on providerRaw=${JSON.stringify(raw)}`).toBe(false);
      expect(v.ok === false && v.code).toBe("PROVIDER_TIER_UNKNOWN");
    }
  });

  it("explains the ordering rather than only refusing", () => {
    const said = describeTierOrder(at("1"));
    expect(said).toContain("tier 1");
    expect(said).toMatch(/sequential/i);
    expect(said).toMatch(/before tier 3/i);
  });

  it("names re-checking as the next step when the tier is unreadable", () => {
    expect(describeTierOrder(at(null, null))).toMatch(/re-check/i);
  });
});
