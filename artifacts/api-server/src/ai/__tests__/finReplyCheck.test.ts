import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AIProviderFactory } from "../AIProviderFactory.js";
import { AIService, asksForInformation } from "../AIService.js";
import { buildFinancialContext } from "../finContext.js";
import { prepareFinIntelligence } from "../../fin/intelligence/index.js";
import type { IAIProvider } from "../types/IAIProvider.js";

/*
 * The reply check inside AIService.analyzeFinancialData, end to end with a scripted model.
 *
 * What it must guarantee: a planning reply never reaches the customer with a naira figure that is
 * not in their records, their message or the calculated analysis, and never claims something was
 * done when nothing was.
 */

const NOW = new Date("2026-10-28T12:00:00Z");
const MESSAGE =
  "I owe Carbon ₦150,000 at 5% a month and Fairmoney ₦80,000 at 10% a month. I can pay ₦40,000 a month. Which should I clear first?";

function setup(message = MESSAGE) {
  const context = buildFinancialContext({ balance: 85_000, periodLabel: "October to date", transactions: [], now: NOW });
  const intel = prepareFinIntelligence({ message, context, now: NOW });
  context.turnInstructions = [intel.promptSection];
  return { context, brief: intel.brief, message };
}

let replies: string[] = [];
let calls: Array<{ model?: string; messages: unknown[] }> = [];

beforeEach(() => {
  replies = [];
  calls = [];
  const fake: IAIProvider = {
    providerName: "bedrock",
    isConfigured: () => true,
    generateText: async (req) => {
      calls.push({ model: req.model, messages: req.messages });
      const text = replies.shift() ?? "No reply scripted.";
      return { text, provider: "bedrock", model: req.model ?? "test-model" } as any;
    },
    generateStructuredResponse: async () => {
      throw new Error("unused");
    },
    healthCheck: async () => ({}) as any,
  };
  vi.spyOn(AIProviderFactory, "getProvider").mockReturnValue(fake);
});

afterEach(() => vi.restoreAllMocks());

describe("Fin reply check", () => {
  it("keeps a reply whose figures all trace to the analysis, and adds how it was worked out", async () => {
    const { context, brief, message } = setup();
    replies = ["Clear Fairmoney first. With ₦40,000 a month you would be debt-free in 8 months and pay about ₦57,512 in interest."];
    const out = await AIService.analyzeFinancialData({ message, context, brief });
    expect(calls).toHaveLength(1);
    expect(out.verification).toMatchObject({ corrected: false, replacedWithAnalysis: false, final: { ok: true } });
    expect(out.reply).toContain("Clear Fairmoney first.");
    expect(out.reply).toContain("How I worked this out");
  });

  it("asks for one rewrite when a figure is invented, and uses it", async () => {
    const { context, brief, message } = setup();
    replies = [
      "Clear Fairmoney first; you will save ₦23,000 in interest.",
      "Clear Fairmoney first. You would be debt-free in 8 months.",
    ];
    const out = await AIService.analyzeFinancialData({ message, context, brief });
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1]!.messages)).toContain("not in the customer's records or the analysis");
    expect(out.verification).toMatchObject({ corrected: true, replacedWithAnalysis: false, final: { ok: true } });
    expect(out.verification!.firstDraft.unverifiedFigures).toEqual([23_000]);
    expect(out.reply).not.toContain("₦23,000");
  });

  it("replaces the reply with the analysis when the rewrite still invents figures", async () => {
    const { context, brief, message } = setup();
    replies = ["Pay ₦23,000 extra.", "Pay ₦31,000 extra."];
    const out = await AIService.analyzeFinancialData({ message, context, brief });
    expect(out.verification).toMatchObject({ corrected: true, replacedWithAnalysis: true, final: { ok: true } });
    expect(out.reply).not.toMatch(/₦23,000|₦31,000/);
    expect(out.reply).toContain("Repayment plan");
  });

  it("never lets a false claim of success through", async () => {
    const { context, brief, message } = setup();
    replies = ["I've recorded both debts and set up your plan.", "I have saved your plan."];
    const out = await AIService.analyzeFinancialData({ message, context, brief });
    expect(out.verification!.firstDraft.falseSuccessClaims.length).toBeGreaterThan(0);
    expect(out.verification!.final.falseSuccessClaims).toEqual([]);
    expect(out.reply).not.toMatch(/I've recorded|I have saved/);
  });

  it("asks the missing question when the plan is blocked, even if the model forgot to", async () => {
    const { context, brief, message } = setup("Which of my loans should I pay off first?");
    expect(brief.blocking).toBe(true);
    replies = ["Paying the most expensive loan first usually saves the most."];
    const out = await AIService.analyzeFinancialData({ message, context, brief });
    expect(out.reply).toContain("how much you still owe");
  });

  it("does not spend a second model call on an ordinary reply that adds up its own records", async () => {
    const context = buildFinancialContext({ balance: 85_000, periodLabel: "October to date", transactions: [], now: NOW });
    replies = ["You spent about ₦9,999 this week."];
    const out = await AIService.analyzeFinancialData({ message: "How much did I spend this week?", context, brief: null });
    expect(calls).toHaveLength(1);
    expect(out.reply).toBe("You spent about ₦9,999 this week.");
    expect(out.verification!.final.ok).toBe(false);
  });

  it("passes the routed model to the provider", async () => {
    const { context, brief, message } = setup();
    vi.stubEnv("AI_PROVIDER", "bedrock");
    replies = ["Clear Fairmoney first."];
    await AIService.analyzeFinancialData({ message, context, brief, model: "us.example.model-v1" });
    vi.unstubAllEnvs();
    expect(calls[0]!.model).toBe("us.example.model-v1");
  });
});

