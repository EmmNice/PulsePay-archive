import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getDataPlans = vi.fn(async () => {
  throw new Error("9PSB VAS: dataPlans request failed");
});
const getPhoneNetwork = vi.fn(async () => "Airtel");

let vasEnabled = true;
vi.mock("../psb-vas", () => ({
  get psbVasEnabled() { return vasEnabled; },
  vasSandboxMode: false,
  getDataPlans: (...a: unknown[]) => getDataPlans(...(a as [])),
  getPhoneNetwork: (...a: unknown[]) => getPhoneNetwork(...(a as [])),
}));

type BundleItem = { biller_code: string; item_code: string; biller_name: string; amount: number };

const AIRTEL_BUNDLES: BundleItem[] = [
  { biller_code: "BIL110", item_code: "MD624", biller_name: "AIRTEL 500MB 1 day", amount: 300 },
  { biller_code: "BIL110", item_code: "MD626", biller_name: "AIRTEL 1GB 7 days", amount: 500 },
  { biller_code: "BIL110", item_code: "MD630", biller_name: "AIRTEL 3GB 30 days", amount: 1500 },
];
const MTN_BUNDLES: BundleItem[] = [
  { biller_code: "BIL108", item_code: "MD104", biller_name: "MTN 1GB 30 days", amount: 1000 },
];

let flwEnabled = true;
let bundleItems: BundleItem[] = [...AIRTEL_BUNDLES];
const getDataBundleItems = vi.fn(async () => bundleItems);

vi.mock("../flutterwave", () => ({
  get flutterwaveEnabled() { return flwEnabled; },
  getDataBundleItems: () => getDataBundleItems(),
}));
vi.mock("../providerDiag", () => ({ recordProviderFailure: vi.fn() }));

const { getDataPlanCatalogue, resetDataPlanCache, resolveDataPlan } = await import("../dataPlans.js");
const { FLW_PLAN_TAG } = await import("../billers/flutterwavePlanTag.js");

const PHONE = "08031234567";
const ORIGINAL_PROVIDER_BILLS = process.env.PROVIDER_BILLS;
const ORIGINAL_BILL_PROVIDER = process.env.BILL_PROVIDER;

beforeEach(() => {
  process.env.PROVIDER_BILLS = "psb,flutterwave";
  delete process.env.BILL_PROVIDER;
  vasEnabled = true;
  flwEnabled = true;
  bundleItems = [...AIRTEL_BUNDLES];
  resetDataPlanCache();
  getDataPlans.mockClear();
  getPhoneNetwork.mockClear();
  getDataBundleItems.mockClear();
  getPhoneNetwork.mockImplementation(async () => "Airtel");
  getDataBundleItems.mockImplementation(async () => bundleItems);
});

afterEach(() => {
  if (ORIGINAL_PROVIDER_BILLS === undefined) delete process.env.PROVIDER_BILLS;
  else process.env.PROVIDER_BILLS = ORIGINAL_PROVIDER_BILLS;
  if (ORIGINAL_BILL_PROVIDER === undefined) delete process.env.BILL_PROVIDER;
  else process.env.BILL_PROVIDER = ORIGINAL_BILL_PROVIDER;
});

describe("when 9PSB is unavailable for new vends", () => {
  it("uses Flutterwave directly when the reference-era gate disables 9PSB", async () => {
    vasEnabled = false;
    bundleItems = [...MTN_BUNDLES];
    const c = await getDataPlanCatalogue("08031234567");
    expect(c.available).toBe(true);
    expect(c.plans).toHaveLength(1);
    expect(getDataPlans).not.toHaveBeenCalled();
    expect(getDataBundleItems).toHaveBeenCalled();
  });

  it("does not advertise Flutterwave plans when Flutterwave is absent from the vend chain", async () => {
    process.env.PROVIDER_BILLS = "psb";
    vasEnabled = false;

    const c = await getDataPlanCatalogue("08031234567");

    expect(c.available).toBe(false);
    expect(c.plans).toEqual([]);
    expect(getDataPlans).not.toHaveBeenCalled();
    expect(getDataBundleItems).not.toHaveBeenCalled();
  });

  it("does not advertise Flutterwave plans when Flutterwave has no credentials", async () => {
    vasEnabled = false;
    flwEnabled = false;
    const c = await getDataPlanCatalogue("08031234567");
    expect(c.available).toBe(false);
    expect(getDataBundleItems).not.toHaveBeenCalled();
  });
});

