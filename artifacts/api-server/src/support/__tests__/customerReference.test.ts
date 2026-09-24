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
    expect(parseCustomerTransactionReference("REF-PP- 541 461")).toBe(541461);
  });

  it("REFUSES a bare PP- reference, because that is a support CASE", () => {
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
      "PP-XFER-541461",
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
