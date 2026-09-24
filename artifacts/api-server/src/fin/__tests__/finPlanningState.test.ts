import { describe, it, expect } from "vitest";

import { buildFinancialContext } from "../../ai/finContext.js";
import { buildFinSystemPrompt } from "../../ai/prompts/fin.js";
import type { BudgetProgress } from "../budgets.js";
import type { GoalProgress } from "../goals.js";
import type { MemoryEntry } from "../memory.js";

const NOW = new Date("2026-08-20T12:00:00Z");
const DAY = 86_400_000;

const TXS = Array.from({ length: 20 }, (_, i) => ({
  amount: 1_500,
  type: "airtime",
  direction: "DEBIT",
  status: "completed",
  createdAt: new Date(NOW.getTime() - (i + 1) * DAY),
  note: "Airtime top-up (MTN) for 08012345678",
}));

function ctx(extra: {
  budgets?: BudgetProgress[];
  goals?: GoalProgress[];
  memory?: MemoryEntry[];
}) {
  return buildFinancialContext({
    balance: 120_000,
    periodLabel: "August to date",
    transactions: TXS,
    now: NOW,
    ...extra,
  });
}

function budget(over: Partial<BudgetProgress> = {}): BudgetProgress {
  return {
    id: 1,
    category: "airtime",
    label: "Airtime",
    limit: 20_000,
    spent: 12_000,
    remaining: 8_000,
    share: 0.6,
    state: "under",
    daysLeftInMonth: 11,
    ...over,
  };
}

function goal(over: Partial<GoalProgress> = {}): GoalProgress {
  return {
    id: 1,
    name: "Rent 2027",
    target: 1_000_000,
    targetDate: "2027-07-01",
    vaultId: 4,
    achievedAt: null,
    saved: 250_000,
    remaining: 750_000,
    share: 0.25,
    linkBroken: false,
    monthsRemaining: 10,
    plan: {
      target: 1_000_000,
      alreadySaved: 250_000,
      remaining: 750_000,
      months: 10,
      perMonth: 75_000,
      perWeek: 17_307,
      perDay: 2_465,
      fitsCurrentSurplus: true,
      monthlySurplus: 90_000,
      shortfallPerMonth: 0,
    },
    ...over,
  };
}

describe("absent is not the same as empty", () => {
  it("renders no planning-state blocks when the caller looked nothing up", () => {
    const prompt = buildFinSystemPrompt(ctx({}));
    expect(prompt).not.toContain("## BUDGETS");
    expect(prompt).not.toContain("## SAVINGS GOALS");
    expect(prompt).not.toContain("WHAT THE CUSTOMER HAS TOLD YOU");
  });

  it("says outright that there are none when the lookup happened and found nothing", () => {
    const prompt = buildFinSystemPrompt(ctx({ budgets: [], goals: [] }));
    expect(prompt).toMatch(/has not set any budgets/);
    expect(prompt).toMatch(/no goals set/);
    expect(prompt).toMatch(/do not claim a budget exists/);
    expect(prompt).toMatch(/do not claim a goal exists/);
  });
});

describe("budgets are stated as fact", () => {
  it("gives the limit, the spend and what is left", () => {
    const prompt = buildFinSystemPrompt(ctx({ budgets: [budget()] }));
    expect(prompt).toContain("Airtime: ₦12,000.00 spent of ₦20,000.00 (60%)");
    expect(prompt).toContain("₦8,000.00 left");
  });

  it("says by how much an exceeded budget was exceeded", () => {
    const prompt = buildFinSystemPrompt(
      ctx({ budgets: [budget({ spent: 26_500, remaining: -6_500, share: 1.325, state: "over" })] }),
    );
    expect(prompt).toContain("OVER by ₦6,500.00");
    expect(prompt).not.toContain("OVER by -₦");
  });

  it("tells Fin to state it plainly and not to scold", () => {
    const prompt = buildFinSystemPrompt(ctx({ budgets: [budget()] }));
    expect(prompt).toMatch(/state plainly that a budget has been exceeded/);
    expect(prompt).toMatch(/Do not soften it and do not scold/);
  });

  it("says how long the remaining money has to last", () => {
    const prompt = buildFinSystemPrompt(ctx({ budgets: [budget({ daysLeftInMonth: 11 })] }));
    expect(prompt).toContain("11 days left in the month");
  });
});

describe("a goal with nothing tracking it", () => {
  it("must not be describable as having saved nothing", () => {
    const prompt = buildFinSystemPrompt(
      ctx({ goals: [goal({ vaultId: null, saved: null, remaining: null, share: null })] }),
    );
    expect(prompt).toMatch(/NOTHING IS TRACKING THIS GOAL/);
    expect(prompt).toMatch(/never say they have saved nothing or have made no progress/);
    expect(prompt).not.toMatch(/₦0\.00 set aside/);
  });

  it("still costs the goal out, because the arithmetic is valid either way", () => {
    const prompt = buildFinSystemPrompt(
      ctx({ goals: [goal({ vaultId: null, saved: null, remaining: null, share: null })] }),
    );
    expect(prompt).toMatch(/needs ₦75,000\.00 a month/);
  });

  it("says so, and suggests a Vault, when the linked pot has gone", () => {
    const prompt = buildFinSystemPrompt(
      ctx({ goals: [goal({ saved: null, remaining: null, share: null, linkBroken: true })] }),
    );
    expect(prompt).toMatch(/no longer exists/);
    expect(prompt).toMatch(/suggest linking it to a Vault/);
  });
});