describe("when 9PSB's catalogue call throws", () => {
  it("serves Flutterwave's bundles instead of going dark", async () => {
    const c = await getDataPlanCatalogue(PHONE);
    expect(c.available).toBe(true);
    expect(c.plans.length).toBe(3);
    expect(getDataPlans).toHaveBeenCalled();
  });

  it("prices them from Flutterwave, since Flutterwave is what will vend them", async () => {
    const c = await getDataPlanCatalogue(PHONE);
    expect(c.plans.map((p) => p.price)).toEqual([300, 500, 1500]);
  });

  it("tags every plan id, so the vend cannot be misrouted to 9PSB", async () => {
    const c = await getDataPlanCatalogue(PHONE);
    for (const p of c.plans) {
      expect(p.planId.startsWith(FLW_PLAN_TAG), p.planId).toBe(true);
    }
    expect(c.plans.map((p) => p.planId)).toContain("flw:BIL110:MD626");
  });

  it("keeps the tag out of anything the customer reads", async () => {
    const c = await getDataPlanCatalogue(PHONE);
    for (const p of c.plans) {
      expect(p.headline).not.toContain(FLW_PLAN_TAG);
      expect(p.size).not.toContain(FLW_PLAN_TAG);
      expect(p.validity).not.toContain(FLW_PLAN_TAG);
    }
  });

  it("still parses validity and buckets, so the filters are not empty", async () => {
    const c = await getDataPlanCatalogue(PHONE);
    const weekly = c.plans.find((p) => p.planId === "flw:BIL110:MD626");
    expect(weekly?.days).toBe(7);
    expect(weekly?.bucket).toBe("weekly");
    expect(c.buckets.length).toBeGreaterThan(0);
  });

  it("resolves a tagged plan back to its real price for the debit", async () => {
    const r = await resolveDataPlan(PHONE, "flw:BIL110:MD626");
    expect(r).toHaveProperty("plan");
    expect((r as { plan: { price: number } }).plan.price).toBe(500);
  });

  it("refuses a plan id the fallback catalogue does not contain", async () => {
    expect(await resolveDataPlan(PHONE, "MD626")).toHaveProperty("error");
    expect(await resolveDataPlan(PHONE, "flw:BIL110:invented")).toHaveProperty("error");
  });
});

describe("which network to ask Flutterwave about", () => {
  it("prefers 9PSB's authoritative answer", async () => {
    getPhoneNetwork.mockImplementation(async () => "Airtel");
    bundleItems = [...AIRTEL_BUNDLES, ...MTN_BUNDLES];
    const c = await getDataPlanCatalogue(PHONE);
    expect(c.plans.every((p) => p.planId.startsWith("flw:BIL110:"))).toBe(true);
  });

  it("falls back to the dialling prefix only when 9PSB cannot say", async () => {
    getPhoneNetwork.mockImplementation(async () => {
      throw new Error("9PSB VAS: network lookup failed");
    });
    const c = await getDataPlanCatalogue("08031234567");
    expect(getDataBundleItems).toHaveBeenCalled();
    // Only Airtel bundles exist; the MTN prefix finds none, so nothing is invented.
    expect(c.available).toBe(false);
  });

  it("reports unavailable rather than inventing a network for an unrecognisable number", async () => {
    getPhoneNetwork.mockImplementation(async () => "");
    const c = await getDataPlanCatalogue("07000000000");
    expect(c.available).toBe(false);
    expect(getDataBundleItems).not.toHaveBeenCalled();
  });

  it("never asks the mobile-data fallback about a broadband ISP", async () => {
    getPhoneNetwork.mockImplementation(async () => "Smile");
    const c = await getDataPlanCatalogue(PHONE);
    expect(c.available).toBe(false);
    expect(getDataBundleItems).not.toHaveBeenCalled();
  });
});

describe("the fallback does not fabricate a catalogue", () => {
  it("stays unavailable when Flutterwave has nothing either", async () => {
    getPhoneNetwork.mockImplementation(async () => "Glo");
    const c = await getDataPlanCatalogue(PHONE);
    expect(c.available).toBe(false);
    expect(c.reason).toMatch(/could not load data bundles/i);
    expect(c.plans).toEqual([]);
  });

  it("stays unavailable when Flutterwave throws as well", async () => {
    getDataBundleItems.mockImplementation(async () => {
      throw new Error("Flutterwave unreachable");
    });
    const c = await getDataPlanCatalogue(PHONE);
    expect(c.available).toBe(false);
    expect(c.plans).toEqual([]);
  });
});

describe("the catalogue honours the configured bills chain", () => {
  beforeEach(() => {
    resetDataPlanCache();
    delete process.env.PROVIDER_BILLS;
    delete process.env.BILL_PROVIDER;
  });

  it("does not ask 9PSB at all when it is not in the chain", async () => {
    process.env.PROVIDER_BILLS = "flutterwave";
    getDataPlans.mockClear();
    const c = await getDataPlanCatalogue(PHONE);
    expect(getDataPlans).not.toHaveBeenCalled();
    expect(c.available).toBe(true);
    expect(c.plans.length).toBe(3);
  });

  it("tags the plan ids on that path too, so the vend follows the chain", async () => {
    process.env.PROVIDER_BILLS = "flutterwave";
    const c = await getDataPlanCatalogue(PHONE);
    for (const p of c.plans) {
      expect(p.planId.startsWith(FLW_PLAN_TAG), p.planId).toBe(true);
    }
  });

  it("honours the legacy BILL_PROVIDER=flutterwave spelling", async () => {
    process.env.BILL_PROVIDER = "flutterwave";
    getDataPlans.mockClear();
    const c = await getDataPlanCatalogue(PHONE);
    expect(getDataPlans).not.toHaveBeenCalled();
    expect(c.available).toBe(true);
  });

  it("no longer accepts BILL_PROVIDER=vtpass: the default chain asks 9PSB first", async () => {
    process.env.BILL_PROVIDER = "vtpass";
    getDataPlans.mockClear();
    await getDataPlanCatalogue(PHONE);
    expect(getDataPlans).toHaveBeenCalled();
  });

  it("still asks 9PSB first when it IS in the chain", async () => {
    process.env.PROVIDER_BILLS = "psb,flutterwave";
    getDataPlans.mockClear();
    await getDataPlanCatalogue(PHONE);
    expect(getDataPlans).toHaveBeenCalled();
  });

  it("asks 9PSB first with no provider variables set at all", async () => {
    getDataPlans.mockClear();
    await getDataPlanCatalogue(PHONE);
    expect(getDataPlans).toHaveBeenCalled();
  });
});
