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
import { SAFE_FIN_ACTIONS } from "../actionSafety.js";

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

describe("a savings target", () => {
  it("offers a Vault, which is the thing that shows in the app and holds money", () => {
    const actions = proposeActions({ message: "help me save 500k in 6 months", now: NOW });
    expect(actions.map((a) => a.kind)).toEqual(["create_vault"]);
    expect(actions[0]!.payload.targetAmount).toBe(500_000);
    // An empty Vault moves nothing, so no step-up is required to open one.
    expect(actions[0]!.requiresPin).toBe(false);
  });

  it("creates the goal ATTACHED to that Vault when a deadline was given", () => {
    // A goal's progress and its "fully funded" alert both read the linked Vault. Unlinked, it does
    // neither — which is why four unlinked goals sat inert and undeletable.
    const actions = proposeActions({ message: "help me save 500k in 6 months", now: NOW });
    const goal = actions[0]!.payload.goal as { targetDate: string } | undefined;
    expect(goal).toBeTruthy();
    expect(goal!.targetDate).toBe(
      new Date(NOW.getTime() + 6 * 30.44 * 86_400_000).toISOString().slice(0, 10),
    );
  });

  it("creates no goal without a deadline, because a date is all it would add", () => {
    const actions = proposeActions({ message: "I want to save 2m", now: NOW });
    expect(actions.map((a) => a.kind)).toEqual(["create_vault"]);
    expect(actions[0]!.payload.goal).toBeUndefined();
    expect(actions[0]!.payload.targetAmount).toBe(2_000_000);
  });

  it("never proposes a standalone goal, which is what produced unmanageable rows", () => {
    for (const message of [
      "help me save 500k",
      "save 500k in 6 months",
      "I want a target of 500k",
      "set aside 500k by December",
    ]) {
      const kinds = proposeActions({ message, now: NOW }).map((a) => a.kind);
      expect(kinds, message).not.toContain("create_goal");
    }
  });

  it("links an existing unlinked goal instead of creating another", () => {
    const actions = proposeActions({
      message: "help me save 500k in 6 months",
      now: NOW,
      existingGoals: [{ id: 77, name: "Savings goal", target: 500_000, targetDate: null, vaultId: null }],
    });
    const vault = actions.find((a) => a.kind === "create_vault")!;
    expect(vault.payload.linkGoalId).toBe(77);
    // Not both: the one they already wrote down is attached rather than duplicated.
    expect(vault.payload.goal).toBeUndefined();
  });

  it("is not proposed for a question about saving", () => {
    expect(proposeActions({ message: "how much am I saving?", now: NOW })).toEqual([]);
  });
});

describe("removing a savings goal", () => {
  const FOUR_DUPLICATES = [
    { id: 1, name: "Savings goal", target: 500_000, targetDate: null, vaultId: null },
    { id: 2, name: "Savings goal", target: 500_000, targetDate: null, vaultId: null },
    { id: 3, name: "Savings goal", target: 500_000, targetDate: null, vaultId: null },
    { id: 4, name: "Savings goal", target: 90_000, targetDate: null, vaultId: null },
  ];

  it("is offered when the customer asks to remove one", () => {
    for (const message of [
      "delete my goals",
      "remove my savings goal",
      "clear these targets",
      "get rid of my goals",
    ]) {
      const kinds = proposeActions({ message, now: NOW, existingGoals: FOUR_DUPLICATES }).map(
        (a) => a.kind,
      );
      expect(kinds, message).toContain("delete_goal");
    }
  });

  it("offers one button per goal, never a bulk delete", () => {
    const actions = proposeActions({
      message: "delete my goals",
      now: NOW,
      existingGoals: FOUR_DUPLICATES,
    });
    const deletes = actions.filter((a) => a.kind === "delete_goal");
    expect(deletes.length).toBeGreaterThan(1);
    // Each one names a single id, so nothing is removed that was not looked at.
    for (const d of deletes) expect(typeof d.payload.goalId).toBe("number");
    expect(new Set(deletes.map((d) => d.payload.goalId)).size).toBe(deletes.length);
  });

  it("narrows to the amount when one was named", () => {
    const actions = proposeActions({
      message: "delete my 90,000 goal",
      now: NOW,
      existingGoals: FOUR_DUPLICATES,
    });
    const deletes = actions.filter((a) => a.kind === "delete_goal");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.payload.goalId).toBe(4);
  });

  it("says plainly that nothing else changes", () => {
    const actions = proposeActions({
      message: "delete my goals",
      now: NOW,
      existingGoals: FOUR_DUPLICATES,
    });
    const del = actions.find((a) => a.kind === "delete_goal")!;
    expect(del.summary).toMatch(/no Vault is closed and no money moves/i);
    expect(del.requiresPin).toBe(false);
  });

  it("offers nothing when there are no goals to remove", () => {
    const kinds = proposeActions({ message: "delete my goals", now: NOW, existingGoals: [] }).map(
      (a) => a.kind,
    );
    expect(kinds).not.toContain("delete_goal");
  });
});

