import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const purchaseAirtime = vi.fn();
const purchaseData = vi.fn();
const getTopupStatus = vi.fn();

const marks: { status: string; ref?: string }[] = [];
const refunds: { amount: number }[] = [];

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
          marks.push({ status: String(v.status), ref: v.gatewayTransactionReference as string });
        },
      }),
    }),
  },
  pool: {},
}));
vi.mock("../storage", () => ({
  storage: {
    creditWallet: async (_w: number, amount: number) => {
      refunds.push({ amount });
    },
  },
}));
vi.mock("../refundGuard", () => ({ isDuplicateRefund: () => false }));

const { deliverBill } = await import("../psb-bills.js");

function vasError(responseCode: string, message = "refused") {
  const err: any = new Error(message);
  err.providerResponseCode = responseCode;
  return err;
}

function dataOpts() {
  return {
    kind: "data" as const,
    transactionId: 4242,
    productKey: "AIRTEL:AIR-250MB-43",
    customerId: "09124455555",
    amount: 250,
    walletId: 7,
    refundAmount: 250,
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

describe("a 401/403 from 9PSB reports unconfigured, so the chain reaches Flutterwave", () => {
  it.each(["401", "403"])("responseCode %s → unconfigured, and NO refund", async (code) => {
    purchaseData.mockRejectedValue(vasError(code, "Unauthorized"));

    const result = await deliverBill(dataOpts());

    expect(result.status).toBe("unconfigured");
    expect(refunds).toHaveLength(0);
  });

  it("does not park the row as processing — there is nothing in flight", async () => {
    purchaseData.mockRejectedValue(vasError("403"));
    await deliverBill(dataOpts());
    expect(marks.map((m) => m.status)).not.toContain("processing");
    expect(marks.map((m) => m.status)).not.toContain("completed");
  });

  it("never requeries — a refusal of the caller is not a mystery to resolve", async () => {
    purchaseData.mockRejectedValue(vasError("401"));
    await deliverBill(dataOpts());
    expect(getTopupStatus).not.toHaveBeenCalled();
  });

  it("says which code it was, so the log explains the reroute", async () => {
    purchaseData.mockRejectedValue(vasError("403"));
    const result = await deliverBill(dataOpts());
    expect(result.message).toContain("403");
  });
});

describe("a customer-specific decline is still refunded, and still terminal", () => {
  it.each(["300", "400", "404"])("responseCode %s → refunded, not unconfigured", async (code) => {
    purchaseData.mockRejectedValue(vasError(code, "Failure persisting transaction"));

    const result = await deliverBill(dataOpts());

    expect(result.status).toBe("refunded");
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount).toBe(250);
  });
});

describe("a parked pending is only a health signal when the provider said so", () => {
  it("flags indeterminate when the status endpoint gives no verdict", async () => {
    purchaseData.mockResolvedValue({ status: "pending", message: "Transaction in progress.", raw: {} });
    getTopupStatus.mockResolvedValue({ status: "404", description: "Transaction not found" });

    const result = await deliverBill(dataOpts());

    expect(result.status).toBe("pending");
    expect(result.indeterminate).toBe(true);
    expect(refunds).toHaveLength(0);
  });

  it("does NOT flag indeterminate when the provider states IN PROGRESS", async () => {
    purchaseData.mockResolvedValue({ status: "pending", message: "Transaction in progress.", raw: {} });
    getTopupStatus.mockResolvedValue({ status: "pending", description: "Transaction pending" });

    const result = await deliverBill(dataOpts());

    expect(result.status).toBe("pending");
    expect(result.indeterminate).not.toBe(true);
    expect(refunds).toHaveLength(0);
  });
});

describe("the electricity and cable branch carries the same guard", () => {
  const SRC = readFileSync(join(import.meta.dirname, "..", "psb-bills.ts"), "utf8");

  const faultChecks = () => [...SRC.matchAll(/if \(isVasProviderFault\(err\)\) \{/g)];
  const declineChecks = () => [...SRC.matchAll(/if \(isVasDefinitiveFailure\(err\)\) \{/g)];

  it("checks isVasProviderFault before isVasDefinitiveFailure, in both branches", () => {
    const faults = faultChecks();
    const declines = declineChecks();
    expect(faults).toHaveLength(2);
    expect(declines).toHaveLength(2);
    expect(faults[0]!.index).toBeLessThan(declines[0]!.index);
    expect(faults[1]!.index).toBeLessThan(declines[1]!.index);
  });

  it("returns unconfigured rather than calling doRefund on a caller refusal", () => {
    const declines = declineChecks();
    faultChecks().forEach((m, i) => {
      const block = SRC.slice(m.index!, declines[i]!.index!);
      expect(block).toContain('status: "unconfigured"');
      expect(block).not.toContain("doRefund");
    });
  });
});
