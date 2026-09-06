/**
 * Broadband, end to end — vendable AND offerable.
 * ─────────────────────────────────────────────────────────────────────────────
 * The gap this closes: `vtpass-bills.ts` could already vend Smile and Spectranet, but the
 * customer-facing catalogue was fed exclusively by 9PSB and answered *"We do not sell data bundles
 * for SMILE yet."* So the capability existed and no customer could reach it — the app never offered
 * a plan, so no plan could be selected, so nothing could be bought.
 *
 * These tests pin the two halves that make it reachable: the catalogue produces plans in PulsePay's
 * own shape, and a plan produced that way can be resolved back to a VTpass product at purchase time
 * without an admin mapping.
 */
import { describe, it, expect, beforeEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.VTPASS_API_KEY = "test-api-key";
process.env.VTPASS_PUBLIC_KEY = "PK_test";
process.env.VTPASS_SECRET_KEY = "SK_test";
process.env.VTPASS_BASE_URL = "https://sandbox.vtpass.com";

const { isVtpassOnlyNetwork, variationToPlan, VTPASS_BROADBAND_NETWORKS } = await import(
  "../vtpassDataPlans"
);
const { resolveProduct } = await import("../../vtpass-bills");
const { invalidateVtpassCatalogue } = await import("../vtpassCatalogue");

beforeEach(() => invalidateVtpassCatalogue());

describe("only the networks 9PSB cannot serve fall through to VTpass", () => {
  it("claims Smile and Spectranet", () => {
    expect(isVtpassOnlyNetwork("smile")).toBe(true);
    expect(isVtpassOnlyNetwork("Spectranet")).toBe(true);
    expect(isVtpassOnlyNetwork("  SMILE  ")).toBe(true);
  });

  it("does NOT claim the four networks 9PSB sells", () => {
    /*
     * The important negative. 9PSB is primary for the MNOs and its catalogue is what the customer's
     * price was computed from; quietly substituting VTpass's MTN list would mean the displayed price
     * and the vending provider disagreed — the exact mismatch the price guard exists to prevent.
     * This fills a gap, it does not compete.
     */
    for (const n of ["MTN", "mtn", "Airtel", "GLO", "9mobile", "etisalat"]) {
      expect(isVtpassOnlyNetwork(n), n).toBe(false);
    }
  });

  it("claims nothing for an empty or unknown network", () => {
    expect(isVtpassOnlyNetwork("")).toBe(false);
    expect(isVtpassOnlyNetwork(null)).toBe(false);
    expect(isVtpassOnlyNetwork("starlink")).toBe(false);
  });

  it("exposes the list, so diagnostics and copy cannot drift from the logic", () => {
    expect(VTPASS_BROADBAND_NETWORKS).toEqual(["smile", "spectranet"]);
  });
});

describe("a VTpass variation becomes a PulsePay plan", () => {
  const v = (over: Partial<{ variation_code: string; name: string; variation_amount: string }> = {}) => ({
    variation_code: "smile-2gb",
    name: "Smile 2GB Bundle - 30 days",
    variation_amount: "2000.00",
    ...over,
  });

  it("uses the VTpass variation code as the planId", () => {
    /*
     * Load-bearing, not incidental. `planId` is the only thing that can complete a purchase: the
     * route sends it back, `resolveDataPlan` looks it up, and the product key becomes
     * `${network}:${planId}`. Making it the variation code is what lets the purchase resolve with no
     * admin mapping — see the resolution tests below.
     */
    expect(variationToPlan(v())!.planId).toBe("smile-2gb");
  });

  it("reads the price as a number", () => {
    expect(variationToPlan(v())!.price).toBe(2000);
  });

  it("parses the validity out of the name, because VTpass has no validity field", () => {
    const plan = variationToPlan(v())!;
    expect(plan.validity).toMatch(/30\s*days/i);
    expect(plan.days).toBe(30);
    expect(plan.bucket).toBe("monthly");
  });

  it("keeps a plan whose duration cannot be parsed rather than hiding it", () => {
    /*
     * An unparseable duration is a display imperfection. Dropping the plan would hide a bundle the
     * customer can actually buy, which is the failure this whole module exists to fix — so the
     * trade-off goes the other way.
     */
    const plan = variationToPlan(v({ name: "Smile Unlimited Freedom" }))!;
    expect(plan).toBeTruthy();
    expect(plan.days).toBeNull();
    expect(plan.validity).toBe("See plan details");
  });

  it("splits the headline from the detail, like the 9PSB path", () => {
    // Both providers pack marketing prose into one field; the same splitter keeps tiles consistent.
    const plan = variationToPlan(v())!;
    expect(plan.headline.length).toBeGreaterThan(0);
    expect(plan.label).toBe("Smile 2GB Bundle - 30 days");
  });

  it("refuses a variation with no usable price or code", () => {
    // A zero-priced or unnamed bundle is not a product; offering it would be a purchase that fails
    // after the customer has committed.
    expect(variationToPlan(v({ variation_amount: "0" }))).toBeNull();
    expect(variationToPlan(v({ variation_amount: "abc" }))).toBeNull();
    expect(variationToPlan(v({ variation_code: "  " }))).toBeNull();
  });
});

describe("a VTpass-sourced plan resolves at purchase time with no admin mapping", () => {
  it("derives the serviceID and variation from the product key", () => {
    /*
     * The other half of "offerable". Requiring an operator to hand-map every Smile bundle before any
     * of them work would ship a feature that is broken until somebody notices.
     */
    expect(resolveProduct("data", "smile:smile-2gb", {})).toEqual({
      serviceID: "smile-direct",
      variationCode: "smile-2gb",
    });
    expect(resolveProduct("data", "spectranet:spec-5gb", {})).toEqual({
      serviceID: "spectranet",
      variationCode: "spec-5gb",
    });
  });

  it("still refuses to derive one for a network 9PSB serves", () => {
    /*
     * `mtn:1001` carries a 9PSB productId, which means nothing to VTpass. Deriving a variation code
     * from it would send a request we already know is malformed — and this exact case is what caught
     * an over-broad first version of the derivation.
     */
    expect(resolveProduct("data", "mtn:1001", {})).toBeNull();
    expect(resolveProduct("data", "glo:not-a-vtpass-code", {})).toBeNull();
  });

  it("lets an explicit mapping override the derivation", () => {
    // An operator's decision still wins, for the case where VTpass renames a code.
    expect(
      resolveProduct("data", "smile:smile-2gb", { data: { "smile:smile-2gb": "smile-direct:smile-2gb-v2" } }),
    ).toEqual({ serviceID: "smile-direct", variationCode: "smile-2gb-v2" });
  });

  it("refuses to derive anything when the stored map is unreadable", () => {
    /*
     * A corrupt map is an operator error, and the rule is that it disables this provider rather than
     * being half-guessed at. Broadband does not need the map, so without this flag it would have
     * quietly kept vending through a configuration nobody could read — which is how a corrupt map
     * stops being noticed.
     */
    expect(resolveProduct("data", "smile:smile-2gb", {}, /* mapReadable */ false)).toBeNull();
  });

  it("refuses a product key with no variation half", () => {
    expect(resolveProduct("data", "smile", {})).toBeNull();
    expect(resolveProduct("data", "smile:", {})).toBeNull();
  });
});
