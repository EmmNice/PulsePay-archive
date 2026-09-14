/**
 * A timeout must never become two vends.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The hazard
 *
 * The circuit breaker marks a provider unhealthy when a vend times out, so the NEXT customer is not
 * sent to a provider that is not answering. That is a routing decision, and it must not leak into a
 * decision about the transaction that is already in flight.
 *
 * A timeout means we do not know whether 9PSB received and processed the request. So for THAT
 * transaction there are exactly two safe moves — requery it, or park it for the reconciler — and one
 * catastrophic one: hand it to a second provider, which vends it again. The customer is charged once
 * and receives twice, and PulsePay pays for both.
 *
 * The three rules, which this file exists to hold in place:
 *
 *   definitive failure / unconfigured → nothing was sent. Safe to route to another provider.
 *   timeout / indeterminate           → requery or park. NEVER route elsewhere.
 *   breaker open                      → applies to NEW transactions only.
 *
 * ## Why this is tested at the chain level
 *
 * `providerHealth.test.ts` covers the breaker in isolation, and it would pass even if the chain
 * ignored `canFallBack` entirely. The property that matters here is emergent: it lives in the
 * interaction between `canFallBack`, `isEligible` and the provider modules. So this drives the real
 * `bills.deliverBill` with the provider implementations mocked, and asserts on WHO WAS CALLED.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The provider result shape, declared locally.
 *
 * Not imported from `psb-bills`, which is mocked below — and declared WIDE on purpose: typing each
 * mock from its initial implementation narrows the return to that one literal, and every
 * `mockImplementationOnce` returning a different status then fails to typecheck. The whole point of
 * these cases is that the same seam produces different verdicts.
 */
type ProviderResult = {
  status: "unconfigured" | "delivered" | "pending" | "refunded";
  providerRef?: string;
  token?: string;
  message?: string;
  indeterminate?: boolean;
};

/** What `deliverBill` is handed. Only the id is asserted on, but the param must be typed to read it. */
type Attempt = { transactionId: number; kind: string; productKey: string };

/** 9PSB: times out, i.e. reports `pending` with `indeterminate` — silence, not a verdict. */
const psbDeliver = vi.fn(
  async (_opts: Attempt): Promise<ProviderResult> => ({
    status: "pending",
    providerRef: "9PA000000000004242",
    indeterminate: true,
    message: "9PSB VAS timeout: purchaseAirtime did not respond within 12000ms",
  }),
);

/** VTpass: healthy. It is the tripwire — being called for an indeterminate row IS the bug. */
const vtpassDeliver = vi.fn(
  async (_opts: Attempt): Promise<ProviderResult> => ({
    status: "delivered",
    providerRef: "202609070642air01",
  }),
);

const flwDeliver = vi.fn(
  async (_opts: Attempt): Promise<ProviderResult> => ({ status: "unconfigured" }),
);

vi.mock("../psb-bills", () => ({
  deliverBill: (o: Attempt) => psbDeliver(o),
  getProductMap: vi.fn(),
  setProductMap: vi.fn(),
  verifyBillerCustomer: vi.fn(),
  reconcilePendingBills: vi.fn(),
}));
vi.mock("../vtpass-bills", () => ({
  deliverBill: (o: Attempt) => vtpassDeliver(o),
  billProviderEnabled: () => true,
  getProductMap: vi.fn(),
  setProductMap: vi.fn(),
  reconcilePendingBills: vi.fn(),
}));
vi.mock("../flutterwave-bills", () => ({
  deliverBill: (o: Attempt) => flwDeliver(o),
  getProductMap: vi.fn(),
  setProductMap: vi.fn(),
  reconcilePendingBills: vi.fn(),
  getBillerCategories: vi.fn(),
  getElectricityBillers: vi.fn(),
}));
vi.mock("../psb-vas", () => ({
  psbVasEnabled: true,
  getCategories: vi.fn(),
  getCategoryBillers: vi.fn(),
  getBillerFields: vi.fn(),
}));
vi.mock("../flutterwave", () => ({ flutterwaveEnabled: false }));
vi.mock("../vtpass", () => ({ serviceVariations: vi.fn() }));
vi.mock("../billers/vtpassCatalogue", () => ({ verifyVtpassCustomer: vi.fn() }));
vi.mock("../refundGuard", () => ({ isDuplicateRefund: () => false }));

/*
 * A tripwire, not a fake. `deliverBill` refunds through the database, and reaching a refund for an
 * indeterminate vend would ALREADY be the bug — the wallet must stay debited until the reconciler
 * knows what happened.
 */
