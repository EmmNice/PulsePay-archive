import { describe, it, expect } from "vitest";

import { readSwervAmount, fromWireAmount } from "../amounts.js";
import { deriveSwervEventKey } from "../webhookEvents.js";
import { SWERV_CARD_EVENTS, type SwervCardChargeEventData } from "../types.js";
import { chargeCardId, isBusinessWalletCharge } from "../chargeEvent.js";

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
    expect("card_id" in CARD_CHARGES.data).toBe(false);
  });

  it("resolves the card from data.card.id", () => {
    expect(chargeCardId(data)).toBe("card_123456789");
  });

  it("does NOT fall back to data.id, which is the fee transaction", () => {
    const noCard = { id: "txn_123456789", reference: "r" } as SwervCardChargeEventData;
    expect(chargeCardId(noCard)).toBeUndefined();
  });

  it("still accepts a flat card_id, for payloads that do carry one", () => {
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
    expect(isBusinessWalletCharge(CARD_CHARGES.data as SwervCardChargeEventData)).toBe(true);
  });

  it("treats a MISSING funding_source as a business-wallet charge", () => {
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
    const read = readSwervAmount(CARD_CHARGES.data.amount, "USD");
    expect(read.major).toBe(0.3);
    expect(read.unit).toBe("major");
    expect(read.inferred).toBe(true);
    expect(fromWireAmount(CARD_CHARGES.data.amount, "USD")).toBe(0);
  });

  it("keeps the raw value, so a wrong reading stays correctable", () => {
    expect(readSwervAmount(0.3, "USD").raw).toBe(0.3);
  });

  it("does NOT guess about integers", () => {
    const read = readSwervAmount(1000, "USD");
    expect(read.major).toBe(10);
    expect(read.unit).toBe("minor");
    expect(read.inferred).toBe(false);
  });

  it("treats an absent amount as zero rather than throwing", () => {
    expect(readSwervAmount(undefined, "USD").major).toBe(0);
    expect(readSwervAmount(null, "USD").raw).toBeNull();
  });

  it("refuses a non-numeric amount", () => {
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
    const { source } = derive(CARD_CHARGES);
    expect(source).toBe("payload_fields");
  });

  it("changes when the charge type changes", () => {
    const crossBorder = {
      ...CARD_CHARGES,
      data: { ...CARD_CHARGES.data, charge_type: "CROSS_BORDER_FEE" },
    };
    expect(derive(CARD_CHARGES).eventKey).not.toBe(derive(crossBorder).eventKey);
  });

  it("does NOT derive from the envelope's evt_ id for a money event", () => {
    const other = { ...CARD_CHARGES, id: "evt_totally_different" };
    expect(derive(other).eventKey).toBe(derive(CARD_CHARGES).eventKey);
    expect(derive(other).source).toBe("payload_fields");
  });

  it("gives the transaction and the charge different keys despite the shared reference", () => {
    expect(derive(CARD_TRANSACTION).eventKey).not.toBe(derive(CARD_CHARGES).eventKey);
  });

  it("derives a stable key for a byte-identical replay", () => {
    expect(derive(CARD_CHARGES).eventKey).toBe(derive(CARD_CHARGES).eventKey);
  });
});

describe("the event union matches Swerv's published list", () => {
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
    for (const event of SWERV_CARD_EVENTS) {
      expect(PUBLISHED, event).toContain(event);
    }
  });

  it("keeps the provider's own spellings", () => {
    expect([...SWERV_CARD_EVENTS]).toContain("card.freezed");
    expect([...SWERV_CARD_EVENTS]).toContain("card.unfreezed");
  });
});

describe("Swerv's own docs point at a domain that does not exist", () => {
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
