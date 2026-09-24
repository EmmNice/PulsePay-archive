import { describe, it, expect } from "vitest";

import { buildFinancialContext } from "../../ai/finContext.js";
import { buildFinSystemPrompt } from "../../ai/prompts/fin.js";
import { upcomingCommitments } from "../recurring.js";

const DAY = 86_400_000;
const NOW = new Date("2026-08-20T12:00:00Z");

function spend(daysAgo: number, amount: number, type: string, note?: string, counterparty?: string) {
  return {
    amount,
    type,
    direction: "DEBIT",
    status: "completed",
    createdAt: new Date(NOW.getTime() - daysAgo * DAY),
    note: note ?? null,
    counterparty: counterparty ?? null,
  };
}

const ORDINARY = [
  ...Array.from({ length: 22 }, (_, i) =>
    spend(i + 1, 2_000, "airtime", "Airtime top-up (MTN) for 08012345678"),
  ),
  spend(5, 52_000, "bank_transfer", "Bank transfer to ADAEZE OKONKWO (0123456789) — rent", "ADAEZE OKONKWO · GTBank"),
  {
    amount: 500_000,
    type: "transfer_in",
    direction: "CREDIT",
    status: "completed",
    createdAt: new Date(NOW.getTime() - 25 * DAY),
    note: null,
    counterparty: "EMPLOYER LTD",
  },
];

const COMMITMENTS = upcomingCommitments(
  [
    { name: "Netflix", amount: "6500", frequency: "monthly", nextPaymentDate: new Date(NOW.getTime() + 4 * DAY), status: "ACTIVE" },
  ],
  NOW,
);

function withPlanning() {
  return buildFinancialContext({
    balance: 250_000,
    periodLabel: "August to date",
    transactions: ORDINARY,
    now: NOW,
    commitments: COMMITMENTS,
    vaultBalance: 80_000,
  });
}

function withoutPlanning() {
  return buildFinancialContext({
    balance: 250_000,
    periodLabel: "August to date",
    transactions: ORDINARY,
    now: NOW,
  });
}

describe("a caller that did not look up the planning data gets none of it", () => {
  it("omits the keys entirely rather than sending empty ones", () => {
    const ctx = withoutPlanning();
    expect(ctx.commitments).toBeUndefined();
    expect(ctx.recurring).toBeUndefined();
    expect(ctx.cashFlow).toBeUndefined();
    expect(ctx.health).toBeUndefined();
  });

  it("renders no planning sections at all in that case", () => {
    const prompt = buildFinSystemPrompt(withoutPlanning());
    expect(prompt).not.toContain("SCHEDULED PAYMENTS");
    expect(prompt).not.toContain("PATTERNS IN THE LEDGER");
    expect(prompt).not.toContain("FINANCIAL HEALTH INDICATOR");
  });

  it("still answers everything it answered before the planning layer existed", () => {
    const prompt = buildFinSystemPrompt(withoutPlanning());
    expect(prompt).toContain("THIS CUSTOMER'S RECORDS");
    expect(prompt).toContain("SPENDING BY PERIOD");
    expect(prompt).toContain("RECENT TRANSACTIONS");
  });
});

describe("scheduled payments are presented as facts", () => {
  const prompt = buildFinSystemPrompt(withPlanning());

  it("names them and says they may be stated as due", () => {
    expect(prompt).toContain("SCHEDULED PAYMENTS");
    expect(prompt).toContain("Netflix");
    expect(prompt).toMatch(/commitments, not estimates/i);
  });

  it("gives the amount and when it falls", () => {
    expect(prompt).toContain("₦6,500.00");
    expect(prompt).toMatch(/in 4 days/);
  });
});

describe("inferred patterns are presented as observations", () => {
  const prompt = buildFinSystemPrompt(withPlanning());

  it("forbids calling them bills, in the block where they appear", () => {
    const at = prompt.indexOf("PATTERNS IN THE LEDGER");
    expect(at).toBeGreaterThan(0);
    const block = prompt.slice(at, at + 900);
    expect(block).toMatch(/OBSERVATIONS, not bills/);
    expect(block).toMatch(/NEVER call them bills/);
    expect(block).toMatch(/never add them into a total of what is owed/);
  });

  it("detects the repeated airtime top-ups as a pattern", () => {
    const ctx = withPlanning();
    expect(ctx.recurring!.some((r) => r.payee === "MTN")).toBe(true);
  });

  it("says outright when nothing repeats, so the model cannot speculate", () => {
    const ctx = buildFinancialContext({
      balance: 1_000,
      periodLabel: "p",
      transactions: [spend(1, 500, "airtime", "Airtime top-up (MTN) for 080")],
      now: NOW,
      commitments: [],
    });
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toMatch(/No repeating payments detected\. Do not speculate/);
  });
});

describe("cash flow refuses to project without a measured rate", () => {
  it("gives a projection when the rate is measurable", () => {
    const ctx = withPlanning();
    expect(ctx.cashFlow!.dailyRunRate).not.toBeNull();
    expect(ctx.cashFlow!.projectedMonthEnd).not.toBeNull();
    expect(buildFinSystemPrompt(ctx)).toMatch(/Projected balance at month end/);
  });

  it("tells the model to refuse rather than estimate when it is not", () => {
    const ctx = buildFinancialContext({
      balance: 250_000,
      periodLabel: "p",
      transactions: [spend(2, 1_000, "airtime", "Airtime top-up (MTN) for 080")],
      now: NOW,
      commitments: [],
    });
    expect(ctx.cashFlow!.dailyRunRate).toBeNull();
    expect(ctx.cashFlow!.projectedMonthEnd).toBeNull();
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toMatch(/NOT MEASURABLE/);
    expect(prompt).toMatch(/Do not estimate one/);
    expect(prompt).toMatch(/days of spending history/);
    expect(prompt).not.toMatch(/Projected balance at month end/);
  });
});

