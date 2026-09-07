/**
 * The provenance tag on a data plan id.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What this pins
 *
 * "Data plans unavailable" on every network. `getDataPlanCatalogue` is fed by 9PSB, and its `catch`
 * branch — the one taken when 9PSB's catalogue call throws rather than returning nothing — had no
 * fallback at all. So one provider erroring meant no MTN, Airtel, Glo or 9mobile bundles existed for
 * anybody, while VTpass sat there configured, healthy and already vending, holding a full catalogue
 * (verified live against sandbox: airtel-data 26 bundles, mtn-data 37, glo-data 79, etisalat-data 18).
 *
 * Every other bill product walks a provider chain. The data CATALOGUE was hardwired to one provider,
 * so its outage was total.
 *
 * ## Why the fallback needed a tag rather than just a second `await`
 *
 * A `planId` is provider-specific and is the ONLY thing that can complete a purchase. Serving
 * VTpass's Airtel bundles under bare ids would hand a VTpass `variation_code` to a vend that reaches
 * 9PSB first — `psbSellsNetwork("Airtel")` is true — where it is rejected, and a definitive rejection
 * is `refunded`, which is terminal. Debit and refund on every attempt, with the one provider that
 * could vend the bundle never asked. Precisely the Spectranet bug, re-entered from the other side.
 *
 * So the two halves of the routing are asserted here as BEHAVIOUR, not as source text:
 *
 *   - `stripVtpassPlanTag` refuses to read an untagged id as a VTpass code (the misrouting).
 *   - `resolveProduct` resolves a TAGGED MNO key, and still refuses an UNTAGGED one.
 *
 * The 9PSB half — that a tagged bundle is never sent to 9PSB — lives in
 * `billsVtpassOnlyFallback.test.ts`, next to the network guard it extends.
 */
import { describe, expect, it, vi } from "vitest";

/*
 * `vtpass-bills.ts` imports `db` at module scope, so importing it here would demand a live
 * PostgreSQL connection to test a pure function. Tripwires rather than fakes: `resolveProduct` takes
 * the product map as an ARGUMENT precisely so it can be asserted without touching a database or a
 * network, and a mock that quietly returned something would hide the day that stops being true.
 */
vi.mock("../db", () => ({
  get db(): never {
    throw new Error("resolveProduct is pure — it must not read the database");
  },
  pool: {},
}));
vi.mock("../storage", () => ({ storage: {} }));
vi.mock("../vtpass", () => ({
  vtpassConfigured: () => true,
  serviceVariations: () => {
    throw new Error("resolveProduct must not fetch a catalogue — the map is passed in");
  },
  merchantVerify: vi.fn(),
  pay: vi.fn(),
  requeryTransaction: vi.fn(),
}));

const {
  VTPASS_PLAN_TAG,
  isVtpassTaggedPlanId,
  stripVtpassPlanTag,
  tagVtpassPlanId,
} = await import("../billers/vtpassPlanTag.js");
const { variationToPlan } = await import("../billers/vtpassDataPlans.js");
const { resolveProduct } = await import("../vtpass-bills.js");

describe("the tag round-trips and cannot be confused with an untagged id", () => {
  it("mints and reads back a variation code", () => {
    const id = tagVtpassPlanId("626");
    expect(id).toBe("vt:626");
    expect(isVtpassTaggedPlanId(id)).toBe(true);
    expect(stripVtpassPlanTag(id)).toBe("626");
  });

  it("returns null for an untagged id rather than the id itself", () => {
    /*
     * THE property that makes the mechanism safe. If this returned its input, a 9PSB productId
     * would be read as a VTpass variation code — the exact misrouting the tag exists to prevent —
     * and every call site would have to remember to check first.
     */
    expect(stripVtpassPlanTag("626")).toBeNull();
    expect(stripVtpassPlanTag("mtn-1gb")).toBeNull();
    expect(isVtpassTaggedPlanId("626")).toBe(false);
  });

  it("treats a tag with nothing after it as untagged", () => {
    // `vt:` alone is not a plan. Returning "" would let an empty variation code reach a vend.
    expect(stripVtpassPlanTag(VTPASS_PLAN_TAG)).toBeNull();
    expect(stripVtpassPlanTag("vt:   ")).toBeNull();
  });

  it("survives absent input", () => {
    expect(stripVtpassPlanTag(null)).toBeNull();
    expect(stripVtpassPlanTag(undefined)).toBeNull();
    expect(isVtpassTaggedPlanId(null)).toBe(false);
  });

  it("keeps a variation code that itself contains colons intact", () => {
    /*
     * The product key is `${network}:${planId}`, so both this and `resolveProduct` have to split on
     * the FIRST colon only. A code with an internal colon that came back truncated would resolve to
     * a different bundle from the one the customer picked.
     */
    expect(stripVtpassPlanTag(tagVtpassPlanId("smile:2gb:30"))).toBe("smile:2gb:30");
  });
});

