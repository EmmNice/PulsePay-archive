/**
 * A subscription's first cycle is charged once, when it is due, and it is delivered.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The two defects
 *
 * `POST /api/subscriptions` charged the first cycle itself, with its own inline debit.
 *
 * **It ignored `nextPaymentDate`.** The date was written to the row and then never consulted: a
 * subscription starting next month was debited immediately anyway. That is exactly the charge
 * `lib/autoRenew.ts` documents itself as preventing — "the first cycle is the purchase they just
 * made — so the subscription's first due date is one interval away, not today, or they would be
 * charged twice within a minute." The client sent a future date correctly; the server charged
 * anyway. Switching on auto-renew after a ₦500 bundle took a second ₦500 in the same second, and
 * `createAutoRenew` swallows errors, so nobody was told.
 *
 * **And that charge delivered nothing.** There was no `deliverBill` call in the handler, so even
 * with a valid `billerKind` the money left the wallet and no airtime, data, bouquet or token was
 * bought. It also skipped `priceRecurringCharge`, so cycle 1 could be charged at a different price
 * from every cycle after it, with no convenience fee where later cycles carry one.
 *
 * The route now creates the mandate and hands the cycle to `billSubscription` — the one
 * implementation of "charge a subscription", which prices, checks the mandate, debits under the
 * unique index, advances the due date and delivers.
 *
 * These are source assertions. The property is "this handler contains no second money path", and
 * the way it regresses is somebody reaching for a quick inline debit again — which is a shape, not
 * a behaviour reachable without standing up the whole middleware chain.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

/** The create handler only, so nothing here can be satisfied by another route. */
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
    /*
     * The old handler inserted `{ type: "subscription", status: "completed" }` directly. A ledger
     * row written outside the engine is a charge the attempt log does not explain and the unique
     * index does not guard.
     */
    expect(handler).not.toMatch(/insert\(transactions\)/);
  });

  it("does not write its own billing attempt", () => {
    // "First cycle charged at sign-up" was this handler's. The engine records every attempt now.
    expect(handler).not.toMatch(/insert\(subscriptionBillingAttempts\)/);
    expect(handler).not.toMatch(/First cycle charged at sign-up/);
  });

  it("does not advance the due date past the date the customer chose", () => {
    /*
     * It called `advanceDueDate(nextPaymentDate, frequency)` and stored the RESULT as the next
     * payment date — so a subscription starting today was immediately recorded as next due one
     * interval out, on the strength of a charge that had not been delivered.
     */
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
    /*
     * A future-dated subscription must not be refused for today's balance. What the wallet holds
     * now says nothing about next month, and refusing on it would invent a rule the customer was
     * never told about — while also making auto-renew fail for anyone who had just spent their
     * balance on the purchase that triggered it.
     */
    expect(handler).toMatch(/if \(startsNow\) \{[\s\S]{0,600}Insufficient balance/);
  });

  it("does not fail the request when the first charge does not go through", () => {
    /*
     * The mandate is real either way and the biller pass will retry within fifteen minutes with the
     * dunning ladder behind it. Throwing would leave a committed subscription behind a 500 and tell
     * the customer nothing had been created.
     */
    expect(handler).toMatch(/catch \(billErr/);
  });
});

describe("the response describes the row as it now stands", () => {
  it("re-reads the subscription after billing", () => {
    /*
     * `sub` is the row as inserted, before the engine advanced the due date and stamped
     * `lastChargedAt`. Serialising that would tell the client the next payment is due today when it
     * has just been paid — the same staleness `billPurchaseResponse` exists to prevent on the bill
     * routes.
     */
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
    /*
     * Unconditional, where it was `target?.ok ? "pending" : null`.
     *
     * That ternary expressed "a charge might owe no delivery", which is exactly the state that was
     * wrong: a subscription with no biller was debited and nothing was bought. It is now refused
     * before any money moves, so the null branch is unreachable — and writing it as a constant is
     * what stops it looking like a supported outcome to the next reader.
     */
    expect(engine).toMatch(/deliveryStatus: "pending"/);
    expect(engine).not.toMatch(/deliveryStatus: [^\n]*\?[^\n]*: null/);
  });

  it("refuses a subscription with no biller instead of charging it", () => {
    /*
     * The branch that used to be `sub.billerKind ? resolve(...) : null`. A null now produces a
     * refusal, taking the same terminal path as a malformed target — nothing charged, SUSPENDED,
     * and a reason the customer can act on.
     */
    expect(engine).toMatch(/if \(!target\.ok\) \{/);
    expect(engine).toMatch(/no biller attached/);
  });
});