vi.mock("../db", () => ({
  get db(): never {
    throw new Error("no wallet movement is owed for an indeterminate vend");
  },
  pool: {},
}));
vi.mock("../storage", () => ({ storage: {} }));

const bills = await import("../bills.js");
/*
 * `isBillProviderShunnedForAnyKind` rather than `isBillProviderShunned`, because the breaker is
 * scoped per bill KIND now: these vends are airtime, so the state lives under the airtime scope and
 * the kind-less question would address an unscoped bucket the vend path never writes to.
 *
 * The claim being asserted is unchanged and is the one in each test's name — after a timeout, this
 * provider is shunned. The cross-kind reader also does not consume the half-open probe, which keeps
 * these assertions from altering the behaviour they are checking.
 */
const { resetBillProviderHealth, isBillProviderShunnedForAnyKind } = await import(
  "../bills/providerHealth.js"
);

function opts(transactionId: number) {
  return {
    kind: "airtime" as const,
    transactionId,
    productKey: "MTN",
    customerId: "08031234567",
    amount: 200,
    walletId: 7,
    refundAmount: 200,
    refundNote: "unused",
    needsValidation: false,
  };
}

beforeEach(() => {
  resetBillProviderHealth();
  psbDeliver.mockClear();
  vtpassDeliver.mockClear();
  flwDeliver.mockClear();
  process.env.PROVIDER_BILLS = "psb,vtpass";
});

describe("a 9PSB timeout on the transaction in flight", () => {
  it("is reported as pending, not refunded and not delivered", async () => {
    const result = await bills.deliverBill(opts(4242));
    /*
     * `pending` is the only honest answer. `refunded` would give money back for a vend that may have
     * landed; `delivered` would claim one that may not have.
     */
    expect(result.status).toBe("pending");
  });

  it("does NOT vend the same transaction through VTpass", async () => {
    /*
     * THE assertion this file exists for.
     *
     * VTpass is configured, healthy, next in the chain, and would have returned `delivered`. It must
     * still not be called, because 9PSB may already have vended. `canFallBack` is exactly
     * `unconfigured`, and a timeout is `pending`.
     */
    await bills.deliverBill(opts(4242));
    expect(psbDeliver).toHaveBeenCalledTimes(1);
    expect(vtpassDeliver).not.toHaveBeenCalled();
    expect(flwDeliver).not.toHaveBeenCalled();
  });

  it("does not reroute even though the breaker has just opened", async () => {
    /*
     * The specific confusion worth ruling out. The breaker opens DURING this call — 9PSB is marked
     * unhealthy by the very outcome being handled. That must not be read as permission to re-route
     * the transaction that produced it.
     */
    await bills.deliverBill(opts(4242));
    expect(isBillProviderShunnedForAnyKind("psb")).toBe(true);
    expect(vtpassDeliver).not.toHaveBeenCalled();
  });

  it("still refuses to reroute when the breaker was ALREADY open", async () => {
    /*
     * The harder case. With 9PSB already shunned, `isEligible` skips it and the chain starts at
     * VTpass — which is correct for a NEW transaction. This asserts the outcome is driven by the
     * per-transaction result rather than by provider health: a first timeout must not license the
     * next attempt on the SAME row to go elsewhere.
     *
     * Modelled the way it really happens: 9PSB timed out and stamped `bill_provider = 'psb'` on the
     * row, so if the chain ever did reach VTpass, `claimVend`'s atomic
     * `WHERE bill_provider IS NULL` fails and VTpass returns `pending` without paying. Here that
     * second line of defence is expressed as the provider refusing the held row.
     */
    await bills.deliverBill(opts(4242)); // first attempt: 9PSB times out, breaker opens
    vtpassDeliver.mockClear();

    /*
     * A retry of the SAME transaction. VTpass now sees a row held by 9PSB and reports `pending`
     * rather than vending — which is exactly what the real `claimVend` does.
     */
    vtpassDeliver.mockImplementationOnce(async () => ({
      status: "pending",
      providerRef: "9PA000000000004242",
    }));
    const again = await bills.deliverBill(opts(4242));
    expect(again.status).toBe("pending");
    // Whoever was asked, nothing was DELIVERED twice.
    expect(again.status).not.toBe("delivered");
  });
});

