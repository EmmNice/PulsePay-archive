/**
 * Re-pricing a recurring charge, and the fee that goes with it.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The engine used to debit `subscriptions.amount` — a figure captured once at sign-up — for ever,
 * and never imported `fees.ts`. Two live consequences:
 *
 *   - a DSTV bouquet moving ₦19,000 → ₦21,000 meant we kept sending ₦19,000, the provider rejected
 *     it, and the renewal failed every month for a reason nothing in the app explained;
 *   - recurring renewals escaped the convenience fee the interactive routes charge, which is both a
 *     revenue leak and a visible inconsistency: paying DSTV by hand cost ₦200 more than paying it
 *     on a schedule.
 *
 * The assertions worth having here are about what is NOT re-priced and what fails safe, because
 * this code runs unattended against third-party catalogues.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { ResolvedBillerTarget } from "../billerTarget";

const cataloguePrice = vi.fn();
const dataPlan = vi.fn();
const convenienceFee = vi.fn();

vi.mock("../../billerCatalogue.js", () => ({
  resolveCataloguePrice: (...a: unknown[]) => cataloguePrice(...a),
}));
vi.mock("../../dataPlans.js", () => ({
  resolveDataPlan: (...a: unknown[]) => dataPlan(...a),
}));
vi.mock("../../fees.js", () => ({
  computeUtilityConvenienceFee: (...a: unknown[]) => convenienceFee(...a),
}));

const { livePriceFor, priceRecurringCharge } = await import("../pricing");

function target(over: Partial<ResolvedBillerTarget> = {}): ResolvedBillerTarget {
  return {
    kind: "cable",
    productKey: "dstv:compact",
    customerId: "1234567890",
    needsValidation: false,
    ...over,
  } as ResolvedBillerTarget;
}

beforeEach(() => {
  cataloguePrice.mockReset();
  dataPlan.mockReset();
  convenienceFee.mockReset();
  convenienceFee.mockResolvedValue(0);
});

describe("which products get re-priced", () => {
  it("re-prices cable from the bouquet catalogue", async () => {
    cataloguePrice.mockResolvedValue({ amount: 21_000, label: "DSTV Compact", itemId: "x" });
    expect(await livePriceFor(target())).toBe(21_000);
    expect(cataloguePrice).toHaveBeenCalledWith("cable", "dstv", "compact");
  });

  it("re-prices data from the plan catalogue, for the destination NUMBER", async () => {
    /*
     * Per number, not per network: `resolveDataPlan` fetches the catalogue for the MSISDN so a
     * ported line is priced on the network it actually sits on.
     */
    dataPlan.mockResolvedValue({ plan: { price: 3_500 } });
    const t = target({ kind: "data", productKey: "MTN:1001", phoneNumber: "08031234567" });
    expect(await livePriceFor(t)).toBe(3_500);
    expect(dataPlan).toHaveBeenCalledWith("08031234567", "1001");
  });

  it("does NOT re-price airtime — the amount is the customer's choice", async () => {
    /*
     * ₦500 of airtime is ₦500. There is no tariff to look up, and returning a "live price" here
     * would be overwriting a decision the customer made.
     */
    expect(await livePriceFor(target({ kind: "airtime", productKey: "MTN:airtime" }))).toBeNull();
    expect(cataloguePrice).not.toHaveBeenCalled();
    expect(dataPlan).not.toHaveBeenCalled();
  });

  it("does NOT re-price electricity — likewise customer-chosen", async () => {
    // You buy ₦5,000 of power. How many units that is, is the provider's business.
    expect(await livePriceFor(target({ kind: "electricity", productKey: "ikeja:prepaid" }))).toBeNull();
    expect(cataloguePrice).not.toHaveBeenCalled();
  });
});

describe("failing safe, because this runs unattended", () => {
  it("returns null when the catalogue cannot price the item", async () => {
    cataloguePrice.mockResolvedValue(null);
    expect(await livePriceFor(target())).toBeNull();
  });

  it("returns null rather than throwing when the catalogue is unreachable", async () => {
    /*
     * The most important one. A provider having a bad afternoon must degrade to the stored amount,
     * not suspend somebody's television.
     */
    cataloguePrice.mockRejectedValue(new Error("upstream timeout"));
    await expect(livePriceFor(target())).resolves.toBeNull();
  });

  it("refuses a zero or negative catalogue price instead of debiting it", async () => {
    cataloguePrice.mockResolvedValue({ amount: 0, label: "x", itemId: "x" });
    expect(await livePriceFor(target())).toBeNull();
    cataloguePrice.mockResolvedValue({ amount: -500, label: "x", itemId: "x" });
    expect(await livePriceFor(target())).toBeNull();
  });

  it("keeps the stored amount when re-pricing yields nothing", async () => {
    cataloguePrice.mockResolvedValue(null);
    const charge = await priceRecurringCharge({
      storedAmount: 19_000,
      target: target(),
      authorisedMaxAmount: "25000.00",
    });
    expect(charge.total).toBe(19_000);
    expect(charge.repriced).toBe(false);
  });
});

