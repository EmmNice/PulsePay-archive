import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

const handler = (() => {
  const src = fs
    .readFileSync(path.resolve(__dirname, "../../routes/routes.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");
  const at = src.indexOf("api.subscriptions.create.path");
  expect(at, "create route not found").toBeGreaterThan(-1);
  return src.slice(at, src.indexOf("\n  });", at));
})();

describe("the create route has no money path of its own", () => {
  it("does not debit the wallet", () => {
    expect(handler).not.toMatch(/update\(wallets\)/);
  });

  it("does not write a ledger row", () => {
    expect(handler).not.toMatch(/insert\(transactions\)/);
  });

  it("does not write its own billing attempt", () => {
    expect(handler).not.toMatch(/insert\(subscriptionBillingAttempts\)/);
    expect(handler).not.toMatch(/First cycle charged at sign-up/);
  });

  it("does not advance the due date past the date the customer chose", () => {
    expect(handler).not.toMatch(/advanceDueDate\(/);
  });

  it("hands the first cycle to the engine instead", () => {
    expect(handler).toMatch(/await billSubscription\(sub\.id\)/);
  });
});

describe("the first cycle is only charged when it is due", () => {
  it("decides from nextPaymentDate rather than charging unconditionally", () => {
    expect(handler).toContain("const startsNow = nextPaymentDate.getTime() <= Date.now()");
  });

  it("gates the billing call on it", () => {
    expect(handler).toMatch(/if \(startsNow\) \{\s*try \{\s*await billSubscription\(sub\.id\);/);
  });

  it("gates the balance pre-check on it too", () => {
    expect(handler).toMatch(/if \(startsNow\) \{[\s\S]{0,600}Insufficient balance/);
  });

  it("does not fail the request when the first charge does not go through", () => {
    expect(handler).toMatch(/catch \(billErr/);
  });
});

describe("the response describes the row as it now stands", () => {
  it("re-reads the subscription after billing", () => {
    expect(handler).toMatch(/const \[fresh\] = await db\.select\(\)\.from\(subscriptions\)/);
    expect(handler).toMatch(/res\.status\(201\)\.json\(fresh \?\? sub\)/);
  });
});

describe("the engine remains the only thing that delivers", () => {
  const engine = fs
    .readFileSync(path.resolve(__dirname, "../engine.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

  it("delivers through the shared bill path, after the charge commits", () => {
    expect(engine).toMatch(/bills\.deliverBill\(\{/);
    expect(engine).toMatch(/if \(result && pendingDelivery\) \{\s*await settleDelivery/);
  });

  it("marks every charge as owing a delivery", () => {
    expect(engine).toMatch(/deliveryStatus: "pending"/);
    expect(engine).not.toMatch(/deliveryStatus: [^\n]*\?[^\n]*: null/);
  });

  it("refuses a subscription with no biller instead of charging it", () => {
    expect(engine).toMatch(/if \(!target\.ok\) \{/);
    expect(engine).toMatch(/no biller attached/);
  });
});