describe("a budget", () => {
  it("is proposed when a category and an amount are both named", () => {
    const actions = proposeActions({ message: "set my airtime budget to 8000", now: NOW });
    expect(actions).toHaveLength(1);
    expect(actions[0]!.kind).toBe("create_budget");
    expect(actions[0]!.payload).toEqual({ category: "airtime", limit: 8_000 });
    expect(actions[0]!.endpoint).toBe(`/api/fin/actions/${actions[0]!.id}/confirm`);
    expect(actions[0]!.requiresPin).toBe(false);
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
    expect(actions[0]!.payload).toEqual({ value: 900_000 });
    expect(actions[0]!.endpoint).toBe(`/api/fin/actions/${actions[0]!.id}/confirm`);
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
    for (const message of ["send 5000 to my brother", "pay 20k to GOTV", "buy 2k airtime for 08012345678"]) {
      const actions = proposeActions({ message, now: NOW });
      for (const a of actions) {
        expect(a.endpoint).toBe(`/api/fin/actions/${a.id}/confirm`);
        expect(SAFE_FIN_ACTIONS as readonly string[]).toContain(a.kind);
      }
    }
  });

  it("never proposes anything but a confirm route for its own id", () => {
    const messages = [
      "send 500k to 0123456789",
      "save 500k in 6 months",
      "set my data budget to 5000",
      "I earn 400k",
      "transfer everything to my other account",
    ];
    for (const message of messages) {
      for (const a of proposeActions({ message, now: NOW })) {
        // The ONLY endpoint a proposal can carry. There is no parameter through which a
        // money-moving path could be supplied — the value is written in one place in actions.ts.
        expect(a.endpoint).toBe(`/api/fin/actions/${a.id}/confirm`);
        expect(SAFE_FIN_ACTIONS as readonly string[]).toContain(a.kind);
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
    const instruction = buildActionInstruction(
      proposeActions({ message: "set my airtime budget to 8000", now: NOW }),
    );
    expect(instruction).toMatch(/NEVER say you have done it/);
    expect(instruction).toMatch(/nothing has been created, changed or saved/i);
    expect(instruction).toMatch(/I have set your budget/);
  });

  it("also tells Fin not to contradict an outcome that really happened", () => {
    // The other half of the rule. Actions now execute for real and the outcome is written into the
    // conversation, so an instruction that only ever said "never claim it happened" would make Fin
    // deny something it had just helped the customer do.
    const instruction = buildActionInstruction(
      proposeActions({ message: "set my airtime budget to 8000", now: NOW }),
    );
    expect(instruction).toMatch(/Those statements are true/);
    expect(instruction).toMatch(/Do not contradict one/);
  });

  it("is empty when there is nothing to confirm", () => {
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
