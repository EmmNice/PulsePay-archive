import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildTier2AddressPatch } from "../kyc/tier2Address";
import { buildTier2Documents, emptyTier2Draft, isValidNigerianPostcode, validateTier2Step } from "@workspace/kyc-tier2";

const read = (relative: string) => readFileSync(join(__dirname, "..", relative), "utf8");

const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const residence = {
  houseNumber: "14B",
  streetName: "Adeola Odeku Street",
  city: "Victoria Island",
  state: "Lagos",
  localGovernment: "Eti Osa",
  nearestLandmark: "Opposite Zenith Bank",
};

describe("the 9PSB wallet_upgrade payload is unchanged by the postcode", () => {
  it("carries no postcode, under any spelling", () => {
    const draft = { ...emptyTier2Draft(), ...residence, postalCode: "101241", idNumber: "12345678901" };
    const docs = buildTier2Documents(draft) as unknown as Record<string, unknown>;

    for (const key of ["postalCode", "postal_code", "postcode", "zip", "zipCode"]) {
      expect(docs, `the 9PSB bundle must not carry ${key}`).not.toHaveProperty(key);
    }
    expect(Object.values(docs)).not.toContain("101241");
  });

  it("still carries exactly the §6a fields it did before", () => {
    const draft = {
      ...emptyTier2Draft(),
      ...residence,
      postalCode: "101241",
      idNumber: "12345678901",
      idIssueDate: "2020-01-01",
      placeOfBirth: "Enugu",
    };
    expect(Object.keys(buildTier2Documents(draft)).sort()).toEqual(
      [
        "city",
        "customerSignature",
        "houseNumber",
        "idCardBack",
        "idCardFront",
        "idNumber",
        "idType",
        "idIssueDate",
        "localGovernment",
        "nearestLandmark",
        "pep",
        "placeOfBirth",
        "state",
        "streetName",
        "userPhoto",
        "utilityBill",
      ].sort(),
    );
  });
});

describe("the postcode is a required part of the Tier 2 address step", () => {
  const complete = {
    ...emptyTier2Draft(),
    ...residence,
    pep: "false",
    images: { utilityBill: { base64: "x", bytes: 1 } as any },
  };

  it("blocks the step when it is missing, and says who wants it", () => {
    const { valid, errors } = validateTier2Step("residence", { ...complete, postalCode: "" });
    expect(valid).toBe(false);
    expect(errors.postalCode).toMatch(/postcode/i);
    expect(errors.postalCode).toMatch(/card/i);
  });

  it("rejects a malformed one with an example rather than a rule", () => {
    const { valid, errors } = validateTier2Step("residence", { ...complete, postalCode: "12" });
    expect(valid).toBe(false);
    expect(errors.postalCode).toContain("100001");
  });

  it("passes with a real one", () => {
    expect(validateTier2Step("residence", { ...complete, postalCode: "101241" }).valid).toBe(true);
  });

  it("is part of the draft, so neither client can forget to collect it", () => {
    expect(emptyTier2Draft()).toHaveProperty("postalCode", "");
  });
});

describe("isValidNigerianPostcode matches what NIPOST issues", () => {
  it("accepts real codes", () => {
    for (const code of ["100001", "900001", "270001", "500001", "101241"]) {
      expect(isValidNigerianPostcode(code), code).toBe(true);
    }
  });

  it("rejects a zero leading digit, because the first digit is one of nine zones", () => {
    expect(isValidNigerianPostcode("000000")).toBe(false);
    expect(isValidNigerianPostcode("012345")).toBe(false);
  });

  it("rejects the wrong length and non-digits", () => {
    for (const bad of ["12345", "1000012", "", "  ", "10000A", "abcdef", null, undefined]) {
      expect(isValidNigerianPostcode(bad as any), String(bad)).toBe(false);
    }
  });

  it("tolerates surrounding whitespace, since a pasted value carries it", () => {
    expect(isValidNigerianPostcode("  100001  ")).toBe(true);
  });
});

