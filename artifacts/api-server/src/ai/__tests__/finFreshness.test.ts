// Fin's records are current, and Fin must stop claiming otherwise.
//
// ## The reports
//
// A customer deleted three savings goals. Three buttons turned to Done. The deletes had really
// happened — the count dropped from five to two. Then:
//
//   "What about now, is it deleted?"
//   → "I can still see two goals in your records. I'm NOT UPDATED IN REAL TIME, so if you just
//      confirmed a deletion, give the app a moment and check your goals screen."
//
//   "Is my goal deleted?"
//   → "You have two savings goals on record. NEITHER IS DELETED."
//
// Three separate falsehoods in two replies:
//
//   1. "Not updated in real time" — untrue. The whole context is read from the database when the
//      customer presses send, so it already contained the deletions.
//   2. "Check your goals screen" — there is no goals screen. Nothing in the app lists goals.
//   3. "Neither is deleted" — true of the two that remained, and the opposite of an answer to what
//      was asked. Fin had no record of the three it had just helped remove, because
//      `recentlyExecuted` was written and never wired into the context.
//
// A wrong answer teaches a customer to distrust a right one, so each of these is asserted here.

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
    // A hedge on a correct answer is worse than silence: it trains the customer to disbelieve the
    // next correct answer too.
    expect(prompt()).toMatch(/teaches a customer to distrust a correct answer/i);
  });

  it("keeps the honest case available", () => {
    // If something genuinely is missing, that is a real defect and must be said plainly rather than
    // explained away as a delay.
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
    // The wording changed when Fin gained real destinations to offer. It may now say what an offered
    // link opens — and only that. Inventing a section of the app is still the failure.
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

  it("states that there is no goals screen", () => {
    const p = prompt({ goals });
    expect(p).toContain("THERE IS NO GOALS SCREEN IN THE APP");
    expect(p).toMatch(/never tell a customer to "check your goals screen"/i);
  });

  it("says Fin is the only place goals exist", () => {
    expect(prompt({ goals })).toMatch(/You are the only place these exist/i);
  });

  it("offers removal as the thing it can actually do instead", () => {
    expect(prompt({ goals })).toMatch(/If they want one removed, that is something you can offer/i);
  });

  it("still explains that an unlinked goal tracks nothing", () => {
    expect(prompt({ goals })).toMatch(/SOME OF THESE GOALS TRACK NOTHING/);
  });
});
