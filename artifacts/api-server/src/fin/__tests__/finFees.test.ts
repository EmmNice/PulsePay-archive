import { describe, it, expect } from "vitest";

import {
  buildFeeWindow,
  buildTransferFeeWindow,
  sanitiseReference,
  FEE_LABELS,
  MAX_FEE_CHARGES,
} from "../fees.js";
import { FEE_TYPES, netMoneyFlow } from "../categorise.js";

function fee(over: Record<string, unknown> = {}) {
  return {
    amount: "500.00",
    type: "kyc_lookup_fee",
    direction: "DEBIT",
    status: "completed",
    createdAt: new Date("2026-09-12T10:00:00.000Z"),
    note: null,
    ...over,
  } as any;
}

const WINDOW = { label: "this month", from: "2026-09-01", to: "2026-09-27" };

const build = (transactions: any[]) => buildFeeWindow({ ...WINDOW, transactions });

describe("the fee total cannot disagree with the category total", () => {
  // This is the whole reason the arithmetic is duplicated rather than re-derived: a customer who
  // asks "how much in fees" and then "what were they for" must not get two different totals.
  it("matches the Fees and charges figure netMoneyFlow produces", () => {
    const txs = [
      fee({ amount: "1000.00", type: "card_maintenance_fee" }),
      fee({ amount: "500.00", type: "kyc_lookup_fee" }),
      fee({ amount: "75.00", type: "utility_convenience_fee" }),
    ];

    const category = netMoneyFlow(txs).categories.find((c) => c.key === "fees");
    expect(build(txs).total).toBe(category!.total);
    expect(build(txs).total).toBe(1575);
  });

  it("still matches once a fee refund is in the window", () => {
    const txs = [
      fee({ amount: "1000.00", type: "card_issuance_fee" }),
      fee({ amount: "1000.00", type: "card_issuance_refund", direction: "CREDIT" }),
      fee({ amount: "250.00", type: "card_maintenance_fee" }),
    ];

    const category = netMoneyFlow(txs).categories.find((c) => c.key === "fees");
    const w = build(txs);
    expect(w.total).toBe(category!.total);
    expect(w.total).toBe(250);
    expect(w.refundedTotal).toBe(1000);
    expect(w.refundCount).toBe(1);
  });

  it("counts charges, not refunds, in chargeCount", () => {
    const w = build([
      fee({ amount: "1000.00", type: "card_issuance_fee" }),
      fee({ amount: "1000.00", type: "card_issuance_refund", direction: "CREDIT" }),
    ]);
    expect(w.chargeCount).toBe(1);
    expect(w.charges).toHaveLength(1);
  });

  it("never goes negative when refunds exceed charges", () => {
    const w = build([
      fee({ amount: "50.00", type: "card_issuance_fee" }),
      fee({ amount: "1000.00", type: "card_issuance_refund", direction: "CREDIT" }),
    ]);
    expect(w.total).toBe(0);
  });

  it("excludes an unsettled fee, because a charge that has not happened is not a charge", () => {
    const w = build([fee({ amount: "500.00", status: "pending" })]);
    expect(w.total).toBe(0);
    expect(w.chargeCount).toBe(0);
  });

  it("ignores a refund that offsets nothing", () => {
    // bill_refund and reversal offset no category, so they are not fee events.
    const w = build([
      fee({ amount: "500.00", type: "kyc_lookup_fee" }),
      fee({ amount: "9000.00", type: "bill_refund", direction: "CREDIT" }),
    ]);
    expect(w.total).toBe(500);
    expect(w.refundCount).toBe(0);
  });

  it("ignores transactions that are not fees at all", () => {
    const w = build([
      fee({ amount: "500.00", type: "kyc_lookup_fee" }),
      fee({ amount: "20000.00", type: "airtime" }),
      fee({ amount: "5000.00", type: "transfer_out" }),
    ]);
    expect(w.total).toBe(500);
    expect(w.chargeCount).toBe(1);
  });
});

describe("a fee type is either on record or openly missing", () => {
  it("labels a known fee type with PulsePay's own wording", () => {
    const [charge] = build([fee({ type: "card_maintenance_fee" })]).charges;
    expect(charge!.typeEstablished).toBe(true);
    expect(charge!.label).toBe("Card maintenance fee");
  });

  it("does not treat an unrecognised transaction type as a fee at all", () => {
    // The boundary, stated so it is not mistaken for the unestablished-type path below: an
    // unknown type does not classify into the fee category, so it can never be presented as a
    // charge of unknown kind. It is simply not a fee.
    const w = build([fee({ type: "mystery_charge", amount: "500.00" })]);
    expect(w.chargeCount).toBe(0);
    expect(w.total).toBe(0);
  });

  it("has wording for every fee type the classifier knows about", () => {
    // Adding a fee type without wording would silently degrade every fee answer to
    // "type not recorded". Fail here instead.
    for (const type of FEE_TYPES) {
      expect(FEE_LABELS[type], `${type} needs wording in FEE_LABELS`).toBeTruthy();
    }
  });
});

