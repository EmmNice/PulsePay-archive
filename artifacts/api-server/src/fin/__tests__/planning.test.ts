/**
 * The planning layer, and the lines it must not cross.
 *
 * ## What is actually being tested
 *
 * Not that the arithmetic works — that part is easy and mostly obvious. What matters is
 * the set of situations in which these functions must REFUSE to produce a number:
 *
 *   · two payments are not a recurring bill
 *   · four days of history is not a daily spending rate
 *   · a projection with no measured rate underneath it is not a projection
 *   · a health dimension that cannot be measured is not a zero
 *
 * Each of those is a place where returning something plausible would be easy and would
 * make the feature look better. A confident figure with nothing behind it is the specific
 * failure this whole module was written to avoid, so most of the assertions below check for
 * `null` rather than for a value.
 */

import { describe, it, expect } from "vitest";

import { detectRecurring, upcomingCommitments, MIN_OCCURRENCES } from "../recurring.js";
import {
  buildCashFlow,
  dailyRunRate,
  assessAffordability,
  planSavings,
  daysLeftInMonth,
  MIN_RUN_RATE_DAYS,
} from "../cashflow.js";
import { buildHealthIndicator, weakestDimension, INDICATOR_DISCLOSURE } from "../health.js";

const DAY = 86_400_000;
const NOW = new Date("2026-08-20T12:00:00Z");

/** A debit to a named payee, `daysAgo` before NOW. */
function debit(daysAgo: number, amount: number, counterparty: string, type = "bank_transfer") {
  return {
    amount,
    type,
    direction: "DEBIT",
    status: "completed",
    createdAt: new Date(NOW.getTime() - daysAgo * DAY),
    counterparty,
  };
}

describe("a pattern is only called recurring when the data shows a rhythm", () => {
  it("needs three occurrences, not two", () => {
    /*
     * Two payments are one interval, and a single interval cannot be checked for
     * regularity — so calling it "monthly" would assert a cadence that has never been
     * observed twice. Two similar payments to the same place are also just a coincidence
     * often enough to matter.
     */
    expect(MIN_OCCURRENCES).toBe(3);
    const two = detectRecurring([debit(60, 150_000, "LANDLORD"), debit(30, 150_000, "LANDLORD")], NOW);
    expect(two).toEqual([]);

    const three = detectRecurring(
      [debit(90, 150_000, "LANDLORD"), debit(60, 150_000, "LANDLORD"), debit(30, 150_000, "LANDLORD")],
      NOW,
    );
    expect(three).toHaveLength(1);
    expect(three[0]!.cadence).toBe("monthly");
    expect(three[0]!.payee).toBe("LANDLORD");
  });

  it("tolerates a price rise, because it is still the same commitment", () => {
    // Grouping on the amount would split a rent increase into two patterns of two
    // occurrences each, and then report neither.
    const found = detectRecurring(
      [debit(90, 150_000, "LANDLORD"), debit(60, 155_000, "LANDLORD"), debit(30, 160_000, "LANDLORD")],
      NOW,
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.typicalAmount).toBe(155_000);
  });

  it("refuses wildly different amounts to the same person", () => {
    /*
     * Three transfers of ₦2,000, ₦5,000 and ₦180,000 are a friend you sometimes send money
     * to, not a subscription. Calling that recurring would put ₦180,000 into somebody's
     * committed outgoings.
     */
    const found = detectRecurring(
      [debit(60, 2_000, "CHIDI"), debit(30, 5_000, "CHIDI"), debit(1, 180_000, "CHIDI")],
      NOW,
    );
    expect(found).toEqual([]);
  });

  it("refuses a set of intervals that is not actually regular", () => {
    /*
     * 7, 7 and 60 days averages to 25 and would be reported as monthly — which is true of
     * none of the four payments observed. Every interval has to fit, not just the mean.
     */
    const found = detectRecurring(
      [debit(74, 5_000, "GYM"), debit(14, 5_000, "GYM"), debit(7, 5_000, "GYM"), debit(0, 5_000, "GYM")],
      NOW,
    );
    expect(found.every((p) => p.cadence !== "monthly")).toBe(true);
  });

  it("gives no expected date for an irregular rhythm", () => {
    // An average of a scattered set is not a date, and putting one there would turn "you
    // pay this every few weeks" into a diary entry.
    const found = detectRecurring(
      [debit(50, 5_000, "SHOP"), debit(30, 5_000, "SHOP"), debit(3, 5_000, "SHOP")],
      NOW,
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.cadence).toBe("irregular");
    expect(found[0]!.expectedNext).toBeNull();
  });

  it("will not invent a payee", () => {
    // "You spend about ₦20,000 every month on something" is not information anybody can act
    // on, so a pattern with nothing identifiable at the other end is not reported at all.
    const found = detectRecurring(
      [
        { amount: 20_000, type: "transfer_out", direction: "DEBIT", createdAt: new Date(NOW.getTime() - 90 * DAY) },
        { amount: 20_000, type: "transfer_out", direction: "DEBIT", createdAt: new Date(NOW.getTime() - 60 * DAY) },
        { amount: 20_000, type: "transfer_out", direction: "DEBIT", createdAt: new Date(NOW.getTime() - 30 * DAY) },
      ],
      NOW,
    );
    expect(found).toEqual([]);
  });

  it("leaves fees out of the customer's commitments", () => {
    /*
     * A monthly card maintenance fee is genuinely recurring, but it is not a bill the
     * customer pays to anyone or can plan around, so listing it among their commitments is
     * noise dressed as insight.
     */
    const found = detectRecurring(
      [
        debit(90, 1_000, "PulsePay", "card_maintenance_fee"),
        debit(60, 1_000, "PulsePay", "card_maintenance_fee"),
        debit(30, 1_000, "PulsePay", "card_maintenance_fee"),
      ],
      NOW,
    );
    expect(found).toEqual([]);
  });

  it("never treats money arriving as a recurring expense", () => {
    const salary = [90, 60, 30].map((d) => ({
      amount: 400_000,
      type: "transfer_in",
      direction: "CREDIT",
      createdAt: new Date(NOW.getTime() - d * DAY),
      counterparty: "EMPLOYER LTD",
    }));
    expect(detectRecurring(salary, NOW)).toEqual([]);
  });
});