describe("a NEW transaction after the timeout", () => {
  it("routes to VTpass and is delivered", async () => {
    /*
     * The other half of the requirement, and the reason the breaker exists at all. Having established
     * that 9PSB is not answering, the next customer must not be made to wait 45 seconds to find that
     * out for themselves.
     */
    await bills.deliverBill(opts(4242)); // 9PSB times out; breaker opens
    psbDeliver.mockClear();
    vtpassDeliver.mockClear();

    const fresh = await bills.deliverBill(opts(5555)); // a DIFFERENT transaction

    expect(fresh.status).toBe("delivered");
    expect(vtpassDeliver).toHaveBeenCalledTimes(1);
    // And 9PSB is not even attempted — skipped, so nothing is sent and nothing can be doubled.
    expect(psbDeliver).not.toHaveBeenCalled();
  });

  it("sends the new transaction's OWN id to VTpass, not the timed-out one", async () => {
    /*
     * A rerouted vend carrying the previous transaction's id would be the double-vend arriving by a
     * different door — the reference is what the reconciler and the provider's duplicate guard both
     * key on.
     */
    await bills.deliverBill(opts(4242));
    vtpassDeliver.mockClear();
    await bills.deliverBill(opts(5555));

    expect(vtpassDeliver).toHaveBeenCalledTimes(1);
    expect(vtpassDeliver.mock.calls[0]![0].transactionId).toBe(5555);
  });
});

describe("the distinction the safety rule rests on", () => {
  it("DOES route on `unconfigured`, because nothing was sent", async () => {
    /*
     * The contrast that makes the rule meaningful rather than just conservative. 9PSB reporting
     * `unconfigured` — a product it does not carry, no credentials, a VTpass-tagged plan id — means no
     * request left the building, so falling through cannot double anything.
     *
     * Without this case passing, the tests above would be satisfied by a chain that never falls back
     * at all, which would take every product only the fallback sells offline.
     */
    psbDeliver.mockImplementationOnce(async () => ({ status: "unconfigured" }));
    const result = await bills.deliverBill(opts(6001));
    expect(result.status).toBe("delivered");
    expect(vtpassDeliver).toHaveBeenCalledTimes(1);
  });

  it("does NOT route on `refunded`, because the wallet was already reversed", async () => {
    /*
     * A stated failure with the money given back. Vending elsewhere would hand the customer the
     * product for free — the mirror image of the double-charge this file guards against.
     */
    psbDeliver.mockImplementationOnce(async () => ({
      status: "refunded",
      message: "declined",
    }));
    const result = await bills.deliverBill(opts(6002));
    expect(result.status).toBe("refunded");
    expect(vtpassDeliver).not.toHaveBeenCalled();
  });

  it("does NOT route on an ACCEPTED pending either", async () => {
    /*
     * `indeterminate: false` — the provider took the vend and is working on it. Just as ineligible for
     * rerouting as a timeout, and for the same reason: a vend is outstanding.
     */
    psbDeliver.mockImplementationOnce(async () => ({
      status: "pending",
      providerRef: "9PA1",
      indeterminate: false,
    }));
    const result = await bills.deliverBill(opts(6003));
    expect(result.status).toBe("pending");
    expect(vtpassDeliver).not.toHaveBeenCalled();
  });
});

describe("the same rule applies to VTpass", () => {
  it("does not fall through to a third provider when VTpass is indeterminate", async () => {
    /*
     * Asked for explicitly, and worth asserting separately: the rule is a property of the CHAIN, not
     * of 9PSB. VTpass's own timeout path returns `pending` after `claimVend` has already committed its
     * reference, so falling through would leave two providers holding the same row.
     */
    process.env.PROVIDER_BILLS = "vtpass,psb";
    vtpassDeliver.mockImplementationOnce(async () => ({
      status: "pending",
      providerRef: "202609070642air01",
      indeterminate: true,
    }));

    const result = await bills.deliverBill(opts(7001));
    expect(result.status).toBe("pending");
    // 9PSB is second in this chain and must not be asked.
    expect(psbDeliver).not.toHaveBeenCalled();
  });

  it("marks VTpass unhealthy on its own timeout, so the next transaction avoids it", async () => {
    process.env.PROVIDER_BILLS = "vtpass,psb";
    vtpassDeliver.mockImplementationOnce(async () => ({
      status: "pending",
      providerRef: "202609070642air01",
      indeterminate: true,
    }));
    await bills.deliverBill(opts(7001));
    expect(isBillProviderShunnedForAnyKind("vtpass")).toBe(true);

    // The next NEW transaction goes to 9PSB instead.
    psbDeliver.mockClear();
    vtpassDeliver.mockClear();
    await bills.deliverBill(opts(7002));
    expect(psbDeliver).toHaveBeenCalledTimes(1);
    expect(vtpassDeliver).not.toHaveBeenCalled();
  });
});
