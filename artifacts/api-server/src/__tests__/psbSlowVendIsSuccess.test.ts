import { beforeEach, describe, expect, it, vi } from "vitest";

const purchaseAirtime = vi.fn();
const purchaseData = vi.fn();
const getTopupStatus = vi.fn();

const marks: { txId: number; status: string; ref?: string }[] = [];
const refunds: { txId: number; amount: number }[] = [];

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
  isVasTimeout: (e: unknown) => (e as { code?: string })?.code === "ETIMEDOUT",
  isVasDefinitiveFailure: (e: unknown) =>
    ["300", "400", "401", "403", "404"].includes(
      String((e as { providerResponseCode?: string })?.providerResponseCode),
    ),
  isVasProviderFault: (e: unknown) =>
    ["401", "403"].includes(String((e as { providerResponseCode?: string })?.providerResponseCode)),
  vasResponseCode: (e: unknown) => (e as { providerResponseCode?: string })?.providerResponseCode ?? "",
  psbVasDebitAccountConfigured: true,
}));

vi.mock("../db", () => ({
  db: {
    update: () => ({
      set: (v: Record<string, unknown>) => ({
        where: async () => {
          marks.push({ txId: -1, status: String(v.status), ref: v.gatewayTransactionReference as string });
        },
      }),
    }),
  },
  pool: {},
}));
vi.mock("../storage", () => ({
  storage: {
    creditWallet: async (_w: number, amount: number) => {
      refunds.push({ txId: -1, amount });
    },
  },
}));
vi.mock("../refundGuard", () => ({ isDuplicateRefund: () => false }));

const { deliverBill } = await import("../psb-bills.js");

function opts() {
  return {
    kind: "airtime" as const,
    transactionId: 4242,
    productKey: "AIRTEL",
    customerId: "09124455555",
    amount: 100,
    walletId: 7,
    refundAmount: 100,
    refundNote: "refund",
    needsValidation: false,
  };
}

beforeEach(() => {
  marks.length = 0;
  refunds.length = 0;
  purchaseAirtime.mockReset();
  purchaseData.mockReset();
  getTopupStatus.mockReset();
});

describe("a SLOW SUCCESSFUL vend", () => {
  it("is delivered, not pending", async () => {
    purchaseAirtime.mockResolvedValue({
      status: "success",
      message: "Airtime topup successful",
      raw: { status: "success", responseCode: "200" },
    });

    const result = await deliverBill(opts());
    expect(result.status).toBe("delivered");
    expect(result.providerRef).toMatch(/^9PA\d{15}$/);
  });

  it("marks the ledger row completed, and does not refund", async () => {
    purchaseAirtime.mockResolvedValue({ status: "success", message: "ok", raw: {} });
    await deliverBill(opts());
    expect(marks.map((m) => m.status)).toContain("completed");
    expect(marks.map((m) => m.status)).not.toContain("processing");
    expect(refunds).toHaveLength(0);
  });

  it("does not requery a vend that already said success", async () => {
    purchaseAirtime.mockResolvedValue({ status: "success", message: "ok", raw: {} });
    await deliverBill(opts());
    expect(getTopupStatus).not.toHaveBeenCalled();
  });

  it("carries the same reference the requery would use", async () => {
    purchaseAirtime.mockResolvedValue({ status: "success", message: "ok", raw: {} });
    const result = await deliverBill(opts());
    expect(result.providerRef).toBe("9PA000000000004242");
    expect(result.providerRef!.length).toBe(18);
  });

  it("does the same for a slow successful DATA vend", async () => {
    purchaseData.mockResolvedValue({ status: "success", message: "Data topup Successful", raw: {} });
    const result = await deliverBill({ ...opts(), kind: "data", productKey: "AIRTEL:AIR-250MB-43" });
    expect(result.status).toBe("delivered");
    expect(refunds).toHaveLength(0);
  });
});

