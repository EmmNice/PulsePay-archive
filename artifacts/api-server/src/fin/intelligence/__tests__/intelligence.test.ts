import { describe, expect, it } from "vitest";

import type { FinancialContext } from "../../../ai/prompts/fin.js";
import { proposeActions } from "../../actions.js";
import { provenanceNote, renderBriefForPrompt, renderBriefReply } from "../brief.js";
import { KNOWLEDGE } from "../knowledge/entries.js";
import { retrieveKnowledge } from "../knowledge/retrieve.js";
import { detectIntents, parseDebtsFromMessage, planForMessage } from "../planner.js";
import { buildFinancialProfile } from "../profile.js";
import { chooseFinModel, chooseFinRoute } from "../routing.js";
import { figureIsAllowed, moneyFigures, successClaims, verifyReply } from "../truth.js";

/** Only the fields the profile reads. */
function context(over: Record<string, unknown> = {}): FinancialContext {
  return {
    asOf: { iso: "2026-10-28T12:00:00Z", date: "2026-10-28", human: "28 Oct 2026" },
    balance: 85_000,
    vaults: { totalSaved: 40_000 },
    goals: [],
    commitments: [],
    monthlyHistory: { averageMonthlyIncome: 250_000, averageMonthlySpend: 210_000, completeMonthsObserved: 3 },
    ...over,
  } as unknown as FinancialContext;
}

const EMPTY = context({ balance: 12_000, vaults: { totalSaved: 0 }, monthlyHistory: undefined });
const NOW = new Date("2026-10-28T12:00:00Z");

function plan(message: string, ctx: FinancialContext = context(), extras: Parameters<typeof buildFinancialProfile>[1] = {}) {
  return planForMessage(message, buildFinancialProfile(ctx, extras), { now: NOW });
}

describe("detectIntents", () => {
  it.each([
    ["Help me budget my ₦250,000 salary", ["budget"]],
    ["My salary is ₦350,000. How should I split it?", ["salary_allocation"]],
    ["How much should I have in an emergency fund?", ["emergency_fund"]],
    ["I owe Carbon ₦150k and Fairmoney ₦80k, which should I pay off first?", ["debt_payoff"]],
    ["Is this loan worth it? ₦100,000 at 15% for 30 days", ["loan_cost"]],
    ["If I save ₦20,000 every month for 2 years how much will I have?", ["savings_projection"]],
    ["I want to save ₦1.2m for rent in 10 months", ["savings_target"]],
    ["Will my money last till payday?", ["cash_flow"]],
    ["Can I afford a ₦450k phone?", ["affordability"]],
    ["How much PAYE will I pay on ₦6m a year?", ["tax"]],
  ])("%s", (message, expected) => {
    expect(detectIntents(message)).toEqual(expected);
  });

  it("reads 'I earn X, how much should I save and spend?' as a salary split, not a savings target", () => {
    // Found live: the salary was taken as a target ("you reach the full amount in 4 months").
    for (const q of [
      "I earn 180,000 naira every month. My rent is 600k a year. How much should I save and how much should I spend? I don't know what percentage to put",
      "My salary is 250k. What percentage should I save?",
      "I get paid ₦150,000 monthly, how should I split it in money manager?",
      "I dey earn 120k, how I go arrange am for money manager?",
    ]) {
      const intents = detectIntents(q);
      expect(intents, q).toContain("salary_allocation");
      expect(intents, q).not.toContain("savings_target");
      expect(intents, q).not.toContain("affordability");
    }
    // A real savings target with an income mentioned stays a target.
    expect(detectIntents("I earn 300k. How much should I save monthly to buy a car of 3m in 12 months?")).toContain("savings_target");
  });

  it("plans the salary split with yearly rent as a twelfth, and leaves tax rules out of it", () => {
    const q = "I earn 180,000 naira every month. My rent is 600k a year. How much should I save and how much should I spend? I don't know what percentage to put";
    const brief = plan(q);
    const text = JSON.stringify(brief);
    expect(text).toContain("Rent (monthly share): ₦50,000");
    expect(text).not.toMatch(/Time to reach the target/);
    expect(brief.knowledge.map((k) => k.entry.id)).not.toContain("tax-rent-relief");
    // A real tax question still gets it.
    expect(plan("How much tax will I pay on 6m a year? My rent is 900k").knowledge.map((k) => k.entry.id)).toContain("tax-rent-relief");
  });

  it("understands Pidgin", () => {
    expect(detectIntents("how i go manage my salary")).toContain("budget");
    expect(detectIntents("I dey owe my cousin 50k")).toContain("debt_payoff");
    expect(detectIntents("I fit buy this phone?")).toContain("affordability");
    expect(detectIntents("my money go reach month end?")).toContain("cash_flow");
  });

  it("finds nothing in a plain look-up, so Fin answers as before", () => {
    expect(detectIntents("What's my balance?")).toEqual([]);
    expect(detectIntents("How much did I spend on data last week?")).toEqual([]);
  });

  it("does not read a decimal amount as the end of a sentence", () => {
    expect(detectIntents("save ₦2.5m for a car by next year")).toContain("savings_target");
  });
});

