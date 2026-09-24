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

const SUPPLIED_BY: Record<string, string | null> = {
  bvn: "bvn",
  dateOfBirth: "dateOfBirth",
  gender: "gender",
  lastName: "lastName",
  otherNames: "firstName",
  phoneNo: "phone",
  email: "email",
  placeOfBirth: "placeOfBirth",
  address: "address",
  transactionTrackingRef: null,
};

describe("the provider contract is fully accounted for", () => {
  it("parsed a plausible interface, so a silent parse failure cannot pass this file", () => {
    expect(providerContract.required.length).toBeGreaterThanOrEqual(9);
    expect(providerContract.required).toContain("gender");
    expect(providerContract.optional).toContain("nationalIdentityNo");
  });

  it("every REQUIRED provider field maps to a customer-record field", () => {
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
      if (source === null) continue;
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
    const r = checkProvisioningReadiness({ ...complete, address: null, placeOfBirth: null });
    expect(r.ready).toBe(true);
    expect(r.incomplete.map((m) => m.field).sort()).toEqual(["address", "placeOfBirth"]);
  });

  it("treats whitespace as absent", () => {
    expect(checkProvisioningReadiness({ ...complete, lastName: "   " }).ready).toBe(false);
  });

  it("lists EVERY blocking gap at once, not just the first", () => {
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
    const live = provisioning.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(live).not.toContain("@pulsepay.app");
  });

  it("names the missing fields on the error so the customer can act", () => {
    expect(provisioning).toContain("PROVISIONING_DATA_INCOMPLETE");
    expect(provisioning).toContain("err.missingFields");
    expect(provisioning).toContain("describeProvisioningGaps(readiness)");
  });

  it("keeps GENDER_REQUIRED as the code when gender is the only gap", () => {
    expect(provisioning).toContain('? "GENDER_REQUIRED"');
  });

  it("passes the specific message through to the customer instead of 'try again shortly'", () => {
    const record = ROUTES.slice(ROUTES.indexOf("async function recordProvisioningFailure("));
    expect(record.slice(0, 1500)).toContain('err?.code === "PROVISIONING_DATA_INCOMPLETE"');
  });
});
