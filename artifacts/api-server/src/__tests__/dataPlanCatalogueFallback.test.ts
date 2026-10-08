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

const AIRTEL_VARIATIONS = [
  { variation_code: "624", name: "500MB Flexi-Daily for 1day - 300 Naira", variation_amount: "300.00", fixedPrice: "Yes" },
  { variation_code: "626", name: "1GB Flexi-Weekly for 7days - 500 Naira", variation_amount: "500.00", fixedPrice: "Yes" },
  { variation_code: "630", name: "3GB Monthly for 30days - 1500 Naira", variation_amount: "1500.00", fixedPrice: "Yes" },
];

const serviceVariations = vi.fn(async (serviceID: string) =>
  serviceID === "airtel-data" ? AIRTEL_VARIATIONS : [],
);

vi.mock("../vtpass", () => ({
  vtpassConfigured: () => true,
  serviceVariations: (...a: unknown[]) => serviceVariations(...(a as [string])),
  merchantVerify: vi.fn(),
}));
vi.mock("../payment/config/PaymentConfig", () => ({
  paymentConfig: { vtpass: { isLive: false } },
}));
vi.mock("../providerDiag", () => ({ recordProviderFailure: vi.fn() }));

const { getDataPlanCatalogue, resetDataPlanCache, resolveDataPlan } = await import("../dataPlans.js");
const { VTPASS_PLAN_TAG } = await import("../billers/vtpassPlanTag.js");
const { invalidateVtpassCatalogue } = await import("../billers/vtpassCatalogue.js");

const PHONE = "08031234567";
const ORIGINAL_PROVIDER_BILLS = process.env.PROVIDER_BILLS;
const ORIGINAL_BILL_PROVIDER = process.env.BILL_PROVIDER;

beforeEach(() => {
  process.env.PROVIDER_BILLS = "psb,vtpass,flutterwave";
  delete process.env.BILL_PROVIDER;
  vasEnabled = true;
  resetDataPlanCache();
  invalidateVtpassCatalogue();
  getDataPlans.mockClear();
  getPhoneNetwork.mockClear();
  serviceVariations.mockClear();
  getPhoneNetwork.mockImplementation(async () => "Airtel");
  serviceVariations.mockImplementation(async (serviceID: string) =>
    serviceID === "airtel-data" ? AIRTEL_VARIATIONS : [],
  );
});

afterEach(() => {
  if (ORIGINAL_PROVIDER_BILLS === undefined) delete process.env.PROVIDER_BILLS;
  else process.env.PROVIDER_BILLS = ORIGINAL_PROVIDER_BILLS;
  if (ORIGINAL_BILL_PROVIDER === undefined) delete process.env.BILL_PROVIDER;
  else process.env.BILL_PROVIDER = ORIGINAL_BILL_PROVIDER;
});

describe("when 9PSB is unavailable for new vends", () => {
  it("uses VTpass directly when the reference-era gate disables 9PSB", async () => {
    vasEnabled = false;
    const c = await getDataPlanCatalogue("08021234567");
    expect(c.available).toBe(true);
    expect(c.plans).toHaveLength(3);
    expect(getDataPlans).not.toHaveBeenCalled();
    expect(serviceVariations).toHaveBeenCalled();
  });

  it("does not advertise VTpass plans when VTpass is absent from the vend chain", async () => {
    delete process.env.PROVIDER_BILLS;
    delete process.env.BILL_PROVIDER;
    vasEnabled = false;

    const c = await getDataPlanCatalogue("08021234567");

    expect(c.available).toBe(false);
    expect(c.plans).toEqual([]);
    expect(getDataPlans).not.toHaveBeenCalled();
    expect(serviceVariations).not.toHaveBeenCalled();
  });
});

