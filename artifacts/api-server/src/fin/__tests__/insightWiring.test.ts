/**
 * Two analyses that were built and then never reached a customer.
 *
 * ## The defects these pin
 *
 * **`weakestDimension` had no caller.** Its own docblock describes it as "what Fin should talk
 * about instead of the total", and `buildHealthIndicator`'s says the useful thing is "*which
 * part is weak and by how much* ... so Fin can then say what to do about the weakest one instead
 * of announcing a total". Meanwhile the prompt instructed the model to "name the weakest
 * dimension" — i.e. to compare five scores and pick the minimum itself. Small arithmetic is
 * still arithmetic, and this codebase computes arithmetic server-side precisely so the model
 * cannot get it wrong quietly.
 *
 * **The category-spike comparison was unreachable from chat.** It lived inline inside
 * `evaluateAlerts`, which runs only on the hourly proactive sweep — and that sweep only
 * considers customers who have already set a budget or a goal (`customersToConsider` unions
 * `fin_budgets` and unachieved `fin_goals`). So a customer whose food spending had doubled could
 * ask "what should I cut back on" and Fin had nothing measured to say, because the only code
 * that knew was behind a push notification they were not eligible for.
 *
 * ## Why both matter for the same reason
 *
 * "What should I cut back on?" and "Give me a financial health check" are hard-coded suggested
 * prompts on both clients. Both were being answered from general knowledge rather than from the
 * customer's own figures, which is the difference between an assistant and a chatbot.
 */

import { describe, it, expect } from "vitest";

import { categorySpikes, SPIKE_MULTIPLE, SPIKE_MINIMUM_INCREASE, evaluateAlerts } from "../alertRules.js";
import { weakestDimension, type HealthIndicator } from "../health.js";
import { buildFinancialContext } from "../../ai/finContext.js";
import { buildFinSystemPrompt } from "../../ai/prompts/fin.js";

const DAY = 86_400_000;
/** The 20th, so "this month" is part-way through and "last month" is finished. */
const NOW = new Date("2026-08-20T12:00:00Z");

function debitOn(iso: string, amount: number, type = "bank_transfer") {
  return {
    amount,
    type,
    direction: "DEBIT",
    status: "completed",
    createdAt: new Date(iso),
    counterparty: "A Merchant",
  };
}

/** Enough daily history that the run rate — and so the planning block — is measurable. */
function dailySpend(perDay: number, days = 40) {
  return Array.from({ length: days }, (_, i) =>
    debitOn(new Date(NOW.getTime() - i * DAY).toISOString(), perDay),
  );
}

function contextFrom(transactions: any[]) {
  return buildFinancialContext({
    balance: 400_000,
    periodLabel: "August to date",
    transactions,
    now: NOW,
    commitments: [],
  });
}

// ── categorySpikes: one definition, two callers ──────────────────────────────

