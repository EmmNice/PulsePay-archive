import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  ACCOUNT_UPGRADE_LABEL,
  BUSINESS_LIMITS,
  MIN_TIER_FOR_UPGRADE,
  PREMIUM_VIP_GRANT,
  PREMIUM_VIP_LABEL,
  effectiveLimitsPayload,
  REGULATORY_TIER_CEILINGS,
  TIER_LIMITS,
  TIER_VELOCITY,
  applyPremiumVip,
  balanceCapFor,
  evaluateSpend,
  limitsFor,
  premiumVipGrantFrom,
  premiumVipVelocity,
} = await import("../limits");

const GRANT = { dailyNgn: 5_000_000, perTxnNgn: 5_000_000, balanceUncapped: true };

describe("what a grant changes", () => {
  it("raises a Tier 3 customer to the licensed ceiling", () => {
    const limits = limitsFor({ tier: 3, premiumVip: GRANT });
    expect(limits.daily).toBe(5_000_000);
    expect(limits.perTransaction).toBe(5_000_000);
    expect(limits.label).toBe(PREMIUM_VIP_LABEL);
  });

  it("removes the balance ceiling", () => {
    expect(balanceCapFor(3, "INDIVIDUAL", GRANT)).toBeUndefined();
    expect(balanceCapFor(3, "INDIVIDUAL", null)).toBe(TIER_LIMITS[3].balanceCap);
  });

  it("is labelled as an entitlement, not as a tier", () => {
    expect(PREMIUM_VIP_LABEL).not.toBe(TIER_LIMITS[2].label);
    expect(PREMIUM_VIP_LABEL).not.toBe(TIER_LIMITS[3].label);
  });
});

describe("the three rules that stop this being abusable", () => {
  it("does nothing below Tier 3, even with a grant stored", () => {
    for (const tier of [0, 1, 2] as const) {
      expect(limitsFor({ tier, premiumVip: GRANT })).toEqual(TIER_LIMITS[tier]);
    }
  });

  it("clamps to the regulatory ceiling, whatever the column says", () => {
    const absurd = limitsFor({ tier: 3, premiumVip: { dailyNgn: 999_000_000, perTxnNgn: 999_000_000 } });
    expect(absurd.daily).toBe(REGULATORY_TIER_CEILINGS[3].daily);
    expect(absurd.perTransaction).toBe(REGULATORY_TIER_CEILINGS[3].perTransaction);
  });

  it("only ever RAISES — a grant cannot be used to restrict somebody", () => {
    const lowered = limitsFor({ tier: 3, premiumVip: { dailyNgn: 1_000, perTxnNgn: 1_000 } });
    expect(lowered.daily).toBe(TIER_LIMITS[3].daily);
    expect(lowered.perTransaction).toBe(TIER_LIMITS[3].perTransaction);
  });

  it("returns the shared table object when nothing changes, so the common path allocates nothing", () => {
    expect(applyPremiumVip(TIER_LIMITS[3], 3, null)).toBe(TIER_LIMITS[3]);
    expect(applyPremiumVip(TIER_LIMITS[3], 3, { dailyNgn: 0, perTxnNgn: null })).toBe(TIER_LIMITS[3]);
  });

  it("leaves a BUSINESS account alone — it is already unlimited", () => {
    expect(limitsFor({ tier: 3, accountType: "BUSINESS", premiumVip: GRANT })).toBe(BUSINESS_LIMITS);
  });
});

describe("reading the grant off a database row", () => {
  it("treats an ungranted row as no grant", () => {
    expect(
      premiumVipGrantFrom({
        premiumVipDailyNgn: null,
        premiumVipPerTxnNgn: null,
        premiumVipBalanceUncapped: false,
      }),
    ).toBeNull();
  });

  it("parses numeric columns, which pg returns as strings", () => {
    const grant = premiumVipGrantFrom({
      premiumVipDailyNgn: "5000000.00",
      premiumVipPerTxnNgn: "5000000.00",
      premiumVipBalanceUncapped: true,
    });
    expect(grant).toEqual({ dailyNgn: 5_000_000, perTxnNgn: 5_000_000, balanceUncapped: true });
  });

  it("counts an uncapped balance alone as a grant", () => {
    expect(
      premiumVipGrantFrom({
        premiumVipDailyNgn: null,
        premiumVipPerTxnNgn: null,
        premiumVipBalanceUncapped: true,
      }),
    ).toEqual({ dailyNgn: null, perTxnNgn: null, balanceUncapped: true });
  });
});

describe("the decision that actually gates a payment", () => {
  const base = {
    amount: 3_000_000,
    spent: 0,
    hourly: { count: 1, amount: 0 },
    dailyCount: 1,
  };

  it("refuses ₦3m at Tier 3 without a grant", () => {
    const rejection = evaluateSpend({ tier: 3, ...base });
    expect(rejection).not.toBeNull();
  });

  it("allows it with a grant", () => {
    expect(evaluateSpend({ tier: 3, premiumVip: GRANT, ...base })).toBeNull();
  });

  it("still refuses beyond the licensed ceiling", () => {
    const rejection = evaluateSpend({ tier: 3, premiumVip: GRANT, ...base, amount: 6_000_000 });
    expect(rejection).not.toBeNull();
  });

  it("a grant does not lift a restriction", () => {
    expect(
      evaluateSpend({ tier: 3, premiumVip: GRANT, ...base, pndRestrictedAt: new Date() }),
    ).not.toBeNull();
    expect(
      evaluateSpend({ tier: 3, premiumVip: GRANT, ...base, isManuallyLocked: true }),
    ).not.toBeNull();
  });
});

