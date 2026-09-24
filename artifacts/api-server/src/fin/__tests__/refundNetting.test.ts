import { describe, it, expect } from "vitest";
import { categorise, moneyDirection, netMoneyFlow, type MoneyFlow } from "../categorise.js";

function tx(type: string, direction: "CREDIT" | "DEBIT" = "CREDIT") {
  return { type, direction, amount: "2000", status: "completed" };
}

describe("refund classification", () => {
  it("does not treat a card fee refund as income", () => {
    const cat = categorise(tx("card_issuance_refund"));
    expect(cat.flow).toBe("refund" satisfies MoneyFlow);
    expect(cat.flow).not.toBe("in");
  });

  it("points a card fee refund at the category that holds the charge", () => {
    expect(categorise(tx("card_issuance_refund")).offsets).toBe("fees");
  });

  it("offsets NOTHING for a bill refund, because its charge was never counted", () => {
    const cat = categorise(tx("bill_refund"));
    expect(cat.flow).toBe("refund");
    expect(cat.offsets).toBeFalsy();
  });

  it("no longer counts a generic reversal as income", () => {
    const cat = categorise(tx("reversal"));
    expect(cat.flow).toBe("refund");
    expect(cat.offsets).toBeFalsy();
  });

  it("keeps a reversal out of BOTH totals, not just out of income", () => {
    const totals = netMoneyFlow([tx("reversal"), tx("credit")]);
    expect(totals.moneyIn).toBe(2000);
    expect(totals.moneyOut).toBe(0);
    expect(totals.excluded.refunds).toBe(1);
  });

  it("still treats real income as income", () => {
    for (const type of ["transfer_in", "funding", "topup", "credit"]) {
      expect(categorise(tx(type)).flow).toBe("in");
    }
  });

  it("still treats the fee charges themselves as spending", () => {
    for (const type of ["card_issuance_fee", "card_maintenance_fee", "card_failed_txn_fee"]) {
      const cat = categorise(tx(type, "DEBIT"));
      expect(cat.flow).toBe("out");
      expect(cat.key).toBe("fees");
    }
  });

  it("does not turn an unknown credit into a refund", () => {
    expect(categorise(tx("some_future_credit_type")).flow).toBe("in");
  });
});

describe("netMoneyFlow", () => {
  const at = "2026-09-05T10:00:00.000Z";
  const row = (type: string, amount: string, direction: "CREDIT" | "DEBIT", status = "completed") =>
    ({ type, amount, direction, status, createdAt: at });

  it("cancels a charge against its refund instead of adding them together", () => {
    const totals = netMoneyFlow([
      row("card_issuance_fee", "2000", "DEBIT"),
      row("card_issuance_refund", "2000", "CREDIT"),
    ]);

    expect(totals.moneyOut).toBe(0);
    expect(totals.moneyIn).toBe(0);
    expect(totals.categories).toEqual([]);
  });

  it("never adds a refund to spending", () => {
    const totals = netMoneyFlow([
      row("card_issuance_fee", "2000", "DEBIT"),
      row("card_issuance_refund", "2000", "CREDIT"),
      row("airtime", "500", "DEBIT"),
    ]);
    expect(totals.moneyOut).toBe(500);
  });

  it("drops a bill refund entirely, because its charge was already excluded", () => {
    const totals = netMoneyFlow([
      row("airtime", "5000", "DEBIT", "refunded"),
      row("bill_refund", "5000", "CREDIT"),
    ]);

    expect(totals.moneyOut).toBe(0);
    expect(totals.moneyIn).toBe(0);
    expect(totals.excluded.unsettled).toBe(1);
    expect(totals.excluded.refunds).toBe(1);
  });

  it("never reports negative spending when a refund crosses a period boundary", () => {
    const totals = netMoneyFlow([row("card_issuance_refund", "2000", "CREDIT")]);
    expect(totals.moneyOut).toBe(0);
    expect(totals.categories).toEqual([]);
  });

  it("does not count money whose outcome is unknown", () => {
    for (const status of ["pending", "processing", "failed", ""]) {
      const totals = netMoneyFlow([row("airtime", "1000", "DEBIT", status)]);
      expect(totals.moneyOut).toBe(0);
      expect(totals.excluded.unsettled).toBe(1);
    }
  });

  it("does not count moving money between the customer's own pockets", () => {
    const totals = netMoneyFlow([
      row("card_funding", "5000", "DEBIT"),
      row("vault_deposit", "10000", "DEBIT"),
    ]);
    expect(totals.moneyOut).toBe(0);
    expect(totals.excluded.internal).toBe(2);
  });

  it("keeps the transaction count on a row it has reduced to nothing", () => {
    const totals = netMoneyFlow([
      row("card_issuance_fee", "2000", "DEBIT"),
      row("card_issuance_refund", "500", "CREDIT"),
    ]);
    expect(totals.categories).toEqual([
      { key: "fees", label: "Fees and charges", total: 1500, count: 2 },
    ]);
  });

  it("orders categories largest first", () => {
    const totals = netMoneyFlow([
      row("airtime", "100", "DEBIT"),
      row("electricity", "900", "DEBIT"),
    ]);
    expect(totals.categories.map((c) => c.key)).toEqual(["electricity", "airtime"]);
  });

  it("counts real income as income", () => {
    const totals = netMoneyFlow([row("funding", "50000", "CREDIT")]);
    expect(totals.moneyIn).toBe(50000);
    expect(totals.moneyOut).toBe(0);
  });
});

describe("moneyDirection", () => {
  it("shows a refund as money arriving", () => {
    expect(moneyDirection({ type: "bill_refund", direction: "CREDIT" })).toBe("in");
    expect(moneyDirection({ type: "card_issuance_refund", direction: "CREDIT" })).toBe("in");
  });

  it("still shows spending as money leaving", () => {
    expect(moneyDirection({ type: "airtime", direction: "DEBIT" })).toBe("out");
  });

  it("follows the ledger for a movement between the customer's own pockets", () => {
    expect(moneyDirection({ type: "card_funding", direction: "DEBIT" })).toBe("out");
    expect(moneyDirection({ type: "card_withdrawal", direction: "CREDIT" })).toBe("in");
  });
});