describe("parseDebtsFromMessage", () => {
  it("reads each debt with its lender, balance and monthly rate", () => {
    const debts = parseDebtsFromMessage(
      "I owe Carbon ₦150,000 at 5% a month and Fairmoney ₦80,000 at 10% a month. I can pay ₦40,000 a month.",
    );
    expect(debts).toEqual([
      { name: "Carbon", balance: 150_000, monthlyRatePct: 5, minimumPayment: 0 },
      { name: "Fairmoney", balance: 80_000, monthlyRatePct: 10, minimumPayment: 0 },
    ]);
  });

  it("converts a yearly rate to monthly", () => {
    const [d] = parseDebtsFromMessage("My GTBank loan balance is ₦1,200,000 at 24% per annum");
    expect(d).toMatchObject({ balance: 1_200_000, monthlyRatePct: 2 });
  });

  it("does not treat what they can pay as a debt", () => {
    expect(parseDebtsFromMessage("I can pay ₦40,000 a month")).toEqual([]);
  });
});

describe("planForMessage", () => {
  it("compares avalanche and snowball for stated debts, with every figure traceable", () => {
    const b = plan("I owe Carbon ₦150,000 at 5% a month and Fairmoney ₦80,000 at 10% a month. I can pay ₦40,000 a month. Which should I clear first?");
    expect(b.blocking).toBe(false);
    expect(b.calculations.map((c) => c.title)).toEqual([
      "Repayment plan: highest interest first (avalanche)",
      "Repayment plan: smallest balance first (snowball)",
    ]);
    expect(b.calculations[0]!.lines[0]).toBe("Order: Fairmoney, then Carbon.");
    expect(b.recommendationBasis.length).toBe(1);
    expect(b.alternatives.length).toBeGreaterThan(0);
    expect(b.figures).toContain(40_000);
  });

  it("asks for the debts before recommending when none are known", () => {
    const b = plan("Which of my loans should I pay off first?", EMPTY);
    expect(b.blocking).toBe(true);
    expect(b.calculations).toEqual([]);
    expect(b.questions[0]).toMatch(/how much you still owe/);
  });

  it("uses debts the customer recorded earlier", () => {
    const b = plan("Help me plan to pay off my debts faster, I can put ₦60,000 a month", context(), {
      debts: [
        { id: 1, name: "Carbon", balance: 100_000, monthlyRatePct: 4, minimumPayment: 10_000, updatedAt: "" },
        { id: 2, name: "Aunty", balance: 50_000, monthlyRatePct: 0, minimumPayment: 0, updatedAt: "" },
      ],
    });
    expect(b.facts.some((f) => f.source === "customer" && f.text.startsWith("Carbon"))).toBe(true);
    expect(b.calculations.length).toBe(2);
  });

  it("asks for income before a budget when it has none", () => {
    const b = plan("Help me budget", EMPTY);
    expect(b.blocking).toBe(true);
    expect(b.questions[0]).toMatch(/take-home pay/);
  });

  it("does not invent a needs-first split when essentials are unknown", () => {
    const b = plan("how i go manage my salary of 120k", EMPTY);
    expect(b.calculations.map((c) => c.title)).toEqual(["Budget option: 50/30/20"]);
    expect(b.questions.some((q) => /rent, food, transport/.test(q))).toBe(true);
  });

  it("works out PAYE under the NTA 2025 bands", () => {
    const b = plan("I earn 6m a year gross, how much tax will I pay?");
    const tax = b.calculations.find((c) => c.title.startsWith("Estimated PAYE"))!;
    expect(tax.lines.at(-2)).toBe("Tax about ₦783,600 a year, ₦65,300 a month (13.1% of gross).");
    // ₦6,000,000 − ₦783,600 tax − ₦480,000 pension
    expect(tax.lines.at(-1)).toBe("Take-home after tax and pension: about ₦4,736,400 a year, ₦394,700 a month.");
    expect(b.knowledge.map((k) => k.entry.id)).toContain("tax-nta-2025-bands");
  });

  it("prices a loan-app loan and annualises it", () => {
    const b = plan("I want to borrow ₦100,000 at 15% for 30 days, is this loan worth it?");
    expect(b.calculations[0]!.lines).toEqual([
      "Interest: ₦15,000.",
      "Total to repay: ₦115,000 after 30 days.",
      "That is about 182.5% a year if the same rate ran for a full year (simple, not compounded).",
    ]);
  });

  it("asks for the term of a loan rather than assuming one", () => {
    const b = plan("Should I take a ₦200,000 loan at 10%?");
    expect(b.blocking).toBe(true);
    expect(b.questions[0]).toMatch(/how long/i);
  });

  it("works out the monthly saving for a target and compares it with the usual surplus", () => {
    const b = plan("I want to save ₦1.2m for rent in 10 months");
    expect(b.calculations[0]!.lines[0]).toBe("₦120,000 a month for 10 months reaches ₦1,200,000.");
    expect(b.alternatives.some((a) => /₦40,000/.test(a))).toBe(true);
  });

  it("says when something is not affordable and by how much", () => {
    const b = plan("Can I afford a ₦450k phone?");
    expect(b.calculations[0]!.lines[0]).toMatch(/short/);
  });
});

