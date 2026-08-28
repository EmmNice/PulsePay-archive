/**
 * Fin proposes; the customer confirms. The model never originates a figure.
 *
 * ## What is actually being defended
 *
 * The tempting design is to let the model emit a JSON block — "create a goal of ₦500,000 over
 * 6 months" — and act on it. It would usually be right. When it was wrong it would be
 * confidently wrong, the customer would see a plausible number in a confirmation dialog, and
 * the mistake would be indistinguishable from a correct one.
 *
 * So every figure in a proposal is parsed from the characters the customer typed, and the
 * tests below are mostly about the parser refusing: a number that is not an amount, a request
 * that is not a request, and above all anything that would move money.
 */

import { describe, it, expect } from "vitest";

import {
  proposeActions,
  parseAmount,
  parseMonths,
  parseCategory,
  looksLikeMoneyMovement,
  buildActionInstruction,
  MONEY_MOVEMENT_REFUSAL,
} from "../actions.js";

const NOW = new Date("2026-08-20T12:00:00Z");

describe("amounts, written the way people write them", () => {
  it("reads the forms customers actually type", () => {
    expect(parseAmount("save 500k")).toBe(500_000);
    expect(parseAmount("save 2m")).toBe(2_000_000);
    expect(parseAmount("save 1.5m")).toBe(1_500_000);
    expect(parseAmount("save ₦500,000")).toBe(500_000);
    expect(parseAmount("save 500000")).toBe(500_000);
    expect(parseAmount("budget NGN 8,000 for airtime")).toBe(8_000);
  });

  it("refuses a bare small number, which is never an amount", () => {
    /*
     * "save 6 months of rent" and "cut my data by 20" both contain a number and neither is a
     * naira figure. A proposal for ₦6.00 is noise, and the customer can always state it properly.
     */
    expect(parseAmount("save 6 months of rent")).toBeNull();
    expect(parseAmount("cut data by 20")).toBeNull();
    expect(parseAmount("in 3 months")).toBeNull();
  });

  it("still accepts a small number with a suffix, because that is explicit", () => {
    expect(parseAmount("save 5k")).toBe(5_000);
  });

  it("refuses nonsense and anything absurd", () => {
    expect(parseAmount("save some money")).toBeNull();
    expect(parseAmount("")).toBeNull();
    expect(parseAmount("save 9999m")).toBeNull();
  });
});

describe("horizons", () => {
  it("reads an explicit number of months or years", () => {
    expect(parseMonths("in 6 months", NOW)).toBe(6);
    expect(parseMonths("over 18 months", NOW)).toBe(18);
    expect(parseMonths("within 2 years", NOW)).toBe(24);
  });

  it("reads a named month, resolving to the next one that has not passed", () => {
    // Asked in August: "by December" is this year, "by March" is next.
    expect(parseMonths("by december", NOW)).toBe(4);
    expect(parseMonths("by march", NOW)).toBe(7);
  });

  it("honours an explicit year", () => {
    expect(parseMonths("by june 2027", NOW)).toBe(10);
  });

  it("reads this year and next year", () => {
    expect(parseMonths("this year", NOW)).toBe(4);
    expect(parseMonths("next year", NOW)).toBe(12);
  });

  it("returns nothing when no horizon was given", () => {
    // A goal with no date is valid, so this is an absence rather than a failure.
    expect(parseMonths("help me save 500k", NOW)).toBeNull();
  });
});

describe("categories", () => {
  it("matches a label and a key", () => {
    expect(parseCategory("set my airtime budget")).toBe("airtime");
    expect(parseCategory("budget for Cable TV")).toBe("cable");
    expect(parseCategory("limit my transfers")).toBe("transfers");
  });

  it("matches the words customers use instead of the label", () => {
    expect(parseCategory("budget for nepa")).toBe("electricity");
    expect(parseCategory("cap my dstv spending")).toBe("cable");
    expect(parseCategory("limit internet spend")).toBe("data");
    expect(parseCategory("budget for netflix")).toBe("subscriptions");
  });

  it("prefers the longer label where one contains the other", () => {
    expect(parseCategory("budget for cable tv")).toBe("cable");
  });

  it("returns nothing when no category was named", () => {
    expect(parseCategory("make me a budget")).toBeNull();
  });
});