describe("a goal that is being tracked", () => {
  it("reports progress from the vault", () => {
    const prompt = buildFinSystemPrompt(ctx({ goals: [goal()] }));
    expect(prompt).toContain("₦250,000.00 set aside so far");
  });

  it("labels achievability as an estimate, never a promise", () => {
    const prompt = buildFinSystemPrompt(ctx({ goals: [goal()] }));
    expect(prompt).toMatch(/Their recent surplus covers that/);
    expect(prompt).toMatch(/is an ESTIMATE from recent activity/);
    expect(prompt).toMatch(/never promise a goal will be met/);
  });

  it("quantifies the gap when the surplus does not cover it", () => {
    const prompt = buildFinSystemPrompt(
      ctx({
        goals: [
          goal({
            plan: { ...goal().plan!, fitsCurrentSurplus: false, shortfallPerMonth: 20_000 },
          }),
        ],
      }),
    );
    expect(prompt).toContain("₦20,000.00 a month more than their recent surplus");
  });

  it("says nothing about affordability when no surplus was measured", () => {
    const prompt = buildFinSystemPrompt(
      ctx({
        goals: [
          goal({
            plan: { ...goal().plan!, fitsCurrentSurplus: null, shortfallPerMonth: null },
          }),
        ],
      }),
    );
    expect(prompt).toMatch(/Whether that is affordable has not been measured/);
  });

  it("marks a reached goal as reached and stops costing it", () => {
    const prompt = buildFinSystemPrompt(
      ctx({ goals: [goal({ achievedAt: new Date().toISOString(), saved: 1_000_000 })] }),
    );
    expect(prompt).toMatch(/Rent 2027: ₦1,000,000\.00 by 2027-07-01\. REACHED\./);
  });
});

describe("what the customer told us is held apart from what we know", () => {
  const memory: MemoryEntry[] = [
    { kind: "monthly_income", label: "Monthly income", value: 800_000, updatedAt: NOW.toISOString() },
    { kind: "priority", label: "What you are working towards", value: "school fees in 2027", updatedAt: NOW.toISOString() },
  ];

  it("marks it unverified in the block where it appears", () => {
    const prompt = buildFinSystemPrompt(ctx({ memory }));
    expect(prompt).toMatch(/their words, not our records/);
    expect(prompt).toMatch(/These are UNVERIFIED/);
  });

  it("tells Fin to attribute the figure when it uses one", () => {
    const prompt = buildFinSystemPrompt(ctx({ memory }));
    expect(prompt).toMatch(/based on the ₦X income you told me/);
  });

  it("tells Fin to give both figures rather than choosing, when they conflict", () => {
    const prompt = buildFinSystemPrompt(ctx({ memory }));
    expect(prompt).toMatch(/say both figures rather than choosing one/);
  });

  it("writes a remembered amount in full, with separators", () => {
    const prompt = buildFinSystemPrompt(ctx({ memory }));
    expect(prompt).toContain("Monthly income: ₦800,000.00");
    expect(prompt).not.toContain("Monthly income: 800000");
  });

  it("renders nothing at all when the customer has told Fin nothing", () => {
    const prompt = buildFinSystemPrompt(ctx({ memory: [] }));
    expect(prompt).not.toContain("WHAT THE CUSTOMER HAS TOLD YOU");
  });
});

describe("stated income beats wallet inflow where the two disagree", () => {
  it("uses the stated figure for the health ratio", () => {
    const withCommitments = { commitments: [], vaultBalance: 0 };
    const walletOnly = buildFinancialContext({
      balance: 120_000, periodLabel: "p", transactions: TXS, now: NOW, ...withCommitments,
    });
    const stated = buildFinancialContext({
      balance: 120_000, periodLabel: "p", transactions: TXS, now: NOW, ...withCommitments,
      memory: [
        { kind: "monthly_income", label: "Monthly income", value: 900_000, updatedAt: NOW.toISOString() },
      ],
    });

    const ratioOf = (c: typeof stated) =>
      c.health!.dimensions.find((d) => d.label === "Spending against income");
    expect(ratioOf(walletOnly)).toBeUndefined();
    expect(ratioOf(stated)).toBeDefined();
    expect(ratioOf(stated)!.explanation).toContain("₦900,000.00");
  });
});

describe("a shortfall of zero is not a shortfall", () => {
  it("does not say a goal costs ₦0.00 a month more than the surplus", () => {
    const prompt = buildFinSystemPrompt(
      ctx({
        goals: [
          goal({
            plan: { ...goal().plan!, fitsCurrentSurplus: false, shortfallPerMonth: 0 },
          }),
        ],
      }),
    );
    expect(prompt).not.toContain("₦0.00 a month more");
    expect(prompt).toMatch(/Their recent surplus covers that/);
  });
});
