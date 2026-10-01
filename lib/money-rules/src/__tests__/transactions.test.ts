import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  CARD_TX_TYPES,
  TRANSACTION_TYPES,
  categoryLabel,
  classifyTransaction,
  historyTotals,
  humaniseType,
  isSettled,
  transactionTypeKey,
  txDirection,
} from "../transactions";

const MY_WALLET = 42;

describe("classifyTransaction", () => {
  it("names every known type", () => {
    expect(classifyTransaction({ type: "airtime" })).toEqual({
      label: "Airtime",
      category: "airtime",
      direction: "out",
    });
    expect(classifyTransaction({ type: "transfer_in" }).direction).toBe("in");
    expect(classifyTransaction({ type: "bill_refund" }).category).toBe("refund");
  });

  it("is not fooled by case or whitespace", () => {
    expect(classifyTransaction({ type: "  AirTime  " }).category).toBe("airtime");
  });

  it("marks money moved between the customer's own balances as internal", () => {
    for (const type of ["card_funding", "card_withdrawal", "vault_deposit", "vault_withdrawal", "vault_maturity"]) {
      expect(classifyTransaction({ type }).internal, type).toBe(true);
    }
  });

  it("does NOT treat a fee as internal — a fee is money that left", () => {
    for (const type of ["card_maintenance_fee", "vault_break_penalty", "kyc_lookup_fee", "fee"]) {
      expect(classifyTransaction({ type }).internal, type).toBeFalsy();
      expect(classifyTransaction({ type }).direction, type).toBe("out");
    }
  });

  describe("an unknown type", () => {
    it("trusts the ledger's own direction first", () => {
      expect(classifyTransaction({ type: "mystery", direction: "CREDIT" }).direction).toBe("in");
      expect(classifyTransaction({ type: "mystery", direction: "debit" }).direction).toBe("out");
    });

    it("then asks which wallet received it", () => {
      expect(
        classifyTransaction({ type: "zzz", toWalletId: MY_WALLET, fromWalletId: 7 }, MY_WALLET).direction,
      ).toBe("in");
      expect(
        classifyTransaction({ type: "zzz", fromWalletId: MY_WALLET, toWalletId: 7 }, MY_WALLET).direction,
      ).toBe("out");
    });

    it("defaults to out, the cautious answer, when neither is known", () => {
      expect(classifyTransaction({ type: "zzz" }).direction).toBe("out");
      expect(classifyTransaction({ type: null }).category).toBe("other");
    });

    it("humanises the raw type rather than showing a database key", () => {
      expect(classifyTransaction({ type: "loan_repayment", direction: "DEBIT" }).label).toBe(
        "Loan repayment",
      );
    });
  });

  it("txDirection is the classification's direction", () => {
    expect(txDirection({ type: "transfer_in" })).toBe("in");
  });

  it("exposes the type key so each platform can pick its own icon", () => {
    expect(transactionTypeKey({ type: " Card_Funding " })).toBe("card_funding");
    for (const t of CARD_TX_TYPES) expect(TRANSACTION_TYPES[t], t).toBeDefined();
  });

  it("labels every category", () => {
    expect(categoryLabel("savings")).toBe("Pulse Vault");
  });

  it("humanises an empty type as Transaction", () => {
    expect(humaniseType("")).toBe("Transaction");
    expect(humaniseType(null)).toBe("Transaction");
  });
});

describe("isSettled", () => {
  it("counts only rows where the money definitely moved", () => {
    for (const s of ["completed", "success", "successful", "delivered", " COMPLETED "]) {
      expect(isSettled({ status: s }), s).toBe(true);
    }
    for (const s of ["pending", "processing", "failed", "reversed", "refunded", "", null, undefined]) {
      expect(isSettled({ status: s as string }), String(s)).toBe(false);
    }
  });

  it("never settles a status the SERVER would not", () => {
    const repo = path.resolve(__dirname, "../../../..");
    const src = fs.readFileSync(path.join(repo, "artifacts/api-server/src/fin/categorise.ts"), "utf8");
    const block = src.slice(
      src.indexOf("SETTLED_TRANSACTION_STATUSES"),
      src.indexOf("SETTLED_TRANSACTION_STATUS_LIST"),
    );
    const serverSet = new Set([...block.matchAll(/"([a-z]+)"/g)].map((m) => m[1]));
    expect(serverSet.size).toBeGreaterThan(0);

    for (const status of ["completed", "success", "successful", "delivered", "complete", "settled", "pending"]) {
      if (isSettled({ status })) {
        expect(serverSet.has(status), `client settles "${status}", server does not`).toBe(true);
      }
    }
  });
});

describe("historyTotals — Spent, Received and Net", () => {
  it("counts settled money in and out", () => {
    const totals = historyTotals([
      { type: "transfer_in", status: "completed", amount: "10000" },
      { type: "airtime", status: "completed", amount: "500" },
    ]);
    expect(totals).toMatchObject({ moneyIn: 10000, moneyOut: 500, net: 9500, countedRows: 2 });
  });

  it("does not count a FAILED transfer as money spent", () => {
    // Both apps used to: the customer's "Spent" figure included payments that never left.
    const totals = historyTotals([
      { type: "transfer_out", status: "failed", amount: "50000" },
      { type: "airtime", status: "completed", amount: "500" },
    ]);
    expect(totals.moneyOut).toBe(500);
    expect(totals.unsettledRows).toBe(1);
  });

  it("does not count a PENDING payment until it settles", () => {
    const totals = historyTotals([{ type: "transfer_out", status: "pending", amount: "20000" }]);
    expect(totals.moneyOut).toBe(0);
    expect(totals.unsettledRows).toBe(1);
  });

  it("does not count saving into a vault as spending", () => {
    // Moving ₦50,000 to savings leaves the customer exactly as well off. Calling it spending does not.
    const totals = historyTotals([
      { type: "vault_deposit", status: "completed", amount: "50000" },
      { type: "card_funding", status: "completed", amount: "20000" },
    ]);
    expect(totals.moneyOut).toBe(0);
    expect(totals.internalRows).toBe(2);
  });

  it("still counts the fees those products charge", () => {
    const totals = historyTotals([
      { type: "vault_break_penalty", status: "completed", amount: "250" },
      { type: "card_maintenance_fee", status: "completed", amount: "100" },
    ]);
    expect(totals.moneyOut).toBe(350);
  });

  it("reads the string amounts the API sends", () => {
    expect(historyTotals([{ type: "airtime", status: "completed", amount: "1500.50" }]).moneyOut).toBe(1500.5);
  });

  it("adds in kobo, so a long history cannot drift by a kobo", () => {
    const rows = Array.from({ length: 10 }, () => ({ type: "airtime", status: "completed", amount: 0.1 }));
    expect(historyTotals(rows).moneyOut).toBe(1);
  });

  it("skips a row with no readable amount rather than counting it as zero", () => {
    const totals = historyTotals([{ type: "airtime", status: "completed", amount: "abc" }]);
    expect(totals.moneyOut).toBe(0);
    expect(totals.countedRows).toBe(0);
  });

  it("uses the wallet id for an unknown type", () => {
    const totals = historyTotals(
      [{ type: "zzz", status: "completed", amount: 100, toWalletId: MY_WALLET, fromWalletId: 7 }],
      MY_WALLET,
    );
    expect(totals.moneyIn).toBe(100);
  });
});