describe("retrieveKnowledge", () => {
  it("every entry is sourced, dated and has a review date after it was checked", () => {
    for (const e of KNOWLEDGE) {
      expect(e.sources.length, e.id).toBeGreaterThan(0);
      expect(e.verifiedAt < e.reviewAfter, e.id).toBe(true);
    }
  });

  it("volatile entries carry no figures", () => {
    for (const e of KNOWLEDGE.filter((k) => k.volatile)) expect(e.figures ?? [], e.id).toEqual([]);
  });

  it.each([
    ["Is my money safe if the bank collapses? What does NDIC cover?", "ndic-deposit-insurance"],
    ["A loan app is calling my contacts and shaming me", "deon-loan-app-regulation"],
    ["Should I join an ajo or esusu?", "ajo-esusu-cooperatives"],
    ["Someone promised to double my money in 30 days", "ponzi-warning"],
    ["What is the current inflation rate?", "rates-are-live-data"],
    ["What is the minimum wage in Nigeria?", "minimum-wage"],
  ])("%s", (message, id) => {
    expect(retrieveKnowledge(message, { now: NOW }).map((k) => k.entry.id)).toContain(id);
  });

  it("returns nothing for small talk", () => {
    expect(retrieveKnowledge("Hello Fin, good morning", { now: NOW })).toEqual([]);
  });

  it("flags an entry past its review date", () => {
    const later = new Date("2031-01-01T00:00:00Z");
    expect(retrieveKnowledge("What does NDIC cover?", { now: later })[0]!.stale).toBe(true);
  });
});