describe("what approval grants matches the licence", () => {
  it("grants exactly the Tier 3 regulatory ceiling, not an invented number", () => {
    expect(PREMIUM_VIP_GRANT.dailyNgn).toBe(REGULATORY_TIER_CEILINGS[3].daily);
    expect(PREMIUM_VIP_GRANT.perTxnNgn).toBe(REGULATORY_TIER_CEILINGS[3].perTransaction);
    expect(PREMIUM_VIP_GRANT.balanceUncapped).toBe(true);
  });

  it("gates on Tier 3", () => {
    expect(MIN_TIER_FOR_UPGRADE).toBe(3);
  });
});

describe("the override is applied in BOTH places a limit is checked", () => {
  const read = (p: string) => readFileSync(join(__dirname, "..", p), "utf8");

  it("the binding in-transaction check selects and applies the grant", () => {
    const src = read("limits.ts");
    const at = src.indexOf("export async function assertSpendWithinLimits");
    expect(at).toBeGreaterThan(-1);
    const end = src.indexOf("\nexport ", at + 1);
    const body = src.slice(at, end > at ? end : undefined);
    expect(body).toContain("premiumVipDailyNgn: users.premiumVipDailyNgn");
    expect(body).toContain("premiumVipBalanceUncapped: users.premiumVipBalanceUncapped");
    expect(body).toContain("premiumVip: userRow ? premiumVipGrantFrom(userRow) : null");
  });

  it("the pre-flight middleware selects and applies the same grant", () => {
    const src = read("kyc.ts");
    const at = src.indexOf("export const enforceKycLimits");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 6000);
    expect(body).toContain("premiumVipDailyNgn: users.premiumVipDailyNgn");
    expect(body).toContain("premiumVip: userRow ? premiumVipGrantFrom(userRow) : null");
  });

  it("the credit path resolves the grant too, so an uncapped balance is real", () => {
    const src = read("limits.ts");
    const at = src.indexOf("export async function balanceCapForWallet");
    const body = src.slice(at, at + 1200);
    expect(body).toContain("premiumVipBalanceUncapped: users.premiumVipBalanceUncapped");
    expect(body).toContain("premiumVipGrantFrom(row)");
  });

  it("does NOT write the global bank_controls velocity keys", () => {
    const code = read("limitUpgrade.ts")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toContain("max_daily_transfer_ngn");
    expect(code).not.toContain("bankControls");
  });

  it("raises the hourly velocity with the grant, or the ceiling is unusable", () => {
    const base = TIER_VELOCITY[3];
    const raised = premiumVipVelocity(base, GRANT);
    expect(raised.hourlyAmount).toBe(5_000_000);
    expect(raised.hourlyCount).toBe(base.hourlyCount);
    expect(raised.dailyCount).toBe(base.dailyCount);
  });

  it("the velocity raise is also clamped to the licence and never lowers", () => {
    expect(premiumVipVelocity(TIER_VELOCITY[3], { dailyNgn: 99_000_000 }).hourlyAmount).toBe(
      REGULATORY_TIER_CEILINGS[3].daily,
    );
    expect(premiumVipVelocity(TIER_VELOCITY[3], { dailyNgn: 10 })).toBe(TIER_VELOCITY[3]);
    expect(premiumVipVelocity(TIER_VELOCITY[3], null)).toBe(TIER_VELOCITY[3]);
  });
});

describe("the limit-upgrade screen agrees with the money path", () => {
  const routes = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^[ \t]*\/\/.*$/gm, " ");

  const demotedWithGrant = {
    kycTier: 2,
    accountType: "INDIVIDUAL",
    premiumVipDailyNgn: "5000000.00",
    premiumVipPerTxnNgn: "5000000.00",
    premiumVipBalanceUncapped: true,
  };

  it("does not call a demoted customer Ultimate", () => {
    const effective = effectiveLimitsPayload(demotedWithGrant);
    expect(effective.label).not.toBe(ACCOUNT_UPGRADE_LABEL);
    expect(effective.daily).toBe(TIER_LIMITS[2].daily);
    expect(effective.balanceCap).not.toBeNull();
  });

  it("still calls the same customer Ultimate once they are Tier 3 again", () => {
    const effective = effectiveLimitsPayload({ ...demotedWithGrant, kycTier: 3 });
    expect(effective.label).toBe(ACCOUNT_UPGRADE_LABEL);
    expect(effective.daily).toBe(5_000_000);
    expect(effective.balanceCap).toBeNull();
  });

  it("derives `granted` from the effective label, not from the stored stamp", () => {
    expect(routes).toMatch(
      /grantInEffect\s*=\s*grantStamped\s*&&\s*effective\.label\s*===\s*ACCOUNT_UPGRADE_LABEL/,
    );
    expect(routes).not.toMatch(/granted:\s*!!user\.premiumVipGrantedAt/);
  });

  it("reports the EFFECTIVE daily limit, never the stored grant column", () => {
    expect(routes).toMatch(/grantedDailyNgn:\s*grantInEffect\s*\?\s*effective\.daily\s*:\s*null/);
    expect(routes).not.toMatch(
      /grantedDailyNgn:\s*user\.premiumVipDailyNgn\s*\?\s*Number\(user\.premiumVipDailyNgn\)/,
    );
  });

  it("tells a dormant-grant customer that it is paused, not that they must apply", () => {
    expect(routes).toContain("grantDormant");
    expect(routes).toMatch(/limits are paused because this account is currently Tier/);
    expect(routes).toMatch(/resume automatically once Tier 3 verification is complete/);
  });

  it("does not offer the application form to somebody whose grant is already in effect", () => {
    expect(routes).toMatch(/eligible:\s*tier\s*>=\s*MIN_TIER_FOR_UPGRADE\s*&&\s*!grantInEffect/);
  });
});
