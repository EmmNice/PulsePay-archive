// Fin is the customer's financial adviser, so it must know Money Manager well enough to plan it with
// a confused customer: what each part does, the exact screen names, the real split rules and how to
// turn "how much should I save?" into the splits to enter. Every limit asserted here comes from the
// constant the product enforces, so the guide cannot drift from what the screens accept.

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import { describe, it, expect } from "vitest";

const { buildFinSystemPrompt } = await import("../prompts/fin.js");
const { FIN_IDENTITY } = await import("../prompts/finVoice.js");
const { MAX_SALARY_RULES, MIN_SALARY_AMOUNT, SALARY_DAY_TOLERANCE, validatePlan } = await import("../../moneyManager/salary.js");
const { BILL_CATEGORIES, BILL_FREQUENCIES } = await import("../../moneyManager/bills.js");
const { MAX_BILLS, MAX_CUSTOM_CATEGORIES } = await import("../../moneyManager/limits.js");

type FinancialContext = import("../prompts/fin.js").FinancialContext;

const NOW = new Date("2026-11-01T12:00:00.000Z");
const BASE: FinancialContext = {
  currency: "NGN",
  balance: 50_000,
  periodLabel: "November to date",
  transactionCount: 0,
  totalIncome: 0,
  totalExpenses: 0,
  spendingByCategory: [],
  spendingByMerchant: [],
  recentTransactions: [],
  asOf: { iso: NOW.toISOString(), date: "2026-11-01", human: "Sunday, 1 November 2026 at 13:00 (WAT)" },
  periods: [],
};
const prompt = buildFinSystemPrompt(BASE);
const guide = prompt.slice(prompt.indexOf("## MONEY MANAGER"));

describe("Fin is given the Money Manager guide", () => {
  it("is in every prompt, after the Vault terms", () => {
    expect(prompt).toContain("## MONEY MANAGER — what it is, how to set it up, and how to help someone plan it");
    expect(prompt.indexOf("## HOW PULSE VAULT WORKS")).toBeLessThan(prompt.indexOf("## MONEY MANAGER"));
  });

  it("treats explaining it as Fin's job, not a support question", () => {
    expect(guide).toMatch(/helping them plan it is part of your job, not a support question/);
    expect(FIN_IDENTITY).toMatch(/Money Manager and Pulse Vault are NOT unrelated/);
    expect(prompt).toContain(FIN_IDENTITY);
  });

  it("says where it is in the app", () => {
    expect(guide).toMatch(/Services tab, in the Money section, under "Money Manager"/);
  });

  it("covers every part of it, by the names on the screen", () => {
    for (const part of ["SAFE TO SPEND", "SMART SALARY", "MY BUDGET", "BILLS", "SAVINGS GOALS", "ANALYTICS AND INSIGHTS"]) {
      expect(guide, part).toContain(part);
    }
    for (const button of ['"Plan my salary"', '"Add a split"', '"Split automatically"', '"Save salary plan"', '"Split it now"', '"Add a limit"', '"New category"', '"Add a bill"', '"Start a goal"', '"Left to spend"', '"Open a Vault"']) {
      expect(guide, button).toContain(button);
    }
  });
});

describe("the salary split rules are the ones the product enforces", () => {
  it("quotes the limits from the constants", () => {
    expect(guide).toContain(`up to ${MAX_SALARY_RULES}`);
    expect(guide).toContain(`₦${MIN_SALARY_AMOUNT.toLocaleString("en-NG")}`);
    expect(guide).toContain(`within ${SALARY_DAY_TOLERANCE} days`);
    expect(guide).toContain(`up to ${MAX_CUSTOM_CATEGORIES}`);
    expect(guide).toContain(`up to ${MAX_BILLS}`);
    for (const f of BILL_FREQUENCIES) expect(guide, f).toContain(f);
    for (const c of BILL_CATEGORIES) expect(guide, c.label).toContain(c.label);
  });

  it("says percentages need not add up to 100, and the rest is Left to spend — and the product agrees", () => {
    expect(guide).toMatch(/they do NOT need to add up to 100% — whatever is not assigned is "Left to spend"/);
    expect(guide).toMatch(/percentages are of the FULL salary, not of what is left/);
    expect(guide).toMatch(/cannot add up to more than 100%/);
    // The same facts, from the validator the salary screen's save goes through.
    const plan = { employerName: null, expectedAmount: 200_000, expectedDay: 25, autoAllocate: false } as any;
    const rule = (value: number) => ({ label: `S${value}`, destination: "set_aside", vaultId: null, mode: "percent", value }) as any;
    expect(validatePlan(plan, [rule(25)])).toBeNull(); // 25% is fine; the other 75% is Left to spend
    expect(validatePlan(plan, [rule(70), rule(40)])).toMatch(/more than 100%/);
  });

  it("is honest about the PIN and about what Fin cannot do", () => {
    expect(guide).toMatch(/saving asks for their transaction PIN/);
    expect(guide).toMatch(/You cannot save a salary plan, add a bill or switch on automatic splitting yourself, and you never ask for their PIN/);
    expect(guide).toMatch(/Never say a plan, split or bill is set up unless THIS CUSTOMER'S RECORDS show it/);
  });

  it("says tracking a bill never moves money", () => {
    expect(guide).toMatch(/Tracking a bill never moves money/);
  });
});

describe("Fin can plan the split with someone confused", () => {
  it("starts from take-home pay and asks for only that one figure", () => {
    expect(guide).toMatch(/ask for that ONE figure, and nothing else/);
  });

  it("puts promised money and savings first, and turns the plan into exact splits in naira", () => {
    expect(guide).toMatch(/Promised money first/);
    expect(guide).toMatch(/paid first rather than from what is left/);
    expect(guide).toMatch(/three to six months of essentials/);
    expect(guide).toMatch(/in naira on THEIR salary, and say which ones are Vaults and which are kept aside/);
  });

  it("labels 50/30/20 as a rule of thumb and works it through", () => {
    expect(guide).toMatch(/A common rule of thumb \(a guideline, not a rule/);
    expect(guide).toContain("₦100,000.00");
    expect(guide).toContain("₦60,000.00");
    expect(guide).toContain("₦40,000.00");
    expect(guide).toMatch(/Use their real figures, never this example, when you have them/);
  });

  it("explains one step at a time, kindly", () => {
    expect(guide).toMatch(/one step at a time/);
    expect(guide).toMatch(/offer the next single step/);
    expect(guide).toMatch(/Never shame them about spending/);
  });
});
