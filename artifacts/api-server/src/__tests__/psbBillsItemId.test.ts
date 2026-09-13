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

const { deliverBill, psbMeterItemId } = await import("../psb-bills.js");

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
    /*
     * The meter that actually validates on the fallback provider's sandbox. It used to read
     * ...113, copied from a comment that was wrong by one digit; re-probed 2026-09-13 and corrected.
     * Nothing in this file depends on the value (the provider is mocked), but a fixture that cannot
     * be pasted into a real UAT run is a trap. See docs/bill-sandbox-test-data.md.
     */
    customerId: "1111111111111",
    amount,
    walletId: 7,
    refundAmount: amount,
    refundNote: "refund",
    needsValidation: true,
    /*
     * The ACCOUNT HOLDER's phone, not the meter. 9PSB requires a valid Nigerian number on every
     * bills payment and refuses the meter id, so the route now selects `users.phone` and passes it —
     * see the phone describe block below.
     */
    phoneNumber: "08031234567",
  };
}

/**
 * A cable purchase.
 *
 * `itemId` is the bouquet the bill catalogue mapped for 9PSB, and it is REQUIRED: `amount` is now
 * PulsePay's retail price and no longer identifies a package at any provider. Pass `null` to exercise the unmapped case.
 */
function cable(
  amount: number,
  itemId: string | null = "ng_dstv_compe36",
  /** The account holder's phone. `null` exercises a purchase made with no usable number on file. */
  phoneNumber: string | null = "08031234567",
) {
  return {
    kind: "cable" as const,
    transactionId: 5202,
    productKey: "DSTV:Compact",
    customerId: "1212121212",
    amount,
    /* `null` means UNMAPPED. Passing `undefined` would re-trigger the default above. */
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

/**
 * A bouquet is identified by its MAPPING, never by the amount charged.
 * ─────────────────────────────────────────────────────────────────────────────
 * PulsePay's retail price is set independently of every provider — DStv Compact may be sold at
 * ₦30,000 while 9PSB charges ₦19,000 and VTpass ₦7,900. So the debited figure carries no information
 * about WHICH package was bought, and the price-matching selection this file used to assert has been
 * removed rather than de-prioritised: matching a retail price against 9PSB's catalogue would pick
 * whichever bouquet happened to cost about what we charge, which is how a customer who bought Compact
 * receives Compact Plus. A decoder has what it has, and no reconciliation undoes it.
 */
describe("cable: the bouquet comes from the mapping, not from the price", () => {
  it("vends exactly the mapped itemId, whatever the retail price is", async () => {
    /*
     * ₦30,000 retail against a ₦19,000 bouquet — the two figures deliberately disagree, and the vend
     * still goes to the mapped package. Under the old rule this was refused outright.
     */
    const result = await deliverBill(cable(30000, "ng_dstv_compe36"));
    expect(result.status).toBe("delivered");
    expect(initiateBillsPayment.mock.calls[0][0]).toMatchObject({
      billerId: "CW-DSTV",
      itemId: "ng_dstv_compe36",
    });
  });

  it("honours a DIFFERENT mapped bouquet at the same retail price", async () => {
    /*
     * The property that proves identity is no longer price-derived: same money, different package,
     * decided solely by the mapping.
     */
    await deliverBill(cable(30000, "ng_dstv_compe36+ng_dstv_gwalle36"));
    expect(initiateBillsPayment.mock.calls[0][0]).toMatchObject({
      itemId: "ng_dstv_compe36+ng_dstv_gwalle36",
    });
  });

  it("reports unconfigured — and sends NOTHING — when the product is not mapped", async () => {
    /*
     * The safety property. `unconfigured` licenses the chain to try another provider, and that is only
     * sound because neither validate nor pay was called. It is also the correct outcome: without a
     * mapping there is nothing that says which bouquet to buy, and guessing is the failure mode.
     */
    const result = await deliverBill(cable(30000, null));
    expect(result.status).toBe("unconfigured");
    expect(validateBillerInputs).not.toHaveBeenCalled();
    expect(initiateBillsPayment).not.toHaveBeenCalled();
    expect(refunds).toHaveLength(0);
  });

  it("never infers a bouquet even when one happens to cost exactly the retail price", async () => {
    /*
     * The trap, asserted directly. ₦19,000 is exactly Compact's 9PSB price, so the old rule would have
     * selected it confidently. Unmapped now means refused, because the coincidence carries no
     * authority — that figure is OUR price and its agreement with theirs is meaningless.
     */
    const result = await deliverBill(cable(19000, null));
    expect(result.status).toBe("unconfigured");
    expect(initiateBillsPayment).not.toHaveBeenCalled();
  });
});

/**
 * `customerPhone` is the account holder's number, and a smartcard is not a phone number.
 * ─────────────────────────────────────────────────────────────────────────────
 * Measured in production, after the mappings above were in place. Transaction 186: DStv Padi for IUC
 * 2222222222, ₦4,400 debited, and 9PSB answered
 *
 *     PAY rejected: responseCode 400 — phone number must be valid NGN phone number
 *
 * The cable route never selected the customer's phone, so `customerPhone` fell back to
 * `opts.customerId` — the SMARTCARD. 400 is a definitive failure, so it refunded and the chain
 * stopped: VTpass, which could have served it, was never asked. Every cable purchase failed this way,
 * and electricity had the same fallback waiting with a meter number.
 */
describe("cable and electricity send a real phone number, or nothing at all", () => {
  it("sends the account holder's number, never the smartcard", async () => {
    await deliverBill(cable(4400, "ng_dstv_compe36", "08031234567"));
    const sent = initiateBillsPayment.mock.calls[0][0];
    expect(sent.customerPhone).toBe("08031234567");
    // THE bug: the two fields must not be the same value.
    expect(sent.customerPhone).not.toBe(sent.customerId);
    expect(sent.customerPhone).not.toBe("1212121212");
  });

  it("normalises what is on file, because a stored number is +234 as often as 0", async () => {
    /*
     * The reporting customer's row holds `+2347076115021`. 9PSB wants a plain Nigerian number, so
     * passing the stored string through unchanged would reproduce the same 400 for a customer who
     * does have a valid phone.
     */
    await deliverBill(cable(4400, "ng_dstv_compe36", "+2347076115021"));
    expect(initiateBillsPayment.mock.calls[0][0].customerPhone).toBe("07076115021");
  });

  it("declines the vend — sending NOTHING — when there is no usable number", async () => {
    /*
     * The important half. `unconfigured` before any request means the chain may try VTpass, which
     * does not require a phone for cable; the alternative is sending a value 9PSB is guaranteed to
     * reject, which refunds terminally and serves nobody. Note this is asserted BEFORE validation
     * too: every requirement of the vend is established before the first request leaves.
     */
    const result = await deliverBill(cable(4400, "ng_dstv_compe36", null));
    expect(result.status).toBe("unconfigured");
    expect(validateBillerInputs).not.toHaveBeenCalled();
    expect(initiateBillsPayment).not.toHaveBeenCalled();
    expect(refunds).toHaveLength(0);
  });

  it("treats an unusable number the same as a missing one", async () => {
    // A landline, a truncated mobile, and a placeholder are all "no phone" as far as 9PSB is concerned.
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
