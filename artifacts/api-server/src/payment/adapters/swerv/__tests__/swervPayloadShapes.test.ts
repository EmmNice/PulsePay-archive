/**
 * Swerv's own webhook payloads, verbatim.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why these are copied byte-for-byte
 *
 * `card.charges` was being dropped on every live delivery, and the existing tests all passed. They
 * passed because every fixture was hand-written with a top-level `card_id`, which Swerv's real
 * payload does not have — so the suite asserted our assumption about the format instead of the
 * format. A handler with a case branch, a helper, and eleven tests around it did nothing in
 * production.
 *
 * The fixtures below are Swerv's published samples pasted unchanged, including the parts that look
 * like filler. Nothing is normalised, nothing is "corrected", and no field is added because the code
 * wants it. Where a sample looks wrong it is asserted as-is and the wrongness is described in the
 * test, because that is what will actually arrive.
 */
import { describe, it, expect } from "vitest";

import { readSwervAmount, fromWireAmount } from "../amounts.js";
import { deriveSwervEventKey } from "../webhookEvents.js";
import { SWERV_CARD_EVENTS, type SwervCardChargeEventData } from "../types.js";
import { chargeCardId, isBusinessWalletCharge } from "../chargeEvent.js";

/** Swerv's `card.transaction` sample, unchanged. */
const CARD_TRANSACTION = {
  event: "card.transaction",
  data: {
    id: "card_123456789",
    card_id: "card_123456789",
    business_id: "bus_mviuNSMKi74vTY8yvfP6nQ",
    reference: "ref_mviuNSMKi74vTY8yvfP6nQ",
    amount: 1000,
    charges: 1000,
    status: "APPROVED",
    type: "DEBIT",
    merchant_name: "Google Inc",
    merchant_city: "",
    merchant_country: "",
    merchant_postal_code: "",
    merchant_state: "",
    merchant_mcc: "",
    merchant_mid: "",
    currency: "USD",
    category: "FUNDING",
    created_at: "2024-02-06T02:49:18Z",
    updated_at: "2024-02-06T02:49:18Z",
  },
} as const;

/** Swerv's `card.charges` sample, unchanged — note the NESTED card and the fractional amount. */
const CARD_CHARGES = {
  event: "card.charges",
  id: "evt_123456789",
  data: {
    id: "txn_123456789",
    reference: "ref_mviuNSMKi74vTY8yvfP6nQ",
    amount: 0.3,
    charges: 0,
    fiat_rate: 0,
    detail: "Card transaction charges",
    category: "CARD",
    type: "DEBIT",
    status: "COMPLETED",
    created_at: "2026-07-20T15:30:00Z",
    updated_at: "2026-07-20T15:30:00Z",
    card: {
      id: "card_123456789",
      business_id: "bus_mviuNSMKi74vTY8yvfP6nQ",
      status: "ACTIVE",
      balance: 10,
      created_at: "2026-07-01T09:00:00Z",
      updated_at: "2026-07-20T15:30:00Z",
    },
    charge_type: "CARD_DECLINE_FEE",
    funding_source: "BUSINESS_WALLET",
  },
} as const;

describe("card.charges carries its card nested, not flat", () => {
  const data = CARD_CHARGES.data as unknown as SwervCardChargeEventData;

  it("has no top-level card_id at all", () => {
    /*
     * The premise of the bug. Every hand-written fixture in this repo supplied one, which is why the
     * handler's `data.card_id ?? data.id` looked correct for a year.
     */
    expect("card_id" in CARD_CHARGES.data).toBe(false);
  });

  it("resolves the card from data.card.id", () => {
    expect(chargeCardId(data)).toBe("card_123456789");
  });

  it("does NOT fall back to data.id, which is the fee transaction", () => {
    /*
     * `data.id` is `txn_123456789` — the id of the fee debited from the business wallet, not a card.
     * Using it meant `findLocalCard("txn_…")` found nothing and the handler returned a plausible
     * "not in virtual_cards" note for a perfectly well-formed event.
     *
     * Worse than a miss in principle: if a fee id ever collided with a real provider card id, the fee
     * would be booked against another customer's card.
     */
    const noCard = { id: "txn_123456789", reference: "r" } as SwervCardChargeEventData;
    expect(chargeCardId(noCard)).toBeUndefined();
  });

  it("still accepts a flat card_id, for payloads that do carry one", () => {
    // The flat field was kept rather than replaced — other charge payloads may use it.
    expect(chargeCardId({ card_id: "card_flat" } as SwervCardChargeEventData)).toBe("card_flat");
  });

  it("prefers the nested id when both are present", () => {
    const both = {
      card_id: "card_flat",
      card: { id: "card_nested" },
    } as SwervCardChargeEventData;
    expect(chargeCardId(both)).toBe("card_nested");
  });

  it("ignores blank values rather than returning an empty string", () => {
    expect(chargeCardId({ card: { id: "   " } } as SwervCardChargeEventData)).toBeUndefined();
    expect(chargeCardId({ card_id: "" } as SwervCardChargeEventData)).toBeUndefined();
    expect(chargeCardId({} as SwervCardChargeEventData)).toBeUndefined();
  });
});

