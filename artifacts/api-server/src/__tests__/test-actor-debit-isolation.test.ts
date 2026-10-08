import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const source = fs.readFileSync(path.resolve(__dirname, "../storage.ts"), "utf8");
const debit = source.slice(
  source.indexOf("async debitWallet("),
  source.indexOf("async creditWallet("),
);

describe("synthetic certification balance isolation", () => {
  it("binds test-actor restrictions at the wallet debit chokepoint", () => {
    expect(debit).toContain("walletOwner?.isTestActor");
    expect(debit).toContain("TEST_ACCOUNT_DEBIT_NOT_ALLOWED");
    expect(debit.indexOf("walletOwner?.isTestActor")).toBeLessThan(
      debit.indexOf("wallets.balance} -"),
    );
  });

  it("allows only the four bill debits and certification cleanup", () => {
    for (const allowed of [
      "airtime",
      "data",
      "electricity",
      "cable",
    ]) {
      expect(debit).toContain(`"${allowed}"`);
    }
    for (const forbidden of [
      "internal_transfer",
      "external_transfer",
      "card_funding",
      "vault_deposit",
      "subscription_payment",
    ]) {
      expect(debit).not.toContain(`"${forbidden}"`);
    }
  });
});
