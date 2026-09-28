// What Fin knows about PulsePay's own products.
//
// ## The reports
//
// "For recurring subscriptions we only do airtime, data, and in the subscription menu you can put TV
// and electricity — and Fin is telling me Netflix, so it's wrong. He should know all these things."
//
// "Make Fin know more about Pulse Vault rules and the rest, plus the fees that are charged if you
// withdraw early."
//
// Both are the same gap. Fin could read a customer's Vault balances and subscriptions but knew nothing
// about the TERMS or the CATALOGUE, so it filled the space with what a fintech usually offers. That is
// how a customer got told about Netflix — there is no Netflix — and how "what does breaking my Vault
// cost" went unanswered or, worse, answered with an invented figure.
//
// Everything asserted here is generated from the constants the product enforces, so the prompt cannot
// state a term that is no longer true or a product that does not exist.

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import { describe, it, expect } from "vitest";

const { buildFinSystemPrompt } = await import("../prompts/fin.js");
const { VAULT_EARLY_BREAK_PENALTY_LABEL, VAULT_MAX_LOCK_DAYS } = await import(
  "../../vault/policy.js"
);
const { VAULT_PAYOUT_HOLD_MINUTES } = await import("../../vault/payoutPolicy.js");
const { SUBSCRIPTION_CREATABLE_KINDS } = await import("../../subscriptions/billerTarget.js");

type FinancialContext = import("../prompts/fin.js").FinancialContext;

const NOW = new Date("2026-09-27T18:34:00.000Z");

const BASE: FinancialContext = {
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
};

const prompt = buildFinSystemPrompt(BASE);

describe("Fin knows the Vault terms", () => {
  it("explains what a Vault is and that creating one moves nothing", () => {
    expect(prompt).toContain("## HOW PULSE VAULT WORKS");
    expect(prompt).toMatch(/a Vault starts empty — creating one moves nothing/i);
  });

  it("states the early-break fee from the constant, not from memory", () => {
    // 2.5% today. If somebody changes the rate, this text changes with it rather than Fin
    // confidently quoting last quarter's penalty.
    expect(prompt).toContain(VAULT_EARLY_BREAK_PENALTY_LABEL);
    expect(prompt).toMatch(/LOCKED Vault broken BEFORE its lock date/i);
  });

  it("works the fee through on a concrete figure", () => {
    // 2.5% of ₦100,000 is ₦2,500, leaving ₦97,500.
    expect(prompt).toContain("₦100,000.00");
    expect(prompt).toContain("₦2,500.00");
    expect(prompt).toContain("₦97,500.00");
  });

  it("says a flexible Vault costs nothing to break", () => {
    expect(prompt).toMatch(/FLEXIBLE Vault, or a locked one whose lock date has passed, pays out in full/i);
    expect(prompt).toMatch(/There is no fee/i);
  });

  it("says the penalty is a share of the balance, not a flat fee or a share of the target", () => {
    expect(prompt).toMatch(/percentage of what is IN the Vault, not of the target and not a flat fee/i);
  });

  it("states the maximum lock period from the constant", () => {
    expect(prompt).toContain(String(VAULT_MAX_LOCK_DAYS));
  });

  it("explains the cancellable withdrawal window", () => {
    // The thirty-minute hold is the feature, not the delay — somebody who withdrew by mistake has a
    // way back, and that is worth more to them than sympathy.
    expect(prompt).toContain(String(VAULT_PAYOUT_HOLD_MINUTES));
    expect(prompt).toMatch(/during that window the customer can cancel it/i);
  });

  it("refuses to project a maturity value, because there is no return to project", () => {
    /*
     * This used to assert "never quote a rate from memory", which presupposed there was a real rate
     * to quote from the records. There is not: `interest_rate` was written as 7.00 and never accrued
     * or credited anywhere, so Fin was quoting 7% a year on money that only ever grows by what the
     * customer puts in. The rate is gone from the data and the claim is gone from the prompt.
     */
    expect(prompt).toMatch(/NO INTEREST/);
    expect(prompt).toMatch(/no interest, no yield, no return/i);
    expect(prompt).toMatch(/never work out what a Vault will be/i);
    expect(prompt).not.toMatch(/quote that rate/i);
  });

  it("describes the Auto Fund cadences the product actually supports", () => {
    expect(prompt).toMatch(/monthly on a chosen day from 1 to 28/i);
    expect(prompt).toMatch(/29, 30 and 31 do not exist in every month/i);
  });

  it("refuses to dress a Vault up as an investment", () => {
    expect(prompt).toMatch(/not an investment account/i);
    expect(prompt).toMatch(/do not promise a return/i);
  });

  it("states the terms as current rather than as a promise", () => {
    expect(prompt).toMatch(/current terms as this conversation runs/i);
    expect(prompt).toMatch(/never invent a fee, a minimum, a maximum or a notice period/i);
  });
});

describe("Fin knows the product catalogue", () => {
  it("lists the four things PulsePay sells, and says it is the complete list", () => {
    expect(prompt).toContain("## WHAT PULSEPAY ACTUALLY SELLS — the complete list");
    for (const product of ["airtime", "mobile data", "cable TV", "electricity"]) {
      expect(prompt, product).toContain(product);
    }
    expect(prompt).toMatch(/and no others/i);
  });

  it("says only TV and electricity can recur", () => {
    expect(prompt).toMatch(/only cable TV and electricity can be set up as a RECURRING payment/i);
    // Derived from the product's own list, so it cannot drift from what the route enforces.
    expect([...SUBSCRIPTION_CREATABLE_KINDS]).toEqual(["cable", "electricity"]);
  });

  it("says airtime and data are pay-as-you-go", () => {
    expect(prompt).toMatch(/Airtime and data are pay-as-you-go/i);
    expect(prompt).toMatch(/the product deliberately refuses to schedule them/i);
  });
});

describe("Fin stops naming services PulsePay does not sell", () => {
  it("names the mistake that was actually made", () => {
    expect(prompt).toContain("DO NOT NAME A SERVICE PULSEPAY DOES NOT SELL");
    expect(prompt).toMatch(/a customer was told about Netflix, and there is no Netflix to set up/i);
  });

  it("lists the kinds of thing that are not products here", () => {
    for (const notAProduct of ["Netflix", "Spotify", "gym membership", "insurance premium"]) {
      expect(prompt, notAProduct).toContain(notAProduct);
    }
  });

  it("separates a PulsePay recurring payment from a card charge", () => {
    // These are the two things being confused: a standing instruction to pay a bill from the wallet,
    // versus a company billing the customer's card directly.
    expect(prompt).toMatch(/standing instruction to pay a TV or electricity bill from the wallet/i);
    expect(prompt).toMatch(/that company billing the customer's card directly/i);
    expect(prompt).toMatch(/Card spending is not in your data at all/i);
  });

  it("still reads a customer's own subscription name back to them", () => {
    // Their label on a TV bill might say anything. Reading it back is right; concluding PulsePay
    // sells that service is not.
    expect(prompt).toMatch(/read the name back as they wrote it/i);
    expect(prompt).toMatch(/Do not conclude from the name that PulsePay sells that service/i);
  });
});
