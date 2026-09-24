import { describe, it, expect } from "vitest";
import {
  customerReference,
  formatTransactionReference,
  referenceDate,
} from "../customerReference";

const AT = new Date("2026-09-18T06:04:00Z");

describe("a real reference always wins", () => {
  it("returns the provider reference untouched", () => {
    expect(customerReference({ reference: "PP0BJDQ7JYRDRX", transactionId: 146, at: AT })).toBe(
      "PP0BJDQ7JYRDRX",
    );
  });

  it("ignores whitespace-only as if it were absent", () => {
    expect(customerReference({ reference: "   ", transactionId: 146, at: AT })).toBe(
      "TXN-20260918-0146",
    );
  });

  it("does NOT filter internal keys — that is the caller's job", () => {
    expect(customerReference({ reference: "VAULT-AF-12-2026-09-18", transactionId: 1 })).toBe(
      "VAULT-AF-12-2026-09-18",
    );
  });
});

describe("the derived form", () => {
  it("is TXN-YYYYMMDD-NNNN, dated from the transaction", () => {
    expect(formatTransactionReference({ transactionId: 146, at: AT })).toBe("TXN-20260918-0146");
  });

  it("is deterministic — the same row always reads the same", () => {
    const once = formatTransactionReference({ transactionId: 4242, at: AT });
    const twice = formatTransactionReference({ transactionId: 4242, at: AT });
    expect(once).toBe(twice);
  });

  it("keeps an id under 10,000 fully recoverable, so support can find the row", () => {
    expect(formatTransactionReference({ transactionId: 7, at: AT })).toBe("TXN-20260918-0007");
    expect(formatTransactionReference({ transactionId: 9999, at: AT })).toBe("TXN-20260918-9999");
  });

  it("keeps the last four of a larger id rather than hashing it away", () => {
    expect(formatTransactionReference({ transactionId: 1234567, at: AT })).toBe(
      "TXN-20260918-4567",
    );
  });

  it("pads the month and day, so the shape is fixed-width", () => {
    expect(formatTransactionReference({ transactionId: 1, at: new Date("2026-01-05T00:00:00Z") }))
      .toBe("TXN-20260105-0001");
  });

  it("degrades to 0000 rather than NaN or undefined when there is no id", () => {
    expect(formatTransactionReference({ transactionId: null, at: AT })).toBe("TXN-20260918-0000");
    expect(formatTransactionReference({ at: AT })).toBe("TXN-20260918-0000");
  });

  it("never renders the words a broken reference would leak", () => {
    for (const id of [null, undefined, "", "abc"]) {
      const out = formatTransactionReference({ transactionId: id as never, at: AT });
      expect(out).not.toMatch(/NaN|undefined|null/);
    }
  });
});

describe("referenceDate", () => {
  it("accepts what a row actually carries: a Date or a string", () => {
    expect(referenceDate(AT)).toEqual(AT);
    expect(referenceDate("2026-09-18T06:04:00Z")?.getTime()).toBe(AT.getTime());
  });

  it("returns undefined for absent or unparseable values, so the caller falls back to now", () => {
    expect(referenceDate(null)).toBeUndefined();
    expect(referenceDate(undefined)).toBeUndefined();
    expect(referenceDate("not a date")).toBeUndefined();
  });
});
