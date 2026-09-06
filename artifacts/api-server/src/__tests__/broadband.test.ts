/**
 * Broadband — the catalogue, the price authority, and the one-route-two-products rule.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The server half of the contract asserted from the client side in the mobile suite's
 * `broadbandReachability.test.ts`. Both files name the same literal endpoint paths and the same
 * request field names on purpose: that is what stops the two halves drifting into a 404 that only
 * a customer discovers.
 *
 * The behaviours worth protecting here are mostly REFUSALS, because the ways this can hurt a
 * customer are all permissive failures:
 *
 *   • a planId the provider is not currently selling must be refused, not forwarded
 *   • the price must come from the catalogue, never from the request
 *   • a request that names both a phone line and a broadband account must be rejected rather
 *     than guessed at
 *   • an unconfigured VTpass must say so honestly instead of showing an empty list
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NormalisedDataPlan } from "../dataPlans.js";

/*
 * The two things `broadband.ts` depends on: VTpass's variation catalogue and whether VTpass is
 * configured at all. Mocked so these tests assert OUR logic without a network round-trip — the
 * live sandbox is exercised separately by `pnpm --filter @workspace/scripts run vtpass:smoke`.
 */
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
/*
 * Imported at the top level, after the mocks are registered — `describe` callbacks are
 * synchronous, so the import cannot live inside one.
 */
const { api } = await import("../shared-routes.js");

/** A plan in the shape `vtpassDataPlans` returns, so the fixtures cannot drift from the real type. */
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
    /*
     * Not cosmetic. Telling a Spectranet customer to find an "account number" when their bill
     * says "customer ID" is how somebody gives up on a payment, so the wording is served from
     * here rather than guessed at per client.
     */
    for (const p of broadbandProviders()) {
      expect(p.label, `${p.id} needs a customer-facing label`).toBeTruthy();
      expect(p.accountLabel, `${p.id} needs an identifier label`).toBeTruthy();
    }
  });
});

describe("the product key", () => {
  it("is `<provider>:<variation code>`, lower-cased", () => {
    /*
     * `vtpass-bills.ts` resolves this to serviceID `smile-direct` plus the variation, with no admin
     * mapping — because the planId a customer could pick came from VTpass's own catalogue in the
     * first place. Lower-case so the ledger carries one spelling rather than two.
     */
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
    /*
     * Broadband has exactly one supplier today, so "not available on this deployment" is the whole
     * truth. An empty list with no reason would read as "Smile sells nothing", and an operator
     * reading it would have nothing to act on.
     */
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
    /*
     * A catalogue read is a display path. Throwing here would turn "we could not list bundles"
     * into a 500 on a screen the customer merely opened.
     */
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
    /*
     * THE security assertion in this file. If an unknown planId resolved, a caller could name a
     * plan and its price independently — the exact hole that was closed on the mobile-data route.
     */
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
    /*
     * Rather than falling back to a stale list. Vending a bundle whose price we cannot currently
     * confirm is how a customer gets debited for something that never arrives.
     */
    configuredMock.mockReturnValue(false);
    const r = await resolveBroadbandPlan("Smile", "624");
    expect("error" in r).toBe(true);
  });

  it("will not resolve one provider's plan against the other", async () => {
    /*
     * Spectranet's catalogue does not contain Smile's variation codes, so this must fail at
     * resolution — before any money moves — rather than at the vend.
     */
    plansMock.mockImplementation((p: string) =>
      Promise.resolve(p === "Smile" ? [plan({ planId: "624" })] : [plan({ planId: "vt-1000" })]),
    );
    const r = await resolveBroadbandPlan("Spectranet", "624");
    expect("error" in r).toBe(true);
  });
});

describe("one route, two products — the request shape", () => {
  /*
   * Asserted against the real schema rather than a copy of it. All four identifying fields had to
   * become optional so that one route could carry both products, and that is only safe because
   * something insists on a coherent pair.
   */
  const parse = (body: unknown) => api.transactions.data.input.safeParse(body);

  it("accepts a mobile data purchase", () => {
    expect(parse({ network: "MTN", phoneNumber: "08031234567", planId: "1001" }).success).toBe(true);
  });

  it("accepts a broadband purchase", () => {
    expect(parse({ provider: "Smile", customerId: "1234567890", planId: "624" }).success).toBe(true);
  });

  it("rejects a request that names neither", () => {
    /*
     * `{ planId }` alone must not parse. If it did, the handler would be left deciding what the
     * customer meant, which is a decision no handler should be making about a destination.
     */
    expect(parse({ planId: "624" }).success).toBe(false);
  });

  it("rejects a request that names BOTH", () => {
    /*
     * Exactly one, not at least one. A request carrying a phone number AND a broadband account is
     * ambiguous about which product is being bought, and guessing would put the wrong destination
     * on a purchase the customer has already confirmed.
     */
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