describe("a charge is only linked to a transaction when the data links it", () => {
  it("is linked when a narration records what it was for", () => {
    const [charge] = build([
      fee({ type: "utility_convenience_fee", note: "Convenience fee on IKEDC bill" }),
    ]).charges;
    expect(charge!.linkEstablished).toBe(true);
    expect(charge!.note).toBe("Convenience fee on IKEDC bill");
  });

  it("is linked when a usable reference is recorded", () => {
    const [charge] = build([
      fee({ note: null, gatewayTransactionReference: "PP-XFER-441" }),
    ]).charges;
    expect(charge!.linkEstablished).toBe(true);
  });

  it("is NOT linked when there is neither a narration nor a reference", () => {
    // The real case from the brief: the amount and the date are known, the cause is not.
    const [charge] = build([fee({ amount: "500.00", note: null })]).charges;
    expect(charge!.typeEstablished).toBe(true);
    expect(charge!.linkEstablished).toBe(false);
    expect(charge!.amount).toBe(500);
    expect(charge!.date).toBe("2026-09-12");
  });

  it("is NOT linked when the only reference had to be redacted", () => {
    const [charge] = build([
      fee({ note: null, gatewayTransactionReference: "CARD-9876543210123" }),
    ]).charges;
    expect(charge!.linkEstablished).toBe(false);
  });
});

describe("the itemised list", () => {
  it("is ordered newest first", () => {
    const w = build([
      fee({ createdAt: new Date("2026-09-02T10:00:00.000Z"), amount: "100.00" }),
      fee({ createdAt: new Date("2026-09-20T10:00:00.000Z"), amount: "200.00" }),
      fee({ createdAt: new Date("2026-09-11T10:00:00.000Z"), amount: "300.00" }),
    ]);
    expect(w.charges.map((c) => c.date)).toEqual(["2026-09-20", "2026-09-11", "2026-09-02"]);
  });

  it("caps the list and says it was capped", () => {
    const many = Array.from({ length: MAX_FEE_CHARGES + 5 }, () => fee());
    const w = build(many);
    expect(w.charges).toHaveLength(MAX_FEE_CHARGES);
    expect(w.truncated).toBe(true);
    // The TOTAL still covers every charge, capped list or not.
    expect(w.chargeCount).toBe(MAX_FEE_CHARGES + 5);
  });

  it("carries the window it was measured over", () => {
    const w = build([fee()]);
    expect(w.label).toBe("this month");
    expect(w.from).toBe("2026-09-01");
    expect(w.to).toBe("2026-09-27");
  });

  it("reports an empty window as genuinely empty", () => {
    const w = build([]);
    expect(w.total).toBe(0);
    expect(w.chargeCount).toBe(0);
    expect(w.charges).toEqual([]);
  });
});

describe("a reference never carries an account or card number", () => {
  it("keeps an internal reference", () => {
    expect(sanitiseReference("PP-XFER-441")).toBe("PP-XFER-441");
    expect(sanitiseReference("VAULT-AF-12-20260927T0900")).toBe("VAULT-AF-12-20260927T0900");
  });

  it("drops anything holding a long digit run", () => {
    expect(sanitiseReference("ACCT-0123456789")).toBe("");
    expect(sanitiseReference("4111111111111111")).toBe("");
  });

  it("handles missing values", () => {
    expect(sanitiseReference(null)).toBe("");
    expect(sanitiseReference(undefined)).toBe("");
    expect(sanitiseReference("")).toBe("");
  });

  it("is applied to the charges it itemises", () => {
    const w = build([fee({ gatewayTransactionReference: "CARD-9876543210123" })]);
    expect(w.charges[0]!.reference).toBe("");
  });
});

describe("transfer fees are reported apart from the fee category", () => {
  const transferWindow = { label: "this month", from: "2026-09-01", to: "2026-09-27" };

  it("totals the fee recorded on each settled transfer", () => {
    const w = buildTransferFeeWindow({
      ...transferWindow,
      transfers: [
        { fee: "26.88", status: "completed" },
        { fee: "10.75", status: "completed" },
      ],
    });
    expect(w.total).toBe(37.63);
    expect(w.count).toBe(2);
  });

  it("ignores a failed transfer, whose fee was reversed with it", () => {
    const w = buildTransferFeeWindow({
      ...transferWindow,
      transfers: [
        { fee: "26.88", status: "completed" },
        { fee: "26.88", status: "failed" },
        { fee: "26.88", status: "pending" },
      ],
    });
    expect(w.total).toBe(26.88);
    expect(w.count).toBe(1);
  });

  it("ignores a zero fee rather than counting a free transfer as a charge", () => {
    const w = buildTransferFeeWindow({
      ...transferWindow,
      transfers: [{ fee: "0.00", status: "completed" }],
    });
    expect(w.total).toBe(0);
    expect(w.count).toBe(0);
  });

  it("is NOT part of the fee category total", () => {
    // The transfer margin is folded into the bank_transfer ledger amount, so it already sits
    // inside Transfers. Adding the two figures would double-count it.
    const ledgerFees = build([fee({ amount: "500.00", type: "kyc_lookup_fee" })]);
    const transferFees = buildTransferFeeWindow({
      ...transferWindow,
      transfers: [{ fee: "26.88", status: "completed" }],
    });
    expect(ledgerFees.total).toBe(500);
    expect(transferFees.total).toBe(26.88);
    expect(ledgerFees.total).not.toBe(526.88);
  });
});
