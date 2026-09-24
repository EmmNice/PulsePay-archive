import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { TIER_LIMITS, ACCOUNT_UPGRADE_LABEL, PREMIUM_VIP_LABEL, REGULATORY_TIER_CEILINGS, validateTierLimit } =
  await import("../limits.js");

const TIER_NAMES: Record<number, string> = {
  0: "Basic",
  1: "Standard",
  2: "Pro",
  3: "Premium",
};

function read(...parts: string[]): string {
  return readFileSync(join(__dirname, "..", ...parts), "utf8");
}
function readRepo(...parts: string[]): string {
  return readFileSync(join(__dirname, "..", "..", "..", ...parts), "utf8");
}

describe("the server is the name of record", () => {
  it.each([0, 1, 2, 3])("tier %i is named as agreed", (tier) => {
    expect(TIER_LIMITS[tier as 0 | 1 | 2 | 3].label).toBe(TIER_NAMES[tier]);
  });

  it("the account upgrade is Ultimate, and is not a tier", () => {
    expect(ACCOUNT_UPGRADE_LABEL).toBe("Ultimate");
    for (const name of Object.values(TIER_NAMES)) {
      expect(ACCOUNT_UPGRADE_LABEL).not.toBe(name);
    }
  });

  it("the old constant name still resolves, so no import prints the old word", () => {
    expect(PREMIUM_VIP_LABEL).toBe(ACCOUNT_UPGRADE_LABEL);
  });
});

describe("every client agrees with it", () => {
  it("the mobile display map uses the same names", () => {
    const kyc = readRepo("pulsepay-mobile", "lib", "kyc.ts");
    for (const name of Object.values(TIER_NAMES)) {
      expect(kyc, `mobile is missing "${name}"`).toContain(`'${name}'`);
    }
  });

  it("the mobile tier-2 daily limit no longer disagrees with the server", () => {
    const kyc = readRepo("pulsepay-mobile", "lib", "kyc.ts");
    expect(kyc).toContain("2: { label: 'Pro', perTransaction: 100_000, daily: 200_000");
    expect(TIER_LIMITS[2].daily).toBe(200_000);
  });

  it("neither web page keeps its own vocabulary", () => {
    const profile = readRepo("pulsepay-web", "src", "pages", "Profile.tsx");
    const account = readRepo("pulsepay-web", "src", "pages", "Account.tsx");

    for (const stale of ["BVN Verified", "Full KYC", "Unverified"]) {
      expect(profile, `Profile.tsx still says "${stale}"`).not.toContain(`label: "${stale}"`);
    }
    for (const [page, src] of [["Profile.tsx", profile], ["Account.tsx", account]] as const) {
      expect(src, `${page} must delegate to the shared helper`).toContain("accountStanding");
      expect(src, `${page} must not keep its own tier vocabulary`).not.toMatch(/label:\s*"(Standard|Pro|Premium)"/);
    }

    const helper = readRepo("pulsepay-web", "src", "lib", "accountTier.ts");
    expect(helper).toContain('1: "Standard"');
    expect(helper).toContain('2: "Pro"');
    expect(helper).toContain('3: "Premium"');
    expect(helper).toContain('ULTIMATE_LABEL = "Ultimate"');
    expect(helper).toContain("effectiveLimits");
  });

  it("the assistant uses them too, so Fin and the screen cannot disagree", () => {
    const prompt = read("ai", "prompts", "general.ts");
    expect(prompt).toContain("Tier 1 — Standard");
    expect(prompt).toContain('"Tier 2 — Pro"');
    expect(prompt).toContain('"Tier 3 — Premium"');
  });
});

describe("no retired name survives in customer-facing copy", () => {
  function strings(source: string): string {
    return source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
  }

  it.each([
    ["api-server limits", () => strings(read("limits.ts"))],
    ["api-server routes", () => strings(read("routes", "routes.ts"))],
    ["api-server email", () => strings(read("email.ts"))],
    ["limit upgrade", () => strings(read("limitUpgrade.ts"))],
    ["mobile kyc", () => strings(readRepo("pulsepay-mobile", "lib", "kyc.ts"))],
    ["mobile limit upgrade", () => strings(readRepo("pulsepay-mobile", "app", "limit-upgrade.tsx"))],
  ])("%s has dropped the old wallet names and Premium VIP", (_name, load) => {
    const src = load();
    for (const retired of [
      "Verified Wallet",
      "Premium Wallet",
      "Ultimate Wallet",
      "Basic Profile",
      "Premium VIP",
      "Pro Tier",
    ]) {
      expect(src, `still says "${retired}"`).not.toContain(retired);
    }
  });

  it("Tier 3 — Premium is enforced at ₦2,000,000 a day, not at the ₦5,000,000 ceiling", () => {
    expect(TIER_LIMITS[3].daily).toBe(2_000_000);
    expect(TIER_LIMITS[3].perTransaction).toBe(2_000_000);
    expect(REGULATORY_TIER_CEILINGS[3].daily).toBe(5_000_000);
    expect(TIER_LIMITS[3].daily).toBeLessThan(REGULATORY_TIER_CEILINGS[3].daily);

    expect(validateTierLimit(3, "daily", 5_000_001).ok).toBe(false);
    expect(validateTierLimit(3, "daily", 5_000_000).ok).toBe(true);
  });

  it("does not confuse the KYC tier with the FEE tier of the same word", () => {
    const pricing = read("pricing.ts");
    expect(pricing).toContain("tierLabel");
    expect(TIER_LIMITS[1].label).toBe("Standard");
  });
});
