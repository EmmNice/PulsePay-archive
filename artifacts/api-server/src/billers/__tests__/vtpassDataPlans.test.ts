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
    const plan = variationToPlan(v({ name: "Smile Unlimited Freedom" }))!;
    expect(plan).toBeTruthy();
    expect(plan.days).toBeNull();
    expect(plan.validity).toBe("See plan details");
  });

  it("splits the headline from the detail, like the 9PSB path", () => {
    const plan = variationToPlan(v())!;
    expect(plan.headline.length).toBeGreaterThan(0);
    expect(plan.label).toBe("Smile 2GB Bundle - 30 days");
  });

  it("refuses a variation with no usable price or code", () => {
    expect(variationToPlan(v({ variation_amount: "0" }))).toBeNull();
    expect(variationToPlan(v({ variation_amount: "abc" }))).toBeNull();
    expect(variationToPlan(v({ variation_code: "  " }))).toBeNull();
  });
});

describe("a VTpass-sourced plan resolves at purchase time with no admin mapping", () => {
  it("derives the serviceID and variation from the product key", () => {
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
    expect(resolveProduct("data", "mtn:1001", {})).toBeNull();
    expect(resolveProduct("data", "glo:not-a-vtpass-code", {})).toBeNull();
  });

  it("lets an explicit mapping override the derivation", () => {
    expect(
      resolveProduct("data", "smile:smile-2gb", { data: { "smile:smile-2gb": "smile-direct:smile-2gb-v2" } }),
    ).toEqual({ serviceID: "smile-direct", variationCode: "smile-2gb-v2" });
  });

  it("refuses to derive anything when the stored map is unreadable", () => {
    expect(resolveProduct("data", "smile:smile-2gb", {}, false)).toBeNull();
  });

  it("refuses a product key with no variation half", () => {
    expect(resolveProduct("data", "smile", {})).toBeNull();
    expect(resolveProduct("data", "smile:", {})).toBeNull();
  });
});
