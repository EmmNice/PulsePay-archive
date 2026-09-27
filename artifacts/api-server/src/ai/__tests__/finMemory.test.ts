// Fin remembering the conversation, and remembering earlier ones.
//
// ## The reports
//
// "Make Fin remember conversations — he should remember what they discussed and how they settled
// whatever they talk about, he should remember all chat."
//
// Two separate gaps caused this.
//
// WITHIN a conversation, the model saw the last 12 turns. That is about five exchanges, so a customer
// who explained their situation near the top found Fin had forgotten it by the bottom and asked them
// to explain again.
//
// ACROSS conversations there was nothing at all. History is stored per conversation, so opening a new
// chat wiped Fin's memory completely — which is exactly what happened when a customer reported "I
// opened a new chat, still same language".
//
// The honesty half matters as much as the memory half. A digest of earlier threads holds the subject
// and the last exchange, not the whole transcript, so Fin has to be told not to claim a detail it
// cannot see. Inventing something a customer said last week is worse than admitting the gap.

// finConversation imports `db`, which refuses to load without a connection string. Nothing here
// touches a database — `historyForModel` is pure and the prompt assertions are structural — so a
// placeholder is enough, set before the dynamic imports below.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import { describe, it, expect } from "vitest";

const { historyForModel, MODEL_HISTORY_TURNS, MODEL_HISTORY_CHARS } = await import(
  "../finConversation.js"
);
const { buildFinSystemPrompt } = await import("../prompts/fin.js");
type FinancialContext = import("../prompts/fin.js").FinancialContext;

const NOW = new Date("2026-09-27T18:34:00.000Z");

const BASE: FinancialContext = {
  currency: "NGN",
  balance: 9_988.35,
  periodLabel: "September to date",
  transactionCount: 4,
  totalIncome: 0,
  totalExpenses: 35_602,
  spendingByCategory: [],
  spendingByMerchant: [],
  recentTransactions: [],
  asOf: { iso: NOW.toISOString(), date: "2026-09-27", human: "Sunday, 27 September 2026 at 19:34 (WAT)" },
  periods: [],
};

const prompt = (over: Partial<FinancialContext> = {}) => buildFinSystemPrompt({ ...BASE, ...over });

function turn(i: number, text = `message ${i}`) {
  return {
    id: i,
    role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    text,
    createdAt: new Date(NOW.getTime() - (100 - i) * 60_000).toISOString(),
  };
}

describe("a conversation is remembered well past five exchanges", () => {
  it("carries far more than the twelve turns it used to", () => {
    expect(MODEL_HISTORY_TURNS).toBeGreaterThanOrEqual(30);
  });

  it("keeps every turn of an ordinary conversation", () => {
    const turns = Array.from({ length: 20 }, (_, i) => turn(i));
    expect(historyForModel(turns as any)).toHaveLength(20);
  });

  it("preserves the order the conversation happened in", () => {
    const turns = Array.from({ length: 10 }, (_, i) => turn(i));
    const history = historyForModel(turns as any);
    expect(history.map((h) => h.text)).toEqual(turns.map((t) => t.text));
  });

  it("drops the OLDEST turns when there are too many, never the newest", () => {
    const turns = Array.from({ length: MODEL_HISTORY_TURNS + 10 }, (_, i) => turn(i));
    const history = historyForModel(turns as any);
    expect(history).toHaveLength(MODEL_HISTORY_TURNS);
    // The final turn is what the customer just said; losing it would be the worst possible trim.
    expect(history[history.length - 1]!.text).toBe(`message ${MODEL_HISTORY_TURNS + 9}`);
  });
});

describe("the history is budgeted in characters, not just turns", () => {
  it("stays within the budget when turns are long", () => {
    // Forty short acknowledgements and forty long explanations are very different amounts of prompt.
    const long = Array.from({ length: 30 }, (_, i) => turn(i, "x".repeat(4_000)));
    const history = historyForModel(long as any);
    const total = history.reduce((n, h) => n + h.text.length, 0);
    expect(total).toBeLessThanOrEqual(MODEL_HISTORY_CHARS + 4_000);
    expect(history.length).toBeLessThan(30);
  });

  it("keeps the most recent turns when it has to trim for size", () => {
    const long = Array.from({ length: 30 }, (_, i) => turn(i, `${i}:${"x".repeat(4_000)}`));
    const history = historyForModel(long as any);
    expect(history[history.length - 1]!.text.startsWith("29:")).toBe(true);
  });

  it("always keeps the latest turn even if it alone exceeds the budget", () => {
    // A conversation with no last message is worse than one slightly over budget.
    const huge = [turn(0, "x".repeat(MODEL_HISTORY_CHARS * 2))];
    expect(historyForModel(huge as any)).toHaveLength(1);
  });

  it("handles an empty conversation", () => {
    expect(historyForModel([])).toEqual([]);
  });
});

