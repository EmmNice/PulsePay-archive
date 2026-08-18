/**
 * Tier 2 identity document tests.
 *
 * ## The defect
 *
 * 9PSB WaaS v3.1 §6a accepts four ID types, and their own reference payload for
 * `wallet_upgrade` sends `"nin": ""` — the NIN is optional, and the document is
 * described by `idType` + `idNumber`.
 *
 * `PsbAdapter` already validated `idType` against exactly those four. The
 * customer-facing route did not: it required `/^\d{11}$/` on `nin` and rejected
 * everything else *before* the adapter was reached. A customer holding only a
 * driver's licence, voter's card or passport could not complete Tier 2 at all —
 * and therefore could not get a virtual card, which requires Tier 2 — even though
 * the provider was perfectly willing to verify them.
 *
 * ## Why the non-NIN formats are checked loosely
 *
 * Only the NIN has a format we can state with confidence (11 digits, NIMC).
 * Licence, voter's card and passport numbers vary by issuing state, year and
 * series, and 9PSB publishes no pattern. A regex invented here would reject valid
 * documents, which is worse than forwarding a malformed one and surfacing the
 * provider's answer. These tests pin that decision deliberately.
 */

import { describe, it, expect } from "vitest";
import {
  KYC_ID_TYPES,
  DEFAULT_KYC_ID_TYPE,
  isKycIdTypeCode,
  listKycIdTypes,
  validateKycId,
} from "../kyc-id-types";

describe("the accepted set matches 9PSB WaaS v3.1 §6a", () => {
  it("has exactly the four documented codes", () => {
    expect(Object.keys(KYC_ID_TYPES).sort()).toEqual(["1", "2", "3", "4"]);
  });

  it("maps each code to the documented document", () => {
    expect(KYC_ID_TYPES["1"].label).toMatch(/NIN/);
    expect(KYC_ID_TYPES["2"].label).toMatch(/Driver/i);
    expect(KYC_ID_TYPES["3"].label).toMatch(/Voter/i);
    expect(KYC_ID_TYPES["4"].label).toMatch(/Passport/i);
  });

  it("defaults to NIN, which is the type 9PSB recommends", () => {
    expect(DEFAULT_KYC_ID_TYPE).toBe("1");
  });

  it("requires an expiry date for every type EXCEPT NIN", () => {
    // §6a: idExpiryDate is "Mandatory, Optional for NIN". A NIN does not expire,
    // so demanding one would make Tier 2 impossible; omitting it for the other
    // three guarantees a provider rejection.
    expect(KYC_ID_TYPES["1"].requiresExpiry).toBe(false);
    expect(KYC_ID_TYPES["2"].requiresExpiry).toBe(true);
    expect(KYC_ID_TYPES["3"].requiresExpiry).toBe(true);
    expect(KYC_ID_TYPES["4"].requiresExpiry).toBe(true);
  });

  it("rejects labels and invented codes, which is what broke Tier 2 before", () => {
    // Plausible-looking labels are all invalid; 9PSB answers with a generic
    // parameter error rather than naming the field.
    for (const bad of ["NIN", "NATIONAL_ID", "National ID", "0", "5", "passport", "", null, undefined, 1]) {
      expect(isKycIdTypeCode(bad as unknown)).toBe(false);
    }
    for (const good of ["1", "2", "3", "4"]) {
      expect(isKycIdTypeCode(good)).toBe(true);
    }
  });

  it("lists all four for a customer-facing picker", () => {
    expect(listKycIdTypes()).toHaveLength(4);
    for (const t of listKycIdTypes()) {
      expect(t.hint.length).toBeGreaterThan(3);
    }
  });
});

describe("NIN validation stays strict", () => {
  it("accepts exactly 11 digits", () => {
    expect(validateKycId({ idType: "1", idNumber: "12345678901" })).toMatchObject({ ok: true, value: "12345678901" });
  });

  it("rejects the wrong length or non-digits", () => {
    for (const bad of ["1234567890", "123456789012", "1234567890a", "abcdefghijk", ""]) {
      const r = validateKycId({ idType: "1", idNumber: bad });
      expect(r.ok, `NIN "${bad}" must be rejected`).toBe(false);
    }
  });

  it("does not demand an expiry date", () => {
    expect(validateKycId({ idType: "1", idNumber: "12345678901" }).ok).toBe(true);
  });

  it("trims surrounding whitespace rather than rejecting it", () => {
    // Customers paste from documents and messages; whitespace is not a real error.
    expect(validateKycId({ idType: "1", idNumber: "  12345678901  " })).toMatchObject({ ok: true, value: "12345678901" });
  });
});

