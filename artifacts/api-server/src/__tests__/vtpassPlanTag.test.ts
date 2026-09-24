import { describe, expect, it, vi } from "vitest";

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
    expect(stripVtpassPlanTag("626")).toBeNull();
    expect(stripVtpassPlanTag("mtn-1gb")).toBeNull();
    expect(isVtpassTaggedPlanId("626")).toBe(false);
  });

  it("treats a tag with nothing after it as untagged", () => {
    expect(stripVtpassPlanTag(VTPASS_PLAN_TAG)).toBeNull();
    expect(stripVtpassPlanTag("vt:   ")).toBeNull();
  });

  it("survives absent input", () => {
    expect(stripVtpassPlanTag(null)).toBeNull();
    expect(stripVtpassPlanTag(undefined)).toBeNull();
    expect(isVtpassTaggedPlanId(null)).toBe(false);
  });

  it("keeps a variation code that itself contains colons intact", () => {
    expect(stripVtpassPlanTag(tagVtpassPlanId("smile:2gb:30"))).toBe("smile:2gb:30");
  });
});

describe("VTpass resolves a tagged MNO bundle", () => {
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
    expect(resolveProduct("data", "Airtel:626", noMap)).toBeNull();
    expect(resolveProduct("data", "MTN:12345", noMap)).toBeNull();
  });

  it("leaves the untagged Smile and Spectranet path working", () => {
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
    expect(resolveProduct("data", "Starlink:vt:626", noMap)).toBeNull();
  });

  it("prefers an explicit admin mapping over the tag", () => {
    const mapped = resolveProduct("data", "Airtel:vt:626", {
      data: { "Airtel:vt:626": "airtel-data:999" },
    });
    expect(mapped).toEqual({ serviceID: "airtel-data", variationCode: "999" });
  });
});

describe("a tagged catalogue is still a usable catalogue", () => {
  it("tags only the planId, leaving the price and label alone", () => {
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

    const tagged = { ...plan!, planId: tagVtpassPlanId(plan!.planId) };
    expect(tagged.planId).toBe("vt:626");
    expect(tagged.price).toBe(500);
    expect(tagged.validity).toBe(plan!.validity);
  });
});
