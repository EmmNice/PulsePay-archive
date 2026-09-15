/**
 * A KYC tier is only ever granted by something that verified the identity.
 *
 * ## The state this file exists to prevent returning
 *
 * Production held five customers above tier 1, and the bank had verified none of them:
 *
 *   - two on tier 2 with `identity_status = 'SIMULATED'`, granted locally because the provider's
 *     upgrade queue accepts a request and then never completes it.
 *   - three on tier 3, granted by an admin approving a proof of address. No code path had ever
 *     sent `wallet_upgrade` with `tier: "3"`, so the provider had never been asked.
 *
 * Nothing compared our tier against the bank's, so a five-customer discrepancy was invisible.
 * These are source-level assertions because the property is the ABSENCE of a code path, and an
 * absence cannot be demonstrated by exercising the code.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(SRC, p), "utf8");
/** Comments state the rule; only code can break it. */
const codeOnly = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const ROUTES = read("routes/routes.ts");
const RECONCILER = read("kycUpgradeReconciler.ts");

describe("the simulated-tier machinery is gone, not disabled", () => {
  it("has no tier2Sandbox module left to switch back on", () => {
    /*
     * It was gated on an env flag, which in production was merely set to false. A flag is a
     * decision somebody can reverse without review; deleting the code is not.
     */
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
    /*
     * The Tier 1 identity path may still record it — that branch is double-gated on
     * ALLOW_TEST_MODE and a non-production environment and grants tier 1 only. What must not
     * exist is a SIMULATED write on a tier 2 or tier 3 path.
     */
    expect(codeOnly(RECONCILER)).not.toContain("SIMULATED");
  });
});

describe("tier 2 asks the provider and grants nothing itself", () => {
  /** The `POST /api/kyc/nin` handler. */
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
    /*
     * The stamp that distinguishes "we asked and they have not answered" from "nobody ever
     * asked". Without it the two are the same row, which is how the tier-3 gap hid.
     */
    expect(tier2).toMatch(/recordUpgradeRequest\(\{[^}]*tier: "2"/);
  });

  it("leaves the tier alone when the provider has not decided", () => {
    const pending = tier2.slice(tier2.indexOf("PENDING — accepted for review"));
    expect(pending.slice(0, 3000)).toMatch(/kycTier: user\.kycTier/);
    expect(pending.slice(0, 3000)).not.toMatch(/simulated: true/);
  });
});

