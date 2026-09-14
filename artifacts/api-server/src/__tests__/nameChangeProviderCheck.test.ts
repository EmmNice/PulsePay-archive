/**
 * The gate that stops a name change being approved before 9PSB have actually made it.
 *
 * The case that motivates every assertion here is wallet 1100090640: approved on
 * 7 September, `users` moved to the new name, and `wallet_enquiry` still answers
 * "PULSEPAY/BASE FAN" — so every payer who enquired on that account was shown the name the
 * customer was trying to leave behind. The first test in this file is that exact state.
 */
import { describe, it, expect } from "vitest";
import {
  nameTokens,
  expectedProviderName,
  checkProviderHoldsName,
  describeProviderNameCheck,
} from "../nameChangeProviderCheck";

/** first "Godson", last "Chukwuemeka" — the real request behind this work. */
const GODSON = { firstName: "Godson", middleName: null, lastName: "Chukwuemeka" };

describe("the live regression", () => {
  it("refuses while 9PSB still hold the old name", () => {
    const check = checkProviderHoldsName("PULSEPAY/BASE FAN", GODSON);
    expect(check.ok).toBe(false);
    expect(check.ok === false && check.code).toBe("NOT_RENAMED");
  });

  it("passes once 9PSB have amended it", () => {
    // Their rendering: brand prefix, surname first, upper case. None of which we sent.
    expect(checkProviderHoldsName("PULSEPAY/CHUKWUEMEKA GODSON", GODSON).ok).toBe(true);
  });

  it("tells the operator what to do rather than just refusing", () => {
    const said = describeProviderNameCheck(checkProviderHoldsName("PULSEPAY/BASE FAN", GODSON));
    expect(said).toContain("PULSEPAY/BASE FAN");
    expect(said).toContain("CHUKWUEMEKA GODSON");
    expect(said).toMatch(/authorisation letter/i);
  });
});

describe("normalisation", () => {
  it("strips the brand prefix 9PSB add", () => {
    expect(nameTokens("PULSEPAY/OKEKE ADA")).toEqual(["OKEKE", "ADA"]);
  });

  it("strips the prefix our own provisioning fallback wrote", () => {
    /*
     * `PP / <surname> <first>` is what provisioning stored when 9PSB returned no name. It
     * is in production data, so the check has to cope with it as an input.
     */
    expect(nameTokens("PP / Base Fan")).toEqual(["BASE", "FAN"]);
  });

  it("only strips a brand token in leading position", () => {
    /*
     * A blanket token filter would delete part of the name of a customer whose surname
     * collides with the brand. A name check must never edit the name it is checking.
     */
    expect(nameTokens("PULSEPAY/ADA PP")).toEqual(["ADA", "PP"]);
  });

  it("ignores case and accents", () => {
    expect(nameTokens("Chukwuémeka")).toEqual(["CHUKWUEMEKA"]);
  });

  it("removes punctuation rather than splitting on it", () => {
    // The two sides disagree about apostrophes constantly and never about letters.
    expect(nameTokens("O'Brien")).toEqual(["OBRIEN"]);
    expect(nameTokens("Mary-Jane")).toEqual(["MARYJANE"]);
  });

  it("collapses whitespace and empty input", () => {
    expect(nameTokens("  Ada   Obi ")).toEqual(["ADA", "OBI"]);
    expect(nameTokens("")).toEqual([]);
    expect(nameTokens(null)).toEqual([]);
    expect(nameTokens("PULSEPAY/")).toEqual([]);
  });
});

describe("expectedProviderName", () => {
  it("renders the name the way 9PSB will, surname first", () => {
    expect(expectedProviderName(GODSON)).toBe("CHUKWUEMEKA GODSON");
  });

  it("includes a middle name when there is one", () => {
    expect(
      expectedProviderName({ firstName: "Ada", middleName: "Ngozi", lastName: "Obi" }),
    ).toBe("OBI ADA NGOZI");
  });
});

