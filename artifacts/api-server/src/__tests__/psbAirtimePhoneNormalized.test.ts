import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const purchaseAirtime = vi.fn();
const purchaseData = vi.fn();
const getTopupStatus = vi.fn();

vi.mock("../psb-vas", () => ({
  psbVasEnabled: true,
  vasSandboxMode: () => true,
  toPsbNetworkName: (n: string) => n.trim().toUpperCase(),
  purchaseAirtime: (...a: unknown[]) => purchaseAirtime(...(a as [])),
  purchaseData: (...a: unknown[]) => purchaseData(...(a as [])),
  getTopupStatus: (...a: unknown[]) => getTopupStatus(...(a as [])),
  getBillerFields: vi.fn(),
  validateBillerInputs: vi.fn(),
  initiateBillsPayment: vi.fn(),
  getBillsPaymentStatus: vi.fn(),
  isVasTimeout: () => false,
  isVasDefinitiveFailure: () => false,
  isVasProviderFault: () => false,
  vasResponseCode: () => null,
  psbVasDebitAccountConfigured: true,
}));

vi.mock("../db", () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    update: () => ({ set: () => ({ where: async () => {} }) }),
  },
  pool: {},
}));
vi.mock("../storage", () => ({
  storage: { creditWallet: async () => {} },
}));
vi.mock("../refundGuard", () => ({ isDuplicateRefund: () => false }));

const { deliverBill } = await import("../psb-bills.js");

function airtime(customerId: string) {
  return {
    kind: "airtime" as const,
    transactionId: 7001,
    productKey: "MTN",
    customerId,
    amount: 500,
    walletId: 3,
    refundAmount: 500,
    refundNote: "refund",
    needsValidation: false,
  };
}

beforeEach(() => {
  purchaseAirtime.mockReset();
  purchaseData.mockReset();
  purchaseAirtime.mockResolvedValue({ status: "success", message: "ok", raw: {} });
  purchaseData.mockResolvedValue({ status: "success", message: "ok", raw: {} });
});

describe("the recipient number is canonicalised before 9PSB sees it", () => {
  it("converts +234 to a leading-zero 11-digit number", async () => {
    await deliverBill(airtime("+2348012345678"));
    expect(purchaseAirtime.mock.calls[0][0].phoneNumber).toBe("08012345678");
  });

  it("prepends the trunk zero to a 10-digit number", async () => {
    await deliverBill(airtime("8012345678"));
    expect(purchaseAirtime.mock.calls[0][0].phoneNumber).toBe("08012345678");
  });

  it("leaves an already-canonical number untouched", async () => {
    await deliverBill(airtime("08012345678"));
    expect(purchaseAirtime.mock.calls[0][0].phoneNumber).toBe("08012345678");
  });

  it("passes an unnormalizable value through unchanged rather than blocking", async () => {
    await deliverBill(airtime("not-a-number"));
    expect(purchaseAirtime.mock.calls[0][0].phoneNumber).toBe("not-a-number");
  });

  it("applies the same normalization to a data top-up", async () => {
    await deliverBill({ ...airtime("2348012345678"), kind: "data", productKey: "MTN:mtn-1gb" });
    expect(purchaseData.mock.calls[0][0].phoneNumber).toBe("08012345678");
  });
});
