import { describe, expect, it } from "vitest";
import { classifyTransaction, historyTotals } from "../transactions";

describe("bank-rail rows the server proved were PulsePay-to-PulsePay", () => {
  const funding = { type: "funding", direction: "CREDIT", amount: "5000", status: "completed" };
  const sent = { type: "bank_transfer", direction: "DEBIT", amount: "2500", status: "completed" };

  it("are labelled as the transfers they are", () => {
    expect(classifyTransaction({ ...funding, counterpartyIsPulsePay: true })).toEqual({
      label: "Transfer received",
      category: "transfer",
      direction: "in",
    });
    expect(classifyTransaction({ ...sent, counterpartyIsPulsePay: true }).label).toBe("Transfer sent");
  });

  it("only on the server's flag — never guessed", () => {
    expect(classifyTransaction(funding).label).toBe("Money added");
    expect(classifyTransaction({ ...funding, counterpartyIsPulsePay: false }).label).toBe("Money added");
    expect(classifyTransaction({ ...funding, counterpartyIsPulsePay: null }).label).toBe("Money added");
  });

  it("change no total", () => {
    const plain = historyTotals([funding, sent]);
    const peer = historyTotals([
      { ...funding, counterpartyIsPulsePay: true },
      { ...sent, counterpartyIsPulsePay: true },
    ]);
    expect(peer).toEqual(plain);
  });

  it("do not relabel types that are not bank-rail money", () => {
    expect(classifyTransaction({ type: "airtime", counterpartyIsPulsePay: true }).label).toBe("Airtime");
  });
});