describe("verifyReply", () => {
  const grounding = ["Balance: ₦85,000.00. Spending 12500.00 on food.", "My rent is ₦600k"];

  it("reads naira figures in their usual forms", () => {
    expect(moneyFigures("₦1,250,000, N5000, ₦600k and ₦1.2m")).toEqual([1_250_000, 5_000, 600_000, 1_200_000]);
  });

  it("passes figures that come from the records, the message or the analysis", () => {
    const r = verifyReply({
      reply: "You have ₦85,000 and spent ₦12,500 on food. Rent of ₦600k means ₦50,000 a month.",
      groundingText: grounding,
      extraFigures: [50_000],
      hasConfirmedActions: false,
    });
    expect(r).toMatchObject({ ok: true, unverifiedFigures: [] });
  });

  it("allows an honest rounding but not a different number", () => {
    expect(figureIsAllowed(58_000, [57_511.86])).toBe(true);
    expect(figureIsAllowed(57_500, [57_511.86])).toBe(true);
    expect(figureIsAllowed(60_000, [57_511.86])).toBe(false); // 4.3% away
    expect(figureIsAllowed(65_000, [57_511.86])).toBe(false);
  });

  it("catches a figure that came from nowhere", () => {
    const r = verifyReply({ reply: "Put ₦37,000 into savings.", groundingText: grounding, hasConfirmedActions: false });
    expect(r.unverifiedFigures).toEqual([37_000]);
    expect(r.ok).toBe(false);
  });

  it("catches a claim that something was done when nothing was", () => {
    expect(successClaims("I've created a budget for food.")).toHaveLength(1);
    expect(successClaims("I have transferred ₦5,000 to your Vault")).toHaveLength(1);
    expect(successClaims("You could create a budget for food.")).toEqual([]);
    const r = verifyReply({ reply: "I have set up your savings plan.", groundingText: grounding, hasConfirmedActions: false });
    expect(r.falseSuccessClaims).toHaveLength(1);
  });

  it("reads the customer's own shorthand as grounded: 3k, 1.2m, 250,000 naira", () => {
    const r = verifyReply({
      reply: "Enter ₦3,000 on the Send screen. ₦1,200,000 is your target and ₦250,000 your pay.",
      groundingText: [],
      customerText: ["send 3k to Ada, my target is 1.2m and I earn 250,000 naira"],
      hasConfirmedActions: false,
    });
    expect(r.unverifiedFigures).toEqual([]);
  });

  it("allows success wording once the backend confirmed an action", () => {
    const r = verifyReply({ reply: "I have set up your budget.", groundingText: grounding, hasConfirmedActions: true });
    expect(r.ok).toBe(true);
  });

  it("every figure in a brief's fallback reply passes the check", () => {
    for (const message of [
      "I owe Carbon ₦150,000 at 5% a month and Fairmoney ₦80,000 at 10% a month. I can pay ₦40,000 a month.",
      "I earn 6m a year gross, how much tax will I pay?",
      "My salary is ₦350,000. How should I split it?",
      "I want to borrow ₦100,000 at 15% for 30 days, is this loan worth it?",
    ]) {
      const b = plan(message);
      const r = verifyReply({ reply: renderBriefReply(b), groundingText: [message], extraFigures: b.figures, hasConfirmedActions: false });
      expect(r.unverifiedFigures, message).toEqual([]);
    }
  });
});

describe("brief rendering", () => {
  it("adds nothing to the prompt for a plain look-up", () => {
    expect(renderBriefForPrompt(plan("What's my balance?"))).toBe("");
  });

  it("tells Fin to ask first when the plan is blocked", () => {
    const text = renderBriefForPrompt(plan("Help me budget", EMPTY));
    expect(text).toContain("MISSING — ASK BEFORE RECOMMENDING");
  });

  it("keeps the provenance note to five lines at most", () => {
    const note = provenanceNote(plan("I earn 6m a year gross and pay ₦1.2m rent a year, how much tax will I pay?"));
    expect(note).toContain("How I worked this out");
    expect(note.split("\n").filter((l) => l.startsWith("- ")).length).toBeLessThanOrEqual(5);
  });
});

