import { describe, it, expect } from "vitest";

import {
  dayDistance,
  detectSalaryCandidates,
  isSalaryCredit,
  nextPayday,
  upcomingPayday,
  payerMatches,
  pickSalaryCredit,
  planSplits,
  validatePlan,
  type SalaryRule,
} from "../salary";
import { advanceDueDate, billState, dueDatesUntil, findMatchingPayment, reminderDue, validateBill } from "../bills";
import { autoFundRuns, computeSafeToSpend } from "../safeToSpend";

const rule = (over: Partial<SalaryRule> & Pick<SalaryRule, "mode" | "value">): SalaryRule => ({
  id: over.id ?? 1,
  label: over.label ?? "Savings",
  destination: over.destination ?? "vault",
  vaultId: over.vaultId ?? 7,
  position: over.position ?? 0,
  ...over,
});

/** A Lagos wall-clock time as a Date (Lagos is UTC+1 all year). */
const lagos = (iso: string) => new Date(Date.parse(`${iso}+01:00`));

describe("splitting a salary", () => {
  it("takes percentages of the whole salary and fixed amounts as stated", () => {
    const plan = planSplits(250_000, [
      rule({ id: 1, label: "Savings", mode: "percent", value: 20, position: 0 }),
      rule({ id: 2, label: "Rent", destination: "set_aside", vaultId: null, mode: "fixed", value: 80_000, position: 1 }),
    ]);
    expect(plan.splits.map((s) => s.amount)).toEqual([50_000, 80_000]);
    expect(plan.remaining).toBe(120_000);
    expect(plan.splits.every((s) => !s.reduced)).toBe(true);
  });

  it("never splits out more than the salary, and says which rule got less", () => {
    const plan = planSplits(100_000, [
      rule({ id: 1, mode: "fixed", value: 70_000, position: 0 }),
      rule({ id: 2, mode: "fixed", value: 50_000, position: 1 }),
    ]);
    expect(plan.splits.map((s) => s.amount)).toEqual([70_000, 30_000]);
    expect(plan.splits[1]!.reduced).toBe(true);
    expect(plan.remaining).toBe(0);
  });

  it("works in kobo, so the parts always add back to the salary exactly", () => {
    const salary = 123_456.79;
    const plan = planSplits(salary, [
      rule({ id: 1, mode: "percent", value: 33.33, position: 0 }),
      rule({ id: 2, mode: "percent", value: 33.33, position: 1 }),
      rule({ id: 3, mode: "percent", value: 12.5, position: 2 }),
    ]);
    const total = plan.splits.reduce((s, x) => s + Math.round(x.amount * 100), 0) + Math.round(plan.remaining * 100);
    expect(total).toBe(Math.round(salary * 100));
    for (const s of plan.splits) expect(Number.isInteger(Math.round(s.amount * 100))).toBe(true);
  });

  it("follows the order the customer set", () => {
    const plan = planSplits(10_000, [
      rule({ id: 9, label: "Second", mode: "fixed", value: 8_000, position: 1 }),
      rule({ id: 4, label: "First", mode: "fixed", value: 8_000, position: 0 }),
    ]);
    expect(plan.splits.map((s) => [s.label, s.amount])).toEqual([["First", 8_000], ["Second", 2_000]]);
  });
});

describe("checking a salary plan before it is saved", () => {
  const base = { employerName: "Acme", expectedAmount: 200_000, expectedDay: 25 };
  it("accepts a sensible plan", () => {
    expect(validatePlan(base, [{ label: "Savings", destination: "vault", vaultId: 3, mode: "percent", value: 20 }])).toBeNull();
  });
  it("refuses percentages over 100% in total", () => {
    expect(
      validatePlan(base, [
        { label: "A", destination: "set_aside", vaultId: null, mode: "percent", value: 60 },
        { label: "B", destination: "set_aside", vaultId: null, mode: "percent", value: 50 },
      ]),
    ).toMatch(/more than 100%/);
  });
  it("refuses splits that add up to more than the salary", () => {
    expect(
      validatePlan(base, [
        { label: "A", destination: "set_aside", vaultId: null, mode: "percent", value: 50 },
        { label: "Rent", destination: "set_aside", vaultId: null, mode: "fixed", value: 150_000 },
      ]),
    ).toMatch(/more than your salary/);
  });
  it("needs a Vault for a Vault split, a day of the month and a real amount", () => {
    expect(validatePlan(base, [{ label: "S", destination: "vault", vaultId: null, mode: "percent", value: 10 }])).toMatch(/Vault/);
    expect(validatePlan({ ...base, expectedDay: 0 }, [])).toMatch(/day of the month/);
    expect(validatePlan({ ...base, expectedAmount: 50 }, [])).toMatch(/usual salary/);
  });
});

