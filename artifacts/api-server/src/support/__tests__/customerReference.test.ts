/**
 * A transaction reference a customer can read out loud.
 *
 * > "This our reference ticket, I don't like how it looks. I want more standard — accept it's same
 * > reference as our providers."
 *
 * The case screen showed `ba0b130f-c019-433a-8616-1a4de9b0e38b` under "Reference" — a Postgres
 * `gen_random_uuid()`, wrapping onto two lines, directly beneath a header reading "Case PP-541461". So
 * the screen taught the customer that PulsePay references look like `PP-######`, then showed them 36
 * characters of hex for the transaction the case was actually about.
 *
 * The tests that matter here are the REFUSALS. A formatter is easy; the hazard is the parser, because a
 * support case reference is `PP-541461` — the same shape, in the same product, on the same screen.
 */
import { describe, expect, it } from "vitest";

import {
  formatCustomerTransactionReference,
  parseCustomerTransactionReference,
} from "../customerReference.js";

describe("formatting", () => {
  it("produces the house style", () => {
    expect(formatCustomerTransactionReference(541461)).toBe("REF-PP-541461");
  });

  it("does not pad, so the shape cannot change when ids grow a digit", () => {
    expect(formatCustomerTransactionReference(7)).toBe("REF-PP-7");
    expect(formatCustomerTransactionReference(1234567)).toBe("REF-PP-1234567");
  });

  it("returns null rather than inventing a reference for a missing id", () => {
    /*
     * The caller falls back to the UUID on null. Formatting `REF-PP-null` or `REF-PP-0` would put a
     * reference on screen that resolves to nothing, which is worse than an ugly one that works.
     */
    for (const id of [null, undefined, 0, -1, NaN, Infinity]) {
      expect(formatCustomerTransactionReference(id as number)).toBeNull();
    }
  });
});

describe("parsing", () => {
  it("reads back what it formats", () => {
    expect(parseCustomerTransactionReference("REF-PP-541461")).toBe(541461);
  });

  it("tolerates the ways a human retypes it", () => {
    expect(parseCustomerTransactionReference("ref-pp-541461")).toBe(541461);
    expect(parseCustomerTransactionReference("  REF-PP-541461  ")).toBe(541461);
    // Read out in groups and typed back the same way.
    expect(parseCustomerTransactionReference("REF-PP- 541 461")).toBe(541461);
  });

  it("REFUSES a bare PP- reference, because that is a support CASE", () => {
    /*
     * THE assertion in this file. A case reference is `PP-541461`; accepting it as a transaction
     * reference would let an agent paste a case id and silently resolve it to whatever ledger row holds
     * that primary key, attaching a stranger's payment as the evidence on a dispute. The ownership
     * check would catch most of those, and it must not be the only thing standing between a typo and
     * wrong evidence on someone's money.
     */
    expect(parseCustomerTransactionReference("PP-541461")).toBeNull();
    expect(parseCustomerTransactionReference("pp-541461")).toBeNull();
  });

  it("refuses anything else, including the shapes that look close", () => {
    for (const ref of [
      "",
      "   ",
      "541461",
      "REF-541461",
      "REF-PP-",
      "REF-PP-abc",
      "REF-PP-12.5",
      "REF-PP-541461-X",
      "XREF-PP-541461",
      "PP-XFER-541461", // a real reference, but a transfer's, not this namespace
      "ba0b130f-c019-433a-8616-1a4de9b0e38b",
    ]) {
      expect(parseCustomerTransactionReference(ref), ref).toBeNull();
    }
  });

  it("refuses zero and a digit run long enough to be something else", () => {
    expect(parseCustomerTransactionReference("REF-PP-0")).toBeNull();
    expect(parseCustomerTransactionReference("REF-PP-1234567890123")).toBeNull();
  });

  it("survives null and undefined", () => {
    expect(parseCustomerTransactionReference(null)).toBeNull();
    expect(parseCustomerTransactionReference(undefined)).toBeNull();
  });
});
