import { beforeEach, describe, expect, it, vi } from "vitest";

const validateBillerInputs = vi.fn();
const initiateBillsPayment = vi.fn();
const getBillerFields = vi.fn();
const getBillsPaymentStatus = vi.fn();

const marks: string[] = [];
const refunds: number[] = [];

vi.mock("../psb-vas", () => ({
  psbVasEnabled: true,
  vasSandboxMode: () => true,
  toPsbNetworkName: (n: string) => n.trim().toUpperCase(),
  purchaseAirtime: vi.fn(),
  purchaseData: vi.fn(),
  getTopupStatus: vi.fn(),
  getBillerFields: (...a: unknown[]) => getBillerFields(...(a as [])),
  validateBillerInputs: (...a: unknown[]) => validateBillerInputs(...(a as [])),
  initiateBillsPayment: (...a: unknown[]) => initiateBillsPayment(...(a as [])),
  getBillsPaymentStatus: (...a: unknown[]) => getBillsPaymentStatus(...(a as [])),
  isVasTimeout: (e: unknown) => (e as { code?: string })?.code === "ETIMEDOUT",
  isVasDefinitiveFailure: (e: unknown) =>
    ["300", "400", "401", "403", "404"].includes(
      String((e as { providerResponseCode?: string })?.providerResponseCode),
    ),
  isVasProviderFault: (e: unknown) =>
    ["401", "403"].includes(String((e as { providerResponseCode?: string })?.providerResponseCode)),
  vasResponseCode: (e: unknown) => (e as { providerResponseCode?: string })?.providerResponseCode ?? null,
  psbVasDebitAccountConfigured: true,
}));

vi.mock("../db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => [
          {
            value: JSON.stringify({
              electricity: { "ikeja-electric:prepaid": "BP-IKEJA", "ikeja-electric:postpaid": "BP-IKEJA" },
              cable: { "DSTV:Compact": "CW-DSTV" },
            }),
          },
        ],
      }),
    }),
    update: () => ({ set: (v: Record<string, unknown>) => ({ where: async () => { marks.push(String(v.status)); } }) }),
  },
  pool: {},
}));
vi.mock("../storage", () => ({
  storage: { creditWallet: async (_w: number, amount: number) => { refunds.push(amount); } },
}));
vi.mock("../refundGuard", () => ({ isDuplicateRefund: () => false }));

const { deliverBill, psbMeterItemId } = await import("../psb-bills.js");

const DSTV_ITEMS = [
  { itemId: "ng_dstv_compe36", itemName: "DStv Compact - N19,000", amount: "19000" },
  { itemId: "ng_dstv_compe36+ng_dstv_gwalle36", itemName: "DStv Compact + Great Wall - N22,800", amount: "22800" },
  { itemId: "ng_dstv_compe36+ng_dstv_movies", itemName: "DStv Compact + Movie Bundle - N22,500", amount: "22500" },
  { itemId: "ng_dstv_compe36+ng_dstv_showcompe3", itemName: "DStv Compact + Showmax - N20,750", amount: "20750" },
];

function elec(type: "prepaid" | "postpaid", amount = 1000) {
  return {
    kind: "electricity" as const,
    transactionId: 5101,
    productKey: `ikeja-electric:${type}`,
    customerId: "1111111111111",
    amount,
    walletId: 7,
    refundAmount: amount,
    refundNote: "refund",
    needsValidation: true,
    phoneNumber: "08031234567",
  };
}

function cable(
  amount: number,
  itemId: string | null = "ng_dstv_compe36",
  phoneNumber: string | null = "08031234567",
) {
  return {
    kind: "cable" as const,
    transactionId: 5202,
    productKey: "DSTV:Compact",
    customerId: "1212121212",
    amount,
    ...(itemId === null ? {} : { itemId }),
    walletId: 7,
    refundAmount: amount,
    refundNote: "refund",
    needsValidation: true,
    ...(phoneNumber === null ? {} : { phoneNumber }),
  };
}