describe("scheduled payments are facts, and are filtered accordingly", () => {
  const at = (days: number) => new Date(NOW.getTime() + days * DAY);

  it("lists what is due, soonest first", () => {
    const out = upcomingCommitments(
      [
        { name: "Netflix", amount: "6500", frequency: "monthly", nextPaymentDate: at(20), status: "ACTIVE" },
        { name: "Gym", amount: "15000", frequency: "monthly", nextPaymentDate: at(3), status: "ACTIVE" },
      ],
      NOW,
    );
    expect(out.map((c) => c.name)).toEqual(["Gym", "Netflix"]);
    expect(out[0]!.daysAway).toBe(3);
  });

  it("drops cancelled and suspended instructions, because nothing will be collected", () => {
    const out = upcomingCommitments(
      [
        { name: "Old", amount: "1000", nextPaymentDate: at(2), status: "CANCELLED" },
        { name: "Paused", amount: "1000", nextPaymentDate: at(2), status: "SUSPENDED" },
        { name: "Inactive", amount: "1000", nextPaymentDate: at(2), isActive: false },
      ],
      NOW,
    );
    expect(out).toEqual([]);
  });

  it("KEEPS a past-due instruction, which is the most urgent kind", () => {
    /*
     * The biller retries, so the money is still expected to leave — and somebody planning
     * their month needs to know that more urgently than they need to know about a payment
     * that is merely upcoming.
     */
    const out = upcomingCommitments(
      [{ name: "Rent", amount: "150000", nextPaymentDate: at(-4), status: "PAST_DUE" }],
      NOW,
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.daysAway).toBe(-4);
    expect(out[0]!.status).toBe("PAST_DUE");
  });

  it("ignores anything beyond the horizon", () => {
    const out = upcomingCommitments(
      [{ name: "Annual", amount: "50000", nextPaymentDate: at(200), status: "ACTIVE" }],
      NOW,
    );
    expect(out).toEqual([]);
  });
});

