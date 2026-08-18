/**
 * Normalisation tests.
 *
 * This file is the seam where a provider's JSON becomes money we owe somebody, so
 * the tests are written around one question: can a malformed, hostile, or merely
 * unexpected provider payload produce a figure we would credit?
 *
 * The answer must be no in every case, and "no" here means `null` — an explicit
 * refusal the caller has to handle — never a zero and never a rounded value.
 */
import { describe, expect, it } from "vitest";
import {
  classifyEventName,
  moneyFromProvider,
  currencyFromProvider,
  normaliseCollectionStatus,
  normaliseInboundEvent,
  normalisePayout,
  normalisePayoutStatus,
  normaliseSettlement,
  normaliseVerifiedCollection,
  normaliseVirtualAccount,
} from "./normalise.js";
import { toDecimalString } from "../../../money/index.js";

describe("parsing a provider amount", () => {
  it("reads the string and number forms identically", () => {
    // v3 is inconsistent about this within a single API: `amount` arrives as a
    // number on a verify and as a string on a virtual account.
    expect(moneyFromProvider("100.50", "NGN")!.minor).toBe(10_050);
    expect(moneyFromProvider(100.5, "NGN")!.minor).toBe(10_050);
    expect(moneyFromProvider(100, "NGN")!.minor).toBe(10_000);
    expect(moneyFromProvider("100", "NGN")!.minor).toBe(10_000);
  });

  it("survives a float that JSON rendered imprecisely", () => {
    // 0.1 + 0.2 territory. A provider serialising 1234.56 can hand us
    // 1234.5599999999999, and rounding that to 1234.55 loses a kobo per payment.
    expect(moneyFromProvider(1234.56, "NGN")!.minor).toBe(123_456);
    expect(moneyFromProvider(0.07, "NGN")!.minor).toBe(7);
    expect(moneyFromProvider(19.99, "USD")!.minor).toBe(1_999);
  });

  it("handles exponent notation, which JSON is entitled to emit", () => {
    expect(moneyFromProvider(1e6, "NGN")!.minor).toBe(100_000_000);
    expect(moneyFromProvider(1.5e2, "NGN")!.minor).toBe(15_000);
  });

  it("refuses more precision than the currency has", () => {
    /*
     * The one that matters most.
     *
     * There is no half kobo. A provider value of 100.505 cannot be represented, and
     * the only two options are to refuse or to round. Rounding is silent, happens on
     * somebody's money, and surfaces months later as a reconciliation gap nobody can
     * trace. So: refuse.
     */
    expect(moneyFromProvider("100.505", "NGN")).toBeNull();
    expect(moneyFromProvider("0.001", "NGN")).toBeNull();
  });

  it("refuses a value that is not a number at all", () => {
    for (const value of ["", "  ", "abc", "1,000.00", "₦100", "NaN", true, {}, [], null, undefined]) {
      expect(moneyFromProvider(value, "NGN"), String(value)).toBeNull();
    }
  });

  it("refuses a non-finite number rather than producing NaN minor units", () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(moneyFromProvider(value, "NGN")).toBeNull();
    }
  });

  it("never returns zero for an unparseable value", () => {
    // The distinction the whole function exists for: a zero would be credited as a
    // successful ₦0 payment and reconcile against nothing.
    const result = moneyFromProvider("not-a-number", "NGN");
    expect(result).toBeNull();
    expect(result).not.toEqual({ minor: 0, currency: "NGN" });
  });

  it("round-trips through the decimal form", () => {
    for (const value of ["0.01", "1.00", "999999.99", "1234.56"]) {
      expect(toDecimalString(moneyFromProvider(value, "NGN")!)).toBe(value);
    }
  });
});

describe("reading a currency", () => {
  it("accepts a known code in any case", () => {
    expect(currencyFromProvider("NGN")).toBe("NGN");
    expect(currencyFromProvider("ngn")).toBe("NGN");
  });

  it("refuses a currency we do not support", () => {
    // A payment in a currency we have no exponent for cannot be parsed into minor
    // units at all, so it must not reach the ledger under a substituted code.
    for (const value of ["KES", "XOF", "", "NG", 840, null]) {
      expect(currencyFromProvider(value), String(value)).toBeNull();
    }
  });
});