describe("an IN-PROGRESS vend", () => {
  it("requeries, and parks as pending when still unresolved", async () => {
    purchaseAirtime.mockResolvedValue({ status: "pending", message: "Transaction in progress.", raw: {} });
    getTopupStatus.mockResolvedValue({ status: "pending", description: "Transaction pending" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("pending");
    expect(getTopupStatus).toHaveBeenCalled();
    expect(refunds).toHaveLength(0);
    expect(marks.map((m) => m.status)).toContain("processing");
  });

  it("is NOT flagged indeterminate — the provider answered", async () => {
    purchaseAirtime.mockResolvedValue({ status: "pending", message: "in progress", raw: {} });
    getTopupStatus.mockResolvedValue({ status: "pending", description: "pending" });
    const result = await deliverBill(opts());
    expect(result.indeterminate).not.toBe(true);
  });

  it("becomes delivered when the requery confirms it", async () => {
    purchaseAirtime.mockResolvedValue({ status: "pending", message: "in progress", raw: {} });
    getTopupStatus.mockResolvedValue({ status: "success", description: "Transaction success" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("delivered");
    expect(marks.map((m) => m.status)).toContain("completed");
    expect(refunds).toHaveLength(0);
  });

  it("refunds when the requery reports a terminal failure", async () => {
    purchaseAirtime.mockResolvedValue({ status: "pending", message: "in progress", raw: {} });
    getTopupStatus.mockResolvedValue({ status: "failed", description: "Transaction failed" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("refunded");
    expect(refunds).toHaveLength(1);
  });
});

describe("a DEFINITIVE failure", () => {
  it("refunds without polling when 9PSB has a record of the reference", async () => {
    const err: Error & { providerResponseCode?: string } = new Error("Failure persisting transaction");
    err.providerResponseCode = "300";
    purchaseAirtime.mockRejectedValue(err);
    getTopupStatus.mockResolvedValue({ status: "failed", description: "Transaction failed" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("refunded");
    expect(result.message).toBe("This top-up did not go through. Your wallet has been refunded in full.");
    expect(result.message).not.toContain("responseCode");
    expect(result.message).not.toContain("9PSB");
    expect(refunds).toHaveLength(1);
    // One existence check, never the pending-vend poll loop.
    expect(getTopupStatus).toHaveBeenCalledTimes(1);
  });

  it("hands over to the next provider when 9PSB never recorded the reference", async () => {
    const err: Error & { providerResponseCode?: string } = new Error("V001");
    err.providerResponseCode = "300";
    purchaseAirtime.mockRejectedValue(err);
    getTopupStatus.mockResolvedValue({ status: "failed", description: "Transaction with reference 'PPY-X' not found" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("unconfigured");
    expect(refunds).toHaveLength(0);
  });

  it("never hands over a duplicate-reference refusal", async () => {
    const err: Error & { providerResponseCode?: string } = new Error("Duplicate transaction Reference - 'PPY-X'");
    err.providerResponseCode = "300";
    purchaseAirtime.mockRejectedValue(err);
    getTopupStatus.mockResolvedValue({ status: "failed", description: "not found" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("refunded");
    expect(getTopupStatus).not.toHaveBeenCalled();
  });
});

describe("a TIMEOUT", () => {
  it("parks as pending AND flags indeterminate", async () => {
    const err: Error & { code?: string } = new Error("9PSB VAS timeout");
    err.code = "ETIMEDOUT";
    purchaseAirtime.mockRejectedValue(err);
    getTopupStatus.mockResolvedValue({ status: "pending", description: "pending" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("pending");
    expect(result.indeterminate).toBe(true);
    expect(refunds).toHaveLength(0);
  });

  it("still resolves to delivered if the requery catches the completion", async () => {
    const err: Error & { code?: string } = new Error("9PSB VAS timeout");
    err.code = "ETIMEDOUT";
    purchaseAirtime.mockRejectedValue(err);
    getTopupStatus.mockResolvedValue({ status: "success", description: "Transaction success" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("delivered");
    expect(refunds).toHaveLength(0);
  });
});