describe("a daily rate is measured, or it is not reported", () => {
  it("refuses to compute one from a few days of history", () => {
    /*
     * Under a fortnight, one large purchase dominates: a single ₦80,000 transfer inside four
     * days reads as ₦20,000 a day, which would then be projected across the whole month.
     */
    expect(MIN_RUN_RATE_DAYS).toBe(14);
    const rate = dailyRunRate([debit(3, 80_000, "SHOP")], NOW);
    expect(rate.perDay).toBeNull();
    expect(rate.unavailableReason).toBe("insufficient-history");
  });

  it("says so when there is no spending at all, rather than reporting zero", () => {
    const rate = dailyRunRate([], NOW);
    expect(rate.perDay).toBeNull();
    expect(rate.unavailableReason).toBe("no-spending");
  });

  it("counts EVERYTHING in the rate used for projections", () => {
    /*
     * The rate this reports used to exclude anything at or above four times the median
     * transaction. Rendering a realistic prompt showed what that does: with frequent small
     * airtime top-ups the median was ₦2,500, so the threshold landed at ₦10,000 and the rent,
     * the electricity bill and both large transfers were all discarded. The rate came out at
     * ₦1,088 a day against ₦660,650 of actual spending, and every figure built on it — the
     * month-end projection, the affordability verdict, the days-of-cover score — was wrong by
     * an order of magnitude.
     *
     * The error direction is what makes it serious: an over-optimistic projection tells
     * somebody they have money they do not have.
     */
    const ordinary = Array.from({ length: 20 }, (_, i) => debit(i + 1, 1_000, "SHOP", "airtime"));
    const withRent = [...ordinary, debit(10, 200_000, "LANDLORD")];

    const a = dailyRunRate(ordinary, NOW).perDay!;
    const b = dailyRunRate(withRent, NOW).perDay!;
    expect(b).toBeGreaterThan(a * 5);
    expect(dailyRunRate(withRent, NOW).oneOffTotal).toBe(200_000);
  });

  it("reports what an ordinary day costs as a SEPARATE figure", () => {
    // "What does a normal day cost me" is a real question, and rent is not part of the
    // answer. It is reported under its own name and never used to project a balance.
    const spends = [
      ...Array.from({ length: 20 }, (_, i) => debit(i + 1, 4_000, "SHOP", "airtime")),
      debit(10, 40_000, "LANDLORD"),
    ];
    const rate = dailyRunRate(spends, NOW);
    expect(rate.everydayPerDay).not.toBeNull();
    expect(rate.everydayPerDay!).toBeLessThan(rate.perDay!);
  });

  it("suppresses the ordinary-day figure when trimming removed most of the spending", () => {
    /*
     * With one huge payment among many tiny ones, what survives the trim is not "an ordinary
     * day" — it is the airtime. Reporting nothing beats reporting a figure that describes
     * almost none of the customer's money.
     */
    const spends = [
      ...Array.from({ length: 20 }, (_, i) => debit(i + 1, 1_000, "SHOP", "airtime")),
      debit(10, 200_000, "LANDLORD"),
    ];
    expect(dailyRunRate(spends, NOW).everydayPerDay).toBeNull();
  });
});

