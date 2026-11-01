import { describe, it, expect } from "vitest";
import { creditableCardAmount } from "../cardSettlement";

describe("a card top-up never credits more than Flutterwave settles", () => {
  it("credits the full amount when the customer paid the fee on top", () => {
    expect(creditableCardAmount({ amount: "10000", chargedAmount: "10140", appFee: "140", amountSettled: "10000" }))
      .toEqual({ credit: 10000, merchantBoreFee: false, fee: 140 });
  });

  it("credits only what was settled when PulsePay bore the fee (the reported ₦140 loss)", () => {
    expect(creditableCardAmount({ amount: "10000", chargedAmount: "10000", appFee: "140", amountSettled: "9860" }))
      .toEqual({ credit: 9860, merchantBoreFee: true, fee: 140 });
  });

  it("deducts the fee when no settlement figure is reported yet and the merchant bore it", () => {
    expect(creditableCardAmount({ amount: "10000", chargedAmount: "10000", appFee: "140" }).credit).toBe(9860);
  });

  it("credits the amount on a saved-card charge where the customer paid the fee", () => {
    expect(creditableCardAmount({ amount: "10000", chargedAmount: "10140", appFee: "140" }).credit).toBe(10000);
  });

  it("credits the amount when the provider reports no fee", () => {
    expect(creditableCardAmount({ amount: "5000" })).toEqual({ credit: 5000, merchantBoreFee: false, fee: 0 });
  });

  it("is exact to the kobo", () => {
    expect(creditableCardAmount({ amount: "1234.56", chargedAmount: "1234.56", appFee: "17.28", amountSettled: "1217.28" }).credit)
      .toBe(1217.28);
  });

  it("never goes negative on nonsense input", () => {
    expect(creditableCardAmount({ amount: "100", chargedAmount: "100", appFee: "500", amountSettled: "0" }).credit).toBe(0);
  });
});
