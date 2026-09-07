/**
 * "What did I have yesterday?" — a question PulsePay could answer and Fin could not.
 * ─────────────────────────────────────────────────────────────────────────────
 * The reported exchange, verbatim from the screen:
 *
 *     customer: But as of yesterday I don't even have up to 20k
 *     Fin:      Your current balance is ₦5,134.00, and the records I have only show what is
 *               in the account from August 2026 to now. I cannot see yesterday's closing
 *               balance to confirm what you had then. If you want to trace exactly what
 *               happened, open Services then Support and they can review the full picture
 *               with you.
 *
 * Every ledger row carries `available_balance_after`. `statements.ts` already reconstructs
 * opening and closing balances from that column for a statement period. The figure was never
 * missing — it was simply never passed to Fin, and the prompt then told it to say so plainly.
 *
 * Sending a customer to Support for a number we are holding is the worst version of this
 * assistant. These tests cover the derivation, the plumbing, and the prompt instruction that
 * has to change with them — because the figure being present is useless while the prompt still
 * says it cannot be seen.
 */

import { describe, it, expect } from "vitest";
import { buildFinancialContext, dailyClosingBalances } from "../finContext.js";
import { buildFinSystemPrompt } from "../prompts/fin.js";

/** Lagos is UTC+1 with no DST, so 23:30Z on the 5th is already the 6th locally. */
const NOW = new Date("2026-09-07T12:00:00.000Z");

function snapshot(iso: string, after: string | number | null) {
  return { createdAt: new Date(iso), availableBalanceAfter: after };
}

describe("dailyClosingBalances", () => {
  it("takes the LAST movement of each day, because that is what the day closed on", () => {
    // Newest-first, as the query orders them.
    const rows = [
      snapshot("2026-09-06T18:00:00.000Z", "5134.00"),
      snapshot("2026-09-06T09:00:00.000Z", "19800.00"),
      snapshot("2026-09-05T20:00:00.000Z", "27000.00"),
    ];

    expect(dailyClosingBalances(rows, NOW)).toEqual([
      { date: "2026-09-06", closing: 5134 },
      { date: "2026-09-05", closing: 27000 },
    ]);
  });

  it("answers the question that was asked: yesterday's closing balance", () => {
    const rows = [snapshot("2026-09-06T18:00:00.000Z", "19800.00")];
    const [yesterday] = dailyClosingBalances(rows, NOW);
    expect(yesterday).toEqual({ date: "2026-09-06", closing: 19800 });
  });

  it("leaves today out, because a day that has not finished has no closing balance", () => {
    const rows = [
      snapshot("2026-09-07T10:00:00.000Z", "1000.00"),
      snapshot("2026-09-06T10:00:00.000Z", "2000.00"),
    ];
    const dates = dailyClosingBalances(rows, NOW).map((d) => d.date);
    expect(dates).not.toContain("2026-09-07");
    expect(dates).toEqual(["2026-09-06"]);
  });

  it("uses Lagos dates, not UTC ones", () => {
    /*
     * 23:30Z on the 5th is 00:30 on the 6th in Lagos. Bucketing by the UTC date would file a
     * customer's late-night transfer under the previous day and give them the wrong answer for
     * both days — the same class of off-by-one this codebase already fixed in the period windows.
     */
    const rows = [snapshot("2026-09-05T23:30:00.000Z", "700.00")];
    expect(dailyClosingBalances(rows, NOW)[0]!.date).toBe("2026-09-06");
  });

  it("omits a day with no movement rather than inventing a figure for it", () => {
    // The balance did not change, so the most recent earlier day already describes it. The
    // prompt is what explains that; fabricating a row here would be inventing a record.
    const rows = [
      snapshot("2026-09-06T10:00:00.000Z", "500.00"),
      snapshot("2026-09-01T10:00:00.000Z", "9000.00"),
    ];
    expect(dailyClosingBalances(rows, NOW).map((d) => d.date)).toEqual([
      "2026-09-06",
      "2026-09-01",
    ]);
  });

  it("skips rows with no snapshot instead of reading them as zero", () => {
    /*
     * The columns are nullable, so historic rows may carry NULL. Treating one as 0 would tell a
     * customer their account had emptied on a day it had not — `statements.ts` skips to the
     * nearest row that has a value for the same reason.
     */
    const rows = [
      snapshot("2026-09-06T18:00:00.000Z", null),
      snapshot("2026-09-06T09:00:00.000Z", "4000.00"),
    ];
    expect(dailyClosingBalances(rows, NOW)).toEqual([{ date: "2026-09-06", closing: 4000 }]);
  });

  it("ignores a row whose date or figure cannot be read", () => {
    const rows = [
      { createdAt: "not a date", availableBalanceAfter: "100.00" },
      { createdAt: new Date("2026-09-06T10:00:00.000Z"), availableBalanceAfter: "abc" },
      snapshot("2026-09-05T10:00:00.000Z", "250.50"),
    ];
    expect(dailyClosingBalances(rows, NOW)).toEqual([{ date: "2026-09-05", closing: 250.5 }]);
  });

  it("keeps the most recent days when there are more than it will show", () => {
    const rows = Array.from({ length: 30 }, (_, i) =>
      snapshot(new Date(NOW.getTime() - (i + 1) * 24 * 60 * 60 * 1000).toISOString(), 100 + i),
    );
    const result = dailyClosingBalances(rows, NOW, 14);
    expect(result).toHaveLength(14);
    // Newest first, and the newest is the day before today.
    expect(result[0]!.date).toBe("2026-09-06");
  });

  it("returns nothing when there is nothing to report", () => {
    expect(dailyClosingBalances([], NOW)).toEqual([]);
  });
});