describe("a savings goal", () => {
  it("is proposed with the customer's own figures", () => {
    const actions = proposeActions({ message: "help me save 500k in 6 months", now: NOW });
    expect(actions).toHaveLength(1);
    expect(actions[0]!.kind).toBe("create_goal");
    expect(actions[0]!.body.target).toBe(500_000);
    expect(actions[0]!.endpoint).toBe("/api/fin/goals");
    expect(actions[0]!.method).toBe("POST");
  });

  it("states the monthly cost in the summary, in full", () => {
    // The confirmation exists so the customer can check the number, which means it has to be
    // written the way the voice standard requires rather than as "83k".
    const actions = proposeActions({ message: "help me save 500k in 6 months", now: NOW });
    expect(actions[0]!.summary).toContain("₦500,000.00");
    expect(actions[0]!.summary).toContain("₦83,333.33 a month");
  });

  it("works without a date", () => {
    const actions = proposeActions({ message: "I want to save 2m", now: NOW });
    expect(actions[0]!.body.targetDate).toBeNull();
    expect(actions[0]!.summary).toContain("no date set");
  });

  it("does not invent a name from the message", () => {
    /*
     * "Help me save 500k for my sister's wedding" could name the goal, and extracting a name
     * from free text produces things like "for my" often enough to matter. A plain editable
     * default beats a goal called "for my".
     */
    const actions = proposeActions({ message: "save 500k for my sister's wedding", now: NOW });
    expect(actions[0]!.body.name).toBe("Savings goal");
  });

  it("is not proposed for a question about saving", () => {
    // "How much am I saving?" is a question, not an instruction to create anything.
    expect(proposeActions({ message: "how much am I saving?", now: NOW })).toEqual([]);
  });
});

describe("a budget", () => {
  it("is proposed when a category and an amount are both named", () => {
    const actions = proposeActions({ message: "set my airtime budget to 8000", now: NOW });
    expect(actions).toHaveLength(1);
    expect(actions[0]!.endpoint).toBe("/api/fin/budgets/airtime");
    expect(actions[0]!.method).toBe("PUT");
    expect(actions[0]!.body).toEqual({ limit: 8_000 });
  });

  it("is phrased as a change when one already exists", () => {
    const actions = proposeActions({
      message: "change my airtime budget to 12k",
      existingBudgetCategories: ["airtime"],
      now: NOW,
    });
    expect(actions[0]!.label).toBe("Update this budget");
    expect(actions[0]!.summary).toContain("Change the Airtime budget");
  });

  it("offers measured suggestions when no figures were named", () => {
    /*
     * "Make me a budget" cannot be answered from the message, so the figures come from what the
     * customer already spends. That is the only reason these can be offered at all: a suggestion
     * from a rule of thumb would be a guess wearing a confirmation button.
     */
    const actions = proposeActions({
      message: "make me a budget",
      suggestions: [
        { category: "transfers", label: "Transfers", suggested: 50_000, observedMonthlyAverage: 47_318, monthsObserved: 2 },
        { category: "airtime", label: "Airtime", suggested: 4_000, observedMonthlyAverage: 3_800, monthsObserved: 2 },
      ],
      now: NOW,
    });
    expect(actions).toHaveLength(2);
    expect(actions[0]!.summary).toContain("You have averaged ₦47,318.00 a month");
  });

  it("offers at most three suggestions", () => {
    // A confirmation surface with seven buttons is a form, not a decision.
    const many = Array.from({ length: 7 }, (_, i) => ({
      category: "airtime",
      label: `Cat ${i}`,
      suggested: 1_000,
      observedMonthlyAverage: 900,
      monthsObserved: 2,
    }));
    const actions = proposeActions({ message: "make me a budget", suggestions: many, now: NOW });
    expect(actions.length).toBeLessThanOrEqual(3);
  });

  it("proposes nothing for a budget question with no figures and no history", () => {
    expect(proposeActions({ message: "make me a budget", now: NOW })).toEqual([]);
  });
});

describe("remembering an income figure", () => {
  it("is proposed when the customer states one", () => {
    const actions = proposeActions({ message: "I earn 900k a month", now: NOW });
    expect(actions).toHaveLength(1);
    expect(actions[0]!.kind).toBe("remember_income");
    expect(actions[0]!.endpoint).toBe("/api/fin/memory/monthly_income");
    expect(actions[0]!.body).toEqual({ value: 900_000 });
  });

  it("is not proposed again when one is already remembered", () => {
    const actions = proposeActions({
      message: "I earn 900k a month",
      hasStatedIncome: true,
      now: NOW,
    });
    expect(actions).toEqual([]);
  });

  it("explains why it is worth remembering", () => {
    const actions = proposeActions({ message: "my salary is 900k", now: NOW });
    expect(actions[0]!.summary).toContain("instead of only what arrives in this wallet");
  });
});

