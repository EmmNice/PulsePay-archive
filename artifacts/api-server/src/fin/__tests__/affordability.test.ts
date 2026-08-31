/**
 * "Can I afford this?" — from the customer's words to a computed answer.
 *
 * ## The defect these pin
 *
 * `assessAffordability` in cashflow.ts was written, documented and unit-tested, and then
 * **never called by anything**. A repo-wide search for it found only its own definition and
 * its own tests.
 *
 * Meanwhile "Can I afford ₦100,000 right now?" is a hard-coded suggested prompt on the web
 * Fin screen and in the mobile app's opener list. So the product actively invited customers
 * to ask the one question whose purpose-built answering function was disconnected — and the
 * model answered it by doing the arithmetic itself from a balance and a run rate.
 *
 * That is the exact thing this codebase forbids everywhere else. `finContext.ts` says of the
 * period totals: *"A language model given a list of dates and no clock cannot answer 'how
 * much did I spend this week?' — and when it tries, it does date arithmetic badly."* The same
 * applies with more force here, because affordability needs four figures combined in the
 * right order and a wrong answer tells somebody they can spend money they cannot.
 *
 * ## What is therefore tested
 *
 * Two halves, and the join between them:
 *
 *   1. `spendAmountInQuestion` — does the customer's message name an amount they are weighing
 *      up? This is the piece that did not exist. Its false positives matter as much as its
 *      false negatives: firing on "how much did I spend on food" would put an affordability
 *      verdict in front of somebody who asked for a total.
 *   2. That the assessment actually reaches the prompt, with its figures intact, and that its
 *      ABSENCE is not rendered as a verdict.
 */

import { describe, it, expect } from "vitest";

import { spendAmountInQuestion, parseAmount } from "../actions.js";
import { buildFinancialContext } from "../../ai/finContext.js";
import { buildFinSystemPrompt } from "../../ai/prompts/fin.js";

const DAY = 86_400_000;
const NOW = new Date("2026-08-20T12:00:00Z");

/** A debit `daysAgo` before NOW, so a run rate can be measured. */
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

/**
 * Enough daily history for `dailyRunRate` to return a figure.
 *
 * `MIN_RUN_RATE_DAYS` is 14, so a spread thinner than that produces `unavailableReason:
 * "insufficient-history"` and the verdict becomes `unknown` — which is a different test.
 */
function thirtyDaysOfSpending(perDay: number) {
  return Array.from({ length: 30 }, (_, i) => debit(i, perDay));
}

function contextWith(opts: { balance: number; amount?: number | null; transactions?: any[] }) {
  return buildFinancialContext({
    balance: opts.balance,
    periodLabel: "August to date",
    transactions: opts.transactions ?? thirtyDaysOfSpending(1_000),
    now: NOW,
    // Present so the planning block (and therefore the assessment) is built at all — an
    // absent `commitments` means the caller never looked them up.
    commitments: [],
    affordabilityAmount: opts.amount,
  });
}

// ── 1. Does the customer's message name an amount under consideration? ───────