describe("mapping a collection status", () => {
  it("recognises the successful forms", () => {
    for (const value of ["successful", "SUCCESSFUL", " success ", "completed"]) {
      expect(normaliseCollectionStatus(value), value).toBe("successful");
    }
  });

  it("recognises the terminal failures", () => {
    for (const value of ["failed", "FAILED", "cancelled", "error"]) {
      expect(normaliseCollectionStatus(value), value).toBe("failed");
    }
  });

  it("treats anything unrecognised as pending, in both directions", () => {
    /*
     * Two separate mistakes are being prevented.
     *
     * Mapping an unknown status to `successful` releases money on a status nobody
     * has read the meaning of. Mapping it to `failed` tells a customer their payment
     * did not happen when it may well have. `pending` is the only honest answer and
     * the only one that leaves the reconciliation sweep able to correct it.
     */
    for (const value of ["", "pending", "new", "reversed", "queued", "ANYTHING", null, 7, {}]) {
      expect(normaliseCollectionStatus(value), String(value)).toBe("pending");
    }
  });
});

describe("normalising a verified collection", () => {
  const raw = {
    id: 4_912_345,
    tx_ref: "PPC-abc123",
    flw_ref: "FLW-MOCK-REF",
    amount: 5_000,
    charged_amount: 5_000,
    app_fee: 70,
    currency: "NGN",
    status: "successful",
    payment_type: "bank_transfer",
    created_at: "2026-06-10 17:48:49",
    customer: { email: "payer@example.test" },
  };

  it("maps the fields the engine matches on", () => {
    const result = normaliseVerifiedCollection(raw)!;
    expect(result.providerTransactionId).toBe("4912345");
    expect(result.reference).toBe("PPC-abc123");
    expect(result.providerSessionRef).toBe("FLW-MOCK-REF");
    expect(result.status).toBe("successful");
    expect(result.amount.minor).toBe(500_000);
    expect(result.amount.currency).toBe("NGN");
    expect(result.providerFee!.minor).toBe(7_000);
    expect(result.method).toBe("bank_transfer");
  });

  it("keeps the provider's own status string", () => {
    // Needed to diagnose a mapping mistake after the fact. Once the raw status is
    // discarded, a wrong mapping is unfalsifiable from our own records.
    expect(normaliseVerifiedCollection({ ...raw, status: "successful" })!.providerStatusRaw).toBe(
      "successful",
    );
  });

  it("parses the non-ISO timestamp form v3 actually sends", () => {
    // "2026-06-10 17:48:49" is not valid ISO 8601 and relying on engine leniency
    // makes the parse a property of the runtime.
    const result = normaliseVerifiedCollection(raw)!;
    expect(result.paidAt!.toISOString()).toBe("2026-06-10T17:48:49.000Z");
  });

  it("also parses the ISO form", () => {
    const result = normaliseVerifiedCollection({ ...raw, created_at: "2026-06-10T17:48:49.000Z" })!;
    expect(result.paidAt!.toISOString()).toBe("2026-06-10T17:48:49.000Z");
  });

  it("returns null rather than a partial record when the id is missing", () => {
    // The id is what dedupe keys on. A record without one cannot be deduplicated,
    // so accepting it would permit a double credit.
    expect(normaliseVerifiedCollection({ ...raw, id: undefined })).toBeNull();
  });

  it("returns null when the reference is missing", () => {
    // Without a reference the payment cannot be attributed to a merchant, and a
    // payment credited to the wrong merchant is worse than one held for review.
    expect(normaliseVerifiedCollection({ ...raw, tx_ref: undefined })).toBeNull();
    expect(normaliseVerifiedCollection({ ...raw, tx_ref: "   " })).toBeNull();
  });

  it("returns null when the currency is unrecognised", () => {
    expect(normaliseVerifiedCollection({ ...raw, currency: "KES" })).toBeNull();
  });

  it("returns null when the amount will not parse exactly", () => {
    expect(normaliseVerifiedCollection({ ...raw, amount: "50.005" })).toBeNull();
    expect(normaliseVerifiedCollection({ ...raw, amount: undefined })).toBeNull();
  });

  it("records a decline reason only on a failure", () => {
    // A processor_response on a successful transaction is commentary ("Approved").
    // Storing it as a decline reason makes a succeeded payment look explained-away.
    const failed = normaliseVerifiedCollection({
      ...raw,
      status: "failed",
      processor_response: "Insufficient funds",
    })!;
    expect(failed.declineReason).toBe("Insufficient funds");

    const succeeded = normaliseVerifiedCollection({
      ...raw,
      status: "successful",
      processor_response: "Approved",
    })!;
    expect(succeeded.declineReason).toBeNull();
  });

  it("does not infer a destination account from a verify response", () => {
    // The verify endpoint does not report which virtual account received the money.
    // Inventing it would break the account-to-merchant link the engine relies on.
    expect(normaliseVerifiedCollection(raw)!.destinationAccountNumber).toBeNull();
  });
});