describe("one provenance note", () => {
  it("drops a note the model wrote itself and keeps PulsePay's", async () => {
    const { context, brief, message } = setup();
    replies = ["Clear Fairmoney first.\n\nHow I worked this out\nSome figures are what you told me."];
    const out = await AIService.analyzeFinancialData({ message, context, brief });
    expect(out.reply.match(/how i worked this out/gi)).toHaveLength(1);
    expect(out.reply).toContain("**How I worked this out**");
  });
});

describe("asksForInformation", () => {
  it("treats a request for details as asking, with or without a question mark", () => {
    expect(asksForInformation("Tell me each debt: how much you still owe.")).toBe(true);
    expect(asksForInformation("What is your take-home pay?")).toBe(true);
    expect(asksForInformation("I need a few details about each debt.")).toBe(true);
    expect(asksForInformation("Pay the most expensive loan first.")).toBe(false);
  });
});

describe("knowledge answers", () => {
  it("asks for a rewrite when a knowledge answer quotes a figure the verified entry does not have", async () => {
    const { context, brief, message } = setup("Is my money safe if the bank collapses? What does NDIC cover?");
    expect(brief.knowledge.map((k) => k.entry.id)).toContain("ndic-deposit-insurance");
    replies = ["NDIC protects up to ₦500,000.00 per depositor.", "NDIC insures deposits up to a limit per depositor at each bank."];
    const out = await AIService.analyzeFinancialData({ message, context, brief });
    expect(calls).toHaveLength(2);
    expect(out.reply).not.toContain("₦500,000");
  });
});

describe("streaming a reply sentence by sentence", () => {
  it("releases checked sentences as the model writes them, and the final reply matches", async () => {
    const { context, brief, message } = setup();
    const fake = AIProviderFactory.getProvider("bedrock") as IAIProvider;
    const deltas = ["Clear Fair", "money first. With ₦40,000 a month you would be ", "debt-free in 8 months. Would you like ", "a budget too?"];
    fake.generateTextStream = async (req, onDelta) => {
      calls.push({ model: req.model, messages: req.messages });
      for (const d of deltas) onDelta(d);
      return { text: deltas.join(""), provider: "bedrock", model: "test-model" } as any;
    };
    const seen: string[] = [];
    const out = await AIService.analyzeFinancialData({ message, context, brief, voice: true, onSentence: (s) => seen.push(s) });
    expect(seen).toEqual(["Clear Fairmoney first.", "With ₦40,000 a month you would be debt-free in 8 months."]);
    // The trailing offer was held back and removed by the final polish, so it was never spoken.
    expect(out.reply).toBe("Clear Fairmoney first. With ₦40,000 a month you would be debt-free in 8 months.");
    expect(out.streamedSentences).toEqual(seen);
  });

  it("stops streaming at the first sentence with an untraceable figure", async () => {
    const { context, brief, message } = setup();
    const fake = AIProviderFactory.getProvider("bedrock") as IAIProvider;
    let n = 0;
    fake.generateTextStream = async (req, onDelta) => {
      calls.push({ model: req.model, messages: req.messages });
      const text = n++ === 0
        ? "Clear Fairmoney first. You will save ₦23,000 in interest. Then pay Carbon."
        : "Clear Fairmoney first. Then pay Carbon.";
      onDelta(text);
      return { text, provider: "bedrock", model: "test-model" } as any;
    };
    const seen: string[] = [];
    const out = await AIService.analyzeFinancialData({ message, context, brief, voice: true, onSentence: (s) => seen.push(s) });
    expect(seen).toEqual(["Clear Fairmoney first."]);
    expect(out.reply).not.toContain("₦23,000");
  });

  it("never claims success in a streamed sentence", async () => {
    const { context, brief, message } = setup();
    const fake = AIProviderFactory.getProvider("bedrock") as IAIProvider;
    fake.generateTextStream = async (_req, onDelta) => {
      const text = "I've recorded both debts. Clear Fairmoney first.";
      onDelta(text);
      return { text, provider: "bedrock", model: "test-model" } as any;
    };
    const seen: string[] = [];
    await AIService.analyzeFinancialData({ message, context, brief, voice: true, onSentence: (s) => seen.push(s) });
    expect(seen).toEqual([]);
  });
});