describe("a new chat is no longer a blank slate", () => {
  const priorConversations = [
    {
      title: "Saving for school fees",
      when: "2026-09-21",
      lastAsked: "so how much should I put aside each week?",
      lastAnswered: "About ₦12,500.00 a week gets you to ₦500,000.00 by June.",
    },
    {
      title: "Why my balance dropped",
      when: "2026-09-14",
      lastAsked: "what was the ₦1,500 for?",
      lastAnswered: "That was airtime on the 12th.",
    },
  ];

  it("carries what was discussed before", () => {
    const p = prompt({ priorConversations });
    expect(p).toContain("## WHAT YOU AND THIS CUSTOMER HAVE DISCUSSED BEFORE");
    expect(p).toContain("2026-09-21 — Saving for school fees");
  });

  it("carries how it was settled, not just the subject", () => {
    const p = prompt({ priorConversations });
    expect(p).toMatch(/they last asked: so how much should I put aside each week\?/);
    expect(p).toMatch(/you last told them: About ₦12,500\.00 a week/);
  });

  it("tells Fin the point is that they need not repeat themselves", () => {
    const p = prompt({ priorConversations });
    expect(p).toContain("USE THIS SO THEY DO NOT HAVE TO REPEAT THEMSELVES");
    expect(p).toMatch(/pick it up rather than starting over/i);
  });

  it("says the current conversation is supplied separately", () => {
    expect(prompt({ priorConversations })).toMatch(
      /messages of the CURRENT conversation are supplied separately and in full/i,
    );
  });

  it("is absent when there are no earlier conversations", () => {
    expect(prompt()).not.toContain("## WHAT YOU AND THIS CUSTOMER HAVE DISCUSSED BEFORE");
  });
});

describe("remembering more does not mean inventing more", () => {
  const priorConversations = [
    {
      title: "Saving for school fees",
      when: "2026-09-21",
      lastAsked: "how much a week?",
      lastAnswered: "About ₦12,500.00 a week.",
    },
  ];

  it("states plainly that it is a summary and not a transcript", () => {
    const p = prompt({ priorConversations });
    expect(p).toContain("BUT THIS IS A SUMMARY, NOT A TRANSCRIPT");
    expect(p).toMatch(/nothing else from those threads is available to you/i);
  });

  it("forbids claiming a detail that is not there", () => {
    const p = prompt({ priorConversations });
    expect(p).toMatch(/do not claim to remember a detail that is not written here/i);
    expect(p).toMatch(/do not invent something they said/i);
  });

  it("gives the honest move when they refer to something it cannot see", () => {
    expect(prompt({ priorConversations })).toMatch(
      /say you have the thread but not that detail and ask them to remind you/i,
    );
  });

  it("forbids treating a stale answer as still current", () => {
    // Their situation last week is not evidence about their situation now.
    const p = prompt({ priorConversations });
    expect(p).toMatch(/Never treat an earlier answer as still current if the records above disagree/i);
    expect(p).toMatch(/their situation last week is not evidence about their situation now/i);
  });
});

describe("what was actually settled is remembered too", () => {
  it("carries confirmed actions alongside the conversation memory", () => {
    const p = prompt({
      completedActions: [
        { kind: "create_vault", message: "Your Vault School fees is open.", at: "2026-09-21 09:12" },
      ],
      priorConversations: [
        {
          title: "Saving for school fees",
          when: "2026-09-21",
          lastAsked: "can you set it up?",
          lastAnswered: "Confirm below and it is done.",
        },
      ],
    });
    // Both halves: what was talked about, and what was actually carried out.
    expect(p).toContain("## WHAT YOU HAVE ALREADY DONE FOR THEM");
    expect(p).toContain("## WHAT YOU AND THIS CUSTOMER HAVE DISCUSSED BEFORE");
  });
});