describe("categorySpikes", () => {
  const thisMonth = (n: number) => new Map([["airtime", n]]);
  const lastMonth = (n: number) => new Map([["airtime", n]]);

  it("reports a category up by enough on both measures", () => {
    const shifts = categorySpikes(thisMonth(120_000), lastMonth(40_000));
    expect(shifts).toHaveLength(1);
    expect(shifts[0]).toMatchObject({
      category: "airtime",
      thisMonth: 120_000,
      lastMonth: 40_000,
      increase: 80_000,
      percent: 200,
    });
  });

  it("refuses a large proportional rise in a small number", () => {
    /*
     * The reason `SPIKE_MINIMUM_INCREASE` exists, quoted from its docblock: "airtime going from
     * ₦400 to ₦900 is a 2.25x rise and is not news".
     */
    expect(categorySpikes(thisMonth(900), lastMonth(400))).toHaveLength(0);
  });

  it("refuses a large absolute rise that is not proportionally unusual", () => {
    // ₦20,000 up on ₦200,000 clears the naira floor and is a 10% change.
    expect(categorySpikes(thisMonth(220_000), lastMonth(200_000))).toHaveLength(0);
  });

  it("refuses a first purchase, because there is nothing to compare against", () => {
    /*
     * No spend last month makes any figure an infinite rise. Reporting that as a spike would
     * tell a customer their spending had "jumped" the first time they ever bought something.
     */
    expect(categorySpikes(thisMonth(500_000), new Map())).toHaveLength(0);
    expect(categorySpikes(thisMonth(500_000), lastMonth(0))).toHaveLength(0);
  });

  it("sorts by size of increase so a caller taking the top few takes the biggest", () => {
    const shifts = categorySpikes(
      new Map([
        ["airtime", 60_000],
        ["data", 300_000],
        ["cable", 100_000],
      ]),
      new Map([
        ["airtime", 20_000],
        ["data", 50_000],
        ["cable", 40_000],
      ]),
    );
    expect(shifts.map((s) => s.category)).toEqual(["data", "cable", "airtime"]);
  });

  it("carries the label, never the raw key", () => {
    /*
     * The bug `categorise.ts` exists to prevent: printing the key is how
     * `utility_convenience_fee` reached a customer as though it were a word.
     */
    const [shift] = categorySpikes(thisMonth(120_000), lastMonth(40_000));
    expect(shift.label).not.toBe(shift.category);
    expect(shift.label).toMatch(/^[A-Z]/);
  });

  it("is the same comparison the alert rule uses", () => {
    /*
     * The point of extracting it. Two thresholds drifting apart would be worse than the original
     * gap — the push and the conversation would disagree about the same month.
     */
    const state = {
      balance: 100_000,
      budgets: [],
      goals: [],
      commitments: [],
      thisMonthByCategory: thisMonth(120_000),
      lastMonthByCategory: lastMonth(40_000),
    };
    const spikeAlerts = evaluateAlerts(state, NOW).filter((a) => a.rule === "category_spike");
    const shifts = categorySpikes(state.thisMonthByCategory, state.lastMonthByCategory);
    expect(spikeAlerts).toHaveLength(shifts.length);
    expect(spikeAlerts[0].body).toContain("200%");
  });

  it("exposes its thresholds, so both callers can be reasoned about", () => {
    expect(SPIKE_MULTIPLE).toBe(1.5);
    expect(SPIKE_MINIMUM_INCREASE).toBe(15_000);
  });
});

// ── The spike reaches the conversation ──────────────────────────────────────

describe("unusual spending in the chat context", () => {
  /*
   * ₦8,000 of airtime a day through August (20 days elapsed = ₦160,000) against a single
   * ₦30,000 airtime payment in July. Comfortably over both thresholds.
   */
  const spiking = [
    ...Array.from({ length: 20 }, (_, i) =>
      debitOn(`2026-08-${String(i + 1).padStart(2, "0")}T09:00:00Z`, 8_000, "airtime"),
    ),
    debitOn("2026-07-10T09:00:00Z", 30_000, "airtime"),
    ...dailySpend(500),
  ];

  it("is present and names the category in the prompt", () => {
    const ctx = contextFrom(spiking);
    expect(ctx.unusualSpending?.length).toBeGreaterThan(0);
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("SPENDING THAT HAS JUMPED");
    expect(prompt).toContain("Airtime");
  });

  it("says the month is still running, so a part-month is not read as a finished one", () => {
    /*
     * The comparison is a part-month against a whole one. Without this the model reports "your
     * airtime is up 400%" on the 3rd of the month, which is the same class of error the
     * `complete` flag on each period exists to prevent.
     */
    const prompt = buildFinSystemPrompt(contextFrom(spiking));
    expect(prompt).toContain("still running");
    expect(prompt).toContain("so far this month");
  });

  it("tells Fin to raise it for the questions the clients advertise", () => {
    // "What should I cut back on?" is a suggested prompt on both clients.
    const prompt = buildFinSystemPrompt(contextFrom(spiking));
    expect(prompt).toContain("cut back on");
  });

  it("forbids moralising about it", () => {
    /*
     * A category being up is a fact, not a mistake, and the customer may already know why —
     * a school fee, a medical bill, a month with a wedding in it.
     */
    expect(buildFinSystemPrompt(contextFrom(spiking))).toContain("Do not moralise");
  });

  it("says plainly that nothing jumped, rather than hunting for something", () => {
    /*
     * The empty case is a usable answer and has to be distinguishable from "not measured". An
     * assistant that always finds something to flag is one whose flags mean nothing.
     */
    const ctx = contextFrom(dailySpend(1_000));
    expect(ctx.unusualSpending).toEqual([]);
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("Nothing is materially up on last month");
  });

  it("is absent entirely when the caller never looked up commitments", () => {
    // Same absent-versus-empty rule the rest of the planning block follows.
    const ctx = buildFinancialContext({
      balance: 400_000,
      periodLabel: "August to date",
      transactions: spiking,
      now: NOW,
    });
    expect(ctx.unusualSpending).toBeUndefined();
    expect(buildFinSystemPrompt(ctx)).not.toContain("SPENDING THAT HAS JUMPED");
  });

  it("is capped, so a breakdown does not become a transcript", () => {
    const many = [
      ...(["airtime", "data", "cable", "electricity", "subscriptions"] as const).flatMap((type) => [
        debitOn("2026-08-05T09:00:00Z", 200_000, type),
        debitOn("2026-07-05T09:00:00Z", 20_000, type),
      ]),
      ...dailySpend(500),
    ];
    expect(contextFrom(many).unusualSpending!.length).toBeLessThanOrEqual(3);
  });
});