describe("recognising a salary", () => {
  const plan = { employerName: "Acme Nigeria Ltd", expectedAmount: 300_000, expectedDay: 25 };
  const credit = (iso: string, amount: number, payer: string | null = "ACME NIGERIA LIMITED") => ({
    transactionId: 1,
    amount,
    receivedAt: lagos(iso),
    payerName: payer,
  });

  it("matches the employer name however the bank spells it", () => {
    expect(payerMatches("Acme Nigeria Ltd", "ACME NIG. LIMITED/SALARY OCT")).toBe(true);
    expect(payerMatches("Acme", "Zenith Payroll")).toBe(false);
    expect(payerMatches(null, "anyone")).toBe(true);
  });

  it("accepts the right payer, near the day, for about the right amount", () => {
    expect(isSalaryCredit(plan, credit("2026-10-24T10:00:00", 298_500))).toBe(true);
    expect(isSalaryCredit(plan, credit("2026-10-29T10:00:00", 300_000))).toBe(true);
    expect(isSalaryCredit(plan, credit("2026-10-10T10:00:00", 300_000))).toBe(false);
    expect(isSalaryCredit(plan, credit("2026-10-25T10:00:00", 150_000))).toBe(false);
    expect(isSalaryCredit(plan, credit("2026-10-25T10:00:00", 300_000, "Mum"))).toBe(false);
  });

  it("handles a payday at the turn of the month", () => {
    expect(dayDistance(1, 30, 31)).toBe(2);
    const endOfMonth = { employerName: null, expectedAmount: 100_000, expectedDay: 31 };
    expect(isSalaryCredit(endOfMonth, credit("2026-02-28T09:00:00", 100_000, null))).toBe(true);
    expect(isSalaryCredit(endOfMonth, credit("2026-03-02T09:00:00", 100_000, null))).toBe(true);
  });

  it("picks the largest matching credit when two arrive", () => {
    const picked = pickSalaryCredit(plan, [
      { ...credit("2026-10-25T08:00:00", 250_000), transactionId: 10 },
      { ...credit("2026-10-25T09:00:00", 310_000), transactionId: 11 },
    ]);
    expect(picked?.transactionId).toBe(11);
  });

  it("suggests a salary from repeated payments by the same payer", () => {
    const rows = [
      credit("2026-08-25T09:00:00", 300_000),
      credit("2026-09-25T09:00:00", 305_000),
      credit("2026-10-24T09:00:00", 300_000),
      credit("2026-10-02T09:00:00", 40_000, "Bisi Ade"),
    ].map((c, i) => ({ ...c, transactionId: i + 1 }));
    const found = detectSalaryCandidates(rows);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ typicalAmount: 300_000, typicalDay: 25, monthsSeen: 3 });
  });

  it("moves on to next month's payday once this month's salary has arrived", () => {
    const today = lagos("2026-10-30T14:00:00");
    expect(upcomingPayday(30, today, null).toISOString()).toBe(lagos("2026-10-30T00:00:00").toISOString());
    expect(upcomingPayday(30, today, lagos("2026-10-30T09:00:00")).toISOString()).toBe(lagos("2026-11-30T00:00:00").toISOString());
    // An early salary (paid on the 27th for the 30th) still counts as this cycle's.
    expect(upcomingPayday(30, lagos("2026-10-28T10:00:00"), lagos("2026-10-27T09:00:00")).toISOString()).toBe(lagos("2026-11-30T00:00:00").toISOString());
  });

  it("knows the next payday, including today and short months", () => {
    expect(nextPayday(25, lagos("2026-10-25T15:00:00")).toISOString()).toBe(lagos("2026-10-25T00:00:00").toISOString());
    expect(nextPayday(25, lagos("2026-10-26T08:00:00")).toISOString()).toBe(lagos("2026-11-25T00:00:00").toISOString());
    expect(nextPayday(31, lagos("2027-02-10T08:00:00")).toISOString()).toBe(lagos("2027-02-28T00:00:00").toISOString());
  });
});

