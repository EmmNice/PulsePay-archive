// What the prompt actually tells Fin about the new financial context.
//
// Organised around the questions from the brief, because the point of the whole change is that a
// customer asking one of these gets an answer instead of being sent to a screen. Each block
// asserts both halves: the figure is present, AND the instruction that stops Fin overstating it
// is present too.

import { describe, it, expect } from "vitest";

import { buildFinSystemPrompt, type FinancialContext } from "../prompts/fin.js";
import { buildFeeWindow, buildTransferFeeWindow } from "../../fin/fees.js";
import { buildVaultsContext } from "../../fin/vaultContext.js";
import { buildSubscriptionsContext } from "../../fin/subscriptionContext.js";
import { buildBalanceReconciliation } from "../../fin/balanceChange.js";

const NOW = new Date("2026-09-27T09:00:00.000Z");

const BASE: FinancialContext = {
  currency: "NGN",
  balance: 50_000,
  periodLabel: "September to date",
  transactionCount: 12,
  totalIncome: 200_000,
  totalExpenses: 150_000,
  spendingByCategory: [{ category: "transfers", label: "Transfers", total: 100_000, count: 5 }],
  spendingByMerchant: [],
  recentTransactions: [],
  asOf: { iso: NOW.toISOString(), date: "2026-09-27", human: "Sunday, 27 September 2026 at 10:00 (WAT)" },
  periods: [],
};

const prompt = (over: Partial<FinancialContext> = {}) =>
  buildFinSystemPrompt({ ...BASE, ...over });

function feeTx(over: Record<string, unknown> = {}) {
  return {
    amount: "500.00",
    type: "kyc_lookup_fee",
    direction: "DEBIT",
    status: "completed",
    createdAt: new Date("2026-09-12T10:00:00.000Z"),
    note: "NIN verification lookup fee",
    ...over,
  } as any;
}

const feeWindow = (transactions: any[]) =>
  buildFeeWindow({ label: "this month", from: "2026-09-01", to: "2026-09-27", transactions });

describe("'what are my fees and charges this month?'", () => {
  const fees = {
    windows: [
      feeWindow([
        feeTx({ amount: "1000.00", type: "card_maintenance_fee", note: "Monthly card fee" }),
        feeTx({ amount: "500.00" }),
        feeTx({ amount: "75.00", type: "utility_convenience_fee", note: "Bill fee" }),
      ]),
    ],
  };

  it("states the total and the number of charges", () => {
    const p = prompt({ fees });
    expect(p).toContain("## FEES AND CHARGES — this month");
    expect(p).toContain("Total ₦1,575.00 across 3 charges");
  });

  it("itemises each charge with its date and amount", () => {
    const p = prompt({ fees });
    expect(p).toContain("2026-09-12 · ₦1,000.00 · Card maintenance fee");
    expect(p).toContain("2026-09-12 · ₦500.00 · Identity verification fee");
  });

  it("gives a breakdown by type using PulsePay's wording, not internal names", () => {
    const p = prompt({ fees });
    expect(p).toContain("By type:");
    expect(p).toMatch(/Card maintenance fee ₦1,000\.00/);

    // Scoped to the fee block: the base prompt names an internal type once, deliberately, as
    // the example of what NOT to say back to a customer.
    const at = p.indexOf("## FEES AND CHARGES");
    const block = p.slice(at, p.indexOf("\n## ", at + 1));
    expect(block).not.toContain("kyc_lookup_fee");
    expect(block).not.toContain("utility_convenience_fee");
    expect(block).not.toContain("card_maintenance_fee");
  });

  it("tells Fin to read the total rather than re-add the rows", () => {
    expect(prompt({ fees })).toMatch(/do not add the rows up yourself/i);
  });

  it("says there were none when there were none, rather than deflecting", () => {
    const p = prompt({ fees: { windows: [feeWindow([])] } });
    expect(p).toMatch(/No fees or charges in this window/i);
    expect(p).toMatch(/say there were none rather than implying you cannot tell/i);
  });
});

