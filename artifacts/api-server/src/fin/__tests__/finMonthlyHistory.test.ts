// Fin over more than one month.
//
// ## The report
//
// "Fin should not just tie around monthly — he should actually behave like an expert that knows the
// customer's finances for one month, two months, three months and more."
//
// It was a data limit, not a wording one. The ledger read started at the beginning of LAST month, so
// Fin's entire view of a customer was about eight weeks. Every answer was anchored to "this month" or
// "last month", and the questions an adviser would actually be asked — what does a normal month cost
// me, is it going up, which month was worst — had no data behind them at all.
//
// Six months of totals now reach the prompt. They are aggregates rather than transactions, because
// nobody needs March's individual airtime top-ups to know March cost more than April, and because
// thousands of rows would crowd out the present.
//
// The arithmetic goes through `netMoneyFlow`, the same function behind every other figure Fin quotes.
// That is deliberate: refund netting, the settled-status filter and the exclusion of internal
// movements are decisions with history behind them, and a second implementation would drift.

import { describe, it, expect } from "vitest";

import { buildMonthlyHistory, MONTHLY_HISTORY_MONTHS } from "../monthlyHistory.js";

/** 27 September 2026, Lagos. */
const NOW = new Date("2026-09-27T09:00:00.000Z");

function tx(monthOffset: number, amount: number, over: Record<string, unknown> = {}) {
  // Mid-month, so the Lagos offset cannot tip it into a neighbouring month.
  const d = new Date(Date.UTC(2026, 8 - monthOffset, 15, 10, 0, 0));
  return {
    amount: String(amount),
    type: "airtime",
    direction: "DEBIT",
    status: "completed",
    createdAt: d,
    ...over,
  } as any;
}

const income = (monthOffset: number, amount: number) =>
  tx(monthOffset, amount, { type: "transfer_in", direction: "CREDIT" });

describe("it reaches back further than one month", () => {
  it("reports six months by default", () => {
    const h = buildMonthlyHistory({ transactions: [], now: NOW });
    expect(h.months).toHaveLength(MONTHLY_HISTORY_MONTHS);
    expect(MONTHLY_HISTORY_MONTHS).toBeGreaterThanOrEqual(6);
  });

  it("labels the months the way a customer would name them, newest first", () => {
    const h = buildMonthlyHistory({ transactions: [], now: NOW });
    expect(h.months.map((m) => m.label)).toEqual([
      "September 2026",
      "August 2026",
      "July 2026",
      "June 2026",
      "May 2026",
      "April 2026",
    ]);
  });

  it("buckets a transaction into its own calendar month", () => {
    const h = buildMonthlyHistory({ transactions: [tx(3, 5_000)], now: NOW });
    const june = h.months.find((m) => m.key === "2026-06")!;
    expect(june.expenses).toBe(5_000);
    // And nowhere else.
    expect(h.months.filter((m) => m.expenses > 0)).toHaveLength(1);
  });

  it("lists a quiet month with zeros rather than omitting it", () => {
    // "You spent nothing in May" is an answer; a gap in the list would read as missing data.
    const h = buildMonthlyHistory({ transactions: [tx(1, 1_000)], now: NOW });
    const may = h.months.find((m) => m.key === "2026-05")!;
    expect(may.expenses).toBe(0);
    expect(may.transactionCount).toBe(0);
  });

  it("crosses a year boundary correctly", () => {
    const jan = new Date("2026-01-15T09:00:00.000Z");
    const h = buildMonthlyHistory({ transactions: [], now: jan });
    expect(h.months.map((m) => m.key)).toEqual([
      "2026-01",
      "2025-12",
      "2025-11",
      "2025-10",
      "2025-09",
      "2025-08",
    ]);
  });
});

describe("the current month is marked as unfinished", () => {
  it("flags it, so it is never compared as an equal", () => {
    const h = buildMonthlyHistory({ transactions: [], now: NOW });
    expect(h.months[0]!.partial).toBe(true);
    expect(h.months[1]!.partial).toBe(false);
  });

  it("excludes it from the average, so early in the month is not read as a fall", () => {
    // ₦10,000 in each of two complete months, and only ₦100 so far this month.
    const h = buildMonthlyHistory({
      transactions: [tx(1, 10_000), tx(2, 10_000), tx(0, 100)],
      now: NOW,
    });
    expect(h.averageMonthlySpend).toBe(10_000);
    expect(h.completeMonthsObserved).toBe(2);
  });

  it("excludes it from the highest and lowest month", () => {
    const h = buildMonthlyHistory({
      transactions: [tx(1, 10_000), tx(2, 4_000), tx(0, 1)],
      now: NOW,
    });
    expect(h.highestSpendMonth!.label).toBe("August 2026");
    expect(h.lowestSpendMonth!.label).toBe("July 2026");
  });
});

