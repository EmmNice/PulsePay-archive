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
    dataPlan.mockResolvedValue({ plan: { price: 3_500 } });
    const t = target({ kind: "data", productKey: "MTN:1001", phoneNumber: "08031234567" });
    expect(await livePriceFor(t)).toBe(3_500);
    expect(dataPlan).toHaveBeenCalledWith("08031234567", "1001");
  });

  it("does NOT re-price airtime — the amount is the customer's choice", async () => {
    expect(await livePriceFor(target({ kind: "airtime", productKey: "MTN:airtime" }))).toBeNull();
    expect(cataloguePrice).not.toHaveBeenCalled();
    expect(dataPlan).not.toHaveBeenCalled();
  });

  it("does NOT re-price electricity — likewise customer-chosen", async () => {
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
