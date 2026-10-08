import { beforeEach, describe, expect, it, vi } from "vitest";

type ProviderResult = {
  status: "unconfigured" | "delivered" | "pending" | "refunded";
  providerRef?: string;
  token?: string;
  message?: string;
  indeterminate?: boolean;
};

type Attempt = { transactionId: number; kind: string; productKey: string };

const psbDeliver = vi.fn(
  async (_opts: Attempt): Promise<ProviderResult> => ({
    status: "pending",
    providerRef: "9PA000000000004242",
    indeterminate: true,
    message: "9PSB VAS timeout: purchaseAirtime did not respond within 12000ms",
  }),
);

const vtpassDeliver = vi.fn(
  async (_opts: Attempt): Promise<ProviderResult> => ({
    status: "delivered",
    providerRef: "202609070642air01",
  }),
);

const flwDeliver = vi.fn(
  async (_opts: Attempt): Promise<ProviderResult> => ({ status: "unconfigured" }),
);
const psbReconcile = vi.fn(async () => {});
const vtpassReconcile = vi.fn(async () => {});
const flwReconcile = vi.fn(async () => {});
let psbEnabled = true;
let vtpassEnabled = true;
let flwEnabled = false;

vi.mock("../psb-bills", () => ({
  deliverBill: (o: Attempt) => psbDeliver(o),
  getProductMap: vi.fn(),
  setProductMap: vi.fn(),
  verifyBillerCustomer: vi.fn(),
  reconcilePendingBills: () => psbReconcile(),
}));
vi.mock("../vtpass-bills", () => ({
  deliverBill: (o: Attempt) => vtpassDeliver(o),
  billProviderEnabled: () => vtpassEnabled,
  getProductMap: vi.fn(),
  setProductMap: vi.fn(),
  reconcilePendingBills: () => vtpassReconcile(),
}));
vi.mock("../flutterwave-bills", () => ({
  deliverBill: (o: Attempt) => flwDeliver(o),
  getProductMap: vi.fn(),
  setProductMap: vi.fn(),
  reconcilePendingBills: () => flwReconcile(),
  getBillerCategories: vi.fn(),
  getElectricityBillers: vi.fn(),
}));
vi.mock("../psb-vas", () => ({
  get psbVasEnabled() { return psbEnabled; },
  getCategories: vi.fn(),
  getCategoryBillers: vi.fn(),
  getBillerFields: vi.fn(),
}));
vi.mock("../flutterwave", () => ({
  get flutterwaveEnabled() { return flwEnabled; },
}));
vi.mock("../vtpass", () => ({ serviceVariations: vi.fn() }));
vi.mock("../billers/vtpassCatalogue", () => ({ verifyVtpassCustomer: vi.fn() }));
vi.mock("../refundGuard", () => ({ isDuplicateRefund: () => false }));

vi.mock("../db", () => ({
  get db(): never {
    throw new Error("no wallet movement is owed for an indeterminate vend");
  },
  pool: {},
}));
vi.mock("../storage", () => ({ storage: {} }));

const bills = await import("../bills.js");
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
  psbEnabled = true;
  vtpassEnabled = true;
  flwEnabled = false;
  resetBillProviderHealth();
  psbDeliver.mockClear();
  vtpassDeliver.mockClear();
  flwDeliver.mockClear();
  psbReconcile.mockClear();
  vtpassReconcile.mockClear();
  flwReconcile.mockClear();
  process.env.PROVIDER_BILLS = "psb,vtpass";
});

describe("a 9PSB timeout on the transaction in flight", () => {
  it("is reported as pending, not refunded and not delivered", async () => {
    const result = await bills.deliverBill(opts(4242));
    expect(result.status).toBe("pending");
  });

  it("does NOT vend the same transaction through VTpass", async () => {
    await bills.deliverBill(opts(4242));
    expect(psbDeliver).toHaveBeenCalledTimes(1);
    expect(vtpassDeliver).not.toHaveBeenCalled();
    expect(flwDeliver).not.toHaveBeenCalled();
  });

  it("does not reroute even though the breaker has just opened", async () => {
    await bills.deliverBill(opts(4242));
    expect(isBillProviderShunnedForAnyKind("psb")).toBe(true);
    expect(vtpassDeliver).not.toHaveBeenCalled();
  });

  it("still refuses to reroute when the breaker was ALREADY open", async () => {
    await bills.deliverBill(opts(4242));
    vtpassDeliver.mockClear();

    vtpassDeliver.mockImplementationOnce(async () => ({
      status: "pending",
      providerRef: "9PA000000000004242",
    }));
    const again = await bills.deliverBill(opts(4242));
    expect(again.status).toBe("pending");
    expect(again.status).not.toBe("delivered");
  });
});

describe("a NEW transaction after the timeout", () => {
  it("routes to VTpass and is delivered", async () => {
    await bills.deliverBill(opts(4242));
    psbDeliver.mockClear();
    vtpassDeliver.mockClear();

    const fresh = await bills.deliverBill(opts(5555));

    expect(fresh.status).toBe("delivered");
    expect(vtpassDeliver).toHaveBeenCalledTimes(1);
    expect(psbDeliver).not.toHaveBeenCalled();
  });

  it("sends the new transaction's OWN id to VTpass, not the timed-out one", async () => {
    await bills.deliverBill(opts(4242));
    vtpassDeliver.mockClear();
    await bills.deliverBill(opts(5555));

    expect(vtpassDeliver).toHaveBeenCalledTimes(1);
    expect(vtpassDeliver.mock.calls[0]![0].transactionId).toBe(5555);
  });
});

describe("the distinction the safety rule rests on", () => {
  it("DOES route on `unconfigured`, because nothing was sent", async () => {
    psbDeliver.mockImplementationOnce(async () => ({ status: "unconfigured" }));
    const result = await bills.deliverBill(opts(6001));
    expect(result.status).toBe("delivered");
    expect(vtpassDeliver).toHaveBeenCalledTimes(1);
  });

  it("does NOT route on `refunded`, because the wallet was already reversed", async () => {
    psbDeliver.mockImplementationOnce(async () => ({
      status: "refunded",
      message: "declined",
    }));
    const result = await bills.deliverBill(opts(6002));
    expect(result.status).toBe("refunded");
    expect(vtpassDeliver).not.toHaveBeenCalled();
  });

  it("does NOT route on an ACCEPTED pending either", async () => {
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
    process.env.PROVIDER_BILLS = "vtpass,psb";
    vtpassDeliver.mockImplementationOnce(async () => ({
      status: "pending",
      providerRef: "202609070642air01",
      indeterminate: true,
    }));

    const result = await bills.deliverBill(opts(7001));
    expect(result.status).toBe("pending");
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

    psbDeliver.mockClear();
    vtpassDeliver.mockClear();
    await bills.deliverBill(opts(7002));
    expect(psbDeliver).toHaveBeenCalledTimes(1);
    expect(vtpassDeliver).not.toHaveBeenCalled();
  });
});

describe("bill reconciliation scheduler policy", () => {
  it("runs maintenance that opts in while all new vending is disabled", async () => {
    psbEnabled = false;
    vtpassEnabled = false;
    flwEnabled = false;

    await bills.reconcilePendingBills();

    expect(psbReconcile).toHaveBeenCalledOnce();
    expect(vtpassReconcile).not.toHaveBeenCalled();
    expect(flwReconcile).not.toHaveBeenCalled();
  });
});
