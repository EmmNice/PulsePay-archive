/**
 * One provider's outage must not be the product's outage.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The bug this pins
 *
 * "Data plans unavailable" — reported on Airtel, and in fact true on every network.
 *
 * `getDataPlanCatalogue` asks 9PSB. It already had a fallback for the case where 9PSB answers
 * SUCCESSFULLY with nothing usable. It had none for the case where the call THROWS, which is the
 * case that was actually happening: the message the customer saw comes from the `catch`, not from
 * the empty-list branch (an empty list reads "Our telecoms partner returned no data bundles for
 * this number").
 *
 * So one provider erroring meant no MTN, Airtel, Glo or 9mobile bundles existed for anybody, while
 * VTpass sat there configured, healthy and already vending — 26 Airtel bundles, 37 MTN, 79 Glo, 18
 * 9mobile, confirmed live against their sandbox. Every other bill product walks a provider chain.
 * The data CATALOGUE was hardwired to one provider, so its outage was total, on the
 * highest-volume product on the platform.
 *
 * ## What is asserted
 *
 * Behaviour, through the real `getDataPlanCatalogue`, with 9PSB's catalogue call mocked to throw
 * exactly as it was doing in production. Not source text: the property that matters is that a
 * customer gets a usable, correctly-priced, correctly-ROUTED list of bundles, and that is only
 * visible by calling it.
 *
 * The fixture is the shape VTpass really returns from `/api/service-variations`, including variation
 * `626` — the ₦500 1GB weekly Airtel bundle that the app was offering when the failure was reported.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** 9PSB's catalogue call, throwing the way it was in production. */
const getDataPlans = vi.fn(async () => {
  throw new Error("9PSB VAS: dataPlans request failed");
});
/** 9PSB's MSISDN → network lookup. Answers, so the authoritative name is preferred. */
const getPhoneNetwork = vi.fn(async () => "Airtel");

vi.mock("../psb-vas", () => ({
  psbVasEnabled: true,
  vasSandboxMode: false,
  getDataPlans: (...a: unknown[]) => getDataPlans(...(a as [])),
  getPhoneNetwork: (...a: unknown[]) => getPhoneNetwork(...(a as [])),
}));

/*
 * VTpass's real variation shape. Verbatim field names — `variation_code`, `name`,
 * `variation_amount` — because reading them wrongly is the failure mode that would leave the
 * fallback returning an empty list and the outage in place.
 */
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

beforeEach(() => {
  resetDataPlanCache();
  invalidateVtpassCatalogue();
  getDataPlans.mockClear();
  getPhoneNetwork.mockClear();
  serviceVariations.mockClear();
  /*
   * The IMPLEMENTATIONS are restored, not just the call lists.
   *
   * `mockClear` forgets calls and keeps the implementation, so a test that replaced one with a
   * throwing stub leaked it into every test that ran afterwards — which is exactly what happened
   * here, and it read as a failure in the code rather than in the fixture. Restating both defaults
   * every time makes each test independent of the order it runs in.
   */
  getPhoneNetwork.mockImplementation(async () => "Airtel");
  serviceVariations.mockImplementation(async (serviceID: string) =>
    serviceID === "airtel-data" ? AIRTEL_VARIATIONS : [],
  );
});

describe("when 9PSB's catalogue call throws", () => {
  it("serves VTpass's bundles instead of going dark", async () => {
    const c = await getDataPlanCatalogue(PHONE);
    /*
     * `available: true` is the whole fix. Before this it was false with
     * "We could not load data bundles just now" — on every network, for everybody.
     */
    expect(c.available).toBe(true);
    expect(c.plans.length).toBe(3);
    expect(getDataPlans).toHaveBeenCalled();
  });

  it("prices them from VTpass, since VTpass is what will vend them", async () => {
    const c = await getDataPlanCatalogue(PHONE);
    expect(c.plans.map((p) => p.price)).toEqual([300, 500, 1500]);
  });

  it("tags every plan id, so the vend cannot be misrouted to 9PSB", async () => {
    /*
     * THE safety property of this change. 9PSB sells Airtel, so without the tag the vend would be
     * ATTEMPTED there with a VTpass variation code, definitively rejected, and refunded —
     * terminally, because `canFallBack` is exactly `unconfigured`. Debit and refund on every
     * attempt, with the provider that could vend it never asked.
     */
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
    /*
     * A fallback catalogue that arrives unbucketed would render as one undifferentiated list with
     * every duration filter showing nothing — visibly broken in a different way.
     */
    const c = await getDataPlanCatalogue(PHONE);
    const weekly = c.plans.find((p) => p.planId === "vt:626");
    expect(weekly?.days).toBe(7);
    expect(weekly?.bucket).toBe("weekly");
    expect(c.buckets.length).toBeGreaterThan(0);
  });

  it("resolves a tagged plan back to its real price for the debit", async () => {
    /*
     * `resolveDataPlan` is what decides how much the customer is charged. A tag the resolver could
     * not match would refuse every purchase from the fallback catalogue — the outage moved one step
     * later rather than fixed.
     */
    const r = await resolveDataPlan(PHONE, "vt:626");
    expect(r).toHaveProperty("plan");
    expect((r as { plan: { price: number } }).plan.price).toBe(500);
  });

  it("refuses a plan id the fallback catalogue does not contain", async () => {
    /*
     * Including a bare `626`. The tag is part of the id, and accepting the untagged form would hand
     * the vend a key that routes to 9PSB.
     */
    expect(await resolveDataPlan(PHONE, "626")).toHaveProperty("error");
    expect(await resolveDataPlan(PHONE, "vt:invented")).toHaveProperty("error");
  });
});