describe("normalising a virtual account", () => {
  const raw = {
    account_number: "7825036221",
    bank_name: "MOCK-BANK",
    order_ref: "URF_1699999999999_1234567",
    flw_ref: "MOCKFLWREF",
    amount: "102",
    expiry_date: "2026-06-10 18:18:49",
    note: "Please make a bank transfer to MOCK-BANK",
  };

  it("carries the amount the payer must send, not the transaction amount", () => {
    /*
     * The most consequential mapping in this file.
     *
     * For a dynamic account the provider returns an amount that already includes its
     * fee: a ₦100 charge is presented to the payer as ₦102. Showing the payer ₦100
     * produces an underpayment, which the provider auto-reverses — so the merchant
     * sees a failed collection and the payer sees money leave and come back.
     */
    const result = normaliseVirtualAccount(raw, "NGN")!;
    expect(result.amountToTransfer!.minor).toBe(10_200);
  });

  it("treats the literal string N/A as absent", () => {
    // A permanent account reports `expiry_date: "N/A"`. Parsed as a date that is
    // Invalid Date; stored as text it is an account that expires at "N/A".
    const result = normaliseVirtualAccount({ ...raw, expiry_date: "N/A" }, "NGN")!;
    expect(result.expiresAt).toBeNull();
  });

  it("returns null without an account number or bank", () => {
    // An account we cannot tell the payer how to reach is not a usable account, and
    // returning a half-populated one would let a checkout render blank details.
    expect(normaliseVirtualAccount({ ...raw, account_number: undefined }, "NGN")).toBeNull();
    expect(normaliseVirtualAccount({ ...raw, bank_name: "" }, "NGN")).toBeNull();
  });

  it("leaves the amount null when the provider sends none", () => {
    // A static account has no per-payment amount. Null means "any amount", which is
    // different from zero.
    const result = normaliseVirtualAccount({ ...raw, amount: undefined }, "NGN")!;
    expect(result.amountToTransfer).toBeNull();
  });
});