beforeEach(() => {
  marks.length = 0;
  refunds.length = 0;
  validateBillerInputs.mockReset();
  initiateBillsPayment.mockReset();
  getBillerFields.mockReset();
  getBillsPaymentStatus.mockReset();
  getBillerFields.mockResolvedValue([
    { fieldName: "customerId", fieldDescription: "Enter Smart Card Number", validation: "Y" },
    { fieldName: "itemId", fieldDescription: "Select Bouquet", isSelectData: "Y", items: DSTV_ITEMS },
  ]);
  validateBillerInputs.mockResolvedValue({ customerName: "Kubra Oyinkansola", otherField: "1212121212", raw: {} });
  initiateBillsPayment.mockResolvedValue({ status: "success", message: "Payment Successful", isToken: false, raw: {} });
});

describe("electricity: prepaid and postpaid map to 9PSB's vend types", () => {
  it("translates the product key directly", () => {
    expect(psbMeterItemId("ikeja-electric:prepaid")).toBe("VT01");
    expect(psbMeterItemId("ikeja-electric:postpaid")).toBe("VT02");
    expect(psbMeterItemId("Abuja-Electric:PREPAID")).toBe("VT01");
    expect(psbMeterItemId("eko-electric: postpaid ")).toBe("VT02");
  });

  it("refuses a key with no meter type rather than guessing one", () => {
    expect(psbMeterItemId("ikeja-electric")).toBeNull();
    expect(psbMeterItemId("ikeja-electric:")).toBeNull();
    expect(psbMeterItemId("ikeja-electric:smart")).toBeNull();
    expect(psbMeterItemId("")).toBeNull();
  });

  it("sends VT01 to BOTH validate and pay for a prepaid meter", async () => {
    await deliverBill(elec("prepaid"));
    expect(validateBillerInputs.mock.calls[0][0]).toMatchObject({ billerId: "BP-IKEJA", itemId: "VT01" });
    expect(initiateBillsPayment.mock.calls[0][0]).toMatchObject({ billerId: "BP-IKEJA", itemId: "VT01" });
  });

  it("sends VT02 for a postpaid meter", async () => {
    await deliverBill(elec("postpaid"));
    expect(validateBillerInputs.mock.calls[0][0]).toMatchObject({ itemId: "VT02" });
    expect(initiateBillsPayment.mock.calls[0][0]).toMatchObject({ itemId: "VT02" });
  });

  it("never sends an empty itemId", async () => {
    await deliverBill(elec("prepaid"));
    for (const call of [...validateBillerInputs.mock.calls, ...initiateBillsPayment.mock.calls]) {
      expect(call[0].itemId).toBeTruthy();
    }
  });
});

describe("cable: the bouquet comes from the mapping, not from the price", () => {
  it("vends exactly the mapped itemId, whatever the retail price is", async () => {
    const result = await deliverBill(cable(30000, "ng_dstv_compe36"));
    expect(result.status).toBe("delivered");
    expect(initiateBillsPayment.mock.calls[0][0]).toMatchObject({
      billerId: "CW-DSTV",
      itemId: "ng_dstv_compe36",
    });
  });

  it("honours a DIFFERENT mapped bouquet at the same retail price", async () => {
    await deliverBill(cable(30000, "ng_dstv_compe36+ng_dstv_gwalle36"));
    expect(initiateBillsPayment.mock.calls[0][0]).toMatchObject({
      itemId: "ng_dstv_compe36+ng_dstv_gwalle36",
    });
  });

  it("reports unconfigured — and sends NOTHING — when the product is not mapped", async () => {
    const result = await deliverBill(cable(30000, null));
    expect(result.status).toBe("unconfigured");
    expect(validateBillerInputs).not.toHaveBeenCalled();
    expect(initiateBillsPayment).not.toHaveBeenCalled();
    expect(refunds).toHaveLength(0);
  });

  it("never infers a bouquet even when one happens to cost exactly the retail price", async () => {
    const result = await deliverBill(cable(19000, null));
    expect(result.status).toBe("unconfigured");
    expect(initiateBillsPayment).not.toHaveBeenCalled();
  });
});

