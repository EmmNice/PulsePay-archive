import { describe, it, expect } from "vitest";

const { broadbandCatalogue, broadbandProviders, productKeyFor, resolveBroadbandPlan } =
  await import("../broadband.js");
const { api } = await import("../shared-routes.js");

const UNAVAILABLE = "Broadband bundles are not available on this deployment yet.";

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
  });

  it("accepts the provider name in any casing", async () => {
    const c = await broadbandCatalogue("smile");
    expect(c.provider).toBe("Smile");
    expect(c.accountLabel).toBeTruthy();
  });

  it("says honestly that no bills provider sells broadband bundles yet", async () => {
    for (const provider of ["Smile", "Spectranet"]) {
      const c = await broadbandCatalogue(provider);
      expect(c.available, provider).toBe(false);
      expect(c.reason).toBe(UNAVAILABLE);
      expect(c.plans).toEqual([]);
      expect(c.buckets).toEqual([]);
    }
  });
});

describe("resolving a plan for a purchase — the price authority", () => {
  it("refuses every plan while the catalogue is unavailable, so nothing can be debited", async () => {
    for (const planId of ["624", "vt-1000", "not-a-real-plan"]) {
      const r = await resolveBroadbandPlan("Smile", planId);
      expect("error" in r, planId).toBe(true);
      if ("error" in r) expect(r.error).toBe(UNAVAILABLE);
    }
  });

  it("refuses an unknown provider with the provider message, not the unavailable one", async () => {
    const r = await resolveBroadbandPlan("Starlink", "624");
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error).toMatch(/Smile and Spectranet/);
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