describe("the health indicator carries its disclosure into the prompt", () => {
  const prompt = buildFinSystemPrompt(withPlanning());

  it("states that it is not a credit score, next to the figure", () => {
    const at = prompt.indexOf("FINANCIAL HEALTH INDICATOR");
    expect(at).toBeGreaterThan(0);
    const block = prompt.slice(at, at + 1600);
    expect(block).toMatch(/not a credit score/i);
    expect(block).toMatch(/NEVER call it a credit score/);
  });

  it("forbids giving the overall number on its own", () => {
    expect(prompt).toMatch(/Do not give the overall number on its own/);
  });

  it("carries each dimension's own explanation, not just its score", () => {
    const ctx = withPlanning();
    expect(ctx.health!.dimensions.length).toBeGreaterThan(0);
    for (const d of ctx.health!.dimensions) {
      expect(prompt).toContain(d.label);
      expect(prompt).toContain(d.explanation);
    }
  });

  it("measures against a COMPLETE month, never a part-finished one", () => {
    const ctx = withPlanning();
    const lastMonth = ctx.periods.find((p) => p.label.startsWith("last month"))!;
    expect(lastMonth.complete).toBe(true);
    const buffer = ctx.health!.dimensions.find((d) => d.label.includes("balance would last"));
    expect(buffer).toBeDefined();
  });
});

describe("the vault balance is counted as money the customer has", () => {
  it("scores the buffer higher when money is set aside", () => {
    const base = {
      balance: 2_000,
      periodLabel: "p",
      transactions: ORDINARY,
      now: NOW,
      commitments: COMMITMENTS,
    };
    const withoutVault = buildFinancialContext({ ...base, vaultBalance: 0 });
    const withVault = buildFinancialContext({ ...base, vaultBalance: 400_000 });

    const buffer = (c: typeof withVault) =>
      c.health!.dimensions.find((d) => d.label.includes("balance would last"))!.score;
    expect(buffer(withVault)).toBeGreaterThan(buffer(withoutVault));
  });
});

describe("the prompt tells Fin to say the label, never the column name", () => {
  const prompt = buildFinSystemPrompt(withPlanning());

  it("gives the instruction with a worked example", () => {
    expect(prompt).toMatch(/Say Cable TV, not cable/);
    expect(prompt).toMatch(/Say Fees and charges, not utility_convenience_fee/);
  });

  it("renders the categories themselves as labels", () => {
    expect(prompt).toContain("Airtime:");
    expect(prompt).toContain("Transfers:");
  });

  it("names who the money went to", () => {
    expect(prompt).toContain("Spending by who it went to");
    expect(prompt).toContain("MTN");
    expect(prompt).toContain("ADAEZE OKONKWO");
  });

  it("still never carries the recipient's account number", () => {
    const ctx = withPlanning();
    expect(JSON.stringify(ctx.spendingByMerchant)).not.toContain("0123456789");
    expect(ctx.spendingByMerchant.some((m) => /\d{4,}/.test(m.name))).toBe(false);
  });

  it("admits what it cannot see", () => {
    expect(prompt).toMatch(/Card spending is not in this data/);
    expect(prompt).toMatch(/Never present a funding amount as card spending/);
  });
});

describe("things only visible in the rendered prompt", () => {
  it("puts the minus sign before the currency symbol", () => {
    const ctx = buildFinancialContext({
      balance: 0,
      periodLabel: "p",
      transactions: [spend(1, 38_500, "airtime", "Airtime top-up (MTN) for 080")],
      now: NOW,
    });
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("-₦38,500.00");
    expect(prompt).not.toContain("₦-38,500.00");
  });

  it("says which way the largest transaction went", () => {
    const ctx = withPlanning();
    const line = buildFinSystemPrompt(ctx)
      .split("\n")
      .find((l) => l.startsWith("Largest Transaction"))!;
    expect(line).toMatch(/received|spent/);
  });

  it("does not say the direction twice when the label already carries it", () => {
    const ctx = withPlanning();
    const line = buildFinSystemPrompt(ctx)
      .split("\n")
      .find((l) => l.startsWith("Largest Transaction"))!;
    expect(line).not.toMatch(/money in \(Money in\)/i);
  });

  it("describes an irregular rhythm with the gap it measured", () => {
    const ctx = withPlanning();
    const airtime = ctx.recurring!.find((r) => r.categoryLabel === "Airtime");
    expect(airtime).toBeDefined();
    if (airtime!.cadence === "irregular") {
      expect(buildFinSystemPrompt(ctx)).toMatch(/roughly every \d+ days/);
    }
  });

  it("projects from the all-in rate, not the trimmed one", () => {
    const ctx = withPlanning();
    const cf = ctx.cashFlow!;

    const spends = ORDINARY.filter((t) => t.direction === "DEBIT");
    const total = spends.reduce((s, t) => s + Number(t.amount), 0);
    const earliest = spends.reduce((a, b) => (a.createdAt < b.createdAt ? a : b)).createdAt;
    const days = Math.round((NOW.getTime() - earliest.getTime()) / DAY);

    expect(cf.dailyRunRate).toBeCloseTo(total / days, 4);
    expect(ctx.totalExpenses).toBe(total);
  });
});