describe("tier 3 is honest about what it grants", () => {
  const tier3 = (() => {
    const at = ROUTES.indexOf('app.post("/api/admin/kyc/review"');
    expect(at, "the tier 3 review route moved").toBeGreaterThan(-1);
    // Window widened from 9000: the review route grew when the "a 9PSB tier-3 request must
    // actually have been submitted" gate was added ahead of the grant. The assertions below are
    // unchanged — they must still all fall inside the route body.
    return ROUTES.slice(at, at + 12000);
  })();

  it("reads the provider's tier at the moment of approval", () => {
    /*
     * It cannot RAISE the provider's tier — their tier-3 request needs the full document set and
     * only the proof of address is retained. So it reads and records instead, which at least makes
     * the gap a known quantity rather than an invisible one.
     */
    expect(tier3).toContain("refreshProviderTier(");
  });

  it("records in the audit trail that the bank's limits did not move", () => {
    // "What did the bank hold when this was granted" is unanswerable later, once the mirror
    // has been refreshed again.
    expect(tier3).toMatch(/providerLimitsUnchanged: true/);
    expect(tier3).toMatch(/providerTier: providerComparison\?\.providerTier/);
  });

  it("says so in the response as well, rather than only 'upgraded to Tier 3'", () => {
    expect(tier3).toMatch(/limitsUnchangedAtBank: true/);
  });

  it("still never sends a tier the provider was not asked for", () => {
    // No fabricated document set, and no tier-3 submission pretending to have one.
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
    /*
     * The production state this closes. Tier 3 was granted on a proof of address alone, with
     * nothing consulting the bank — so customers held tier 3 here while the bank had them on
     * tier 1, having skipped the entire tier 2 verification at the institution holding the money.
     */
    expect(review).toContain("mayGrantTier3(");
    expect(review).toContain("TIER_ORDER_NOT_MET");
    expect(review).toContain('"KYC_TIER3_BLOCKED_BY_ORDER"');
  });

  it("leaves the application in the queue rather than rejecting it", () => {
    /*
     * The customer has done nothing wrong and their document is still valid. Rejecting would make
     * them resubmit an identical application and would consume the evidence they already gave.
     */
    const blocked = review.slice(review.indexOf("if (!order.ok && !orderOverridden)"));
    expect(blocked.slice(0, 1800)).not.toMatch(/kycStatus: "REJECTED"/);
    expect(blocked.slice(0, 1800)).toContain("return;");
  });

  it("reads the bank's tier live at the point of granting", () => {
    // The stored mirror is a cache. A grant must not rest on one that could be days old.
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
    /*
     * Present on the entry rather than only when violated, so "was this granted in order" is one
     * field to read instead of an absence to infer.
     */
    const approve = review.slice(review.indexOf('"KYC_TIER3_APPROVE"'));
    expect(approve.slice(0, 900)).toContain("tierOrderRespected: order.ok");
  });

  it("fails closed, in the pure rule itself", () => {
    const helper = read("kyc/providerTier.ts");
    expect(helper).toContain("export const MIN_PROVIDER_TIER_FOR_TIER3 = 2");
    // An unreadable tier must block, not pass.
    expect(codeOnly(helper)).toMatch(/if \(c\.providerTier === null\)[\s\S]{0,120}PROVIDER_TIER_UNKNOWN/);
  });

  it("the customer cannot start a tier 3 application out of order either", () => {
    /*
     * Otherwise they photograph a document and wait on a review that cannot legitimately pass. Uses
     * the stored mirror rather than a live call, because this is a customer-facing path — and fails
     * OPEN on a never-checked wallet, since the grant gate is where it must fail closed.
     */
    const at = ROUTES.indexOf('app.post("/api/kyc/address"');
    expect(at).toBeGreaterThan(-1);
    const route = ROUTES.slice(at, at + 4000);
    expect(route).toContain("mayGrantTier3(");
    expect(route).toContain('code: "TIER_ORDER_NOT_MET"');
    // Only the definite case blocks; unknown does not.
    expect(route).toContain('order.code === "PROVIDER_BELOW_TIER_2"');
    expect(route).not.toContain("refreshProviderTier(");
  });

  it("tells the reviewer before they press approve, not after", () => {
    // A control that only speaks after a refusal teaches operators to reach for the override.
    expect(ROUTES).toContain("tier3Allowed: mayGrantTier3(tier).ok");
    expect(ROUTES).toContain("tier3Blocker: describeTierOrder(mayGrantTier3(tier))");
  });
});

describe("the read paths cannot promote a tier", () => {
  it("both auto-correct sites go through the gated helper", () => {
    /*
     * They carried duplicate inline copies of `if (ninVerified && tier < 2) tier = 2`, neither
     * checking `identity_status`. On the two routes a customer hits most, that promoted a
     * SIMULATED row on sight and silently reverted any correction of one.
     */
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
    // It records the mirror and audits the read...
    expect(route).toContain("refreshProviderTier(");
    expect(route).toContain('"PROVIDER_TIER_REFRESH"');
    /*
     * ...and must never write to `users`. Asserted on the UPDATE rather than on the word
     * `kycTier`, which legitimately appears here in a `select` — the route reads our tier in
     * order to compare it.
     *
     * The rule matters because a reconciler that also promoted customers would be a second
     * promotion path to keep correct, and an automatic demotion would let one bad provider
     * response strip a customer's limits.
     */
    expect(route).not.toContain("update(users)");
  });
});
