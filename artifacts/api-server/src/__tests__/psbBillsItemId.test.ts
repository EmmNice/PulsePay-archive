/**
 * The `itemId` 9PSB requires, and why a validation failure is not a refund.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What was broken
 *
 * Electricity and cable could never succeed at 9PSB. `GET /billspayment/fields/<biller>` declares
 * `itemId` as required for both — probed live:
 *
 *     fields/BP-IKEJA  -> itemId required, items: VT01 = PREPAID, VT02 = POSTPAID
 *     fields/CW-DSTV   -> itemId required, items: ng_dstv_compe36 = "DStv Compact - N19,000", …
 *
 * Neither route sent one, so validation answered `400 "itemId is required"`, `400` is a definitive
 * failure, and every attempt refunded. Not slow, not flaky — impossible.
 *
 * ## The two halves, and why they are different
 *
 * Electricity is a fixed translation: `productKey` already carries `prepaid`/`postpaid`, which is
 * exactly what 9PSB's two items mean. Nothing to look up, nothing to reconcile.
 *
 * Cable is a PRICE decision. `itemId` is the bouquet and 9PSB publishes its own price with each one,
 * so choosing wrongly means charging for one package and buying another — unrecoverable, because the
 * decoder gets what it gets. So it is matched on the amount actually debited, and a mismatch refuses
 * to vend at all.
 *
 * ## And the routing rule this exposed
 *
 * With a valid `itemId` supplied, 9PSB's sandbox then answered `400 "Invalid Account number"` for
 * every meter number and every disco — it has no test meter data. Meanwhile VTpass validates the same
 * meter and vends it with a real token. Under the old code that refunded terminally and VTpass was
 * never asked.
 *
 * `/billspayment/validate` does not move money. So ANY failure of it — definitive or a timeout — is
 * safe to report as `unconfigured`: nothing reached `/pay`, so there is nothing to double. That is a
 * fallthrough earned by the facts, not a widening of `canFallBack`.
 */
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
  /*
   * Only `401`/`403`, which mean the provider refused US and are reported `unconfigured` so the
   * chain reaches the next provider (see psbProviderFaultFallsBack.test.ts). The `300` and `400`
   * used in this file are customer-specific declines and still refund terminally, so nothing here
   * changes.
   */
  isVasProviderFault: (e: unknown) =>
    ["401", "403"].includes(String((e as { providerResponseCode?: string })?.providerResponseCode)),
  vasResponseCode: (e: unknown) => (e as { providerResponseCode?: string })?.providerResponseCode ?? null,
  psbVasDebitAccountConfigured: true,
}));

/** The product map, so `resolveBillerId` finds a biller without a real database. */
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

const { deliverBill, psbMeterItemId, matchCableItemByAmount } = await import("../psb-bills.js");

/** 9PSB's real DStv catalogue shape, verbatim from the sandbox. */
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
    customerId: "1111111111113",
    amount,
    walletId: 7,
    refundAmount: amount,
    refundNote: "refund",
    needsValidation: true,
  };
}

function cable(amount: number) {
  return {
    kind: "cable" as const,
    transactionId: 5202,
    productKey: "DSTV:Compact",
    customerId: "1212121212",
    amount,
    walletId: 7,
    refundAmount: amount,
    refundNote: "refund",
    needsValidation: true,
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
    // Case and padding come from operator config and a URL, so both are tolerated.
    expect(psbMeterItemId("Abuja-Electric:PREPAID")).toBe("VT01");
    expect(psbMeterItemId("eko-electric: postpaid ")).toBe("VT02");
  });

  it("refuses a key with no meter type rather than guessing one", () => {
    /*
     * Guessing prepaid would vend against the wrong register. Null makes the caller report
     * `unconfigured`, so nothing is sent and the chain can try a provider that does not need it.
     */
    expect(psbMeterItemId("ikeja-electric")).toBeNull();
    expect(psbMeterItemId("ikeja-electric:")).toBeNull();
    expect(psbMeterItemId("ikeja-electric:smart")).toBeNull();
    expect(psbMeterItemId("")).toBeNull();
  });

  it("sends VT01 to BOTH validate and pay for a prepaid meter", async () => {
    /*
     * Both calls, and the SAME value. Validating one register and vending another is a way to confirm
     * a customer name and then credit a different meter.
     */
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
    /*
     * The original bug, pinned. `itemId: opts.itemId || ""` sent an empty string, which 9PSB rejects
     * with 400 — a definitive failure, so it refunded instead of falling through.
     */
    await deliverBill(elec("prepaid"));
    for (const call of [...validateBillerInputs.mock.calls, ...initiateBillsPayment.mock.calls]) {
      expect(call[0].itemId).toBeTruthy();
    }
  });
});