describe("cable and electricity send a real phone number, or nothing at all", () => {
  it("sends the account holder's number, never the smartcard", async () => {
    await deliverBill(cable(4400, "ng_dstv_compe36", "08031234567"));
    const sent = initiateBillsPayment.mock.calls[0][0];
    expect(sent.customerPhone).toBe("08031234567");
    expect(sent.customerPhone).not.toBe(sent.customerId);
    expect(sent.customerPhone).not.toBe("1212121212");
  });

  it("normalises what is on file, because a stored number is +234 as often as 0", async () => {
    await deliverBill(cable(4400, "ng_dstv_compe36", "+2347076115021"));
    expect(initiateBillsPayment.mock.calls[0][0].customerPhone).toBe("07076115021");
  });

  it("declines the vend — sending NOTHING — when there is no usable number", async () => {
    const result = await deliverBill(cable(4400, "ng_dstv_compe36", null));
    expect(result.status).toBe("unconfigured");
    expect(validateBillerInputs).not.toHaveBeenCalled();
    expect(initiateBillsPayment).not.toHaveBeenCalled();
    expect(refunds).toHaveLength(0);
  });

  it("treats an unusable number the same as a missing one", async () => {
    for (const bad of ["1212121212", "0803123456", "000", "not a phone"]) {
      initiateBillsPayment.mockClear();
      const result = await deliverBill(cable(4400, "ng_dstv_compe36", bad));
      expect(result.status, `"${bad}" must not be sent as a phone number`).toBe("unconfigured");
      expect(initiateBillsPayment).not.toHaveBeenCalled();
    }
    expect(refunds).toHaveLength(0);
  });
});

describe("a VALIDATION failure falls through instead of refunding", () => {
  it("reports unconfigured for `Invalid Account number`", async () => {
    const err: Error & { providerResponseCode?: string } = new Error("Invalid Account number");
    err.providerResponseCode = "400";
    validateBillerInputs.mockRejectedValue(err);

    const result = await deliverBill(elec("prepaid"));
    expect(result.status).toBe("unconfigured");
    expect(refunds).toHaveLength(0);
    expect(initiateBillsPayment).not.toHaveBeenCalled();
  });

  it("reports unconfigured even for a validation TIMEOUT", async () => {
    const err: Error & { code?: string } = new Error("9PSB VAS timeout");
    err.code = "ETIMEDOUT";
    validateBillerInputs.mockRejectedValue(err);

    const result = await deliverBill(elec("prepaid"));
    expect(result.status).toBe("unconfigured");
    expect(initiateBillsPayment).not.toHaveBeenCalled();
    expect(refunds).toHaveLength(0);
  });

  it("but a PAYMENT failure still refunds terminally", async () => {
    const err: Error & { providerResponseCode?: string } = new Error("declined");
    err.providerResponseCode = "300";
    initiateBillsPayment.mockRejectedValue(err);

    const result = await deliverBill(cable(19000));
    expect(result.status).toBe("refunded");
    expect(refunds).toHaveLength(1);
  });

  it("and a PAYMENT timeout parks as indeterminate, never unconfigured", async () => {
    const err: Error & { code?: string } = new Error("9PSB VAS timeout");
    err.code = "ETIMEDOUT";
    initiateBillsPayment.mockRejectedValue(err);
    getBillsPaymentStatus.mockResolvedValue({ status: "pending", description: "pending" });

    const result = await deliverBill(cable(19000));
    expect(result.status).toBe("pending");
    expect(result.indeterminate).toBe(true);
    expect(result.status).not.toBe("unconfigured");
    expect(refunds).toHaveLength(0);
  });
});
