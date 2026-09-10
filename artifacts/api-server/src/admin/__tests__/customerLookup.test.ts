import { describe, expect, it } from "vitest";

import { classifyQuery } from "../customerLookupQuery.js";

/**
 * The lookup routing is pure, so it is tested without a database. These pin the rule
 * that an operator can paste ANY identifier and the right families get searched — and,
 * critically, that a 10-digit string resolves as an account number (a prefix must not).
 */
describe("classifyQuery", () => {
  it("recognises an email", () => {
    const p = classifyQuery("ada@example.com");
    expect(p.isEmail).toBe(true);
    expect(p.isAccountNumber).toBe(false);
    expect(p.isFreeText).toBe(true);
  });

  it("treats exactly ten digits as an account number", () => {
    const p = classifyQuery("0123456789");
    expect(p.isAccountNumber).toBe(true);
    expect(p.digits).toBe("0123456789");
  });

  it("does not treat nine or eleven digits as an account number", () => {
    expect(classifyQuery("012345678").isAccountNumber).toBe(false);
    expect(classifyQuery("08031234567").isAccountNumber).toBe(false);
  });

  it("treats an 11-digit NG mobile number as a phone but not an account", () => {
    const p = classifyQuery("08031234567");
    expect(p.isPhone).toBe(true);
    expect(p.isAccountNumber).toBe(false);
  });

  it("extracts digits from a formatted phone number", () => {
    const p = classifyQuery("+234 803 123 4567");
    expect(p.digits).toBe("2348031234567");
    expect(p.isPhone).toBe(true);
  });

  it("normalises a case reference in any casing or bare form", () => {
    expect(classifyQuery("PP-102394").caseReference).toBe("PP-102394");
    expect(classifyQuery("pp-102394").caseReference).toBe("PP-102394");
    expect(classifyQuery("102394").caseReference).toBe("PP-102394");
  });

  it("recognises a UUID transaction reference", () => {
    const p = classifyQuery("3e55a061-e853-468b-aaa3-9681c952e7d8");
    expect(p.isUuid).toBe(true);
  });

  it("treats a plain name as free text, not an identifier", () => {
    const p = classifyQuery("Ada Obi");
    expect(p.isFreeText).toBe(true);
    expect(p.isEmail).toBe(false);
    expect(p.isAccountNumber).toBe(false);
    expect(p.isUuid).toBe(false);
  });

  it("is empty for a blank query", () => {
    const p = classifyQuery("   ");
    expect(p.trimmed).toBe("");
    expect(p.isFreeText).toBe(false);
  });
});