describe("cable: the bouquet is chosen by the price the customer paid", () => {
  it("picks the bouquet whose 9PSB price matches the debit", () => {
    expect(matchCableItemByAmount(DSTV_ITEMS, 19000)?.itemId).toBe("ng_dstv_compe36");
    expect(matchCableItemByAmount(DSTV_ITEMS, 22800)?.itemId).toBe("ng_dstv_compe36+ng_dstv_gwalle36");
    expect(matchCableItemByAmount(DSTV_ITEMS, 20750)?.itemId).toBe("ng_dstv_compe36+ng_dstv_showcompe3");
  });

  it("refuses when no bouquet matches, rather than picking the nearest", () => {
    /*
     * THE guard. ₦19,500 is between Compact (19,000) and Showmax (20,750). Choosing either would
     * charge for one package and buy another, which cannot be undone — so it returns null and the
     * caller reports `unconfigured` with nothing sent.
     */
    expect(matchCableItemByAmount(DSTV_ITEMS, 19500)).toBeNull();
    expect(matchCableItemByAmount(DSTV_ITEMS, 1)).toBeNull();
    expect(matchCableItemByAmount(DSTV_ITEMS, 999999)).toBeNull();
  });

  it("does not match on the NAME, which would collide", () => {
    /*
     * "Compact" is a prefix of "Compact + Great Wall". A name match would let a ₦19,000 bouquet
     * satisfy a ₦22,800 purchase, or the reverse — the exact class of error this exists to prevent.
     * Asserted by showing the two are distinguished purely by price.
     */
    const a = matchCableItemByAmount(DSTV_ITEMS, 19000);
    const b = matchCableItemByAmount(DSTV_ITEMS, 22800);
    expect(a!.itemId).not.toBe(b!.itemId);
    expect(a!.itemName.startsWith("DStv Compact")).toBe(true);
    expect(b!.itemName.startsWith("DStv Compact")).toBe(true);
  });

  it("ignores bouquets with no usable price", () => {
    expect(matchCableItemByAmount([{ itemId: "x", itemName: "no price" }], 19000)).toBeNull();
    expect(matchCableItemByAmount([{ itemId: "x", itemName: "zero", amount: "0" }], 0)).toBeNull();
  });

  it("vends the matched bouquet end to end", async () => {
    const result = await deliverBill(cable(19000));
    expect(result.status).toBe("delivered");
    expect(initiateBillsPayment.mock.calls[0][0]).toMatchObject({
      billerId: "CW-DSTV",
      itemId: "ng_dstv_compe36",
      amount: 19000,
    });
  });

  it("reports unconfigured — and sends NOTHING — when the price does not match", async () => {
    /*
     * The safety property. `unconfigured` licenses the chain to try another provider, and that is only
     * sound because neither validate nor pay was called.
     */
    const result = await deliverBill(cable(19500));
    expect(result.status).toBe("unconfigured");
    expect(validateBillerInputs).not.toHaveBeenCalled();
    expect(initiateBillsPayment).not.toHaveBeenCalled();
    expect(refunds).toHaveLength(0);
  });

  it("reports unconfigured when the biller publishes no bouquets", async () => {
    getBillerFields.mockResolvedValue([{ fieldName: "customerId", fieldDescription: "x", validation: "Y" }]);
    const result = await deliverBill(cable(19000));
    expect(result.status).toBe("unconfigured");
    expect(initiateBillsPayment).not.toHaveBeenCalled();
  });
});

describe("a VALIDATION failure falls through instead of refunding", () => {
  it("reports unconfigured for `Invalid Account number`", async () => {
    /*
     * The measured case. 9PSB's sandbox has no test meter data — every disco and meter answers
     * `400 "Invalid Account number"` — while VTpass validates the same meter and vends it. Refunding
     * here stopped the chain and left electricity unservable.
     */
    const err: Error & { providerResponseCode?: string } = new Error("Invalid Account number");
    err.providerResponseCode = "400";
    validateBillerInputs.mockRejectedValue(err);

    const result = await deliverBill(elec("prepaid"));
    expect(result.status).toBe("unconfigured");
    expect(refunds).toHaveLength(0);
    // Nothing reached the payment endpoint, which is what makes the fallthrough safe.
    expect(initiateBillsPayment).not.toHaveBeenCalled();
  });

  it("reports unconfigured even for a validation TIMEOUT", async () => {
    /*
     * Validation is a lookup, not a vend. A timeout there still means nothing reached `/pay`, so this
     * is safe — and treating it as indeterminate would strand a bill nobody had attempted.
     */
    const err: Error & { code?: string } = new Error("9PSB VAS timeout");
    err.code = "ETIMEDOUT";
    validateBillerInputs.mockRejectedValue(err);

    const result = await deliverBill(elec("prepaid"));
    expect(result.status).toBe("unconfigured");
    expect(initiateBillsPayment).not.toHaveBeenCalled();
    expect(refunds).toHaveLength(0);
  });

  it("but a PAYMENT failure still refunds terminally", async () => {
    /*
     * The line that must not move. Once `initiateBillsPayment` has been called, the money may have
     * moved at the biller, so a definitive rejection refunds and the chain STOPS. This is the
     * distinction the whole design rests on: before the vend, fall through; after it, never.
     */
    const err: Error & { providerResponseCode?: string } = new Error("declined");
    err.providerResponseCode = "300";
    initiateBillsPayment.mockRejectedValue(err);

    const result = await deliverBill(cable(19000));
    expect(result.status).toBe("refunded");
    expect(refunds).toHaveLength(1);
  });

  it("and a PAYMENT timeout parks as indeterminate, never unconfigured", async () => {
    /*
     * The most dangerous confusion to get wrong. A vend that timed out may have landed, so it must
     * NOT be reported as "nothing happened" — that would license the chain to vend it again at VTpass.
     */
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