describe("financial profile", () => {
  it("prefers a salary PulsePay saw arrive over an average", () => {
    const p = buildFinancialProfile(
      context({
        moneyManager: {
          salary: { lastSalary: { amount: 320_000, receivedAt: "2026-10-25T09:00:00Z" }, hasPlan: true, expectedAmount: 300_000, nextPayday: "2026-11-25" },
          bills: [{ amount: 1_200_000, frequency: "yearly" }],
          safeToSpend: { amount: 60_000, windowEnds: "2026-11-25" },
        },
      }),
    );
    expect(p.monthlyIncome).toMatchObject({ value: 320_000, source: "records" });
    expect(p.monthlyCommitments.value).toBe(100_000);
    expect(p.daysToNextIncome).toBe(28);
  });

  it("marks an average as derived and lists what it does not know", () => {
    const p = buildFinancialProfile(context());
    expect(p.monthlyIncome?.source).toBe("derived");
    expect(buildFinancialProfile(EMPTY).gaps).toContain("monthly income");
  });
});

describe("model routing", () => {
  it("sends planning to the reasoning route and look-ups to the fast route", () => {
    expect(chooseFinRoute("Can I afford a ₦450k phone?", plan("Can I afford a ₦450k phone?"))).toBe("reasoning");
    expect(chooseFinRoute("What's my balance?", plan("What's my balance?"))).toBe("fast");
  });

  it("changes nothing until a model is configured", () => {
    expect(chooseFinModel("What's my balance?", null, {})).toEqual({ route: "fast", model: undefined });
    expect(chooseFinModel("What's my balance?", null, { FIN_FAST_MODEL: "x" })).toEqual({ route: "fast", model: "x" });
  });
});

describe("record_debt proposal", () => {
  it("offers to remember debts the customer describes", () => {
    const [a] = proposeActions({ message: "I owe Carbon ₦150,000 at 5% a month and Fairmoney ₦80,000", now: NOW, makeId: () => "fa_1" });
    expect(a).toMatchObject({ kind: "record_debt", requiresPin: false, endpoint: "/api/fin/actions/fa_1/confirm" });
    expect((a!.payload.debts as unknown[]).length).toBe(2);
  });

  it("does not offer a debt already recorded at that balance", () => {
    const out = proposeActions({ message: "I owe Carbon ₦150,000", now: NOW, existingDebts: [{ name: "Carbon", balance: 150_000 }] });
    expect(out.some((a) => a.kind === "record_debt")).toBe(false);
  });

  it("is not offered for a general question about loans", () => {
    const out = proposeActions({ message: "Is a ₦100,000 loan at 15% for 30 days expensive?", now: NOW });
    expect(out.some((a) => a.kind === "record_debt")).toBe(false);
  });
});

describe("live-test fixes", () => {
  it("does not plan needs-first on visible spending too small to be real essentials", () => {
    const ctx = context({ monthlyHistory: { averageMonthlyIncome: 252_500, averageMonthlySpend: 11_000, completeMonthsObserved: 3 } });
    const b = plan("Help me budget", ctx);
    expect(b.calculations.map((c) => c.title)).toEqual(["Budget option: 50/30/20"]);
    expect(b.questions.some((q) => /rent, food, transport/.test(q))).toBe(true);
  });
});

describe("surplus only when visible spending is believable", () => {
  const thin = context({ monthlyHistory: { averageMonthlyIncome: 252_500, averageMonthlySpend: 11_000, completeMonthsObserved: 3 } });
  it("asks how much can go to debts instead of assuming ₦241,500 a month", () => {
    const b = plan("Which of my debts should I clear first?", thin, {
      debts: [{ id: 1, name: "Carbon", balance: 150_000, monthlyRatePct: 5, minimumPayment: 0, updatedAt: "" }],
    });
    expect(b.blocking).toBe(true);
    expect(b.questions.some((q) => /how much can you put towards these debts/i.test(q))).toBe(true);
  });
});