describe("the balance history reaching the prompt", () => {
  const base = {
    balance: 5134,
    periodLabel: "September to date",
    transactions: [
      { amount: 2000, type: "airtime", direction: "DEBIT", status: "completed", createdAt: NOW },
    ],
    now: NOW,
  };

  it("is absent from the context when it could not be derived", () => {
    // The read has its own try/catch in the route: a failure omits the block rather than
    // sending an empty one, because "no days" and "we could not look" are different claims.
    const ctx = buildFinancialContext(base);
    expect(ctx.dailyBalances).toBeUndefined();
    expect(buildFinSystemPrompt(ctx)).not.toContain("Balance at the end of each day");
  });

  it("is rendered with money formatting when present", () => {
    const ctx = buildFinancialContext({
      ...base,
      dailyBalances: [
        { date: "2026-09-06", closing: 19800 },
        { date: "2026-09-05", closing: 27000.5 },
      ],
    });

    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("Balance at the end of each day");
    expect(prompt).toContain("2026-09-06: ₦19,800.00");
    expect(prompt).toContain("2026-09-05: ₦27,000.50");
  });

  it("stops telling Fin it cannot see a past balance once it can", () => {
    /*
     * The important one. Handing over the figures while leaving "You cannot see anything older
     * than the records above. Say so plainly if asked." unqualified would produce exactly the
     * reply that was reported — a refusal delivered on top of the answer.
     */
    const ctx = buildFinancialContext({
      ...base,
      dailyBalances: [{ date: "2026-09-06", closing: 19800 }],
    });

    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("BUT YOU CAN SEE PAST BALANCES");
    expect(prompt).toMatch(/never send them to Support for one/i);
  });

  it("explains a day with no row instead of leaving it to be guessed at", () => {
    const ctx = buildFinancialContext({
      ...base,
      dailyBalances: [{ date: "2026-09-06", closing: 19800 }],
    });
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toMatch(/no movement/i);
    expect(prompt).toMatch(/most recent earlier date/i);
  });

  it("says why today is not in the list, so its absence is not read as ignorance", () => {
    const ctx = buildFinancialContext({
      ...base,
      dailyBalances: [{ date: "2026-09-06", closing: 19800 }],
    });
    expect(buildFinSystemPrompt(ctx)).toMatch(/Today is not in that list on purpose/i);
  });
});
