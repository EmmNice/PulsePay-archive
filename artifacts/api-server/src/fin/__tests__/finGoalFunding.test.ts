// A goal that tracks nothing gets a button, not an explanation.
//
// ## The report
//
// Asked about their goals, Fin answered correctly — two goals, no Vault linked, nothing tracking
// progress — and finished with:
//
//   "to actually move money toward either, you would need a Vault set up with an automatic
//    contribution."
//
// Every word of that is true, and it is a thing Fin can now do in one tap. No button appeared.
//
// The cause: the Vault proposal required an AMOUNT and a CADENCE parsed from the customer's message.
// "Do I have any goal?" has neither, so nothing was offered — even though the amount was sitting in
// the goal itself the whole time. Telling somebody what they need while holding the button is the
// same dead end as sending them to another screen, just more politely worded.
//
// The amount now comes from the goal. No cadence is invented, so no Auto Fund is attached and no PIN
// is required: an empty Vault moves nothing, and the customer funds it when they choose.

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import { describe, it, expect } from "vitest";

const { proposeActions } = await import("../actions.js");
const { buildFinSystemPrompt } = await import("../../ai/prompts/fin.js");

const NOW = new Date("2026-09-27T18:34:00.000Z");

interface TestGoal {
  id: number;
  name: string;
  target: number;
  targetDate: string | null;
  vaultId: number | null;
}

/** The customer from the report: two goals, neither linked to anything. */
const TWO_UNLINKED: TestGoal[] = [
  { id: 11, name: "Savings goal", target: 5_000, targetDate: null, vaultId: null },
  { id: 12, name: "Savings goal", target: 500_000, targetDate: null, vaultId: null },
];

const propose = (message: string, existingGoals: TestGoal[] = TWO_UNLINKED) =>
  proposeActions({ message, now: NOW, existingGoals });

describe("asking about goals that track nothing offers a way to fix them", () => {
  it("offers a Vault even when the message carries no amount", () => {
    // This is the exact question from the report. It has no figure and no frequency in it.
    const actions = propose("Do I have any goal?");
    expect(actions.map((a) => a.kind)).toContain("create_vault");
  });

  it("takes the target from the goal rather than from the message", () => {
    const actions = propose("Do I have any goal?");
    const targets = actions
      .filter((a) => a.kind === "create_vault")
      .map((a) => a.payload.targetAmount);
    expect(targets).toContain(500_000);
  });

  it("links the goal, which is the only thing that makes it track", () => {
    const actions = propose("Do I have any goal?");
    const biggest = actions.find((a) => a.payload.targetAmount === 500_000)!;
    expect(biggest.payload.linkGoalId).toBe(12);
    expect(biggest.summary).toMatch(/link your existing goal to it/i);
  });

  it("leads with the largest goal and offers at most two", () => {
    const actions = propose("Do I have any goal?", [
      ...TWO_UNLINKED,
      { id: 13, name: "Savings goal", target: 90_000, targetDate: null, vaultId: null },
    ]);
    const vaults = actions.filter((a) => a.kind === "create_vault");
    expect(vaults.length).toBeLessThanOrEqual(2);
    expect(vaults[0]!.payload.targetAmount).toBe(500_000);
  });

  it("attaches no Auto Fund, because no frequency was stated", () => {
    // Inventing a cadence would arrange debits the customer never asked for.
    const actions = propose("Do I have any goal?");
    for (const a of actions.filter((x) => x.kind === "create_vault")) {
      expect(a.payload.autoFund).toBeUndefined();
    }
  });

  it("needs no PIN, because an empty Vault moves nothing", () => {
    const actions = propose("Do I have any goal?");
    for (const a of actions.filter((x) => x.kind === "create_vault")) {
      expect(a.requiresPin).toBe(false);
    }
  });

  it("says plainly that nothing is taken today", () => {
    const actions = propose("Do I have any goal?");
    const vault = actions.find((a) => a.kind === "create_vault")!;
    expect(vault.summary).toMatch(/starts empty/i);
    expect(vault.summary).toMatch(/nothing is taken today/i);
  });
});

describe("it stays quiet when there is nothing to fix", () => {
  it("offers nothing when every goal is already linked", () => {
    const linked = [
      { id: 11, name: "Rent", target: 500_000, targetDate: null, vaultId: 7 },
    ];
    expect(propose("Do I have any goal?", linked).map((a) => a.kind)).not.toContain("create_vault");
  });

  it("offers nothing when there are no goals", () => {
    expect(propose("Do I have any goal?", []).map((a) => a.kind)).not.toContain("create_vault");
  });

  it("does not fire on a message that is not about saving or goals", () => {
    for (const message of ["what did I spend yesterday?", "why did my balance drop?"]) {
      expect(propose(message).map((a) => a.kind), message).not.toContain("create_vault");
    }
  });

  it("stands aside when the customer asked to REMOVE goals", () => {
    // Offering to fund something they are trying to delete is noise — and worse, the three-action
    // cap meant the Vault offers crowded out the delete buttons they actually asked for.
    const actions = propose("delete my goals");
    expect(actions.map((a) => a.kind)).not.toContain("create_vault");
    expect(actions.filter((a) => a.kind === "delete_goal").length).toBeGreaterThan(1);
  });

  it("offers no Flexible Vault for a stated amount and cadence, even with goals to fund", () => {
    // A stated cadence asks for automatic saving, which only a locked Vault can take. Every Vault Fin
    // opens is Flexible, so none is offered as the answer — the create screen is, via destinations.
    const actions = propose("save 5000 every week");
    expect(actions.filter((a) => a.kind === "create_vault")).toHaveLength(0);
  });
});

describe("the prompt forbids describing a remedy it is holding", () => {
  const ctx = {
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
    goals: [
      {
        name: "Savings goal",
        target: 500_000,
        targetDate: null,
        saved: null,
        monthsRemaining: null,
        perMonth: null,
        achievable: null,
        shortfallPerMonth: null,
        linkBroken: false,
        achieved: false,
      },
    ],
  };

  it("quotes the reply that made this necessary", () => {
    const prompt = buildFinSystemPrompt(ctx as any);
    expect(prompt).toContain("DO NOT DESCRIBE A REMEDY YOU ARE HOLDING");
    expect(prompt).toMatch(/you would need a Vault set up with an automatic contribution/i);
  });

  it("names why it is the same failure as a redirect", () => {
    expect(buildFinSystemPrompt(ctx as any)).toMatch(
      /same dead end as sending them to another screen, just more politely worded/i,
    );
  });

  it("says to ask the one missing thing when no button is offered", () => {
    expect(buildFinSystemPrompt(ctx as any)).toMatch(
      /ask the one thing missing rather than describing the whole remedy/i,
    );
  });
});
