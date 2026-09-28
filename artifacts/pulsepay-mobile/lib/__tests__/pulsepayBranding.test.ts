// Inside PulsePay, the account is a PulsePay account.
//
// The customer's account number is issued by a licensed partner bank, and the partner's name was
// being shown as the account's bank on the home screen and the Add money screen. To the customer that
// reads as "my money is somewhere else" — it is our plumbing, not their bank.
//
// The one exception is load-bearing and must not be tidied away: somebody sending money in from
// another bank's app has to pick a bank from a list, and "PulsePay" is not in that list, because the
// number belongs to the bank that issued it. Removing the partner name from THAT screen would make
// people's incoming transfers fail silently, which is much worse than a bit of plumbing showing.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (...p: string[]) => readFileSync(join(__dirname, "..", "..", ...p), "utf8");

describe("the home screen calls the account PulsePay", () => {
  const card = read("components", "BalanceCard.tsx");

  it("does not take a bank name at all", () => {
    // Not "defaults to PulsePay" — a prop that can only hold one value invites the old behaviour back.
    expect(card).not.toContain("bankName");
  });

  it("names PulsePay to a screen reader as well as on screen", () => {
    expect(card).toMatch(/Your PulsePay account number/);
  });

  it("is not passed one by the screen that renders it", () => {
    expect(read("app", "(tabs)", "index.tsx")).not.toContain("bankName={");
  });
});

describe("Add money shows the account exactly as 9PSB return it", () => {
  // Deliberately NOT PulsePay-branded, and deliberately not reformatted. This is the account a sender
  // at another bank looks up: the bank they must choose, and the name their bank will return on a name
  // enquiry. Substituting the customer's PulsePay name here made the screen disagree with what the
  // sender sees, which reads as the wrong account.
  const addMoney = read("app", "add-money.tsx");

  it("shows the provider's bank name, not our brand", () => {
    expect(addMoney).toMatch(/\{account\.bankName \?\? ''\}/);
    expect(addMoney).not.toMatch(/>\s*PulsePay\s*</);
  });

  it("shows the provider's account name verbatim", () => {
    expect(addMoney).toMatch(/\{account\.accountName \?\? ''\}/);
  });

  it("does not substitute the customer's own profile name", () => {
    expect(addMoney).not.toMatch(/holderName/);
    expect(addMoney).not.toMatch(/fullName\(/);
  });
});

describe("the Money tab does not explain its own arithmetic", () => {
  const money = read("app", "(tabs)", "money.tsx");

  it("no longer prints a count of unsettled and internal transactions", () => {
    expect(money).not.toMatch(/unsettled transaction/);
    expect(money).not.toMatch(/not left your account/);
  });

  it("does not compute the excluded total it no longer shows", () => {
    expect(money).not.toMatch(/const excluded =/);
  });
});
