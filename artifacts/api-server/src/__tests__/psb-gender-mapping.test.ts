/**
 * 9PSB's gender codes: **0 = Male, 1 = Female**.
 *
 * Confirmed in writing by 9PSB on 2026-08-29, in answer to our question about which
 * values `open_wallet` accepts. It also matches §3 of the WAAS documentation.
 *
 * ## Why a mapping this small deserves its own test file
 *
 * Because it has already been wrong, silently, in production. An earlier implementation
 * used `1 = Male` and `2 = Female`, and defaulted to `1` when the value was missing. The
 * consequences of that were invisible from the outside:
 *
 *   • every MALE customer was registered at the bank as female (1 means female);
 *   • every FEMALE customer was sent `2`, which is not a value 9PSB defines;
 *   • a customer with NO gender was silently registered as female by the default.
 *
 * None of it failed. Wallets opened, account numbers were issued, and the KYC record held
 * at the bank simply did not match the person — which is a regulatory data-integrity
 * problem that surfaces at audit, or when a customer disputes something, long after the
 * fact. A wrong value that the provider accepts is far more dangerous than one it rejects.
 *
 * There was no test. The mapping was corrected on the strength of reading §3, and nothing
 * would have caught it being changed back — including a plausible "fix" from somebody
 * seeing `0` and assuming it meant "unset".
 *
 * ## What is deliberately NOT tested here
 *
 * Whether 9PSB accept the integer `0`. We suspected their validation might treat zero as a
 * missing field, because their rejection message for an absent gender reads "Gender can
 * not be null" and `0` is falsy in most languages. They have now confirmed `0` is the
 * value for male, so that concern is closed — and it was never ours to assert in a unit
 * test anyway. The real cause of our provisioning failures was that we asked customers for
 * gender OPTIONALLY; see `kyc-gender-required.test.ts`.
 */
import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { toPsbGender, normalizeGenderLabel } = await import("../psb-format.js");

describe("toPsbGender — the codes 9PSB confirmed", () => {
  it("maps male to 0", () => {
    /*
     * The assertion that would have caught the historical bug. Stated as its own case,
     * separately from female, because the failure mode was not "the mapping is broken" —
     * it was "the mapping is inverted", and an inverted mapping passes any test that only
     * checks the two values are different.
     */
    expect(toPsbGender("male")).toBe(0);
    expect(toPsbGender("Male")).toBe(0);
    expect(toPsbGender("MALE")).toBe(0);
    expect(toPsbGender("m")).toBe(0);
    expect(toPsbGender("M")).toBe(0);
  });

  it("maps female to 1", () => {
    expect(toPsbGender("female")).toBe(1);
    expect(toPsbGender("Female")).toBe(1);
    expect(toPsbGender("f")).toBe(1);
    expect(toPsbGender("F")).toBe(1);
  });

  it("never maps male to 1 or female to 0 — the inversion that shipped once", () => {
    // Explicit, because this is the specific defect that reached production and was
    // invisible: 9PSB accepted the wrong value without complaint.
    expect(toPsbGender("male")).not.toBe(1);
    expect(toPsbGender("female")).not.toBe(0);
  });

  it("never emits 2, which 9PSB do not define", () => {
    // The old implementation sent 2 for female. It is not in their spec.
    for (const input of ["male", "female", "m", "f", 0, 1, "0", "1"]) {
      expect([0, 1]).toContain(toPsbGender(input as any));
    }
  });

  it("passes an already-coded value through unchanged", () => {
    // Callers may hold either a label or a code; both must land on the same wire value.
    expect(toPsbGender(0)).toBe(0);
    expect(toPsbGender(1)).toBe(1);
    expect(toPsbGender("0")).toBe(0);
    expect(toPsbGender("1")).toBe(1);
  });

  it("returns a NUMBER, not a string", () => {
    /*
     * `{"gender":0}` and `{"gender":"0"}` are different requests. 9PSB document a numeric
     * code, and this is the boundary where the type is decided — a string here would be a
     * silent contract change that only shows up as a provider rejection.
     */
    expect(typeof toPsbGender("male")).toBe("number");
    expect(typeof toPsbGender("0")).toBe("number");
    expect(JSON.stringify({ gender: toPsbGender("male") })).toBe('{"gender":0}');
  });

  it("THROWS rather than guessing when the value is absent or unrecognised", () => {
    /*
     * The most important property in this file, and the reason the old default was
     * dangerous. There is no safe fallback: silently choosing one registers a real person
     * at a bank under a gender they did not give, and the provider will accept it.
     *
     * Throwing is what makes the customer's provisioning fail loudly instead — which is
     * recoverable, and is now prevented upstream by asking for the field at verification.
     */
    for (const input of [null, undefined, "", "  ", "other", "unknown", "male ish", 2, -1, 99]) {
      expect(() => toPsbGender(input as any), `should throw for ${JSON.stringify(input)}`).toThrow();
    }
  });

  it("does not treat a stray whitespace-padded label as unmappable", () => {
    // A value that came from a form or a provider record may carry padding. Rejecting
    // that would strand a customer whose gender we actually do know.
    expect(toPsbGender(" male ")).toBe(0);
    expect(toPsbGender("  FEMALE  ")).toBe(1);
  });
});

describe("normalizeGenderLabel — what gets STORED", () => {
  it("canonicalises every recognised spelling to one of two labels", () => {
    /*
     * 9PSB are inconsistent about how they report gender on the identity endpoints — the
     * collection shows "Male" on a BVN record and "m" on a NIN record — and a customer
     * form can supply anything. One canonical spelling in the database is what makes a
     * later provisioning retry deterministic.
     */
    for (const input of ["male", "Male", "M", "m", 0, "0", " male "]) {
      expect(normalizeGenderLabel(input as any)).toBe("male");
    }
    for (const input of ["female", "Female", "F", "f", 1, "1", " FEMALE "]) {
      expect(normalizeGenderLabel(input as any)).toBe("female");
    }
  });

  it("returns null instead of throwing, because it runs while saving a PASSED verification", () => {
    /*
     * The deliberate asymmetry with `toPsbGender`. This runs when persisting an identity
     * check the customer has just succeeded at, and an unmappable gender must not discard
     * that success — the strict conversion happens later, at the provider boundary.
     */
    for (const input of [null, undefined, "", "other", "unknown", 2]) {
      expect(normalizeGenderLabel(input as any)).toBeNull();
    }
  });

  it("round-trips through toPsbGender", () => {
    // What is stored must always be convertible to what is sent. If these two ever
    // disagree, a customer verifies successfully and then cannot be provisioned.
    expect(toPsbGender(normalizeGenderLabel("M"))).toBe(0);
    expect(toPsbGender(normalizeGenderLabel("f"))).toBe(1);
    expect(toPsbGender(normalizeGenderLabel(0))).toBe(0);
    expect(toPsbGender(normalizeGenderLabel(1))).toBe(1);
  });
});