describe("who pays the charge", () => {
  it("reads Swerv's sample as a business-wallet cost", () => {
    /*
     * The docs are explicit that `card.charges` "is not emitted when the fee is successfully taken
     * directly from the card". So its arrival means PulsePay paid, and it is recorded as a provider
     * cost rather than passed on to the cardholder — whether to recharge it is a pricing decision.
     */
    expect(isBusinessWalletCharge(CARD_CHARGES.data as SwervCardChargeEventData)).toBe(true);
  });

  it("treats a MISSING funding_source as a business-wallet charge", () => {
    /*
     * The safe default. Reading an absent field as "the cardholder paid" would silently stop
     * recording a cost we are in fact bearing — and business-wallet is the only case the event is
     * documented to cover.
     */
    expect(isBusinessWalletCharge({} as SwervCardChargeEventData)).toBe(true);
  });

  it("notices a funding source the docs say cannot appear", () => {
    expect(
      isBusinessWalletCharge({ funding_source: "CARD" } as SwervCardChargeEventData),
    ).toBe(false);
  });
});

describe("a fractional amount settles its own unit", () => {
  it("reads Swerv's 0.3 as thirty cents, not three thousandths of one", () => {
    /*
     * The money defect. Card amounts are minor units — Swerv confirmed it twice — so
     * `fromWireAmount` divides by 100. Applied to `0.3` that records a thirty-cent fee as $0.003,
     * understating a real cost by a factor of a hundred.
     *
     * A minor unit is by definition indivisible, so a fractional value is not an ambiguity to weigh
     * up: it is proof that this field is expressed in major units.
     */
    const read = readSwervAmount(CARD_CHARGES.data.amount, "USD");
    expect(read.major).toBe(0.3);
    expect(read.unit).toBe("major");
    expect(read.inferred).toBe(true);
    // And what the old path would have produced, so the difference is on the record.
    expect(fromWireAmount(CARD_CHARGES.data.amount, "USD")).toBe(0);
  });

  it("keeps the raw value, so a wrong reading stays correctable", () => {
    /*
     * If Swerv ever states this field is minor units after all, stored rows can be recomputed —
     * because the number they sent was never discarded. Keeping only a converted value is what makes
     * a unit error permanent.
     */
    expect(readSwervAmount(0.3, "USD").raw).toBe(0.3);
  });

  it("does NOT guess about integers", () => {
    /*
     * `1` could be one cent or one dollar and nothing in the payload settles it, so an integer keeps
     * the vendor-confirmed minor-unit reading. The rule fires only where the evidence is conclusive,
     * which is the only way a heuristic on a money field is defensible.
     */
    const read = readSwervAmount(1000, "USD");
    expect(read.major).toBe(10);
    expect(read.unit).toBe("minor");
    expect(read.inferred).toBe(false);
  });

  it("treats an absent amount as zero rather than throwing", () => {
    // A malformed event is something to record and move past, not a reason to make Swerv retry.
    expect(readSwervAmount(undefined, "USD").major).toBe(0);
    expect(readSwervAmount(null, "USD").raw).toBeNull();
  });

  it("refuses a non-numeric amount", () => {
    // A NaN would propagate into the ledger as a numeric Postgres accepts and nothing can reconcile.
    expect(() => readSwervAmount("0.3" as any, "USD")).toThrow(TypeError);
  });
});

describe("the transaction sample still reads as minor units", () => {
  it("reads 1000 as ten dollars", () => {
    expect(readSwervAmount(CARD_TRANSACTION.data.amount, "USD").major).toBe(10);
  });

  it("is left alone by the fractional rule, being an integer", () => {
    expect(readSwervAmount(CARD_TRANSACTION.data.amount, "USD").inferred).toBe(false);
  });
});

