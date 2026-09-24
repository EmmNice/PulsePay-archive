import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NormalisedDataPlan } from "../dataPlans.js";

const plansMock = vi.fn();
const configuredMock = vi.fn(() => true);

vi.mock("../billers/vtpassDataPlans.js", () => ({
  vtpassDataPlans: (...args: unknown[]) => plansMock(...args),
}));
vi.mock("../vtpass.js", () => ({
  vtpassConfigured: () => configuredMock(),
}));

const { broadbandCatalogue, broadbandProviders, productKeyFor, resolveBroadbandPlan } =
  await import("../broadband.js");
const { api } = await import("../shared-routes.js");

function plan(over: Partial<NormalisedDataPlan> = {}): NormalisedDataPlan {
  return {
    planId: "624",
    size: "1GB",
    headline: "1GB",
    detail: null,
    validity: "1days",
    days: 1,
    price: 300,
    cadence: "daily",
    bucket: "day1",
    label: "1GB",
    ...over,
  } as NormalisedDataPlan;
}

beforeEach(() => {
  plansMock.mockReset();
  configuredMock.mockReset();
  configuredMock.mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the offered providers", () => {
  it("offers exactly Smile and Spectranet", () => {
    expect(broadbandProviders().map((p) => p.id)).toEqual(["Smile", "Spectranet"]);
  });

  it("names the identifier the way each provider's own bill does", () => {
    for (const p of broadbandProviders()) {
      expect(p.label, `${p.id} needs a customer-facing label`).toBeTruthy();
      expect(p.accountLabel, `${p.id} needs an identifier label`).toBeTruthy();
    }
  });
});

describe("the product key", () => {
  it("is `<provider>:<variation code>`, lower-cased", () => {
    expect(productKeyFor("Smile", "624")).toBe("smile:624");
    expect(productKeyFor("Spectranet", "vt-1000")).toBe("spectranet:vt-1000");
  });
});

describe("the catalogue", () => {
  it("refuses a provider it does not sell, and names the ones it does", async () => {
    const c = await broadbandCatalogue("MTN");
    expect(c.available).toBe(false);
    expect(c.provider).toBeNull();
    expect(c.reason).toMatch(/Smile and Spectranet/);
    expect(plansMock, "an unknown provider must not reach VTpass").not.toHaveBeenCalled();
  });

  it("accepts the provider name in any casing", async () => {
    plansMock.mockResolvedValue([plan()]);
    const c = await broadbandCatalogue("smile");
    expect(c.available).toBe(true);
    expect(c.provider).toBe("Smile");
  });

  it("says so honestly when VTpass is not configured", async () => {
    configuredMock.mockReturnValue(false);
    const c = await broadbandCatalogue("Smile");
    expect(c.available).toBe(false);
    expect(c.reason).toMatch(/not available on this deployment/i);
    expect(plansMock).not.toHaveBeenCalled();
  });

  it("does not report an empty catalogue as a working one", async () => {
    plansMock.mockResolvedValue([]);
    const c = await broadbandCatalogue("Smile");
    expect(c.available).toBe(false);
    expect(c.reason).toMatch(/could not load/i);
  });

  it("survives a provider outage without throwing", async () => {
    plansMock.mockRejectedValue(new Error("upstream timeout"));
    const c = await broadbandCatalogue("Smile");
    expect(c.available).toBe(false);
    expect(c.plans).toEqual([]);
  });

  it("groups bundles into duration buckets, like the mobile-data catalogue", async () => {
    plansMock.mockResolvedValue([
      plan({ planId: "624", days: 1, bucket: "day1" }),
      plan({ planId: "625", days: 30, bucket: "monthly", cadence: "monthly" }),
    ]);
    const c = await broadbandCatalogue("Smile");
    expect(c.available).toBe(true);
    expect(c.plans).toHaveLength(2);
    expect(c.buckets.length).toBeGreaterThan(0);
  });
});

describe("resolving a plan for a purchase — the price authority", () => {
  it("refuses a planId the provider is not selling", async () => {
    plansMock.mockResolvedValue([plan({ planId: "624" })]);
    const r = await resolveBroadbandPlan("Smile", "not-a-real-plan");
    expect("error" in r).toBe(true);
  });

  it("takes the price from the catalogue, not from the caller", async () => {
    plansMock.mockResolvedValue([plan({ planId: "624", price: 300 })]);
    const r = await resolveBroadbandPlan("Smile", "624");
    expect("error" in r).toBe(false);
    if ("error" in r) return;
    expect(r.plan.price).toBe(300);
    expect(r.provider).toBe("Smile");
  });

  it("refuses everything while the catalogue is unavailable", async () => {
    configuredMock.mockReturnValue(false);
    const r = await resolveBroadbandPlan("Smile", "624");
    expect("error" in r).toBe(true);
  });

  it("will not resolve one provider's plan against the other", async () => {
    plansMock.mockImplementation((p: string) =>
      Promise.resolve(p === "Smile" ? [plan({ planId: "624" })] : [plan({ planId: "vt-1000" })]),
    );
    const r = await resolveBroadbandPlan("Spectranet", "624");
    expect("error" in r).toBe(true);
  });
});

describe("one route, two products — the request shape", () => {
  const parse = (body: unknown) => api.transactions.data.input.safeParse(body);

  it("accepts a mobile data purchase", () => {
    expect(parse({ network: "MTN", phoneNumber: "08031234567", planId: "1001" }).success).toBe(true);
  });

  it("accepts a broadband purchase", () => {
    expect(parse({ provider: "Smile", customerId: "1234567890", planId: "624" }).success).toBe(true);
  });

  it("rejects a request that names neither", () => {
    expect(parse({ planId: "624" }).success).toBe(false);
  });

  it("rejects a request that names BOTH", () => {
    const r = parse({
      network: "MTN",
      phoneNumber: "08031234567",
      provider: "Smile",
      customerId: "1234567890",
      planId: "624",
    });
    expect(r.success).toBe(false);
  });

  it("rejects half a broadband purchase", () => {
    expect(parse({ provider: "Smile", planId: "624" }).success).toBe(false);
    expect(parse({ customerId: "1234567890", planId: "624" }).success).toBe(false);
  });

  it("rejects a provider it cannot vend", () => {
    expect(parse({ provider: "Starlink", customerId: "1234567890", planId: "x" }).success).toBe(false);
  });
});
