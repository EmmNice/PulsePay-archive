// Inside PulsePay the account is shown as a PulsePay account, not the partner bank's.
//
// Exception: the bank-transfer details screen must show the partner bank, because senders at other
// banks pick it from a list and "PulsePay" is not there. Removing it would make incoming transfers fail.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (...p: string[]) => readFileSync(join(__dirname, "..", "..", ...p), "utf8");

describe("the home screen calls the account PulsePay", () => {
  const card = read("components", "BalanceCard.tsx");

  it("does not take a bank name at all", () => {
    // Fixed, not a default: a configurable prop would let the partner name come back.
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
  // Not PulsePay-branded or reformatted: a sender at another bank needs the issuing bank and the exact
  // name their name enquiry returns.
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
