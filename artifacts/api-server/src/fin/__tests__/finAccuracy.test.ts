import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildCashFlow, dailyRunRate } from "../cashflow.js";
import { categorise, netMoneyFlow } from "../categorise.js";

const read = (rel: string) => readFileSync(join(__dirname, "..", "..", rel), "utf8");

const out = (type: string, amount: number, daysAgo = 1) => ({
  type,
  status: "completed",
  amount: String(amount),
  direction: "DEBIT",
  createdAt: new Date(Date.now() - daysAgo * 86_400_000),
});

const declined = (type: string, amount: number, daysAgo = 1) => ({
  ...out(type, amount, daysAgo),
  status: "refunded",
});

const credit = (type: string, amount: number, daysAgo = 1) => ({
  type,
  status: "completed",
  amount: String(amount),
  direction: "CREDIT",
  createdAt: new Date(Date.now() - daysAgo * 86_400_000),
});

const NOW = new Date();

describe("buildCashFlow uses the shared netted rule", () => {
  it("does not count a declined bill as spending", () => {
    const cf = buildCashFlow({
      balance: 10_000,
      transactions: [out("electricity", 700), declined("electricity", 900)],
      commitments: [],
      now: NOW,
    });
    expect(cf.moneyOut).toBe(700);
  });

  it("nets a refunded fee against the fee, since that debit stays settled", () => {
    const cf = buildCashFlow({
      balance: 10_000,
      transactions: [out("card_issuance_fee", 2000), credit("card_issuance_refund", 2000)],
      commitments: [],
      now: NOW,
    });
    expect(cf.moneyOut).toBe(0);
  });

  it("agrees with netMoneyFlow exactly, on a mixed set", () => {
    const txs = [
      out("electricity", 700),
      declined("cable", 5600),
      out("card_issuance_fee", 2000),
      credit("card_issuance_refund", 2000),
      credit("credit", 30_000),
      credit("reversal", 2000),
      out("card_funding", 1500),
    ];
    const cf = buildCashFlow({ balance: 0, transactions: txs, commitments: [], now: NOW });
    const net = netMoneyFlow(txs);
    expect(cf.moneyOut).toBe(net.moneyOut);
    expect(cf.moneyIn).toBe(net.moneyIn);
    expect(cf.net).toBe(net.moneyIn - net.moneyOut);
  });
});

describe("the run rate, which the month-end projection is built from", () => {
  const spread = (rows: Array<ReturnType<typeof out>>) => rows;

  it("ignores declined bills", () => {
    const withDeclines = dailyRunRate(
      spread([out("electricity", 700, 20), out("airtime", 300, 5), declined("cable", 50_000, 10)]),
      NOW,
    );
    const withoutDeclines = dailyRunRate(
      spread([out("electricity", 700, 20), out("airtime", 300, 5)]),
      NOW,
    );
    expect(withDeclines.perDay).toBe(withoutDeclines.perDay);
    expect(withDeclines.basis).toBe(1000);
  });

  it("subtracts a refund whose charge stayed settled", () => {
    const rate = dailyRunRate(
      [out("card_issuance_fee", 2000, 20), out("airtime", 500, 5), credit("card_issuance_refund", 2000, 4)],
      NOW,
    );
    expect(rate.basis).toBe(500);
  });

  it("reports no rate at all when everything came back", () => {
    const rate = dailyRunRate(
      [out("card_issuance_fee", 2000, 20), credit("card_issuance_refund", 2000, 4)],
      NOW,
    );
    expect(rate.perDay).toBeNull();
    expect(rate.basis).toBe(0);
    expect(rate.unavailableReason).toBe("no-spending");
  });

  it("keeps the trimmed figures inside the net total", () => {
    const rate = dailyRunRate(
      [out("airtime", 300, 20), out("airtime", 300, 10), out("card_issuance_fee", 2000, 8), credit("card_issuance_refund", 2000, 2)],
      NOW,
    );
    expect(rate.basis).toBe(600);
    if (rate.everydayPerDay !== null) {
      expect(rate.everydayPerDay * rate.daysObserved).toBeLessThanOrEqual(rate.basis + 0.001);
    }
    expect(rate.oneOffTotal).toBeGreaterThanOrEqual(0);
  });
});

describe("a reversal is not income", () => {
  it("is excluded from both totals", () => {
    const totals = netMoneyFlow([credit("reversal", 8608), credit("credit", 30_100)]);
    expect(totals.moneyIn).toBe(30_100);
    expect(totals.moneyOut).toBe(0);
  });

  it("was inflating a real customer's reported income by 22%", () => {
    const asReported = 30_100 + 8_608;
    const totals = netMoneyFlow([credit("credit", 30_100), credit("reversal", 8_608)]);
    expect(asReported).toBe(38_708);
    expect(totals.moneyIn).toBe(30_100);
    expect(categorise(credit("reversal", 1)).flow).not.toBe("in");
  });
});

describe("Fin is told to hold its figures when contradicted", () => {
  const prompt = read("ai/prompts/fin.ts");

  it("forbids adopting a figure because the customer supplied it", () => {
    expect(prompt).toContain("DO NOT ADOPT IT");
    expect(prompt).toMatch(/never say you misread something you did not misread/i);
  });

  it("records the actual exchange, so the rule cannot be softened without reading it", () => {
    expect(prompt).toContain("I misread it in my previous reply");
  });

  it("names the three real causes of a mismatch instead of leaving the model to guess", () => {
    for (const cause of ["DIFFERENT WINDOW", "REFUNDS", "PENDING"]) {
      expect(prompt, cause).toContain(cause);
    }
  });

  it("still requires both figures to be stated when they cannot be reconciled", () => {
    expect(prompt).toMatch(/say both, say which one PulsePay computed/i);
  });
});

describe("the vs-last-month percentage", () => {
  const routes = read("routes/routes.ts");

  it("is suppressed when the baseline cannot carry one", () => {
    expect(routes).toContain("MIN_BASELINE_SHARE");
    expect(routes).toMatch(/previousPeriodOut >= moneyOut \* MIN_BASELINE_SHARE/);
  });

  it("declares the comparison incomparable rather than reusing hasPrevious", () => {
    expect(routes).toContain('"incomparable"');
    expect(routes).toMatch(/hasPrevious: previousPeriodOut > 0/);
    expect(routes).toContain("comparable,");
  });
});
