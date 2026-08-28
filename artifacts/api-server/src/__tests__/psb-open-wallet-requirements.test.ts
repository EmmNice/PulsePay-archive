/**
 * Every field 9PSB require is one we actually collect — enforced, not remembered.
 *
 * ## The incident this prevents recurring
 *
 * `open_wallet` needs a gender. Our forms asked for it OPTIONALLY, so customers finished
 * identity verification and were left with no account number. It took weeks to find,
 * because the provider's rejection was rewritten into "please try again shortly" — advice
 * that could not work, since the data was absent — and the missing field was never named
 * to the customer or to support.
 *
 * Gender was not a special case. An audit found five more fields that could reach the
 * provider empty or fabricated: `placeOfBirth` (never written by anything, `""` on every
 * call), `address` (null for the cohort backfilled to step COMPLETE), `phoneNo` (coerced
 * to `""` on both retry paths), `email` (substituted with a synthetic
 * `<userId>@pulsepay.app`), and `lastName`/`otherNames`.
 *
 * ## Why this test is shaped the way it is
 *
 * The failure was not that someone wrote bad code. It was that **the provider's contract
 * and our collection forms were two lists maintained by hand**, and nothing compared them.
 * So this test does the comparing: it parses `OpenWalletParams` out of the provider module
 * and asserts every required field is accounted for in `PROVISIONING_REQUIREMENTS`.
 *
 * Adding a required field to the provider interface therefore FAILS this test until
 * somebody decides how it is collected. That is the guard. Asserting "gender is required"
 * would only pin the one instance we already know about.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const PSB_WAAS = fs.readFileSync(path.join(SRC, "psb-waas.ts"), "utf8");
const ROUTES = fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8");

const {
  PROVISIONING_REQUIREMENTS,
  checkProvisioningReadiness,
  describeProvisioningGaps,
} = await import("@workspace/onboarding-profile");

/** `OpenWalletParams`, split by whether the field is optional in the interface. */
const providerContract = (() => {
  const at = PSB_WAAS.indexOf("export interface OpenWalletParams {");
  expect(at, "OpenWalletParams not found — has psb-waas.ts been restructured?").toBeGreaterThan(-1);
  const decl = PSB_WAAS.slice(at, PSB_WAAS.indexOf("\n}", at));
  const required: string[] = [];
  const optional: string[] = [];
  for (const m of decl.matchAll(/^\s{2}(\w+)(\??):\s/gm)) {
    (m[2] === "?" ? optional : required).push(m[1]);
  }
  return { required, optional };
})();

/**
 * Provider field name → the customer-record field that supplies it.
 *
 * Explicit rather than inferred, because the two vocabularies genuinely differ and the
 * mapping is a decision: `otherNames` is composed from first + middle name, and
 * `transactionTrackingRef` is derived by us rather than collected from anybody.
 */
const SUPPLIED_BY: Record<string, string | null> = {
  bvn: "bvn",
  dateOfBirth: "dateOfBirth",
  gender: "gender",
  lastName: "lastName",
  otherNames: "firstName", // composed from firstName + middleName
  phoneNo: "phone",
  email: "email",
  placeOfBirth: "placeOfBirth",
  address: "address",
  // Derived by us from the user id — never collected, so nothing to require.
  transactionTrackingRef: null,
};

describe("the provider contract is fully accounted for", () => {
  it("parsed a plausible interface, so a silent parse failure cannot pass this file", () => {
    expect(providerContract.required.length).toBeGreaterThanOrEqual(9);
    expect(providerContract.required).toContain("gender");
    expect(providerContract.optional).toContain("nationalIdentityNo");
  });

  it("every REQUIRED provider field maps to a customer-record field", () => {
    /*
     * The check that would have caught the original bug at the moment the field was
     * introduced, rather than after customers were stranded.
     */
    for (const field of providerContract.required) {
      expect(
        Object.prototype.hasOwnProperty.call(SUPPLIED_BY, field),
        `open_wallet requires "${field}" but nothing in this test says where it comes ` +
          `from. Decide how it is collected, then add it to SUPPLIED_BY and to ` +
          `PROVISIONING_REQUIREMENTS.`,
      ).toBe(true);
    }
  });

  it("every collected provider field has a stated requirement and a message for the customer", () => {
    const declared = new Set(PROVISIONING_REQUIREMENTS.map((r) => r.field as string));
    for (const field of providerContract.required) {
      const source = SUPPLIED_BY[field];
      if (source === null) continue; // derived, not collected
      expect(
        declared.has(source),
        `open_wallet requires "${field}" (from the customer's "${source}") but ` +
          `PROVISIONING_REQUIREMENTS does not mention it, so nothing checks it before ` +
          `provisioning and the customer would never be told it was missing.`,
      ).toBe(true);
    }
  });

  it("every requirement explains itself, for the next person and for the audit trail", () => {
    for (const r of PROVISIONING_REQUIREMENTS) {
      expect(r.customerMessage.length, `${r.field} has no customer message`).toBeGreaterThan(10);
      expect(r.rationale.length, `${r.field} has no rationale`).toBeGreaterThan(20);
      // The customer must never be told about the provider — they have no relationship
      // with them and cannot act on it.
      expect(r.customerMessage).not.toMatch(/9PSB|9 Payment|provider/i);
    }
  });
});