describe("can I afford this", () => {
  const commitments = upcomingCommitments(
    [{ name: "Rent", amount: "100000", nextPaymentDate: new Date(NOW.getTime() + 5 * DAY), status: "ACTIVE" }],
    NOW,
  );
  const ordinary = Array.from({ length: 25 }, (_, i) => debit(i + 1, 2_000, "SHOP", "airtime"));

  function cash(balance: number) {
    return buildCashFlow({ balance, transactions: ordinary, commitments, now: NOW });
  }

  it("says outright when the money is not there", () => {
    const a = assessAffordability({ amount: 500_000, cashFlow: cash(100_000) });
    expect(a.verdict).toBe("insufficient-balance");
  });

  it("does not call a purchase affordable just because the balance covers it", () => {
    /*
     * The entire point of the feature. A balance of ₦150,000 covers a ₦100,000 purchase, but
     * ₦100,000 of rent is due in five days, so answering "yes, your balance is ₦150,000"
     * would be true and useless.
     */
    const a = assessAffordability({ amount: 100_000, cashFlow: cash(150_000) });
    expect(a.verdict).toBe("not-without-going-short");
    expect(a.committedBeforeMonthEnd).toBe(100_000);
    expect(a.remainingAfter!).toBeLessThan(0);
  });

  it("distinguishes comfortable from tight using the customer's own spending", () => {
    /*
     * A fixed naira floor cannot work: ₦20,000 left over is a fortnight of slack for one
     * customer and two days for another. The yardstick is what THEY spend in a week.
     */
    const tight = assessAffordability({ amount: 100_000, cashFlow: cash(230_000) });
    const comfortable = assessAffordability({ amount: 100_000, cashFlow: cash(600_000) });
    expect(tight.verdict).toBe("tight");
    expect(comfortable.verdict).toBe("comfortable");
    expect(tight.weeklyYardstick).toBeGreaterThan(0);
  });

  it("returns every figure behind the verdict, so the reasoning can be disputed", () => {
    // The customer knows things about their month that the ledger does not. A conclusion
    // they cannot inspect is one they cannot overrule.
    const a = assessAffordability({ amount: 50_000, cashFlow: cash(400_000) });
    expect(a.balance).toBe(400_000);
    expect(a.expectedOrdinarySpend).toBeGreaterThan(0);
    expect(a.remainingAfter).not.toBeNull();
  });

  it("answers unknown, not comfortable, when the rate cannot be measured", () => {
    const thin = buildCashFlow({
      balance: 400_000,
      transactions: [debit(2, 1_000, "SHOP", "airtime")],
      commitments: [],
      now: NOW,
    });
    const a = assessAffordability({ amount: 50_000, cashFlow: thin });
    expect(a.verdict).toBe("unknown");
    expect(a.expectedOrdinarySpend).toBeNull();
  });

  it("gives no month-end projection without a rate to project from", () => {
    const thin = buildCashFlow({
      balance: 400_000,
      transactions: [debit(2, 1_000, "SHOP", "airtime")],
      commitments: [],
      now: NOW,
    });
    expect(thin.projectedMonthEnd).toBeNull();
  });

  it("counts only the commitments that fall inside the rest of the month", () => {
    // A payment due on the 4th of next month is real and is listed, but subtracting it from
    // this month's projection would understate what the customer has.
    const nextMonth = upcomingCommitments(
      [{ name: "Later", amount: "90000", nextPaymentDate: new Date(NOW.getTime() + 30 * DAY), status: "ACTIVE" }],
      NOW,
    );
    const cf = buildCashFlow({ balance: 200_000, transactions: ordinary, commitments: nextMonth, now: NOW });
    expect(cf.committed).toBe(90_000);
    const a = assessAffordability({ amount: 10_000, cashFlow: cf });
    expect(a.committedBeforeMonthEnd).toBe(0);
  });

  it("knows how many days are left in the month", () => {
    expect(daysLeftInMonth(new Date("2026-08-20T12:00:00Z"))).toBe(11);
    expect(daysLeftInMonth(new Date("2026-08-31T12:00:00Z"))).toBe(0);
    expect(daysLeftInMonth(new Date("2026-02-10T12:00:00Z"))).toBe(18);
  });
});

describe("a savings target, costed", () => {
  it("breaks a goal into monthly, weekly and daily amounts", () => {
    const plan = planSavings({ target: 1_000_000, months: 6 });
    expect(Math.round(plan.perMonth)).toBe(166_667);
    expect(Math.round(plan.perWeek)).toBe(38_462);
    expect(Math.round(plan.perDay)).toBe(5_479);
  });

  it("counts what is already saved", () => {
    const plan = planSavings({ target: 1_000_000, months: 6, alreadySaved: 400_000 });
    expect(plan.remaining).toBe(600_000);
    expect(Math.round(plan.perMonth)).toBe(100_000);
  });

  it("says nothing about achievability when no surplus has been measured", () => {
    /*
     * The arithmetic is always right and always worth giving. Whether the customer can
     * manage it is a separate claim that needs evidence, and answering it from nothing would
     * be the most confident-sounding guess in the module.
     */
    const plan = planSavings({ target: 1_000_000, months: 6 });
    expect(plan.fitsCurrentSurplus).toBeNull();
    expect(plan.shortfallPerMonth).toBeNull();
  });

  it("quantifies the shortfall when a surplus has been measured", () => {
    const plan = planSavings({ target: 1_000_000, months: 6, monthlySurplus: 140_000 });
    expect(plan.fitsCurrentSurplus).toBe(false);
    expect(Math.round(plan.shortfallPerMonth!)).toBe(26_667);
  });

  it("reports no shortfall when the surplus covers it", () => {
    const plan = planSavings({ target: 600_000, months: 6, monthlySurplus: 140_000 });
    expect(plan.fitsCurrentSurplus).toBe(true);
    expect(plan.shortfallPerMonth).toBe(0);
  });
});

