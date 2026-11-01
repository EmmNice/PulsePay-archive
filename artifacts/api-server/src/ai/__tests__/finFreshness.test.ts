// Fin's records are current, and Fin must not claim otherwise.
//
// The context is read from the database when the customer presses send, so Fin must not say it
// is "not updated in real time". Goals are also on the Money Manager Savings goals screen, and Fin says so.
// Recently executed actions are in the context, so Fin can confirm a deletion it just made.

import { describe, it, expect } from "vitest";

import { buildFinSystemPrompt, type FinancialContext } from "../prompts/fin.js";
import { buildFinVoiceStandard } from "../prompts/finVoice.js";

const NOW = new Date("2026-09-27T14:31:00.000Z");

const BASE: FinancialContext = {
  currency: "NGN",
  balance: 9_988.35,
  periodLabel: "September to date",
  transactionCount: 12,
  totalIncome: 0,
  totalExpenses: 35_602,
  spendingByCategory: [],
  spendingByMerchant: [],
  recentTransactions: [],
  asOf: { iso: NOW.toISOString(), date: "2026-09-27", human: "Sunday, 27 September 2026 at 15:31 (WAT)" },
  periods: [],
};

const prompt = (over: Partial<FinancialContext> = {}) => buildFinSystemPrompt({ ...BASE, ...over });

describe("the records are stated to be current", () => {
  it("says the data was read for this message", () => {
    expect(prompt()).toMatch(/READ FROM THE DATABASE FOR THIS MESSAGE/i);
    expect(prompt()).toMatch(/fetched when they pressed send/i);
  });

  it("says it is not a cache or an earlier snapshot", () => {
    const p = prompt();
    expect(p).toMatch(/not a cache/i);
    expect(p).toMatch(/already includes anything they changed a moment ago/i);
  });
});

describe("Fin may not claim to be out of date", () => {
  it("forbids the exact phrase the customer was given", () => {
    expect(prompt()).toMatch(/never say you are "not updated in real time"/i);
  });

  it("forbids telling them to wait for a refresh", () => {
    const p = prompt();
    expect(p).toMatch(/reflect once your account refreshes/i);
    expect(p).toMatch(/never ask them to wait a moment and look again/i);
  });

  it("says why it matters, not just that it is banned", () => {
    // A hedge on a correct answer trains the customer to disbelieve the next one.
    expect(prompt()).toMatch(/teaches a customer to distrust a correct answer/i);
  });

  it("keeps the honest case available", () => {
    // Something genuinely missing is a defect and must be said plainly, not explained away as a delay.
    expect(prompt()).toMatch(/say plainly that it is not showing, because that is a real problem and not a delay/i);
  });
});

describe("the ban lives in the voice standard, so it covers every reply", () => {
  // The prompt's own freshness note only reaches replies about the records block. This one applies
  // to anything Fin says, including subjects with no data block of their own.
  it("is part of the standard every turn carries", () => {
    expect(buildFinVoiceStandard()).toContain("## NEVER BLAME A DELAY YOU DO NOT HAVE");
  });

  it("states plainly that it is not a cache and has no sync to wait on", () => {
    const standard = buildFinVoiceStandard();
    expect(standard).toMatch(/read fresh for every message/i);
    expect(standard).toMatch(/you do not lag behind the app/i);
    expect(standard).toMatch(/there is no sync you are waiting on/i);
  });

  it("bans each excuse by name", () => {
    const standard = buildFinVoiceStandard();
    for (const excuse of [
      "not updated in real time",
      "will reflect shortly",
      "give it a moment",
      "refresh and try again",
    ]) {
      expect(standard, excuse).toContain(excuse);
    }
  });

  it("contrasts a real answer with a non-answer", () => {
    const standard = buildFinVoiceStandard();
    expect(standard).toMatch(/"That has not gone through" is a useful answer/);
    expect(standard).toMatch(/"It may not have synced yet" is not an answer at all/);
  });

  it("forbids naming a screen on its own initiative", () => {
    // Fin may say what an offered link opens, and only that. Inventing a section of the app is the failure.
    const standard = buildFinVoiceStandard();
    expect(standard).toMatch(/never send them hunting for a screen on your own initiative/i);
    expect(standard).toMatch(/naming a section of the app that you were not told about/i);
  });

  it("still allows the one case where a link really is being shown", () => {
    expect(buildFinVoiceStandard()).toMatch(
      /when the app is showing a link beside your reply, you will be told so/i,
    );
  });
});

describe("Fin knows what it has just done", () => {
  const completedActions = [
    { kind: "delete_goal", message: "That savings goal has been removed.", at: "14:30" },
    { kind: "delete_goal", message: "That savings goal has been removed.", at: "14:30" },
    { kind: "delete_goal", message: "That savings goal has been removed.", at: "14:31" },
  ];

  it("carries the confirmed actions", () => {
    const p = prompt({ completedActions });
    expect(p).toContain("## WHAT YOU HAVE ALREADY DONE FOR THEM");
    expect(p).toContain("14:31: That savings goal has been removed.");
  });

  it("states them as done, without hedging", () => {
    expect(prompt({ completedActions })).toMatch(/state them as done without hedging/i);
  });

  it("tells Fin to answer 'did it go through' from this list first", () => {
    expect(prompt({ completedActions })).toMatch(/ANSWER FROM THIS LIST FIRST/);
  });

  it("names the reply that made this necessary", () => {
    const p = prompt({ completedActions });
    expect(p).toMatch(/was told "neither is deleted"/i);
    expect(p).toMatch(/Tell them what was done, then what remains/i);
  });

  it("omits the section entirely when nothing was confirmed", () => {
    expect(prompt()).not.toContain("## WHAT YOU HAVE ALREADY DONE FOR THEM");
  });
});

describe("Fin stops sending customers to a screen that does not exist", () => {
  const goals: FinancialContext["goals"] = [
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
  ];

  it("knows goals are also on the Money Manager Savings goals screen", () => {
    // There is a goals screen (Money Manager → Savings goals). Fin used to deny it.
    const p = prompt({ goals });
    expect(p).not.toContain("THERE IS NO GOALS SCREEN IN THE APP");
    expect(p).toContain("GOALS ARE ALSO ON THE MONEY MANAGER SAVINGS GOALS SCREEN");
    expect(p).toMatch(/A goal shows progress only when it is linked to a Vault/);
  });

  it("offers removal as the thing it can actually do instead", () => {
    expect(prompt({ goals })).toMatch(/If they want one removed, that is something you can offer/i);
  });

  it("still explains that an unlinked goal tracks nothing", () => {
    expect(prompt({ goals })).toMatch(/SOME OF THESE GOALS TRACK NOTHING/);
  });
});
