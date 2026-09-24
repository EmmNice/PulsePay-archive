import { describe, it, expect } from "vitest";

import { spendAmountInQuestion, parseAmount } from "../actions.js";
import { buildFinancialContext } from "../../ai/finContext.js";
import { buildFinSystemPrompt } from "../../ai/prompts/fin.js";

const DAY = 86_400_000;
const NOW = new Date("2026-08-20T12:00:00Z");

function debit(daysAgo: number, amount: number) {
  return {
    amount,
    type: "bank_transfer",
    direction: "DEBIT",
    status: "completed",
    createdAt: new Date(NOW.getTime() - daysAgo * DAY),
    counterparty: "A Merchant",
  };
}

function thirtyDaysOfSpending(perDay: number) {
  return Array.from({ length: 30 }, (_, i) => debit(i, perDay));
}

function contextWith(opts: { balance: number; amount?: number | null; transactions?: any[] }) {
  return buildFinancialContext({
    balance: opts.balance,
    periodLabel: "August to date",
    transactions: opts.transactions ?? thirtyDaysOfSpending(1_000),
    now: NOW,
    commitments: [],
    affordabilityAmount: opts.amount,
  });
}

describe("spendAmountInQuestion", () => {
  it("reads the amount out of the suggested prompt both clients ship", () => {
    expect(spendAmountInQuestion("Can I afford ₦100,000 right now?")).toBe(100_000);
  });

  it("handles the ways people actually write amounts", () => {
    expect(spendAmountInQuestion("can i afford 250k")).toBe(250_000);
    expect(spendAmountInQuestion("can I afford 1.5m")).toBe(1_500_000);
    expect(spendAmountInQuestion("should I spend ₦45,000 on this?")).toBe(45_000);
    expect(spendAmountInQuestion("do I have enough for 80000")).toBe(80_000);
    expect(spendAmountInQuestion("is it safe to spend 30k this weekend")).toBe(30_000);
  });

  it("does NOT fire on a question about past spending", () => {
    expect(spendAmountInQuestion("how much did I spend on food")).toBeNull();
    expect(spendAmountInQuestion("I spent 50000 on food last month")).toBeNull();
    expect(spendAmountInQuestion("my rent is 250000")).toBeNull();
    expect(spendAmountInQuestion("set my food budget to 80000")).toBeNull();
    expect(spendAmountInQuestion("I earn 900k a month")).toBeNull();
  });

  it("does NOT fire when no amount was named", () => {
    expect(spendAmountInQuestion("can I afford it?")).toBeNull();
    expect(spendAmountInQuestion("am I doing okay this month?")).toBeNull();
    expect(spendAmountInQuestion("")).toBeNull();
  });

  it("also fires on a money-movement request that names an amount", () => {
    expect(spendAmountInQuestion("send ₦50,000 to John")).toBe(50_000);
    expect(spendAmountInQuestion("transfer 20k to my sister")).toBe(20_000);
  });

  it("inherits parseAmount's refusal to treat a small bare number as money", () => {
    expect(parseAmount("6")).toBeNull();
    expect(spendAmountInQuestion("can I afford 6 months of rent")).toBeNull();
  });

  it("never throws on rubbish input", () => {
    for (const junk of [null, undefined, 12345, {}, []]) {
      expect(() => spendAmountInQuestion(junk as any)).not.toThrow();
    }
  });
});

describe("the assessment reaches the model", () => {
  it("is absent from the context when no amount was named", () => {
    const ctx = contextWith({ balance: 500_000, amount: null });
    expect(ctx.affordability).toBeUndefined();
    expect(buildFinSystemPrompt(ctx)).not.toContain("CAN THEY AFFORD IT");
  });

  it("carries every figure behind the verdict, not just the verdict", () => {
    const ctx = contextWith({ balance: 500_000, amount: 100_000 });
    expect(ctx.affordability).toBeDefined();
    expect(ctx.affordability!.amount).toBe(100_000);
    expect(ctx.affordability!.balance).toBe(500_000);
    expect(ctx.affordability!.expectedOrdinarySpend).not.toBeNull();
    expect(ctx.affordability!.remainingAfter).not.toBeNull();
    expect(ctx.affordability!.weeklyYardstick).not.toBeNull();
  });

  it("renders the workings and forbids recomputing them", () => {
    const prompt = buildFinSystemPrompt(contextWith({ balance: 500_000, amount: 100_000 }));
    expect(prompt).toContain("CAN THEY AFFORD IT");
    expect(prompt).toContain("do not recompute");
    expect(prompt).toContain("Amount being considered:");
    expect(prompt).toContain("What would be left after all of that:");
  });

  it("says the balance does not cover it when it does not", () => {
    const ctx = contextWith({ balance: 20_000, amount: 100_000 });
    expect(ctx.affordability!.verdict).toBe("insufficient-balance");
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("does not cover this amount at all");
  });

  it("reports `unknown` rather than approval when the month cannot be projected", () => {
    const ctx = contextWith({
      balance: 500_000,
      amount: 100_000,
      transactions: [debit(0, 1_000), debit(1, 1_000), debit(2, 1_000)],
    });
    expect(ctx.affordability!.verdict).toBe("unknown");
    expect(ctx.affordability!.expectedOrdinarySpend).toBeNull();
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("NOT MEASURABLE");
    expect(prompt).toContain("do not present this as approval");
  });

  it("distinguishes tight from comfortable rather than collapsing both to yes", () => {
    const comfortable = contextWith({ balance: 500_000, amount: 10_000 });
    expect(comfortable.affordability!.verdict).toBe("comfortable");

    const tight = contextWith({ balance: 500_000, amount: 486_000 });
    expect(["tight", "not-without-going-short"]).toContain(tight.affordability!.verdict);
  });

  it("never tells the customer they are forbidden from spending", () => {
    const prompt = buildFinSystemPrompt(contextWith({ balance: 100_000, amount: 95_000 }));
    expect(prompt).toContain("guidance, not permission");
    expect(prompt).toContain("never forbid a purchase and never scold");
  });

  it("is not built when the caller never looked up commitments", () => {
    const ctx = buildFinancialContext({
      balance: 500_000,
      periodLabel: "August to date",
      transactions: thirtyDaysOfSpending(1_000),
      now: NOW,
      affordabilityAmount: 100_000,
    });
    expect(ctx.affordability).toBeUndefined();
  });
});