describe("when 9PSB's catalogue call throws", () => {
  it("serves VTpass's bundles instead of going dark", async () => {
    const c = await getDataPlanCatalogue(PHONE);
    expect(c.available).toBe(true);
    expect(c.plans.length).toBe(3);
    expect(getDataPlans).toHaveBeenCalled();
  });

  it("prices them from VTpass, since VTpass is what will vend them", async () => {
    const c = await getDataPlanCatalogue(PHONE);
    expect(c.plans.map((p) => p.price)).toEqual([300, 500, 1500]);
  });

  it("tags every plan id, so the vend cannot be misrouted to 9PSB", async () => {
    const c = await getDataPlanCatalogue(PHONE);
    for (const p of c.plans) {
      expect(p.planId.startsWith(VTPASS_PLAN_TAG), p.planId).toBe(true);
    }
    expect(c.plans.map((p) => p.planId)).toContain("vt:626");
  });

  it("keeps the tag out of anything the customer reads", async () => {
    const c = await getDataPlanCatalogue(PHONE);
    for (const p of c.plans) {
      expect(p.headline).not.toContain(VTPASS_PLAN_TAG);
      expect(p.size).not.toContain(VTPASS_PLAN_TAG);
      expect(p.validity).not.toContain(VTPASS_PLAN_TAG);
    }
  });

  it("still parses validity and buckets, so the filters are not empty", async () => {
    const c = await getDataPlanCatalogue(PHONE);
    const weekly = c.plans.find((p) => p.planId === "vt:626");
    expect(weekly?.days).toBe(7);
    expect(weekly?.bucket).toBe("weekly");
    expect(c.buckets.length).toBeGreaterThan(0);
  });

  it("resolves a tagged plan back to its real price for the debit", async () => {
    const r = await resolveDataPlan(PHONE, "vt:626");
    expect(r).toHaveProperty("plan");
    expect((r as { plan: { price: number } }).plan.price).toBe(500);
  });

  it("refuses a plan id the fallback catalogue does not contain", async () => {
    expect(await resolveDataPlan(PHONE, "626")).toHaveProperty("error");
    expect(await resolveDataPlan(PHONE, "vt:invented")).toHaveProperty("error");
  });
});

describe("which network to ask VTpass about", () => {
  it("prefers 9PSB's authoritative answer", async () => {
    getPhoneNetwork.mockImplementation(async () => "Airtel");
    await getDataPlanCatalogue(PHONE);
    expect(serviceVariations).toHaveBeenCalledWith("airtel-data");
  });

  it("falls back to the dialling prefix only when 9PSB cannot say", async () => {
    getPhoneNetwork.mockImplementation(async () => {
      throw new Error("9PSB VAS: network lookup failed");
    });
    const c = await getDataPlanCatalogue("08031234567");
    expect(serviceVariations).toHaveBeenCalledWith("mtn-data");
    expect(c.available).toBe(false);
  });

  it("reports unavailable rather than inventing a network for an unrecognisable number", async () => {
    getPhoneNetwork.mockImplementation(async () => "");
    const c = await getDataPlanCatalogue("07000000000");
    expect(c.available).toBe(false);
    expect(serviceVariations).not.toHaveBeenCalled();
  });
});

describe("the fallback does not fabricate a catalogue", () => {
  it("stays unavailable when VTpass has nothing either", async () => {
    getPhoneNetwork.mockImplementation(async () => "Glo");
    const c = await getDataPlanCatalogue(PHONE);
    expect(c.available).toBe(false);
    expect(c.reason).toMatch(/could not load data bundles/i);
    expect(c.plans).toEqual([]);
  });

  it("stays unavailable when VTpass throws as well", async () => {
    serviceVariations.mockImplementation(async () => {
      throw new Error("VTpass unreachable");
    });
    const c = await getDataPlanCatalogue(PHONE);
    expect(c.available).toBe(false);
    expect(c.plans).toEqual([]);
  });
});

describe("the catalogue honours the configured bills chain", () => {
  beforeEach(() => {
    resetDataPlanCache();
    invalidateVtpassCatalogue();
    delete process.env.PROVIDER_BILLS;
    delete process.env.BILL_PROVIDER;
  });

  it("does not ask 9PSB at all when it is not in the chain", async () => {
    process.env.PROVIDER_BILLS = "vtpass";
    getDataPlans.mockClear();
    const c = await getDataPlanCatalogue(PHONE);
    expect(getDataPlans).not.toHaveBeenCalled();
    expect(c.available).toBe(true);
    expect(c.plans.length).toBe(3);
  });

  it("tags the plan ids on that path too, so the vend follows the chain", async () => {
    process.env.PROVIDER_BILLS = "vtpass";
    const c = await getDataPlanCatalogue(PHONE);
    for (const p of c.plans) {
      expect(p.planId.startsWith(VTPASS_PLAN_TAG), p.planId).toBe(true);
    }
  });

  it("honours the legacy BILL_PROVIDER=vtpass spelling", async () => {
    process.env.BILL_PROVIDER = "vtpass";
    getDataPlans.mockClear();
    const c = await getDataPlanCatalogue(PHONE);
    expect(getDataPlans).not.toHaveBeenCalled();
    expect(c.available).toBe(true);
  });

  it("still asks 9PSB first when it IS in the chain", async () => {
    process.env.PROVIDER_BILLS = "psb,vtpass";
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