describe("VTpass resolves a tagged MNO bundle", () => {
  /*
   * An empty product map on purpose. The whole point of the tag is that no admin mapping is needed:
   * requiring an operator to hand-map every Airtel bundle before the fallback works would ship a
   * safety net that is broken until somebody notices it did not catch anything.
   */
  const noMap = {};

  it("resolves a tagged Airtel bundle with no mapping at all", () => {
    const r = resolveProduct("data", "Airtel:vt:626", noMap);
    expect(r).toEqual({ serviceID: "airtel-data", variationCode: "626" });
  });

  it("resolves the tag for each of the four MNOs", () => {
    const cases: Array<[string, string]> = [
      ["MTN", "mtn-data"],
      ["Airtel", "airtel-data"],
      ["Glo", "glo-data"],
      ["9mobile", "etisalat-data"],
    ];
    for (const [network, serviceID] of cases) {
      expect(resolveProduct("data", `${network}:vt:X1`, noMap), network).toEqual({
        serviceID,
        variationCode: "X1",
      });
    }
  });

  it("still REFUSES an untagged MNO bundle", () => {
    /*
     * The restriction this tag relaxes must stay in force everywhere else. For an untagged key the
     * catalogue came from 9PSB, so the planId is a 9PSB productId that means nothing to VTpass, and
     * deriving a variation code from it would be guessing at which bundle to buy somebody.
     */
    expect(resolveProduct("data", "Airtel:626", noMap)).toBeNull();
    expect(resolveProduct("data", "MTN:12345", noMap)).toBeNull();
  });

  it("leaves the untagged Smile and Spectranet path working", () => {
    /*
     * Broadband depends on this exact shape. Those ids are deliberately NOT tagged, because
     * `psbSellsNetwork` already returns false for them so 9PSB reports `unconfigured` on its own.
     * A change that made the tag mandatory would take broadband offline.
     */
    expect(resolveProduct("data", "smile:smile-2gb", noMap)).toEqual({
      serviceID: "smile-direct",
      variationCode: "smile-2gb",
    });
    expect(resolveProduct("data", "spectranet:vt-1000", noMap)).toEqual({
      serviceID: "spectranet",
      variationCode: "vt-1000",
    });
  });

  it("refuses a tagged key whose network names no VTpass service", () => {
    /*
     * Not a theoretical branch: falling through to the untagged rule here would strip nothing and
     * send a literal `vt:`-prefixed string as a variation code.
     */
    expect(resolveProduct("data", "Starlink:vt:626", noMap)).toBeNull();
  });

  it("prefers an explicit admin mapping over the tag", () => {
    /*
     * An operator's decision still wins, as it does for every other product. The tag removes the
     * REQUIREMENT for a mapping; it does not override one.
     */
    const mapped = resolveProduct("data", "Airtel:vt:626", {
      data: { "Airtel:vt:626": "airtel-data:999" },
    });
    expect(mapped).toEqual({ serviceID: "airtel-data", variationCode: "999" });
  });
});

describe("a tagged catalogue is still a usable catalogue", () => {
  it("tags only the planId, leaving the price and label alone", () => {
    /*
     * The price is what the customer is charged and the label is what they read. The tag is a
     * routing detail and must not leak into either — `vt:626` appearing in a bundle name would be
     * the fallback announcing itself to the customer.
     */
    const plan = variationToPlan({
      variation_code: "626",
      name: "1GB Flexi-Weekly for 7days - 500 Naira",
      variation_amount: "500.00",
    });
    expect(plan).not.toBeNull();
    expect(plan!.planId).toBe("626");
    expect(plan!.price).toBe(500);
    expect(plan!.size).not.toContain(VTPASS_PLAN_TAG);
    expect(plan!.headline).not.toContain(VTPASS_PLAN_TAG);

    // And the tagged form changes nothing but the id.
    const tagged = { ...plan!, planId: tagVtpassPlanId(plan!.planId) };
    expect(tagged.planId).toBe("vt:626");
    expect(tagged.price).toBe(500);
    expect(tagged.validity).toBe(plan!.validity);
  });
});
