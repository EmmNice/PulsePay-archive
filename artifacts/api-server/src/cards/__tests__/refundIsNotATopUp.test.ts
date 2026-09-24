import { describe, it, expect } from "vitest";

import {
  collapseExactFundingDuplicates,
  customerCardOperationLabel,
  isCardFundingActivity,
  isCardRefundActivity,
} from "../transactionActivity.js";

const identifiedRefund = {
  providerName: "swerv",
  providerTransactionId: "swerv_txn_1",
  providerReference: "ref_1",
  providerEventType: "FUNDING",
  providerCategory: "CARD_REFUND",
  description: "Refund of tx #41 to card: duplicate charge",
};

const unidentifiedRefund = {
  providerName: "swerv",
  providerTransactionId: null,
  providerReference: "ref_evidence_only",
  providerEventType: "FUNDING",
  providerCategory: "CARD_REFUND",
  description: "Refund of tx #41 to card: missing id",
};

const customerTopUp = {
  providerName: "swerv",
  providerTransactionId: "swerv_txn_2",
  providerReference: "ref_2",
  providerEventType: "FUNDING",
  providerCategory: "FUNDING",
  description: "Fund from wallet ₦16,500",
};

describe("a refund credit's customer label", () => {
  it("is 'Refund to card' on the identified refund path, not 'Card Top-Up'", () => {
    expect(customerCardOperationLabel(identifiedRefund)).toBe("Refund to card");
    expect(customerCardOperationLabel(identifiedRefund)).not.toBe("Card Top-Up");
  });

  it("is 'Refund to card' on the settled-without-id path too", () => {
    expect(customerCardOperationLabel(unidentifiedRefund)).toBe("Refund to card");
    expect(customerCardOperationLabel(unidentifiedRefund)).not.toBe("Card Top-Up");
  });

  it("is 'Refund to card' for a historical row that has only the canonical description", () => {
    expect(
      customerCardOperationLabel({
        providerEventType: "FUNDING",
        providerCategory: "FUNDING",
        description: "Refund of tx #7 to card: merchant reversal",
      }),
    ).toBe("Refund to card");
  });

  it("wins over the funding label however the row is categorised", () => {
    for (const row of [
      { providerEventType: "FUNDING", providerCategory: "CARD_REFUND", description: null },
      { providerCategory: "REFUND", description: "(FUNDING)" },
      { providerEventType: "FUNDING", description: "Refund to card" },
    ]) {
      expect(customerCardOperationLabel(row), JSON.stringify(row)).toBe("Refund to card");
    }
  });

  it("still calls a real customer top-up 'Card Top-Up'", () => {
    expect(customerCardOperationLabel(customerTopUp)).toBe("Card Top-Up");
    for (const description of [
      "(FUNDING)",
      "Fund NGN card 1234",
      "Card funded",
      "Card Top-Up",
      "Fund from wallet ₦2,000",
    ]) {
      expect(customerCardOperationLabel({ description }), description).toBe("Card Top-Up");
    }
  });

  it("leaves withdrawals and unrecognised rows exactly as they were", () => {
    expect(customerCardOperationLabel({ providerEventType: "WITHDRAW" })).toBe("Wallet Withdrawal");
    expect(customerCardOperationLabel({ description: "Withdraw to wallet" })).toBe("Wallet Withdrawal");
    expect(customerCardOperationLabel({ description: "NETFLIX.COM" })).toBeNull();
    expect(customerCardOperationLabel({ description: "Refunded fee adjustment" })).toBeNull();
  });
});

describe("the refund label changes nothing about funding IDENTITY", () => {
  it("a refund credit is still funding activity, so the webhook duplicate still collapses", () => {
    expect(isCardFundingActivity(identifiedRefund)).toBe(true);
    expect(isCardRefundActivity(identifiedRefund)).toBe(true);

    const collapsed = collapseExactFundingDuplicates([
      identifiedRefund,
      { ...identifiedRefund, description: "Card funded" },
      customerTopUp,
    ]);
    expect(collapsed).toHaveLength(2);
    expect(collapsed[0]).toBe(identifiedRefund);
  });

  it("a top-up is not a refund", () => {
    expect(isCardRefundActivity(customerTopUp)).toBe(false);
  });

  it("two unidentified refund observations are both kept — neither proves the other", () => {
    const collapsed = collapseExactFundingDuplicates([unidentifiedRefund, { ...unidentifiedRefund }]);
    expect(collapsed).toHaveLength(2);
  });
});