describe("bills", () => {
  it("moves a monthly bill to the same day next month, clamped and then restored", () => {
    expect(advanceDueDate("2027-01-31", "monthly", 31)).toBe("2027-02-28");
    expect(advanceDueDate("2027-02-28", "monthly", 31)).toBe("2027-03-31");
    expect(advanceDueDate("2026-11-15", "quarterly")).toBe("2027-02-15");
    expect(advanceDueDate("2026-11-15", "yearly")).toBe("2027-11-15");
    expect(advanceDueDate("2026-12-29", "weekly")).toBe("2027-01-05");
  });

  it("lists every due date in a window", () => {
    expect(dueDatesUntil({ nextDueDate: "2026-11-03", frequency: "weekly" }, "2026-11-20")).toEqual([
      "2026-11-03",
      "2026-11-10",
      "2026-11-17",
    ]);
  });

  it("knows when a bill is overdue, due or coming up, and when to remind", () => {
    const bill = { nextDueDate: "2026-11-05", remindDays: 2, isActive: true };
    expect(billState(bill, "2026-11-06")).toBe("overdue");
    expect(billState(bill, "2026-11-05")).toBe("due_today");
    expect(billState(bill, "2026-11-03")).toBe("due_soon");
    expect(billState(bill, "2026-10-20")).toBe("upcoming");
    expect(reminderDue(bill, "2026-11-02")).toBe(false);
    expect(reminderDue(bill, "2026-11-03")).toBe(true);
    expect(reminderDue({ ...bill, isActive: false }, "2026-11-04")).toBe(false);
  });

  it("finds the payment that settled a bill, and ignores ones that do not fit", () => {
    const bill = { category: "cable", amount: 15_700, nextDueDate: "2026-11-05", lastPaidAt: null };
    const payments = [
      { id: 1, category: "cable", amount: 15_700, date: "2026-10-01" },
      { id: 2, category: "airtime", amount: 15_700, date: "2026-11-02" },
      { id: 3, category: "cable", amount: 9_000, date: "2026-11-02" },
      { id: 4, category: "cable", amount: 16_200, date: "2026-11-03" },
    ];
    expect(findMatchingPayment(bill, payments)?.id).toBe(4);
    expect(findMatchingPayment({ ...bill, lastPaidAt: "2026-11-04T10:00:00Z" }, payments)).toBeNull();
  });

  it("checks what a customer enters", () => {
    const ok = { name: "Rent", category: "rent", amount: 150_000, frequency: "monthly", nextDueDate: "2026-11-25" };
    expect(validateBill(ok)).toBeNull();
    expect(validateBill({ ...ok, name: "" })).toMatch(/name/);
    expect(validateBill({ ...ok, amount: -1 })).toMatch(/amount/);
    expect(validateBill({ ...ok, frequency: "daily" })).toMatch(/how often/);
    expect(validateBill({ ...ok, nextDueDate: "25/11/2026" })).toMatch(/due date/);
    expect(validateBill({ ...ok, category: "gambling" })).toMatch(/category/);
  });
});

describe("safe to spend", () => {
  const today = "2026-11-10";

  it("takes off everything promised before payday and spreads the rest over the days left", () => {
    const r = computeSafeToSpend({
      balance: 200_000,
      today,
      nextPayday: "2026-11-25",
      setAside: 30_000,
      obligations: [
        { label: "DStv", amount: 15_000, dueDate: "2026-11-12", kind: "bill" },
        { label: "Netflix", amount: 5_000, dueDate: "2026-11-20", kind: "subscription" },
        { label: "Saving", amount: 10_000, dueDate: "2026-11-17", kind: "savings" },
        // Due on payday: paid from the new salary, so not reserved now.
        { label: "Rent", amount: 100_000, dueDate: "2026-11-25", kind: "bill" },
      ],
    });
    expect(r.reserved).toEqual({ bills: 15_000, subscriptions: 5_000, savings: 10_000, setAside: 30_000, total: 60_000 });
    expect(r.safeToSpend).toBe(140_000);
    expect(r.daysLeft).toBe(15);
    expect(r.perDay).toBe(9_333.33);
    expect(r.windowEndsAtPayday).toBe(true);
    expect(r.shortfall).toBe(0);
  });

  it("never goes below zero, and reports the shortfall instead", () => {
    const r = computeSafeToSpend({
      balance: 10_000,
      today,
      nextPayday: null,
      setAside: 0,
      obligations: [{ label: "Rent", amount: 25_000, dueDate: "2026-11-30", kind: "bill" }],
    });
    expect(r.safeToSpend).toBe(0);
    expect(r.shortfall).toBe(15_000);
    expect(r.windowEnds).toBe("2026-12-10");
  });

  it("counts each automatic saving that runs before payday", () => {
    const runs = autoFundRuns({ nextRunAt: lagos("2026-11-11T08:00:00"), frequency: "weekly" }, today, "2026-11-25");
    expect(runs).toEqual(["2026-11-11", "2026-11-18"]);
  });
});