describe("readiness refuses on the right fields", () => {
  const complete = {
    bvn: "22222222222",
    dateOfBirth: "1990-05-12",
    gender: "male",
    lastName: "Obi",
    firstName: "Ada",
    phone: "08030000000",
    email: "ada@example.com",
    address: "12 Adeola Odeku Street, Lagos",
    placeOfBirth: "Lagos",
  };

  it("passes a complete profile", () => {
    const r = checkProvisioningReadiness(complete);
    expect(r.ready).toBe(true);
    expect(r.missing).toEqual([]);
    expect(r.incomplete).toEqual([]);
  });

  it("treats gender 0 as PRESENT — male is not a missing value", () => {
    /*
     * The trap this whole area keeps falling into. `0` is 9PSB's code for male and it is
     * falsy, so a `!value` presence check rejects every male customer. That is not
     * hypothetical: we spent a day suspecting the provider of exactly this bug.
     */
    expect(checkProvisioningReadiness({ ...complete, gender: 0 }).ready).toBe(true);
    expect(checkProvisioningReadiness({ ...complete, gender: 1 }).ready).toBe(true);
  });

  it("refuses on each blocking field, and says which", () => {
    for (const field of ["bvn", "dateOfBirth", "gender", "lastName", "phone", "email"] as const) {
      const r = checkProvisioningReadiness({ ...complete, [field]: null });
      expect(r.ready, `${field} should block provisioning`).toBe(false);
      expect(r.missing.map((m) => m.field)).toContain(field);
      expect(describeProvisioningGaps(r).length).toBeGreaterThan(10);
    }
  });

  it("does NOT refuse on address or place of birth, which the provider accepts empty", () => {
    /*
     * Proven by sandbox probe on 2026-08-29: open_wallet returned SUCCESS with both empty,
     * while returning "Gender can not be null" for an absent gender. Making these blocking
     * would strand every customer today over fields the provider does not ask for — the
     * mirror image of the original mistake, and just as harmful.
     */
    const r = checkProvisioningReadiness({ ...complete, address: null, placeOfBirth: null });
    expect(r.ready).toBe(true);
    expect(r.incomplete.map((m) => m.field).sort()).toEqual(["address", "placeOfBirth"]);
  });

  it("treats whitespace as absent", () => {
    // A form that submits " " must not count as a supplied surname.
    expect(checkProvisioningReadiness({ ...complete, lastName: "   " }).ready).toBe(false);
  });

  it("lists EVERY blocking gap at once, not just the first", () => {
    /*
     * Fixing one field only to be told about the next is what made the original failure
     * feel like a broken product rather than an incomplete profile.
     */
    const r = checkProvisioningReadiness({ ...complete, gender: null, phone: null, email: null });
    expect(r.missing).toHaveLength(3);
    const message = describeProvisioningGaps(r);
    expect(message).toMatch(/gender/i);
    expect(message).toMatch(/phone/i);
    expect(message).toMatch(/email/i);
  });
});

describe("provisioning uses the preflight and stops fabricating values", () => {
  const provisioning = (() => {
    const at = ROUTES.indexOf("async function provisionPsbWallet(");
    expect(at).toBeGreaterThan(-1);
    return ROUTES.slice(at, at + 12000);
  })();

  it("runs the shared readiness check before calling the provider", () => {
    expect(provisioning).toContain("checkProvisioningReadiness({");
    expect(provisioning).toContain("if (!readiness.ready)");
  });

  it("no longer invents an email address", () => {
    /*
     * `opts.user?.email || `${opts.userId}@pulsepay.app`` opened a bank account against an
     * address that does not exist and cannot receive a statement, a dispute notice or a
     * security alert. Fabricating an identity field is worse than failing.
     */
    const live = provisioning.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(live).not.toContain("@pulsepay.app");
  });

  it("names the missing fields on the error so the customer can act", () => {
    expect(provisioning).toContain("PROVISIONING_DATA_INCOMPLETE");
    expect(provisioning).toContain("err.missingFields");
    expect(provisioning).toContain("describeProvisioningGaps(readiness)");
  });

  it("keeps GENDER_REQUIRED as the code when gender is the only gap", () => {
    // The customer-facing route and the admin repair tool already branch on it; changing
    // the code would silently break the "re-send with a gender" recovery path.
    expect(provisioning).toContain('? "GENDER_REQUIRED"');
  });

  it("passes the specific message through to the customer instead of 'try again shortly'", () => {
    const record = ROUTES.slice(ROUTES.indexOf("async function recordProvisioningFailure("));
    expect(record.slice(0, 1500)).toContain('err?.code === "PROVISIONING_DATA_INCOMPLETE"');
  });
});