describe("a fee reason is never invented", () => {
  it("forbids reasoning from amount or date to a fee type", () => {
    const fees = {
      windows: [feeWindow([feeTx({ amount: "500.00", note: null })])],
    };
    const p = prompt({ fees });
    expect(p).toMatch(/nothing tying it to a particular transaction/i);
    expect(p).toMatch(/must NOT say which payment it came from/i);
    expect(p).toMatch(/Do not pick the nearest transaction by date or by amount/i);
  });

  it("still allows the kind of charge and the amount to be given", () => {
    const fees = { windows: [feeWindow([feeTx({ amount: "500.00", note: null })])] };
    const p = prompt({ fees });
    expect(p).toMatch(/you may say what kind of charge it was, the amount and the date/i);
  });

  it("offers the honest fallback instead of a guess", () => {
    const fees = { windows: [feeWindow([feeTx({ amount: "500.00", note: null })])] };
    expect(prompt({ fees })).toMatch(/offer to go through that day's transactions/i);
  });
});

describe("transfer fees are never added to the fee total", () => {
  const fees = {
    windows: [feeWindow([feeTx({ amount: "500.00" })])],
    transferFees: [
      buildTransferFeeWindow({
        label: "this month",
        from: "2026-09-01",
        to: "2026-09-27",
        transfers: [{ fee: "26.88", status: "completed" }],
      }),
    ],
  };

  it("reports them in their own block", () => {
    const p = prompt({ fees });
    expect(p).toContain("## TRANSFER FEES — this month");
    expect(p).toContain("₦26.88 across 1 transfer");
  });

  it("states that they sit inside Transfers already", () => {
    const p = prompt({ fees });
    expect(p).toContain("THIS IS NOT PART OF THE FEES AND CHARGES TOTAL ABOVE");
    expect(p).toMatch(/already counted inside the Transfers category/i);
    expect(p).toMatch(/never add the two together/i);
  });
});

describe("'how often did I set my Auto Fund?'", () => {
  const vaults = buildVaultsContext({
    vaults: [
      {
        id: 1,
        name: "Rent",
        targetAmount: "500000.00",
        savedAmount: "120000.00",
        interestRate: "7.00",
        createdAt: new Date("2026-06-01T00:00:00.000Z"),
      },
    ],
    schedules: [
      {
        id: 1,
        vaultId: 1,
        amountKobo: 1_000_000,
        frequency: "weekly",
        executionDay: 5,
        executionHour: 9,
        executionMinute: 0,
        startDate: new Date("2026-07-03T08:00:00.000Z"),
        status: "active",
        nextRunAt: new Date("2026-10-02T08:00:00.000Z"),
        lastRunAt: new Date("2026-09-25T08:00:00.000Z"),
      },
    ],
    now: NOW,
  });

  it("states the amount and the cadence", () => {
    const p = prompt({ vaults });
    expect(p).toContain("AUTO FUND: ₦10,000.00 every Friday at 09:00");
  });

  it("gives the next and previous contribution dates", () => {
    const p = prompt({ vaults });
    expect(p).toContain("Next contribution 2026-10-02");
    expect(p).toContain("Last ran 2026-09-25");
  });

  it("gives the target, progress and what is left", () => {
    const p = prompt({ vaults });
    expect(p).toContain("₦120,000.00 of ₦500,000.00 (24%)");
    expect(p).toContain("₦380,000.00 to go");
  });

  it("stops Fin sending the customer to the Vault screen for a figure it holds", () => {
    const p = prompt({ vaults });
    expect(p).toMatch(/Never tell this customer their records do not show the frequency/i);
    expect(p).toMatch(/never send them to the Vault screen for a figure written above/i);
  });

  // The observed production reply, quoted from a customer's screen:
  //
  //   "That setting isn't something I can see — I only have the transactions that have gone
  //    through, not the schedule configuration. Open the Vault in the app to view or change
  //    your auto-fund frequency."
  //
  // Every clause of that was false once the schedule is in the context, and the rationalisation
  // is specific enough to be worth rebutting by name rather than in general terms.
  it("rebuts the transactions-only rationalisation the live reply used", () => {
    const p = prompt({ vaults });
    expect(p).toMatch(/You are NOT limited to contributions that have already gone through/i);
    expect(p).toMatch(/the schedule configuration is above, the frequency is in it/i);
    expect(p).toMatch(/sent to go and read something you were holding/i);
  });

  it("covers the customer's own phrasing, including 'how many weeks'", () => {
    // Asked as "My vault Auto fund is how many week do I set?" — the instruction has to reach
    // that wording, not only a tidy "what is my Auto Fund frequency".
    expect(prompt({ vaults })).toMatch(
      /If they ask how many weeks, how often, which day, what amount or when the next one is/i,
    );
  });

  it("forbids deriving the schedule from the contribution history", () => {
    const p = prompt({ vaults });
    expect(p).toContain("NEVER WORK THE SCHEDULE OUT FROM THE CONTRIBUTION HISTORY");
    expect(p).toMatch(/would confidently describe the arrangement they just replaced/i);
  });

  it("refuses to project a maturity value, because a Vault pays nothing", () => {
    expect(prompt({ vaults })).toMatch(/pays no interest/i);
    expect(prompt({ vaults })).toMatch(/nothing to project/i);
  });

  it("puts no interest rate in front of the model", () => {
    // A rate the product cannot pay must not reach the model at all. An instruction not to mention a
    // figure is a weaker guarantee than not having the figure.
    expect(prompt({ vaults })).not.toMatch(/7\.00|7%/);
  });
});

describe("when there is no Auto Fund, or no Vault", () => {
  it("says there is no schedule rather than that it cannot tell", () => {
    const vaults = buildVaultsContext({
      vaults: [{ id: 1, name: "Rent", targetAmount: "100000.00", savedAmount: "1000.00" }],
      schedules: [],
      now: NOW,
    });
    const p = prompt({ vaults });
    expect(p).toMatch(/AUTO FUND: none/);
    expect(p).toMatch(/nothing is being added to it automatically/i);
  });

  it("says plainly when the customer has no Vault at all", () => {
    const vaults = buildVaultsContext({ vaults: [], now: NOW });
    const p = prompt({ vaults });
    expect(p).toMatch(/This customer has no Vault/i);
    expect(p).toMatch(/do not imply one exists or that you cannot tell/i);
  });

  it("does not present a paused schedule as a failure", () => {
    const vaults = buildVaultsContext({
      vaults: [{ id: 1, name: "Rent", targetAmount: "100000.00", savedAmount: "1000.00" }],
      schedules: [
        {
          id: 1,
          vaultId: 1,
          amountKobo: 500_000,
          frequency: "weekly",
          executionDay: 1,
          executionHour: 9,
          startDate: new Date("2026-07-01T08:00:00.000Z"),
          status: "paused",
          nextRunAt: new Date("2026-10-05T08:00:00.000Z"),
        },
      ],
      now: NOW,
    });
    const p = prompt({ vaults });
    expect(p).toMatch(/PAUSED by the customer, so nothing is being taken/i);
    expect(p).toMatch(/this is not a failure and must not be reported as one/i);
  });
});

describe("'what subscriptions do I have?'", () => {
  const recurringPayments = buildSubscriptionsContext({
    subscriptions: [
      {
        name: "DStv",
        amount: "7500.00",
        frequency: "monthly",
        nextPaymentDate: new Date("2026-09-29T00:00:00.000Z"),
        status: "ACTIVE",
        isActive: true,
      },
      {
        name: "Gym",
        amount: "15000.00",
        frequency: "monthly",
        nextPaymentDate: new Date("2026-10-10T00:00:00.000Z"),
        status: "PAUSED",
        isActive: false,
        pausedAt: new Date("2026-09-10T00:00:00.000Z"),
      },
      {
        name: "Magazine",
        amount: "2000.00",
        frequency: "monthly",
        nextPaymentDate: new Date("2026-10-01T00:00:00.000Z"),
        status: "SUSPENDED",
        isActive: false,
      },
    ],
    now: NOW,
    monthEnd: new Date("2026-10-01T00:00:00.000Z"),
  });

  it("lists every subscription with the state it is in", () => {
    const p = prompt({ recurringPayments });
    expect(p).toContain("## SUBSCRIPTIONS AND RECURRING PAYMENTS");
    expect(p).toMatch(/DStv: ₦7,500\.00 monthly\. ACTIVE, billing normally/);
    expect(p).toMatch(/Gym: ₦15,000\.00 monthly\. PAUSED by the customer, intact and resumable/);
    expect(p).toMatch(/Magazine: ₦2,000\.00 monthly\. SUSPENDED/);
  });

  it("counts what is billing against what has stopped", () => {
    expect(prompt({ recurringPayments })).toContain("1 still billing, 2 stopped");
  });

  it("gives what is due before the month ends", () => {
    expect(prompt({ recurringPayments })).toContain(
      "Due before this month ends: ₦7,500.00 across 1 payment",
    );
  });

  it("insists the states are not blurred together", () => {
    const p = prompt({ recurringPayments });
    expect(p).toContain("THE STATES MEAN DIFFERENT THINGS AND MUST NOT BE BLURRED");
    expect(p).toMatch(/Suspended is billing having given up/i);
  });

  it("separates a real standing instruction from a repeating habit", () => {
    const p = prompt({ recurringPayments });
    expect(p).toMatch(/A repeating charge in the transaction history is a habit, not a standing instruction/i);
  });

  it("flags a cadence that can bill more than once in a month", () => {
    const weekly = buildSubscriptionsContext({
      subscriptions: [
        {
          name: "Weekly thing",
          amount: "2000.00",
          frequency: "weekly",
          nextPaymentDate: new Date("2026-09-28T00:00:00.000Z"),
          status: "ACTIVE",
          isActive: true,
        },
      ],
      now: NOW,
      monthEnd: new Date("2026-10-01T00:00:00.000Z"),
    });
    expect(prompt({ recurringPayments: weekly })).toMatch(/That counts ONE payment each/i);
  });

  it("says plainly when there are none", () => {
    const none = buildSubscriptionsContext({ subscriptions: [], now: NOW });
    expect(prompt({ recurringPayments: none })).toMatch(/This customer has none set up/i);
  });
});

describe("'why did my balance decrease?'", () => {
  const movement = (over: Record<string, unknown> = {}) =>
    ({
      amount: "1500.00",
      type: "airtime",
      direction: "DEBIT",
      status: "completed",
      createdAt: new Date("2026-09-27T08:00:00.000Z"),
      availableBalanceBefore: "10000.00",
      availableBalanceAfter: "8500.00",
      ...over,
    }) as any;

  const explained = buildBalanceReconciliation({
    fromLabel: "at the end of 2026-09-26",
    fromBalance: 10_000,
    toLabel: "now",
    toBalance: 7_250,
    transactions: [
      movement(),
      movement({
        type: "transfer_out",
        amount: "1250.00",
        availableBalanceBefore: "8500.00",
        availableBalanceAfter: "7250.00",
      }),
    ],
  });

  it("states both balances and the size of the change", () => {
    const p = prompt({ balanceChange: explained });
    expect(p).toContain("## WHY THE BALANCE MOVED");
    expect(p).toContain("Balance at the end of 2026-09-26: ₦10,000.00");
    expect(p).toContain("Balance now: ₦7,250.00");
    expect(p).toContain("It fell by ₦2,750.00");
  });

  it("itemises the movements that account for it", () => {
    const p = prompt({ balanceChange: explained });
    expect(p).toContain("account for ₦2,750.00");
    expect(p).toContain("-₦1,500.00 · Airtime");
    expect(p).toContain("-₦1,250.00 · Transfers");
  });

  it("says so when the movements cover the change in full", () => {
    expect(prompt({ balanceChange: explained })).toMatch(
      /These movements account for the change in full/i,
    );
  });

  it("adds no fallback caveat when every row carried its own balance columns", () => {
    expect(prompt({ balanceChange: explained })).not.toMatch(
      /does not carry its own before-and-after/i,
    );
  });

  it("caveats a reconciliation that leaned on an inferred effect", () => {
    const inferred = buildBalanceReconciliation({
      fromLabel: "then",
      fromBalance: 10_000,
      toLabel: "now",
      toBalance: 8_500,
      transactions: [movement({ availableBalanceBefore: null, availableBalanceAfter: null })],
    });
    const p = prompt({ balanceChange: inferred });
    expect(p).toMatch(/1 of these rows does not carry its own before-and-after balance/i);
    expect(p).toMatch(/say which figures you are sure of/i);
  });
});

describe("a balance change that is not fully explained", () => {
  const partial = buildBalanceReconciliation({
    fromLabel: "at the end of 2026-09-26",
    fromBalance: 10_000,
    toLabel: "now",
    toBalance: 7_250,
    transactions: [
      {
        amount: "2000.00",
        type: "airtime",
        direction: "DEBIT",
        status: "completed",
        createdAt: new Date("2026-09-27T08:00:00.000Z"),
        availableBalanceBefore: "10000.00",
        availableBalanceAfter: "8000.00",
      } as any,
    ],
  });

  it("names the amount it cannot account for", () => {
    const p = prompt({ balanceChange: partial });
    expect(p).toContain("THEY DO NOT ACCOUNT FOR ALL OF IT");
    expect(p).toContain("₦750.00 of the change is not explained");
  });

  it("forbids closing the gap", () => {
    const p = prompt({ balanceChange: partial });
    expect(p).toMatch(/DO NOT close the gap/);
    expect(p).toMatch(/do not attribute it to fees or to a pending item unless one is listed above/i);
    expect(p).toMatch(/An honest partial answer is correct here; a tidy wrong one is not/i);
  });
});

describe("day by day movement", () => {
  it("gives each day's close and change", () => {
    const p = prompt({
      dailyChanges: [
        {
          date: "2026-09-26",
          closing: 7_000,
          change: -3_000,
          accounted: -3_000,
          unexplained: 0,
          fullyExplained: true,
          movementCount: 2,
        },
      ],
    });
    expect(p).toContain("## DAY BY DAY BALANCE MOVEMENT");
    expect(p).toContain("2026-09-26: closed at ₦7,000.00, down ₦3,000.00 across 2 movements");
  });

  it("marks a day it cannot fully account for", () => {
    const p = prompt({
      dailyChanges: [
        {
          date: "2026-09-26",
          closing: 7_000,
          change: -3_000,
          accounted: -1_000,
          unexplained: -2_000,
          fullyExplained: false,
          movementCount: 1,
        },
      ],
    });
    expect(p).toContain("₦2,000.00 of that is unaccounted for");
  });
});

describe("the new blocks are absent when the data is absent", () => {
  // A failed read must not leave a heading with nothing under it, which would invite Fin to
  // describe an empty section as a finding.
  it("omits every new heading from a bare context", () => {
    const p = prompt();
    for (const heading of [
      "## FEES AND CHARGES",
      "## TRANSFER FEES",
      "## PULSE VAULT",
      "## SUBSCRIPTIONS AND RECURRING PAYMENTS",
      "## WHY THE BALANCE MOVED",
      "## DAY BY DAY BALANCE MOVEMENT",
    ]) {
      expect(p).not.toContain(heading);
    }
  });

  it("still builds a usable prompt without them", () => {
    const p = prompt();
    expect(p).toContain("## THIS CUSTOMER'S RECORDS");
    expect(p).toContain("Current Balance: ₦50,000.00");
  });
});

describe("existing guarantees survive the new context", () => {
  it("keeps the card-spending limitation", () => {
    expect(prompt()).toMatch(/Card spending is not in this data/i);
  });

  it("keeps the instruction not to adopt a figure the customer asserts", () => {
    expect(prompt()).toContain("WHEN THE CUSTOMER TELLS YOU A DIFFERENT NUMBER, DO NOT ADOPT IT");
  });

  it("keeps every figure tied to the records", () => {
    expect(prompt()).toMatch(/Every figure you state must come from the records above/i);
  });
});