describe("buildTier2AddressPatch: what Tier 2 is allowed to persist", () => {
  it("joins house number and street into the one street column", () => {
    const patch = buildTier2AddressPatch({ documents: residence });
    expect(patch.streetAddress).toBe("14B Adeola Odeku Street");
    expect(patch.city).toBe("Victoria Island");
  });

  it("keeps a street when only one of the two parts was given", () => {
    expect(
      buildTier2AddressPatch({ documents: { streetName: "Adeola Odeku Street" } }).streetAddress,
    ).toBe("Adeola Odeku Street");
  });

  it("omits fields the customer left blank instead of writing empty strings", () => {
    const patch = buildTier2AddressPatch({ documents: { state: "Lagos" } });
    expect(patch).not.toHaveProperty("streetAddress");
    expect(patch).not.toHaveProperty("city");
    expect(Object.values(patch)).not.toContain("");
  });

  it("refuses a state that is not a Nigerian state", () => {
    expect(buildTier2AddressPatch({ documents: { state: "Wakanda" } })).not.toHaveProperty("state");
  });

  it("refuses an LGA that belongs to a different state, and keeps the state", () => {
    const patch = buildTier2AddressPatch({
      documents: { state: "Lagos", localGovernment: "Nassarawa" },
    });
    expect(patch.state).toBe("Lagos");
    expect(patch).not.toHaveProperty("lga");

    const good = buildTier2AddressPatch({
      documents: { state: "Lagos", localGovernment: "Surulere" },
    });
    expect(good.lga).toBe("Surulere");
  });

  it("writes the postcode and its provenance together, or neither", () => {
    const withCode = buildTier2AddressPatch({ documents: residence, postalCode: "101241" });
    expect(withCode.postalCode).toBe("101241");
    expect(withCode.postalCodeSource).toBe("USER_ENTERED");

    const bad = buildTier2AddressPatch({ documents: residence, postalCode: "12" });
    expect(bad).not.toHaveProperty("postalCode");
    expect(bad).not.toHaveProperty("postalCodeSource");
  });

  it("never records a derived provenance", () => {
    const patch = buildTier2AddressPatch({ documents: residence, postalCode: "101241" });
    expect(patch.postalCodeSource).not.toMatch(/derive|guess|infer|default|auto/i);
  });
});

describe("users.address is filled in when blank and never overwritten", () => {
  it("composes it when the customer has none, so wallet provisioning is not blocked", () => {
    const patch = buildTier2AddressPatch({ documents: residence, existingAddress: "" });
    expect(patch.address).toBeTruthy();
    expect(patch.address).toContain("Adeola Odeku Street");
    expect(patch.address).toContain("Lagos");
  });

  it("leaves an existing one alone", () => {
    const patch = buildTier2AddressPatch({
      documents: residence,
      existingAddress: "12 Old Street, Ikeja, Lagos",
    });
    expect(patch).not.toHaveProperty("address");
    expect(patch.streetAddress).toBe("14B Adeola Odeku Street");
  });

  it("writes nothing when there is no state to anchor it", () => {
    expect(
      buildTier2AddressPatch({ documents: { streetName: "Somewhere" }, existingAddress: "" }),
    ).not.toHaveProperty("address");
  });
});

describe("the KYC route wires it up", () => {
  const routes = codeOnly(read("routes/routes.ts"));

  it("persists the address on the same write that stores the document", () => {
    const handler = routes.slice(routes.indexOf('app.post("/api/kyc/nin"'));
    const body = handler.slice(0, handler.indexOf('app.post("/api/kyc/address"'));
    expect(body).toContain("buildTier2AddressPatch({");
    expect(body).toContain("...addressPatch,");
    expect(body).toMatch(/existingAddress:/);
  });

  it("brings the card sync forward instead of leaving the customer to the next sweep", () => {
    const handler = routes.slice(routes.indexOf('app.post("/api/kyc/nin"'));
    const body = handler.slice(0, handler.indexOf('app.post("/api/kyc/address"'));
    expect(body).toContain("retryCardKycNow");
  });

  it("does not smuggle the postcode into the 9PSB call", () => {
    const handler = routes.slice(routes.indexOf('app.post("/api/kyc/nin"'));
    const start = handler.indexOf("upgradeWalletTier({");
    const upgradeCall = handler.slice(start, handler.indexOf("});", start));
    expect(upgradeCall).toContain("documents:");
    expect(upgradeCall).not.toMatch(/postalCode|postal_code/);
  });
});