describe("the other three types are now accepted", () => {
  const withExpiry = { idExpiryDate: "2030-01-01" };

  it("accepts a driver's licence", () => {
    expect(validateKycId({ idType: "2", idNumber: "ABC12345AB2", ...withExpiry }).ok).toBe(true);
  });

  it("accepts a voter's card VIN", () => {
    expect(validateKycId({ idType: "3", idNumber: "90F5B7C1234567890", ...withExpiry }).ok).toBe(true);
  });

  it("accepts an international passport number", () => {
    expect(validateKycId({ idType: "4", idNumber: "A01234567", ...withExpiry }).ok).toBe(true);
  });

  it("accepts hyphens and spaces, which real documents contain", () => {
    expect(validateKycId({ idType: "2", idNumber: "LAG-2024-001", ...withExpiry }).ok).toBe(true);
    expect(validateKycId({ idType: "4", idNumber: "A0 123 4567", ...withExpiry }).ok).toBe(true);
  });

  it("requires an expiry date, because 9PSB does", () => {
    for (const type of ["2", "3", "4"]) {
      const r = validateKycId({ idType: type, idNumber: "ABC123456" });
      expect(r.ok).toBe(false);
      expect(r.code).toBe("ID_EXPIRY_REQUIRED");
      expect(r.message).toMatch(/expiry/i);
    }
  });

  it("still rejects an empty or absurd number", () => {
    expect(validateKycId({ idType: "2", idNumber: "", ...withExpiry }).ok).toBe(false);
    expect(validateKycId({ idType: "2", idNumber: "AB", ...withExpiry }).ok).toBe(false);
    expect(validateKycId({ idType: "2", idNumber: "!!!!!!", ...withExpiry }).ok).toBe(false);
  });

  it("does NOT impose an invented format on non-NIN documents", () => {
    // The point of the loose check: these all differ in shape and all are
    // plausible. Rejecting any of them would lock out a real customer.
    const plausible = ["FKJ12345AA1", "ABC-123-XYZ", "PP1234567", "0123456789ABCDEF", "AKW 04A2B3C4"];
    for (const n of plausible) {
      expect(validateKycId({ idType: "2", idNumber: n, ...withExpiry }).ok, n).toBe(true);
    }
  });
});

describe("backward compatibility and defaults", () => {
  it("treats a missing idType as NIN, so existing clients keep working", () => {
    // The old contract was `{ nin }` with no idType at all.
    expect(validateKycId({ idNumber: "12345678901" })).toMatchObject({ ok: true });
    expect(validateKycId({ idNumber: "notanin" }).ok).toBe(false);
  });

  it("names the accepted types when the type is wrong", () => {
    // The old failure was a provider rejection with no useful reason. The error
    // has to say what the value must be.
    const r = validateKycId({ idType: "NIN", idNumber: "12345678901" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("ID_TYPE_INVALID");
    expect(r.message).toContain("1");
    expect(r.message).toMatch(/Driver/i);
    expect(r.message).toMatch(/Passport/i);
  });

  it("never leaks the ID number back in an error message", () => {
    // Error strings end up in logs and support tickets.
    const r = validateKycId({ idType: "1", idNumber: "99999999999x" });
    expect(r.message ?? "").not.toContain("99999999999");
  });
});

describe("the route and the adapter agree", () => {
  /*
   * This test used to read PsbAdapter's source and check that its own private
   * `ID_TYPES` map listed the same four codes as this module. That guarded a real
   * hazard — two copies of the same vocabulary, and a customer who passes this
   * validator only to be rejected by the adapter — but it guarded it by grepping
   * source text, and it could only ever detect divergence, never prevent it.
   *
   * The adapter now imports KYC_ID_TYPES directly, so divergence is impossible by
   * construction rather than merely detected. The remaining risk is that someone
   * reintroduces a private copy, so that is what is asserted: the adapter derives
   * the codes from here and does not restate them.
   *
   * Acceptance of each individual code is proven behaviourally, against the real
   * adapter, in payment/__tests__/psb-tier-upgrade.test.ts.
   */
  it("derives its codes from this module instead of keeping a second copy", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "payment", "adapters", "PsbAdapter.ts"),
      "utf8",
    );

    expect(src, "adapter must import the shared id-type vocabulary").toMatch(
      /import\s*{[^}]*KYC_ID_TYPES[^}]*}\s*from\s*"\.\.\/\.\.\/kyc-id-types\.js"/s,
    );
    // A second, private map is the precise regression this guards.
    expect(src, "adapter must not declare its own ID_TYPES map").not.toMatch(/const ID_TYPES/);
    // The conditional-expiry rule must also come from the shared table rather than
    // being restated as a magic literal.
    expect(src, "expiry rule must read requiresExpiry").toContain("requiresExpiry");
  });

  it("does not send a non-NIN number in the provider's nin field", async () => {
    // 9PSB's own sample sends `"nin": ""`. Feeding a passport number into a field
    // called `nin` would corrupt the provider's record and ours.
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "routes", "routes.ts"), "utf8");
    expect(src).toContain("nin: isNin ? idNumber : \"\"");
  });
});