describe("the convenience fee", () => {
  it("is added to a cable renewal, and named as ours", async () => {
    cataloguePrice.mockResolvedValue({ amount: 19_000, label: "x", itemId: "x" });
    convenienceFee.mockResolvedValue(200);
    const charge = await priceRecurringCharge({
      storedAmount: 19_000,
      target: target(),
      authorisedMaxAmount: "25000.00",
    });
    expect(charge.base).toBe(19_000);
    expect(charge.fee).toBe(200);
    expect(charge.total).toBe(19_200);
    expect(convenienceFee).toHaveBeenCalledWith("cable", "dstv");
  });

  it("is NOT added to data or airtime", async () => {
    /*
     * Those carry a discount instead, and the two are mutually exclusive per product — the same
     * rule CheckoutSheet documents on the client.
     */
    dataPlan.mockResolvedValue({ plan: { price: 3_500 } });
    const charge = await priceRecurringCharge({
      storedAmount: 3_500,
      target: target({ kind: "data", productKey: "MTN:1001", phoneNumber: "08031234567" }),
      authorisedMaxAmount: "5000.00",
    });
    expect(charge.fee).toBe(0);
    expect(convenienceFee).not.toHaveBeenCalled();
  });

  it("adds nothing at all for a standing commitment with no biller", async () => {
    // A row named "Rent" buys nothing from anybody. Nothing to price, nothing to charge on top.
    const charge = await priceRecurringCharge({
      storedAmount: 150_000,
      target: null,
      authorisedMaxAmount: null,
    });
    expect(charge.total).toBe(150_000);
    expect(charge.fee).toBe(0);
    expect(charge.repriced).toBe(false);
    expect(charge.refusedReason).toBeUndefined();
  });
});

describe("the mandate is what makes re-pricing safe", () => {
  it("refuses a live price that exceeds the authorised ceiling", async () => {
    /*
     * Without this, "re-fetch the live price" means a background job debits whatever a third
     * party's catalogue returns. This is the case where the catalogue is wrong, not the tariff.
     */
    cataloguePrice.mockResolvedValue({ amount: 190_000, label: "x", itemId: "x" });
    const charge = await priceRecurringCharge({
      storedAmount: 19_000,
      target: target(),
      authorisedMaxAmount: "21000.00",
    });
    expect(charge.refusedReason).toBeTruthy();
    expect(charge.total).toBe(190_000);
  });

  it("allows a modest rise within the ceiling", async () => {
    cataloguePrice.mockResolvedValue({ amount: 20_500, label: "x", itemId: "x" });
    const charge = await priceRecurringCharge({
      storedAmount: 19_000,
      target: target(),
      authorisedMaxAmount: "21000.00",
    });
    expect(charge.refusedReason).toBeUndefined();
    expect(charge.repriced).toBe(true);
    expect(charge.total).toBe(20_500);
  });

  it("counts the FEE against the ceiling too", async () => {
    /*
     * The fee is part of what leaves the wallet, so a ceiling checked against the bare product
     * price would let the real debit exceed what the customer authorised.
     */
    cataloguePrice.mockResolvedValue({ amount: 20_900, label: "x", itemId: "x" });
    convenienceFee.mockResolvedValue(200);
    const charge = await priceRecurringCharge({
      storedAmount: 19_000,
      target: target(),
      authorisedMaxAmount: "21000.00",
    });
    expect(charge.total).toBe(21_100);
    expect(charge.refusedReason).toBeTruthy();
  });

  it("never blocks a price that has fallen, ceiling or no ceiling", async () => {
    cataloguePrice.mockResolvedValue({ amount: 15_000, label: "x", itemId: "x" });
    const charge = await priceRecurringCharge({
      storedAmount: 19_000,
      target: target(),
      authorisedMaxAmount: null,
    });
    expect(charge.refusedReason).toBeUndefined();
    expect(charge.total).toBe(15_000);
  });

  it("keeps the total money-shaped for a numeric(12,2) column", async () => {
    cataloguePrice.mockResolvedValue({ amount: 1999.995, label: "x", itemId: "x" });
    convenienceFee.mockResolvedValue(0.005);
    const charge = await priceRecurringCharge({
      storedAmount: 1000,
      target: target(),
      authorisedMaxAmount: "5000.00",
    });
    expect(charge.total).toBe(Math.round(charge.total * 100) / 100);
  });
});