describe("idempotency keys derived from the real payloads", () => {
  const derive = (envelope: unknown) =>
    deriveSwervEventKey({
      envelope: envelope as any,
      headers: {},
      rawBody: JSON.stringify(envelope),
    });

  it("keys the charge off the payload's own fields", () => {
    /*
     * The key is hashed, so this asserts the SOURCE rather than the substring: `payload_fields` means
     * it was derived from `reference` + `charge_type` + `status`, which is Swerv's prescribed identity
     * for this event, rather than from a body hash.
     */
    const { source } = derive(CARD_CHARGES);
    expect(source).toBe("payload_fields");
  });

  it("changes when the charge type changes", () => {
    /*
     * One transaction can attract more than one kind of fee, and those are different events. A key
     * that ignored `charge_type` would discard the second as a duplicate of the first.
     */
    const crossBorder = {
      ...CARD_CHARGES,
      data: { ...CARD_CHARGES.data, charge_type: "CROSS_BORDER_FEE" },
    };
    expect(derive(CARD_CHARGES).eventKey).not.toBe(derive(crossBorder).eventKey);
  });

  it("does NOT derive from the envelope's evt_ id for a money event", () => {
    /*
     * `card.charges` arrives with a top-level `id` (`evt_123456789`), which is tempting and is
     * deliberately not used. Swerv's stated key is `event + transaction_id + status`, and the
     * uniqueness guarantee of `evt_…` is unknown: if it were per-DELIVERY rather than per-event, a
     * redelivery would derive a new key, miss the duplicate check and be processed twice — for a
     * settlement that is a double credit.
     *
     * Asserted by showing the key is INDIFFERENT to that id: changing it changes nothing.
     */
    const other = { ...CARD_CHARGES, id: "evt_totally_different" };
    expect(derive(other).eventKey).toBe(derive(CARD_CHARGES).eventKey);
    expect(derive(other).source).toBe("payload_fields");
  });

  it("gives the transaction and the charge different keys despite the shared reference", () => {
    /*
     * Both samples carry `ref_mviuNSMKi74vTY8yvfP6nQ`. If one key collided with the other, whichever
     * arrived second would be discarded as a duplicate — a fee lost, or worse, a settlement lost.
     */
    expect(derive(CARD_TRANSACTION).eventKey).not.toBe(derive(CARD_CHARGES).eventKey);
  });

  it("derives a stable key for a byte-identical replay", () => {
    expect(derive(CARD_CHARGES).eventKey).toBe(derive(CARD_CHARGES).eventKey);
  });
});

describe("the event union matches Swerv's published list", () => {
  /*
   * Their card webhooks page lists ten event types. Two of them — `card.authorization` and
   * `card.created.failed` — were absent from this union and had no case in the handler, so they were
   * acknowledged as "no handler", which reads in the log like a decision and was not one.
   *
   * `card.created.failed` is the consequential one: without it a card whose issuance failed stays
   * pending for ever while the customer waits for something that is never coming.
   */
  const PUBLISHED = [
    "card.authorization",
    "card.charges",
    "card.contactless.activation",
    "card.created",
    "card.created.failed",
    "card.freezed",
    "card.terminated",
    "card.transaction",
    "card.unfreezed",
    "card.updated",
  ];

  it("covers every published event", () => {
    for (const event of PUBLISHED) {
      expect([...SWERV_CARD_EVENTS], event).toContain(event);
    }
  });

  it("claims no event Swerv does not publish", () => {
    // An invented event name is a handler that can never fire and a reader misled about the contract.
    for (const event of SWERV_CARD_EVENTS) {
      expect(PUBLISHED, event).toContain(event);
    }
  });

  it("keeps the provider's own spellings", () => {
    // `freezed`/`unfreezed` are Swerv's. Correcting them would mean never matching a real delivery.
    expect([...SWERV_CARD_EVENTS]).toContain("card.freezed");
    expect([...SWERV_CARD_EVENTS]).toContain("card.unfreezed");
  });
});


describe("Swerv's own docs point at a domain that does not exist", () => {
  /*
   * The dashboard Quickstart's curl tab reads:
   *
   *     curl -X POST 'https://api.swervpay.io/api/v1/customers'
   *
   * `.io`, where every other surface — the docs host, the dashboard, the SDK config, the API itself —
   * is `.co`. Probed directly: `api.swervpay.io`, `sandbox.swervpay.io`, `www.swervpay.io` and the
   * apex `swervpay.io` have NO DNS records at all, while `api.swervpay.co` resolves and answers.
   *
   * So the snippet is a typo, and anyone who pastes it gets a DNS failure. Worth knowing because the
   * failure mode is confusing — it looks like a network problem rather than a wrong hostname.
   *
   * Pinned as a test because the tempting "fix" on reading that snippet is to change our base URL to
   * match the documentation, which would point this integration at a domain nobody controls.
   */
  it("keeps the .co host our config uses", async () => {
    const { paymentConfig } = await import("../../../config/PaymentConfig.js");
    expect(paymentConfig.swerv.baseUrl).toMatch(/swervpay\.co/);
    expect(paymentConfig.swerv.baseUrl).not.toMatch(/swervpay\.io/);
  });

  it("defaults to sandbox, so an unconfigured deployment cannot issue a real card", async () => {
    const { paymentConfig } = await import("../../../config/PaymentConfig.js");
    if (!process.env.SWERV_BASE_URL) {
      expect(paymentConfig.swerv.baseUrl).toContain("sandbox.swervpay.co");
      expect(paymentConfig.swerv.isLive).toBe(false);
    }
  });
});
