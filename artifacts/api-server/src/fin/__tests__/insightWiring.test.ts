import { describe, it, expect } from "vitest";

import { categorySpikes, SPIKE_MULTIPLE, SPIKE_MINIMUM_INCREASE, evaluateAlerts } from "../alertRules.js";
import { weakestDimension, type HealthIndicator } from "../health.js";
import { buildFinancialContext } from "../../ai/finContext.js";
import { buildFinSystemPrompt } from "../../ai/prompts/fin.js";

const DAY = 86_400_000;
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
    expect(categorySpikes(thisMonth(900), lastMonth(400))).toHaveLength(0);
  });

  it("refuses a large absolute rise that is not proportionally unusual", () => {
    expect(categorySpikes(thisMonth(220_000), lastMonth(200_000))).toHaveLength(0);
  });

  it("refuses a first purchase, because there is nothing to compare against", () => {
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
    const [shift] = categorySpikes(thisMonth(120_000), lastMonth(40_000));
    expect(shift.label).not.toBe(shift.category);
    expect(shift.label).toMatch(/^[A-Z]/);
  });

  it("is the same comparison the alert rule uses", () => {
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

describe("unusual spending in the chat context", () => {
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
    const prompt = buildFinSystemPrompt(contextFrom(spiking));
    expect(prompt).toContain("still running");
    expect(prompt).toContain("so far this month");
  });

  it("tells Fin to raise it for the questions the clients advertise", () => {
    const prompt = buildFinSystemPrompt(contextFrom(spiking));
    expect(prompt).toContain("cut back on");
  });

  it("forbids moralising about it", () => {
    expect(buildFinSystemPrompt(contextFrom(spiking))).toContain("Do not moralise");
  });

  it("says plainly that nothing jumped, rather than hunting for something", () => {
    const ctx = contextFrom(dailySpend(1_000));
    expect(ctx.unusualSpending).toEqual([]);
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("Nothing is materially up on last month");
  });

  it("is absent entirely when the caller never looked up commitments", () => {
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
    const prompt = buildFinSystemPrompt(ctx());
    expect(prompt).toContain("Use it for improvement questions generally");
    expect(prompt).toContain("how can I");
  });

  it("still refuses to be called a credit score", () => {
    const prompt = buildFinSystemPrompt(ctx());
    expect(prompt).toContain("NEVER call it a credit score");
    expect(prompt).toContain("not a credit score");
  });
});