describe("word order carries no meaning", () => {
  it("accepts either order, because the two sides disagree by design", () => {
    expect(checkProviderHoldsName("CHUKWUEMEKA GODSON", GODSON).ok).toBe(true);
    expect(checkProviderHoldsName("GODSON CHUKWUEMEKA", GODSON).ok).toBe(true);
  });
});

describe("extra tokens are refused", () => {
  it("refuses a record that holds the new name AND the old one", () => {
    /*
     * The reason the rule is not "the new name appears somewhere in theirs". This record
     * would still show a payer the old name first.
     */
    const check = checkProviderHoldsName("PULSEPAY/BASE FAN CHUKWUEMEKA GODSON", GODSON);
    expect(check.ok).toBe(false);
    expect(check.ok === false && check.code).toBe("NOT_RENAMED");
  });

  it("refuses somebody else's name entirely", () => {
    expect(checkProviderHoldsName("PULSEPAY/OKEKE ADA", GODSON).ok).toBe(false);
  });

  it("refuses a wallet holding a middle name that is not part of the approval", () => {
    /*
     * A deliberate false negative. Refusing costs one audited override; passing it would
     * put a name at the bank of record that nothing reconciles.
     */
    const check = checkProviderHoldsName("PULSEPAY/CHUKWUEMEKA GODSON MONI", GODSON);
    expect(check.ok).toBe(false);
    expect(check.ok === false && check.code).toBe("NOT_RENAMED");
  });
});

describe("a half-amended wallet is not a pass", () => {
  it("refuses when only the surname has been changed", () => {
    const check = checkProviderHoldsName("PULSEPAY/CHUKWUEMEKA", GODSON);
    expect(check.ok).toBe(false);
    expect(check.ok === false && check.code).toBe("INCOMPLETE");
  });

  it("refuses when only the first name is there", () => {
    expect(checkProviderHoldsName("PULSEPAY/GODSON", GODSON).ok).toBe(false);
  });

  it("does not require a middle name that 9PSB dropped", () => {
    /*
     * 9PSB routinely omit middle names. Refusing on that would make the common case the
     * overridden case, and an override an operator uses every day stops being a control.
     */
    const withMiddle = { firstName: "Ada", middleName: "Ngozi", lastName: "Obi" };
    expect(checkProviderHoldsName("PULSEPAY/OBI ADA", withMiddle).ok).toBe(true);
  });
});

describe("absence of evidence is its own outcome", () => {
  it("does not report a missing name as a failed rename", () => {
    /*
     * Distinct from NOT_RENAMED so the operator is not sent to chase 9PSB about something
     * that may already be done.
     */
    for (const empty of ["", "   ", "PULSEPAY/", null, undefined]) {
      const check = checkProviderHoldsName(empty as any, GODSON);
      expect(check.ok).toBe(false);
      expect(check.ok === false && check.code).toBe("NO_PROVIDER_NAME");
    }
    expect(describeProviderNameCheck(checkProviderHoldsName("", GODSON))).toMatch(
      /did not return a name/i,
    );
  });
});

describe("the verdict always carries both names", () => {
  it("reports what is held and what was expected, pass or fail", () => {
    /*
     * The admin screen and the compliance record both need the pair. A verdict that only
     * says "no" cannot be audited afterwards.
     */
    const bad = checkProviderHoldsName("PULSEPAY/BASE FAN", GODSON);
    expect(bad.heldName).toBe("PULSEPAY/BASE FAN");
    expect(bad.expected).toBe("CHUKWUEMEKA GODSON");
    const good = checkProviderHoldsName("PULSEPAY/CHUKWUEMEKA GODSON", GODSON);
    expect(good.heldName).toBe("PULSEPAY/CHUKWUEMEKA GODSON");
    expect(good.expected).toBe("CHUKWUEMEKA GODSON");
  });
});