describe("POST /api/cards/postal-code", () => {
  const routes = codeOnly(read("routes/routes.ts"));
  const handler = routes.slice(routes.indexOf('app.post("/api/cards/postal-code"'));
  const body = handler.slice(0, handler.indexOf("app.post(", 10));

  it("exists and is authenticated", () => {
    expect(routes).toContain('app.post("/api/cards/postal-code", isAuthenticated');
  });

  it("validates with the shared predicate rather than its own regex", () => {
    expect(body).toContain("isValidNigerianPostcode(postalCode)");
    expect(body).toContain("POSTAL_CODE_INVALID");
  });

  it("records the provenance on the same write", () => {
    expect(body).toMatch(/postalCodeSource:\s*"USER_ENTERED"/);
  });

  it("kicks the sync so the customer is not left waiting for a sweep", () => {
    expect(body).toContain("enqueueAllApprovedTiers");
    expect(body).toContain("retryCardKycNow");
  });

  it("takes no transaction PIN", () => {
    expect(routes).toContain('app.post("/api/cards/postal-code", isAuthenticated, async');
    expect(body).not.toContain("requirePinForDebit");
  });
});

describe("nothing in the server derives a postcode", () => {
  it("has no state-to-postcode table", () => {
    for (const file of ["kyc/tier2Address.ts", "cards/kycSync.ts"]) {
      const source = codeOnly(read(file));
      expect(source, `${file} must not hardcode a postcode`).not.toMatch(/["']100001["']/);
      expect(source, `${file} must not hardcode a postcode`).not.toMatch(/["']900001["']/);
    }
  });

  it("keeps the card KYC sync passing an absent postcode through as absent", () => {
    const sync = codeOnly(read("cards/kycSync.ts"));
    expect(sync).toContain("postalCode: postalCode || undefined");
  });
});

describe("the card KYC sweep runs often enough to not feel like a wait", () => {
  it("runs every five seconds", () => {
    const app = codeOnly(read("app.ts"));
    const job = app.slice(app.indexOf('name: "card-kyc-sync"'));
    expect(job.slice(0, 200)).toMatch(/intervalMs:\s*5_000/);
    expect(job.slice(0, 200)).not.toMatch(/intervalMs:\s*60_000/);
  });
});

describe("only Tier 2 can create a card, and it is decided in one place", () => {
  it("the threshold is FULL_KYC_TIER = 2", () => {
    expect(codeOnly(read("cards/kycSync.ts"))).toMatch(/export const FULL_KYC_TIER = 2;/);
  });

  it("the eligibility check is what enforces it", () => {
    const sync = codeOnly(read("cards/kycSync.ts"));
    const fn = sync.slice(sync.indexOf("export async function cardEligibilityFor"));
    expect(fn.slice(0, 2500)).toContain("KYC_TIER_REQUIRED");
    expect(fn.slice(0, 2500)).toMatch(/kycTier < requiredTier/);
  });

  it("the create route does not re-implement the tier check", () => {
    const routes = codeOnly(read("routes/routes.ts"));
    const handler = routes.slice(routes.indexOf('app.post("/api/cards/create"'));
    const body = handler.slice(0, 4000);
    expect(body).toContain("cardEligibilityFor");
    expect(body).not.toMatch(/kycTier\s*<\s*2/);
  });
});