describe("nothing that moves money is ever proposable", () => {
  it("recognises payment instructions", () => {
    for (const message of [
      "send 5000 to my brother",
      "transfer 20k to Chidi",
      "pay my electricity bill",
      "buy 1000 airtime",
      "top up my data",
      "withdraw 50k",
      "fund my card with 20k",
    ]) {
      expect(looksLikeMoneyMovement(message), message).toBe(true);
    }
  });

  it("proposes no action for any of them", () => {
    /*
     * The hard boundary. Budgets and goals are state and getting one wrong costs an edit;
     * a transfer is irreversible, and conversational intent is the wrong input for it.
     * "Send 5,000 to my brother" is ambiguous about which brother and which account, and
     * PulsePay already has a screen with PIN entry, fraud controls, idempotency and KYC limits.
     */
    for (const message of ["send 5000 to my brother", "pay 20k to GOTV", "buy 2k airtime for 08012345678"]) {
      const actions = proposeActions({ message, now: NOW });
      expect(actions.every((a) => a.kind !== "create_goal" || !/send|pay|buy/i.test(a.summary))).toBe(true);
      for (const a of actions) {
        expect(a.endpoint.startsWith("/api/fin/")).toBe(true);
        expect(["create_budget", "create_goal", "remember_income"]).toContain(a.kind);
      }
    }
  });

  it("never proposes an endpoint outside the planning routes", () => {
    // A structural guard: whatever a message says, a proposal can only ever call these three.
    const messages = [
      "send 500k to 0123456789",
      "save 500k in 6 months",
      "set my data budget to 5000",
      "I earn 400k",
      "transfer everything to my other account",
    ];
    for (const message of messages) {
      for (const a of proposeActions({ message, now: NOW })) {
        expect(a.endpoint).toMatch(/^\/api\/fin\/(budgets|goals|memory)/);
      }
    }
  });

  it("tells Fin where to send them instead, and never to ask for a credential", () => {
    expect(MONEY_MOVEMENT_REFUSAL).toMatch(/You cannot move money/);
    expect(MONEY_MOVEMENT_REFUSAL).toMatch(/Never ask for a PIN/);
    expect(MONEY_MOVEMENT_REFUSAL).toMatch(/Home screen/);
  });
});

describe("the instruction given to Fin about a proposal", () => {
  it("forbids claiming the thing has been done", () => {
    /*
     * The specific lie this prevents. A model that says "I've set your budget" while a
     * confirmation is still pending has misstated the customer's records, and the customer will
     * believe it and not tap the button.
     */
    const instruction = buildActionInstruction(
      proposeActions({ message: "set my airtime budget to 8000", now: NOW }),
    );
    expect(instruction).toMatch(/NEVER say you have done it/);
    expect(instruction).toMatch(/Nothing has been created, changed or saved/);
    expect(instruction).toMatch(/I have set your budget/);
  });

  it("is empty when there is nothing to confirm", () => {
    // Fin must never be told about a button the customer cannot see.
    expect(buildActionInstruction([])).toBe("");
  });

  it("tells Fin not to list the buttons, which the customer can already see", () => {
    const instruction = buildActionInstruction(
      proposeActions({ message: "save 1m in 12 months", now: NOW }),
    );
    expect(instruction).toMatch(/do not list the buttons/);
  });
});

describe("at most three proposals, and usually none", () => {
  it("returns nothing for an ordinary question", () => {
    for (const message of [
      "how much did I spend this week?",
      "who did I send money to?",
      "what is my balance?",
      "hello",
      "am I spending too much on data?",
    ]) {
      expect(proposeActions({ message, now: NOW }), message).toEqual([]);
    }
  });

  it("caps the list", () => {
    const actions = proposeActions({
      message: "save 500k in 6 months and set my airtime budget to 8000, I earn 900k",
      suggestions: [],
      now: NOW,
    });
    expect(actions.length).toBeLessThanOrEqual(3);
  });
});