describe("spendAmountInQuestion", () => {
  it("reads the amount out of the suggested prompt both clients ship", () => {
    /*
     * The literal string from `OPENER_GROUPS` in pages/MoneyAI.tsx and `FIN_OPENER_GROUPS` in
     * lib/aiLogic.ts. If this ever stops matching, the product is advertising a question it
     * has quietly stopped answering properly — which is the state this test was written in.
     */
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
    /*
     * The false positive that matters most. These name an amount and are not deliberations,
     * and an affordability block on any of them answers a question nobody asked.
     */
    expect(spendAmountInQuestion("how much did I spend on food")).toBeNull();
    expect(spendAmountInQuestion("I spent 50000 on food last month")).toBeNull();
    expect(spendAmountInQuestion("my rent is 250000")).toBeNull();
    expect(spendAmountInQuestion("set my food budget to 80000")).toBeNull();
    expect(spendAmountInQuestion("I earn 900k a month")).toBeNull();
  });

  it("does NOT fire when no amount was named", () => {
    // "Can I afford it" is a deliberation with nothing to assess. Fin should ask, and it
    // cannot ask if a block has already assessed some other number.
    expect(spendAmountInQuestion("can I afford it?")).toBeNull();
    expect(spendAmountInQuestion("am I doing okay this month?")).toBeNull();
    expect(spendAmountInQuestion("")).toBeNull();
  });

  it("also fires on a money-movement request that names an amount", () => {
    /*
     * Deliberate, and it makes an existing instruction answerable rather than adding a new
     * behaviour. `MONEY_MOVEMENT_REFUSAL` already tells Fin that after declining it should say
     * "if there is something useful you can say about the amount they mentioned — whether it
     * fits their balance, what it would leave them with". Until this was wired, Fin had to
     * work that out unaided.
     */
    expect(spendAmountInQuestion("send ₦50,000 to John")).toBe(50_000);
    expect(spendAmountInQuestion("transfer 20k to my sister")).toBe(20_000);
  });

  it("inherits parseAmount's refusal to treat a small bare number as money", () => {
    // "can I afford 6 months of this" is not a ₦6.00 question.
    expect(parseAmount("6")).toBeNull();
    expect(spendAmountInQuestion("can I afford 6 months of rent")).toBeNull();
  });

  it("never throws on rubbish input", () => {
    for (const junk of [null, undefined, 12345, {}, []]) {
      expect(() => spendAmountInQuestion(junk as any)).not.toThrow();
    }
  });
});

// ── 2. Does the assessment reach the prompt? ─────────────────────────────────

describe("the assessment reaches the model", () => {
  it("is absent from the context when no amount was named", () => {
    /*
     * Absence must be absence, not a verdict. `formatFinancialContext` keys the whole section
     * off `ctx.affordability` being present, so a stray `undefined`-valued key would be
     * harmless but a default-constructed one would tell the model something untrue.
     */
    const ctx = contextWith({ balance: 500_000, amount: null });
    expect(ctx.affordability).toBeUndefined();
    expect(buildFinSystemPrompt(ctx)).not.toContain("CAN THEY AFFORD IT");
  });

  it("carries every figure behind the verdict, not just the verdict", () => {
    /*
     * The point of the assessment is that Fin can show its working. A verdict on its own would
     * make Fin say "you can afford it", which is the answer the design explicitly rejects in
     * favour of naming the position.
     */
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
    /*
     * The honest-uncertainty case, and the one most likely to be quietly rounded up to "yes".
     * Four days of history is not a spending rate, so the money being there is ALL that can be
     * said — the prompt has to forbid presenting that as approval.
     */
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
    // ₦1,000/day for 30 days of history; NOW is the 20th, so ~11 days and ~₦11,000 of
    // ordinary spending remain. A purchase that leaves less than a week's spend is `tight`.
    const comfortable = contextWith({ balance: 500_000, amount: 10_000 });
    expect(comfortable.affordability!.verdict).toBe("comfortable");

    const tight = contextWith({ balance: 500_000, amount: 486_000 });
    expect(["tight", "not-without-going-short"]).toContain(tight.affordability!.verdict);
  });

  it("never tells the customer they are forbidden from spending", () => {
    /*
     * The tone rule, and it is a product decision rather than a nicety: the ledger does not
     * know about the job interview tomorrow. Every verdict's guidance has to leave the decision
     * with the customer.
     */
    const prompt = buildFinSystemPrompt(contextWith({ balance: 100_000, amount: 95_000 }));
    expect(prompt).toContain("guidance, not permission");
    expect(prompt).toContain("never forbid a purchase and never scold");
  });

  it("is not built when the caller never looked up commitments", () => {
    /*
     * The absent-versus-empty rule the planning block is built on. Without commitments there
     * is no cash-flow picture, and an affordability verdict that silently assumed no scheduled
     * payments would overstate what the customer can spend.
     */
    const ctx = buildFinancialContext({
      balance: 500_000,
      periodLabel: "August to date",
      transactions: thirtyDaysOfSpending(1_000),
      now: NOW,
      affordabilityAmount: 100_000,
      // commitments deliberately omitted
    });
    expect(ctx.affordability).toBeUndefined();
  });
});
