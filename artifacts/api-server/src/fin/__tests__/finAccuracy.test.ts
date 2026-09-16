/**
 * The figures Fin states, and the ones the card above it states, must be the same figures.
 *
 * ## What was reported
 *
 * A screenshot of one screen, disagreeing with itself. The card read `SPENT ₦34,328.50` and
 * `VS LAST MO. ↑ 3333%`. Asked "how much has come in and left my account this month", Fin answered
 * ₦38,708.00 in and ₦35,228.50 out. The customer pointed at the card. Fin replied:
 *
 *     "You are right — the correct figure is ₦34,328.50 spent … I misread it in my previous reply."
 *
 * Three separate failures in one exchange, and the third is the worst:
 *
 *   1. Two spending figures existed at once.
 *   2. A percentage was rendered from a baseline that could not carry one.
 *   3. Fin abandoned a figure because the customer pushed back, and claimed to have misread
 *      something it had not. A financial assistant that revises a number under social pressure is
 *      worse than one that is simply wrong, because nothing it says can be relied on afterwards.
 *
 * ## What these tests pin
 *
 * The arithmetic, at the two places that were computing it independently, and the instruction that
 * governs what Fin does when contradicted. The money figures are unit-testable and are tested as
 * behaviour; the prompt rule is asserted as text, because its effect lives in a model.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildCashFlow, dailyRunRate } from "../cashflow.js";
import { categorise, netMoneyFlow } from "../categorise.js";

const read = (rel: string) => readFileSync(join(__dirname, "..", "..", rel), "utf8");

/** A settled debit of `amount`, `daysAgo` days back. */
const out = (type: string, amount: number, daysAgo = 1) => ({
  type,
  status: "completed",
  amount: String(amount),
  direction: "DEBIT",
  createdAt: new Date(Date.now() - daysAgo * 86_400_000),
});

/** The row a declined bill leaves behind: full value, flipped to `refunded`. */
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
    /*
     * The defect, at its simplest. `buildCashFlow` had its own in/out loop with no status filter, so
     * a bill the provider rejected — whose debit row survives at full value as `refunded` — counted
     * as money spent. On the real customer this was found on, that loop reported ₦123,031.50 of
     * September spending where the netted rule reports ₦34,328.50.
     */
    const cf = buildCashFlow({
      balance: 10_000,
      transactions: [out("electricity", 700), declined("electricity", 900)],
      commitments: [],
      now: NOW,
    });
    expect(cf.moneyOut).toBe(700);
  });

  it("nets a refunded fee against the fee, since that debit stays settled", () => {
    /*
     * The other half. `card_issuance_refund` cancels a `card_issuance_fee` whose debit is NOT flipped
     * to refunded, so the pair has to be netted or the fee stands as spending that was returned. The
     * old loop ignored `refund` flows entirely.
     */
    const cf = buildCashFlow({
      balance: 10_000,
      transactions: [out("card_issuance_fee", 2000), credit("card_issuance_refund", 2000)],
      commitments: [],
      now: NOW,
    });
    expect(cf.moneyOut).toBe(0);
  });

  it("agrees with netMoneyFlow exactly, on a mixed set", () => {
    /*
     * The property that matters more than any single case: there is now ONE definition. If these two
     * ever diverge again, a customer sees two spending figures on one screen — which is precisely
     * what was reported.
     */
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
  /** Enough days for the rate to be measurable at all. */
  const spread = (rows: Array<ReturnType<typeof out>>) => rows;

  it("ignores declined bills", () => {
    /*
     * The projection shown to the customer was built on this. September carried ₦81,703 of
     * `refunded` debits against ₦34,328.50 that stayed out, so their projected month-end balance
     * rested on roughly three times the money they had actually spent.
     */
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
    /*
     * Not a rate of zero and not a negative one: a negative run rate would project a balance that
     * GROWS the more the customer spends, which is the one direction a projection must never fail in.
     */
    const rate = dailyRunRate(
      [out("card_issuance_fee", 2000, 20), credit("card_issuance_refund", 2000, 4)],
      NOW,
    );
    expect(rate.perDay).toBeNull();
    expect(rate.basis).toBe(0);
    expect(rate.unavailableReason).toBe("no-spending");
  });

  it("keeps the trimmed figures inside the net total", () => {
    // `everydayPerDay` is a sum over gross rows while `basis` is net, so without a cap an "ordinary
    // day" could exceed everything the customer spent.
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
    /*
     * The measured case, kept as a test so the size of it is not forgotten: September showed
     * ₦38,708.00 "received", of which ₦8,608.00 was reversals of the customer's own failed payments.
     */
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
    // The quote is the argument. A future edit that removes the rule has to remove this too.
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

  /*
   * A source assertion, and it is weaker than the tests above — the arithmetic is inline in the
   * `/api/money/summary` handler rather than in a function that can be called. Recorded as such
   * rather than dressed up: what it pins is that the guard exists and what threshold it uses, not
   * that every input produces the right output.
   */
  it("is suppressed when the baseline cannot carry one", () => {
    expect(routes).toContain("MIN_BASELINE_SHARE");
    expect(routes).toMatch(/previousPeriodOut >= moneyOut \* MIN_BASELINE_SHARE/);
  });

  it("declares the comparison incomparable rather than reusing hasPrevious", () => {
    // There WAS a previous period; saying otherwise would swap one inaccuracy for another.
    expect(routes).toContain('"incomparable"');
    expect(routes).toMatch(/hasPrevious: previousPeriodOut > 0/);
    expect(routes).toContain("comparable,");
  });
});