describe("a typical month, and when there is not one", () => {
  it("averages complete months with activity", () => {
    const h = buildMonthlyHistory({
      transactions: [tx(1, 30_000), tx(2, 20_000), tx(3, 10_000)],
      now: NOW,
    });
    expect(h.averageMonthlySpend).toBe(20_000);
    expect(h.completeMonthsObserved).toBe(3);
  });

  it("averages money in as well as money out", () => {
    const h = buildMonthlyHistory({
      transactions: [income(1, 400_000), income(2, 600_000)],
      now: NOW,
    });
    expect(h.averageMonthlyIncome).toBe(500_000);
  });

  it("returns null rather than averaging a part-month", () => {
    // Only the running month has anything in it, so there is no complete month to average.
    const h = buildMonthlyHistory({ transactions: [tx(0, 5_000)], now: NOW });
    expect(h.averageMonthlySpend).toBeNull();
    expect(h.completeMonthsObserved).toBe(0);
  });

  it("names no highest or lowest with only one complete month to compare", () => {
    const h = buildMonthlyHistory({ transactions: [tx(1, 5_000)], now: NOW });
    expect(h.highestSpendMonth).toBeNull();
    expect(h.lowestSpendMonth).toBeNull();
  });
});

describe("the monthly figures use the same arithmetic as every other figure", () => {
  it("nets a refund off the month it belongs to", () => {
    // A refunded card fee appears twice in a transaction list and should be in neither total.
    const h = buildMonthlyHistory({
      transactions: [
        tx(1, 1_000, { type: "card_issuance_fee" }),
        tx(1, 1_000, { type: "card_issuance_refund", direction: "CREDIT" }),
      ],
      now: NOW,
    });
    expect(h.months.find((m) => m.key === "2026-08")!.expenses).toBe(0);
  });

  it("ignores an unsettled transaction", () => {
    const h = buildMonthlyHistory({
      transactions: [tx(1, 9_000, { status: "pending" })],
      now: NOW,
    });
    expect(h.months.find((m) => m.key === "2026-08")!.expenses).toBe(0);
  });

  it("excludes a movement between the customer's own pockets", () => {
    // A vault deposit is not spending, though it does move the wallet balance.
    const h = buildMonthlyHistory({
      transactions: [tx(1, 50_000, { type: "vault_deposit" })],
      now: NOW,
    });
    expect(h.months.find((m) => m.key === "2026-08")!.expenses).toBe(0);
  });

  it("reports net as income minus spending", () => {
    const h = buildMonthlyHistory({
      transactions: [income(1, 100_000), tx(1, 40_000)],
      now: NOW,
    });
    const august = h.months.find((m) => m.key === "2026-08")!;
    expect(august.income).toBe(100_000);
    expect(august.expenses).toBe(40_000);
    expect(august.net).toBe(60_000);
  });

  it("names the biggest categories in a month, capped at three", () => {
    const h = buildMonthlyHistory({
      transactions: [
        tx(1, 30_000, { type: "transfer_out" }),
        tx(1, 9_000, { type: "cable" }),
        tx(1, 5_000, { type: "airtime" }),
        tx(1, 2_000, { type: "data" }),
      ],
      now: NOW,
    });
    const august = h.months.find((m) => m.key === "2026-08")!;
    expect(august.topCategories).toHaveLength(3);
    expect(august.topCategories[0]!.label).toBe("Transfers");
  });
});

describe("it says where its knowledge stops", () => {
  it("records the earliest month it saw anything in", () => {
    const h = buildMonthlyHistory({ transactions: [tx(4, 1_000)], now: NOW });
    expect(h.earliestMonthSeen).toBe("2026-05");
  });

  it("ignores a transaction older than the window without losing the boundary", () => {
    // Older rows do not distort a month's total, but they do tell Fin its view starts earlier.
    const h = buildMonthlyHistory({ transactions: [tx(11, 99_000)], now: NOW });
    expect(h.months.every((m) => m.expenses === 0)).toBe(true);
    expect(h.earliestMonthSeen).toBe("2025-10");
  });

  it("reports nothing seen for an empty ledger", () => {
    expect(buildMonthlyHistory({ transactions: [], now: NOW }).earliestMonthSeen).toBeNull();
  });
});