describe("normalising an inbound event", () => {
  const body = {
    event: "charge.completed",
    data: {
      id: 4_912_345,
      tx_ref: "PPC-abc123",
      flw_ref: "FLW-MOCK-REF",
      amount: 5_000,
      currency: "NGN",
      status: "successful",
      account_number: "7825036221",
    },
  };

  it("keys the event on the provider transaction id, not the reference", () => {
    /*
     * On a STATIC virtual account the provider sends the same `tx_ref` for every
     * inflow. Deduplicating on the reference would classify a merchant's second
     * genuine payment as a replay of the first and drop it silently — money received
     * and never credited, with no error anywhere.
     */
    expect(normaliseInboundEvent(body).providerEventId).toBe("4912345");
    expect(normaliseInboundEvent(body).providerEventId).not.toBe("PPC-abc123");
  });

  it("classifies the event types we act on", () => {
    const kindOf = (event: string) => normaliseInboundEvent({ ...body, event }).kind;
    expect(kindOf("charge.completed")).toBe("collection.completed");
    expect(kindOf("transfer.completed")).toBe("payout.completed");
    expect(kindOf("refund.completed")).toBe("refund.completed");
    expect(kindOf("settlement.completed")).toBe("settlement.completed");
  });

  it("recognises a bank transfer under either of the provider's two spellings", () => {
    /*
     * A DEFECT THIS TEST FOUND.
     *
     * v3 names the same inflow `BankTransfer_transaction` in the `event.type` field
     * and `charge.completed` in `event`. The first version of the classifier did a
     * substring match against `bank_transfer_transaction` and therefore missed the
     * CamelCase spelling entirely: a real bank transfer would have been classified
     * `ignored` and never credited, with nothing logged as an error. Separators are
     * now stripped before matching.
     */
    for (const spelling of [
      "BankTransfer_transaction",
      "BANK_TRANSFER_TRANSACTION",
      "bank_transfer_transaction",
      "banktransfer.transaction",
    ]) {
      expect(classifyEventName(spelling), spelling).toBe("collection.completed");
    }
  });

  it("reads the event name from event.type when event is absent", () => {
    // The two fields are alternatives, not duplicates, and only one may be present.
    const event = normaliseInboundEvent({
      "event.type": "BankTransfer_transaction",
      data: body.data,
    });
    expect(event.kind).toBe("collection.completed");
    expect(event.eventTypeRaw).toBe("BankTransfer_transaction");
  });

  it("ignores an event type it does not recognise", () => {
    // Ignored is not an error: the provider is free to add events, and an unknown
    // one must neither crash the endpoint nor be guessed into a money movement.
    expect(normaliseInboundEvent({ ...body, event: "subscription.cancelled" }).kind).toBe("ignored");
    expect(normaliseInboundEvent({ event: undefined, data: undefined }).kind).toBe("ignored");
  });

  it("carries the webhook amount as information, clearly labelled", () => {
    // Present so a mismatch can be reported. The name `reportedAmount` is doing
    // work: nothing named that is going to be mistaken for a verified figure.
    const event = normaliseInboundEvent(body);
    expect(event.reportedAmount!.minor).toBe(500_000);
    expect(Object.keys(event)).not.toContain("amount");
  });

  it("drops the reported amount when the currency is unknown", () => {
    // A number with no trustworthy currency is not money.
    expect(normaliseInboundEvent({ ...body, data: { ...body.data, currency: "KES" } }).reportedAmount)
      .toBeNull();
  });

  it("does not throw on an empty or hostile body", () => {
    // The webhook endpoint must answer, not 500, or the provider retries forever.
    for (const hostile of [{}, { event: "charge.completed" }, { data: {} }] as const) {
      expect(() => normaliseInboundEvent(hostile)).not.toThrow();
    }
    expect(normaliseInboundEvent({}).providerEventId).toBe("");
  });
});

describe("mapping a payout status", () => {
  it("does not treat a queued transfer as paid", () => {
    /*
     * v3 answers `NEW` to a successful `POST /v3/transfers` — meaning accepted for
     * processing. Reading that as success reports the merchant's payout as paid the
     * instant it is queued, and a subsequent failure then has to un-tell them.
     */
    expect(normalisePayoutStatus("NEW")).toBe("queued");
    expect(normalisePayoutStatus("QUEUED")).toBe("queued");
    expect(normalisePayoutStatus("NEW")).not.toBe("succeeded");
  });

  it("recognises completion and failure", () => {
    expect(normalisePayoutStatus("SUCCESSFUL")).toBe("succeeded");
    expect(normalisePayoutStatus("successful")).toBe("succeeded");
    expect(normalisePayoutStatus("FAILED")).toBe("failed");
  });

  it("holds anything unrecognised as pending", () => {
    for (const value of ["", "PROCESSING", "ON_HOLD", null, 1]) {
      expect(normalisePayoutStatus(value), String(value)).toBe("pending");
    }
  });
});

