import { describe, expect, it } from "vitest";

import { entryReference, extractEntries, isCreditEntry } from "../psbLedgerEntry";

describe("reading 9PSB's wallet_transactions envelope", () => {
  it("finds the array under data.message, which is the shape the sandbox returns", () => {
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
    for (const entry of [{}, { amount: 5000 }, { transactionType: "" }, null, undefined, 42, "CREDIT"]) {
      expect(isCreditEntry(entry as unknown), JSON.stringify(entry)).toBe(false);
    }
  });

  it("lets an explicit debit win when a row carries BOTH markers", () => {
    expect(isCreditEntry({ type: "D", transactionType: "CREDIT" })).toBe(false);
    expect(isCreditEntry({ drCr: "DR", direction: "CREDIT" })).toBe(false);
    expect(isCreditEntry({ debitCreditIndicator: "Debit", type: "C" })).toBe(false);
  });
});

describe("identifying the 9PSB reference", () => {
  it("accepts only keys the webhook path also treats as the session reference", () => {
    expect(entryReference({ nipsessionid: "S1" })).toBe("S1");
    expect(entryReference({ nipSessionId: "S2" })).toBe("S2");
    expect(entryReference({ sessionID: "S3" })).toBe("S3");
    expect(entryReference({ externalreference: "S4" })).toBe("S4");
    expect(entryReference({ externalReference: "S5" })).toBe("S5");
    expect(entryReference({ transactionref: "S6" })).toBe("S6");
  });

  it("returns null when no reference can be identified", () => {
    expect(entryReference({ amount: 5000, narration: "transfer" })).toBeNull();
    expect(entryReference({})).toBeNull();
    expect(entryReference(null)).toBeNull();
  });

  it("does not accept a blank or whitespace reference", () => {
    expect(entryReference({ nipsessionid: "" })).toBeNull();
    expect(entryReference({ nipsessionid: "   " })).toBeNull();
  });

  it("trims, and tolerates a numeric reference", () => {
    expect(entryReference({ nipsessionid: "  S7  " })).toBe("S7");
    expect(entryReference({ sessionId: 12345 })).toBe("12345");
  });

  it("prefers the session id when several candidates are present", () => {
    expect(entryReference({ reference: "R", nipsessionid: "S" })).toBe("S");
  });
});