describe("which network to ask VTpass about", () => {
  it("prefers 9PSB's authoritative answer", async () => {
    getPhoneNetwork.mockImplementation(async () => "Airtel");
    await getDataPlanCatalogue(PHONE);
    // Nigeria has full number portability, so the lookup outranks the dialling prefix.
    expect(serviceVariations).toHaveBeenCalledWith("airtel-data");
  });

  it("falls back to the dialling prefix only when 9PSB cannot say", async () => {
    /*
     * When the provider that normally names the network is the provider that is down, refusing to
     * read the prefix would leave this fallback unreachable in exactly the situation it exists for.
     * A ported line is rejected by VTpass and refunded by machinery that already exists; the
     * alternative is that the customer can buy nothing at all.
     */
    getPhoneNetwork.mockImplementation(async () => {
      throw new Error("9PSB VAS: network lookup failed");
    });
    // 0803 is an MTN prefix.
    const c = await getDataPlanCatalogue("08031234567");
    expect(serviceVariations).toHaveBeenCalledWith("mtn-data");
    // No MTN fixture, so the honest answer is still "unavailable" rather than a fabricated list.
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
  /*
   * ── WHY THIS IS A SEPARATE PROPERTY FROM THE FALLBACK ABOVE ────────────────
   *
   * The fallback covers 9PSB FAILING. This covers 9PSB not being asked at all.
   *
   * `PROVIDER_BILLS` (and legacy `BILL_PROVIDER`) decides which provider vends a bill. This module
   * asked 9PSB unconditionally and never consulted it — so an operator who pinned bills to VTpass
   * still had every data plan LIST come from 9PSB, priced by 9PSB, with plan ids only 9PSB
   * understands. The setting appeared to do nothing for data, because for the half that chooses the
   * product it genuinely did nothing. That is what was set in production.
   *
   * The consequence is not cosmetic: the price charged comes from whichever catalogue answered, and
   * the vend must go to the provider that published the plan id. Reading one and vending the other
   * guarantees they disagree.
   */
  const ENV = process.env;

  beforeEach(() => {
    resetDataPlanCache();
    invalidateVtpassCatalogue();
    delete process.env.PROVIDER_BILLS;
    delete process.env.BILL_PROVIDER;
  });

  afterEach(() => {
    process.env = ENV;
  });

  it("does not ask 9PSB at all when it is not in the chain", async () => {
    process.env.PROVIDER_BILLS = "vtpass";
    getDataPlans.mockClear();
    const c = await getDataPlanCatalogue(PHONE);
    /*
     * THE assertion. A single call to 9PSB here would mean the catalogue is still coming from a
     * provider the operator removed from the chain.
     */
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
    /*
     * This value was silently DISCARDED: `legacyOverride` knew 9psb, psb, flutterwave, flw and
     * auto, and anything else fell through to "no override" — so the default chain stayed in force
     * with 9PSB primary while the variable sat in the dashboard looking effective.
     */
    process.env.BILL_PROVIDER = "vtpass";
    getDataPlans.mockClear();
    const c = await getDataPlanCatalogue(PHONE);
    expect(getDataPlans).not.toHaveBeenCalled();
    expect(c.available).toBe(true);
  });

  it("still asks 9PSB first when it IS in the chain", async () => {
    /*
     * The default. A change that took 9PSB out of the primary position for everybody would be a
     * far bigger behavioural change than the bug it fixes, and would move every customer's price
     * onto a different catalogue.
     */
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