describe("normalising a payout", () => {
  const raw = {
    id: 341_222,
    reference: "PPC-payout-1",
    status: "NEW",
    amount: 25_000,
    currency: "NGN",
    fee: 26.88,
    bank_name: "MOCK BANK",
    account_number: "0690000032",
  };

  it("does not claim to know the actual debit from a create response", () => {
    /*
     * The create response reports the requested amount, not what was debited — fee
     * and VAT apply on top. Recording the request as the debit makes our books drift
     * from the provider's balance by exactly the fee on every payout, which is small
     * enough to go unnoticed and cumulative.
     */
    const result = normalisePayout(raw)!;
    expect(result.requestedAmount.minor).toBe(2_500_000);
    expect(result.actualDebit).toBeNull();
  });

  it("refuses a payout it cannot identify", () => {
    expect(normalisePayout({ ...raw, id: undefined })).toBeNull();
    expect(normalisePayout({ ...raw, reference: undefined })).toBeNull();
    expect(normalisePayout({ ...raw, currency: "KES" })).toBeNull();
    expect(normalisePayout({ ...raw, amount: "1.005" })).toBeNull();
  });

  it("records a failure reason only on a failure", () => {
    expect(
      normalisePayout({ ...raw, status: "FAILED", complete_message: "DISABLED_MERCHANT" })!
        .failureReason,
    ).toBe("DISABLED_MERCHANT");
    expect(
      normalisePayout({ ...raw, status: "SUCCESSFUL", complete_message: "Transaction completed" })!
        .failureReason,
    ).toBeNull();
  });
});

describe("normalising a settlement", () => {
  /*
   * READ THIS BEFORE TRUSTING THESE TESTS.
   *
   * `GET /v3/settlements` is a documented endpoint whose response body we have not
   * read, and settlement data exists only in live mode, so it cannot be observed in
   * sandbox either (`FLW-SETTLEMENT-APPROVAL`). These tests pin the defensive
   * behaviour of the mapper — that it refuses rather than derives — not the field
   * names, which must be confirmed against the first real settlement.
   */
  const raw = {
    id: 22_331,
    status: "COMPLETED",
    currency: "NGN",
    gross_amount: 1_000_000,
    net_amount: 986_000,
    fee: 14_000,
    destination: "bank_account",
    due_date: "2026-06-12 00:00:00",
    transaction_count: 42,
  };

  it("maps the figures a reconciliation report depends on", () => {
    const result = normaliseSettlement(raw)!;
    expect(result.grossAmount.minor).toBe(100_000_000);
    expect(result.netAmount.minor).toBe(98_600_000);
    expect(result.feeAmount.minor).toBe(1_400_000);
    expect(result.transactionCount).toBe(42);
  });

  it("accepts the alternative net field name without inventing one", () => {
    const result = normaliseSettlement({ ...raw, net_amount: undefined, amount_settled: 986_000 })!;
    expect(result.netAmount.minor).toBe(98_600_000);
  });

  it("refuses rather than deriving a missing net from gross minus fee", () => {
    /*
     * Deriving would be the tempting thing and is wrong: we do not know the full fee
     * set (`FLW-LIMITS-FEES`), so gross − known fees is an unverified figure that
     * would then be reported to merchants as settled.
     */
    expect(normaliseSettlement({ ...raw, net_amount: undefined, amount_settled: undefined })).toBeNull();
  });

  it("refuses a settlement it cannot identify", () => {
    expect(normaliseSettlement({ ...raw, id: undefined })).toBeNull();
    expect(normaliseSettlement({ ...raw, currency: undefined })).toBeNull();
  });

  it("keeps the raw body, because the mapping is unconfirmed", () => {
    // The only way to correct a wrong field guess after a real settlement arrives.
    expect(normaliseSettlement(raw)!.raw).toEqual(raw);
  });

  it("does not guess a destination it was not told", () => {
    expect(normaliseSettlement({ ...raw, destination: undefined })!.destination).toBeNull();
    expect(normaliseSettlement({ ...raw, destination: "wallet" })!.destination).toBe("wallet");
  });
});
