import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(SRC, p), "utf8");
const codeOnly = (s: string) =>
  s.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, " ").replace(/^\s*\/\/.*$/gm, " ");

const ROUTES = read("routes/routes.ts");
const RECONCILER = read("kycUpgradeReconciler.ts");

describe("the simulated-tier machinery is gone, not disabled", () => {
  it("has no tier2Sandbox module left to switch back on", () => {
    expect(fs.existsSync(path.join(SRC, "kyc/tier2Sandbox.ts"))).toBe(false);
  });

  it("is referenced by no caller anywhere", () => {
    for (const [name, src] of [
      ["routes", ROUTES],
      ["reconciler", RECONCILER],
    ] as const) {
      expect(codeOnly(src), `${name} still calls it`).not.toContain("autocompleteTier2InSandbox");
    }
  });

  it("no longer writes SIMULATED anywhere a tier is decided", () => {
    expect(codeOnly(RECONCILER)).not.toContain("SIMULATED");
  });
});

describe("tier 2 asks the provider and grants nothing itself", () => {
  const tier2 = (() => {
    const at = ROUTES.indexOf('app.post("/api/kyc/nin"');
    expect(at, "the tier 2 route moved").toBeGreaterThan(-1);
    return ROUTES.slice(at, ROUTES.indexOf('app.post("/api/kyc/address"', at) + 1 || at + 40000);
  })();

  it("submits a real upgrade to the provider", () => {
    expect(tier2).toContain("PaymentService.upgradeWalletTier(");
    expect(tier2).toMatch(/tier:\s*"2"/);
  });

  it("records that the request was made, and for which tier", () => {
    expect(tier2).toMatch(/recordUpgradeRequest\(\{[^}]*tier: "2"/);
  });

  it("leaves the tier alone when the provider has not decided", () => {
    const pending = tier2.slice(tier2.indexOf("recordUpgradeRequest({ accountNumber: upgradeVa.accountNumber"));
    expect(pending.slice(0, 3000)).toMatch(/kycTier: user\.kycTier/);
    expect(pending.slice(0, 3000)).not.toMatch(/simulated: true/);
  });
});

describe("tier 3 is honest about what it grants", () => {
  const tier3 = (() => {
    const at = ROUTES.indexOf('app.post("/api/admin/kyc/review"');
    expect(at, "the tier 3 review route moved").toBeGreaterThan(-1);
    return ROUTES.slice(at, at + 12000);
  })();

  it("reads the provider's tier at the moment of approval", () => {
    expect(tier3).toContain("refreshProviderTier(");
  });

  it("records in the audit trail that the bank's limits did not move", () => {
    expect(tier3).toMatch(/providerLimitsUnchanged: true/);
    expect(tier3).toMatch(/providerTier: providerComparison\?\.providerTier/);
  });

  it("says so in the response as well, rather than only 'upgraded to Tier 3'", () => {
    expect(tier3).toMatch(/limitsUnchangedAtBank: true/);
  });

  it("still never sends a tier the provider was not asked for", () => {
    expect(tier3).not.toMatch(/upgradeWalletTier/);
  });
});

describe("tiers are sequential, and the ordering is enforced where it is granted", () => {
  const review = (() => {
    const at = ROUTES.indexOf('app.post("/api/admin/kyc/review"');
    expect(at, "the tier 3 review route moved").toBeGreaterThan(-1);
    return ROUTES.slice(at, at + 12000);
  })();

  it("refuses tier 3 while the bank has not granted tier 2", () => {
    expect(review).toContain("mayGrantTier3(");
    expect(review).toContain("TIER_ORDER_NOT_MET");
    expect(review).toContain('"KYC_TIER3_BLOCKED_BY_ORDER"');
  });

  it("leaves the application in the queue rather than rejecting it", () => {
    const blocked = review.slice(review.indexOf("if (!order.ok && !orderOverridden)"));
    expect(blocked.slice(0, 1800)).not.toMatch(/kycStatus: "REJECTED"/);
    expect(blocked.slice(0, 1800)).toContain("return;");
  });

  it("reads the bank's tier live at the point of granting", () => {
    const gate = review.indexOf("refreshProviderTier(");
    const decide = review.indexOf("mayGrantTier3(");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(decide);
  });

  it("an override is audited and requires a reason", () => {
    expect(review).toContain("OVERRIDE_NEEDS_REASON");
    expect(review).toContain('"KYC_TIER3_ORDER_OVERRIDE"');
  });

  it("records on every approval whether the ordering was respected", () => {
    const approve = review.slice(review.indexOf('"KYC_TIER3_APPROVE"'));
    expect(approve.slice(0, 900)).toContain("tierOrderRespected: order.ok");
  });

  it("fails closed, in the pure rule itself", () => {
    const helper = read("kyc/providerTier.ts");
    expect(helper).toContain("export const MIN_PROVIDER_TIER_FOR_TIER3 = 2");
    expect(codeOnly(helper)).toMatch(/if \(c\.providerTier === null\)[\s\S]{0,120}PROVIDER_TIER_UNKNOWN/);
  });

  it("the customer cannot start a tier 3 application out of order either", () => {
    const at = ROUTES.indexOf('app.post("/api/kyc/address"');
    expect(at).toBeGreaterThan(-1);
    const route = ROUTES.slice(at, at + 4000);
    expect(route).toContain("mayGrantTier3(");
    expect(route).toContain('code: "TIER_ORDER_NOT_MET"');
    expect(route).toContain('order.code === "PROVIDER_BELOW_TIER_2"');
    expect(route).not.toContain("refreshProviderTier(");
  });

  it("tells the reviewer before they press approve, not after", () => {
    expect(ROUTES).toContain("tier3Allowed: mayGrantTier3(tier).ok");
    expect(ROUTES).toContain("tier3Blocker: describeTierOrder(mayGrantTier3(tier))");
  });
});

describe("the read paths cannot promote a tier", () => {
  it("both auto-correct sites go through the gated helper", () => {
    const occurrences = codeOnly(ROUTES).match(/derivedKycTier\(/g) ?? [];
    expect(occurrences.length).toBeGreaterThanOrEqual(2);
    expect(codeOnly(ROUTES)).not.toMatch(/if \(user\.ninVerified && correctedTier < 2\)/);
  });

  it("the helper refuses anything that is not a verified identity", () => {
    const helper = read("kyc/derivedTier.ts");
    expect(helper).toContain('export const IDENTITY_VERIFIED = "VERIFIED"');
    expect(codeOnly(helper)).toMatch(/if \(row\.identityStatus !== IDENTITY_VERIFIED\) return current;/);
  });
});

describe("the gap is visible to an operator", () => {
  it("the review queue carries the bank's tier on every row", () => {
    expect(ROUTES).toMatch(/providerTier: \{/);
    expect(ROUTES).toContain("compareTiers({");
  });

  it("there is a live per-customer read that cannot change a tier", () => {
    const at = ROUTES.indexOf('"/api/admin/users/:userId/provider-tier/refresh"');
    expect(at).toBeGreaterThan(-1);
    const route = codeOnly(ROUTES.slice(at, at + 4000));
    expect(route).toContain("refreshProviderTier(");
    expect(route).toContain('"PROVIDER_TIER_REFRESH"');
    expect(route).not.toContain("update(users)");
  });
});