describe("the health indicator shows its workings and is not a credit score", () => {
  const ordinary = Array.from({ length: 25 }, (_, i) => debit(i + 1, 2_000, "SHOP", "airtime"));
  const cashFlow = buildCashFlow({
    balance: 300_000,
    transactions: ordinary,
    commitments: [],
    now: NOW,
  });

  it("says what it is not, in the text that travels with the figure", () => {
    /*
     * A number out of 100 next to the word "score" in a fintech app will be read as a credit
     * score whatever the intention. The disclosure is part of the returned object, and is
     * rendered into the prompt, precisely so it cannot be left behind.
     */
    const h = buildHealthIndicator({
      cashFlow,
      monthlyIncome: 500_000,
      monthlySpend: 300_000,
      monthlySpendHistory: [280_000, 300_000],
      recurring: [],
    });
    expect(h.disclosure).toBe(INDICATOR_DISCLOSURE);
    expect(h.disclosure).toMatch(/not a credit score/i);
  });

  it("explains every dimension with the figures it came from", () => {
    // "Your financial health is 64/100" cannot be argued with, acted on or checked.
    const h = buildHealthIndicator({
      cashFlow,
      monthlyIncome: 500_000,
      monthlySpend: 300_000,
      monthlySpendHistory: [280_000, 300_000],
      recurring: [],
    });
    expect(h.dimensions.length).toBeGreaterThanOrEqual(4);
    for (const d of h.dimensions) {
      expect(d.explanation.length).toBeGreaterThan(20);
      expect(d.score).toBeGreaterThanOrEqual(0);
      expect(d.score).toBeLessThanOrEqual(100);
    }
  });

  it("skips what it cannot measure instead of scoring it zero", () => {
    /*
     * A customer with three weeks of history has no measurable savings rate. Scoring that as
     * zero reports somebody as unhealthy for being new; defaulting it to the middle invents
     * evidence. Both are worse than saying so.
     */
    const thin = buildCashFlow({
      balance: 5_000,
      transactions: [debit(2, 500, "SHOP", "airtime")],
      commitments: [],
      now: NOW,
    });
    const h = buildHealthIndicator({
      cashFlow: thin,
      monthlyIncome: 0,
      monthlySpend: 0,
      monthlySpendHistory: [],
      recurring: [],
    });
    expect(h.overall).toBeNull();
    expect(h.band).toBe("unknown");
    expect(h.dimensionsMeasured).toBe(0);
    expect(h.notMeasured.length).toBeGreaterThan(0);
    for (const n of h.notMeasured) expect(n.reason.length).toBeGreaterThan(10);
  });

  it("averages only over what was measured, and says how many that was", () => {
    const h = buildHealthIndicator({
      cashFlow,
      monthlyIncome: 500_000,
      monthlySpend: 300_000,
      monthlySpendHistory: [], // consistency cannot be measured from nothing
      recurring: [],
    });
    expect(h.dimensionsMeasured).toBe(h.dimensions.length);
    expect(h.notMeasured.map((n) => n.key)).toContain("spending-consistency");
    const mean =
      h.dimensions.reduce((s, d) => s + d.score, 0) / h.dimensions.length;
    expect(h.overall).toBe(Math.round(mean));
  });

  it("scores spending more than you receive worse than spending less", () => {
    const frugal = buildHealthIndicator({
      cashFlow, monthlyIncome: 500_000, monthlySpend: 200_000,
      monthlySpendHistory: [200_000, 210_000], recurring: [],
    });
    const overspending = buildHealthIndicator({
      cashFlow, monthlyIncome: 500_000, monthlySpend: 520_000,
      monthlySpendHistory: [500_000, 520_000], recurring: [],
    });
    expect(frugal.overall!).toBeGreaterThan(overspending.overall!);
  });

  it("names the weakest dimension, which is the part worth talking about", () => {
    const h = buildHealthIndicator({
      cashFlow, monthlyIncome: 500_000, monthlySpend: 495_000,
      monthlySpendHistory: [480_000, 495_000], recurring: [],
    });
    const weakest = weakestDimension(h)!;
    expect(weakest).not.toBeNull();
    for (const d of h.dimensions) expect(weakest.score).toBeLessThanOrEqual(d.score);
  });

  it("returns no weakest dimension when nothing could be measured", () => {
    const thin = buildCashFlow({ balance: 0, transactions: [], commitments: [], now: NOW });
    const h = buildHealthIndicator({
      cashFlow: thin, monthlyIncome: 0, monthlySpend: 0, monthlySpendHistory: [], recurring: [],
    });
    expect(weakestDimension(h)).toBeNull();
  });
});
