/**
 * A bill purchase response must describe what actually happened.
 *
 * ## The finding
 *
 * All four bill routes answered with:
 *
 *     res.status(201).json({ ...transaction, providerStatus })
 *
 * `transaction` is the row `debitWallet` returned BEFORE the vend. By the time the
 * response is serialised, `deliverBill` has usually already moved that row on — to
 * `completed`, `processing`, or `refunded`. So the `status` field the client
 * received was the pre-vend value, and it was stale exactly when it mattered.
 *
 * The clients then made it worse: they called `setSuccess(true)` on any 2xx and
 * never read `providerStatus`, so an accepted-but-unconfirmed vend rendered a green
 * "Successful" and a later auto-refund arrived silently in the customer's history.
 *
 * These are source assertions because the property is "no route serialises the
 * pre-vend row", and the obvious idiom for adding a field to a response is exactly
 * the spread that caused this.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

const source = fs
  .readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^[ \t]*\/\/.*$/gm, "");

describe("no bill route serialises the pre-vend transaction row", () => {
  it("never spreads the captured transaction into a purchase response", () => {
    // The exact expression that shipped a stale status.
    expect(source).not.toMatch(/json\(\{\s*\.\.\.transaction\s*,\s*providerStatus/);
  });

  it("routes every purchase response through the re-reading helper", () => {
    const uses = source.match(/billPurchaseResponse\(transaction\.id/g) ?? [];
    /*
     * Four: airtime, data, electricity, cable. If a fifth bill type is added and
     * does not go through the helper, this count tells the next person to look.
     */
    expect(uses).toHaveLength(4);
  });

  it("the helper re-reads by primary key and keeps providerStatus separate", () => {
    const helper = source.slice(
      source.indexOf("async function billPurchaseResponse"),
      source.indexOf("// ── QR helpers"),
    );
    expect(helper).toContain(".from(transactions)");
    expect(helper).toContain("eq(transactions.id, transactionId)");
    /*
     * `status` and `providerStatus` answer different questions — our ledger's view
     * of the money versus what the telco said about delivery. Collapsing them would
     * lose the distinction the client needs to decide what to claim.
     */
    expect(helper).toMatch(/providerStatus,/);
  });

  it("still refuses a refunded vend with a non-2xx", () => {
    /*
     * The truthful-status work must not have softened the one case that was already
     * correct: a refund is a failure and gets a 502, not a 201 with a sad status.
     */
    const refunds = source.match(/res\.status\(502\)\.json\(\{\s*message:\s*delivery\.message/g) ?? [];
    expect(refunds.length).toBeGreaterThanOrEqual(3);
  });
});