// ── The weakest health dimension is named for the model ─────────────────────

describe("the weakest health dimension", () => {
  const ctx = () => contextFrom(dailySpend(3_000));

  it("is computed rather than left for the model to find", () => {
    const health = ctx().health;
    expect(health).toBeDefined();
    if (health?.overall !== null) {
      expect(health!.weakest).toBeTruthy();
      expect(health!.weakest!.label).toBeTruthy();
      expect(typeof health!.weakest!.score).toBe("number");
    }
  });

  it("really is the lowest-scoring dimension, not merely the first", () => {
    /*
     * A DIRECT test on a hand-built indicator, because the integration fixture cannot prove this.
     *
     * A mutation replacing the whole reduce with `dimensions[0]` passed all twenty tests in this
     * file. The reason: the realistic fixture below measures exactly ONE dimension — a customer
     * with no recorded income and one month of history has no measurable spending-vs-income,
     * consistency, commitment-burden or savings-progress — so the first element trivially IS the
     * minimum and the assertion could not distinguish the two implementations.
     *
     * Several distinct scores, with the lowest deliberately placed LAST so that returning the
     * first element fails.
     */
    const indicator: HealthIndicator = {
      overall: 55,
      band: "steady",
      dimensionsMeasured: 3,
      notMeasured: [],
      disclosure: "x",
      dimensions: [
        { key: "buffer", label: "How long the balance would last", score: 90, explanation: "a" },
        { key: "spending-consistency", label: "How steady spending is", score: 60, explanation: "b" },
        { key: "savings-progress", label: "Money set aside", score: 15, explanation: "c" },
      ],
    };
    expect(weakestDimension(indicator)?.key).toBe("savings-progress");
    expect(weakestDimension(indicator)?.score).toBe(15);
  });

  it("returns null when nothing could be measured", () => {
    const empty: HealthIndicator = {
      overall: null,
      band: "unknown",
      dimensions: [],
      dimensionsMeasured: 0,
      notMeasured: [],
      disclosure: "x",
    };
    expect(weakestDimension(empty)).toBeNull();
  });

  it("agrees with the dimensions the live context carries", () => {
    /*
     * The integration half. Asserts the fixture is measuring something first, so this cannot
     * pass by measuring nothing — the failure mode that made the original version of this test
     * useless.
     */
    const health = ctx().health!;
    expect(health.dimensions.length).toBeGreaterThan(0);
    expect(health.weakest).toBeTruthy();
    const lowest = Math.min(...health.dimensions.map((d) => d.score));
    expect(health.weakest!.score).toBe(lowest);
  });

  it("is named in the prompt with what would move it", () => {
    const prompt = buildFinSystemPrompt(ctx());
    expect(prompt).toContain("The weakest measured dimension is");
    expect(prompt).toContain("say what would move it");
  });

  it("is offered for improvement questions, not only for a health check", () => {
    /*
     * The widening that makes it worth computing. "How can I save more money?" never mentions
     * the indicator, and the measured answer to it is this.
     */
    const prompt = buildFinSystemPrompt(ctx());
    expect(prompt).toContain("Use it for improvement questions generally");
    expect(prompt).toContain("how can I");
  });

  it("still refuses to be called a credit score", () => {
    // Unchanged, and worth re-asserting beside the new copy: this block grew and the disclosure
    // must not have been displaced by it.
    const prompt = buildFinSystemPrompt(ctx());
    expect(prompt).toContain("NEVER call it a credit score");
    expect(prompt).toContain("not a credit score");
  });
});
