/**
 * The inbound-funding reconciler's decisions, tested on their own terms.
 *
 * ## Why this exists
 *
 * Inbound funding had NO reconciliation. Every naira entering PulsePay by bank transfer depended on a
 * single webhook; a lost delivery meant money sitting in the customer's 9PSB wallet, absent from our
 * ledger, discovered by nobody. `walletTransactions()` — 9PSB's authoritative list — was already
 * implemented with **zero callers**.
 *
 * The functions here are the safety-critical part: which entries count as money coming IN, which
 * reference identifies them, and how the envelope is read. All three are pure, so they are tested
 * directly rather than through a provider round trip.
 *
 * ## The property that matters most
 *
 * A false positive is worse than a false negative. Reporting a credit as "owed to the customer" when it
 * is not owed leads an operator to create the very loss the report exists to prevent. So every
 * ambiguous case must resolve to "not a credit" or "cannot identify", never to a confident match.
 */
import { describe, expect, it } from "vitest";

import { entryReference, extractEntries, isCreditEntry } from "../psbLedgerEntry";

describe("reading 9PSB's wallet_transactions envelope", () => {
  it("finds the array under data.message, which is the shape the sandbox returns", () => {
    /*
     * Observed against the sandbox with the deployment's own credentials:
     *   {"status":"SUCCESS","message":"Transaction history",
     *    "data":{"responseCode":"00","successful":true,"message":[]}}
     * The array is under `data.message` — which reads like a mistake in their API, and is what they
     * send. Encoded from evidence, not from the documentation.
     */
    expect(
      extractEntries({
        status: "SUCCESS",
        message: "Transaction history",
        data: { responseCode: "00", successful: true, message: [] },
      }),
    ).toEqual([]);
  });

  it("accepts the plausible alternatives rather than assuming one shape", () => {
    expect(extractEntries({ data: { transactions: [{ a: 1 }] } })).toEqual([{ a: 1 }]);
    expect(extractEntries({ data: [{ b: 2 }] })).toEqual([{ b: 2 }]);
    expect(extractEntries({ transactions: [{ c: 3 }] })).toEqual([{ c: 3 }]);
  });

  it("returns null for an unrecognised shape, so the caller reports an error", () => {
    /*
     * The distinction that protects us: an envelope we cannot read must NOT look like "no
     * transactions". Treating an unparseable response as an empty list would report every account as
     * reconciled while seeing nothing at all.
     */
    expect(extractEntries({ status: "SUCCESS", data: { responseCode: "00" } })).toBeNull();
    expect(extractEntries(null)).toBeNull();
    expect(extractEntries("nope")).toBeNull();
    expect(extractEntries({})).toBeNull();
  });
});

describe("deciding what is money coming IN", () => {
  it("recognises the credit spellings a bank might use", () => {
    for (const entry of [
      { transactionType: "CREDIT" },
      { transactionType: "credit" },
      { type: "C" },
      { drCr: "CR" },
      { debitCreditIndicator: "Credit" },
      { direction: "CREDIT" },
    ]) {
      expect(isCreditEntry(entry), JSON.stringify(entry)).toBe(true);
    }
  });

  it("recognises debits and refuses them", () => {
    for (const entry of [
      { transactionType: "DEBIT" },
      { type: "D" },
      { drCr: "DR" },
      { debitCreditIndicator: "Debit" },
    ]) {
      expect(isCreditEntry(entry), JSON.stringify(entry)).toBe(false);
    }
  });

  it("refuses anything it cannot positively identify as a credit", () => {
    /*
     * The asymmetry, stated as a test. An unlabelled entry read as a credit would be reported as money
     * owed to a customer; an unlabelled entry read as "not a credit" is merely missed and will be
     * caught by the next sweep once the shape is known. Only one of those creates a loss.
     */
    for (const entry of [{}, { amount: 5000 }, { transactionType: "" }, null, undefined, 42, "CREDIT"]) {
      expect(isCreditEntry(entry as unknown), JSON.stringify(entry)).toBe(false);
    }
  });

  it("lets an explicit debit win when a row carries BOTH markers", () => {
    /*
     * The precedence has to be tested with two real marker fields. An earlier version of this used
     * `{ type: "D", reference: "CREDIT-123" }` — but `reference` is not one of the fields
     * `isCreditEntry` inspects, so deleting the debit check entirely still produced `false` and the
     * test passed while protecting nothing. Found by mutation-testing this file.
     *
     * A row 9PSB labels as a debit must never be read as incoming, whatever else it says.
     */
    expect(isCreditEntry({ type: "D", transactionType: "CREDIT" })).toBe(false);
    expect(isCreditEntry({ drCr: "DR", direction: "CREDIT" })).toBe(false);
    expect(isCreditEntry({ debitCreditIndicator: "Debit", type: "C" })).toBe(false);
  });
});

describe("identifying the 9PSB reference", () => {
  it("accepts only keys the webhook path also treats as the session reference", () => {
    /*
     * This is the crux of not double-crediting. The webhook writes the marker
     * `psb_ref:<nipsessionid>`, protected by the partial unique index
     * `uniq_transactions_credit_marker`. If the reconciler derived a reference from a DIFFERENT key,
     * it would write a different marker, the index would not fire, and a webhook arriving later would
     * credit the same money a second time.
     */
    expect(entryReference({ nipsessionid: "S1" })).toBe("S1");
    expect(entryReference({ nipSessionId: "S2" })).toBe("S2");
    expect(entryReference({ sessionID: "S3" })).toBe("S3");
    expect(entryReference({ externalreference: "S4" })).toBe("S4");
    expect(entryReference({ externalReference: "S5" })).toBe("S5");
    expect(entryReference({ transactionref: "S6" })).toBe("S6");
  });

  it("returns null when no reference can be identified", () => {
    /*
     * Reported as `no_identifiable_reference` rather than matched on amount. Matching an inflow by
     * amount is exactly how one credit becomes two — the same reasoning that made the card
     * withdrawal reconciler require the provider's own category plus a single candidate.
     */
    expect(entryReference({ amount: 5000, narration: "transfer" })).toBeNull();
    expect(entryReference({})).toBeNull();
    expect(entryReference(null)).toBeNull();
  });

  it("does not accept a blank or whitespace reference", () => {
    // An empty marker would collide with every other empty marker.
    expect(entryReference({ nipsessionid: "" })).toBeNull();
    expect(entryReference({ nipsessionid: "   " })).toBeNull();
  });

  it("trims, and tolerates a numeric reference", () => {
    expect(entryReference({ nipsessionid: "  S7  " })).toBe("S7");
    expect(entryReference({ sessionId: 12345 })).toBe("12345");
  });

  it("prefers the session id when several candidates are present", () => {
    // The session id is what 9PSB's own webhook uses, so it is the one the marker must be built from.
    expect(entryReference({ reference: "R", nipsessionid: "S" })).toBe("S");
  });
});
