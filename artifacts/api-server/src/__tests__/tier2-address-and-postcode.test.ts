/**
 * server/__tests__/tier2-address-and-postcode.test.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Tier 2 keeps the address it collects, the postcode is asked for rather than derived, and
 * 9PSB's payload is untouched by either.
 *
 * ## The defect this pins
 *
 * The Tier 2 wizard asks for a full residential address — house number, street, landmark,
 * city, state, LGA — plus a photographed utility bill proving it. `POST /api/kyc/nin`
 * forwarded all of it to 9PSB and persisted **none** of it, keeping only the ID document.
 *
 * `missingCardDetails` reads `street_address`, `city`, `state` and `postal_code`, and those
 * columns are written by exactly one screen: the onboarding profile step. So the sequence a
 * customer actually experienced was:
 *
 *   1. Complete Tier 2. Told they are verified.
 *   2. Open Create Card. Told PulsePay needs more detail on their profile.
 *   3. Sent to a different screen to type the address they typed in step 1.
 *
 * That is the "users wait a long time to create a card" complaint, and its cause is a
 * missing `db.update` rather than a slow provider.
 *
 * ## The two things that must NOT change
 *
 * **9PSB's payload.** The postcode exists only because the card issuer refuses a KYC
 * submission without one; 9PSB has no postcode field in §6a. Adding an unrecognised key to
 * the `wallet_upgrade` bundle to satisfy a different provider risks a validation rejection
 * on the upgrade itself — which would break Tier 2, and therefore the naira wallet, for
 * everyone in order to help cards. Asserted below as an exact key set.
 *
 * **`users.address`.** That single derived string is what 9PSB `open_wallet` receives, and
 * `checkProvisioningReadiness` refuses to provision without it. A Tier 2 customer already
 * has a wallet, so their `address` is a value 9PSB has already accepted. It may be filled in
 * when blank; it may never be overwritten.
 *
 * ## And the postcode is asked for, never derived
 *
 * The proposal was to backfill it from the customer's state — Lagos → 100001, Abuja →
 * 900001. Those are real NIPOST head-office codes, which is what makes the shortcut
 * tempting. It is still a statement to a licensed issuer about where somebody lives that
 * nobody checked and the customer never saw, and a state contains hundreds of delivery areas
 * of which the head office is almost certainly not theirs. A wrong code that looks confirmed
 * is worse than a blank one. The tests at the end are what stop that shortcut reappearing.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildTier2AddressPatch } from "../kyc/tier2Address";
import { buildTier2Documents, emptyTier2Draft, isValidNigerianPostcode, validateTier2Step } from "@workspace/kyc-tier2";

const read = (relative: string) => readFileSync(join(__dirname, "..", relative), "utf8");

/** Comments stripped — the docblocks quote the values and rules under test. */
const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** A residence block as the wizard would submit it. */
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
    // Belt and braces: the value itself must not appear under some other name either.
    expect(Object.values(docs)).not.toContain("101241");
  });

  it("still carries exactly the §6a fields it did before", () => {
    /*
     * An exact key set, not a subset check. A subset check passes when a field is ADDED,
     * which is the failure mode being guarded — the whole risk is an extra key reaching a
     * strict provider validator.
     */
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
    // The customer has never been asked for a postcode by a Nigerian bank. The message has
    // to explain itself or it reads as a broken field.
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
    // Ikeja HO (Lagos), Garki (Abuja), Lokoja (Kogi), Port Harcourt — the documented
    // head-office codes, and the lowest assigned code is 100001.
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
    // Better than nothing, and the issuer does not validate the line.
    expect(
      buildTier2AddressPatch({ documents: { streetName: "Adeola Odeku Street" } }).streetAddress,
    ).toBe("Adeola Odeku Street");
  });

  it("omits fields the customer left blank instead of writing empty strings", () => {
    /*
     * Tier 2 is resubmittable. A second attempt with one field cleared must not erase what
     * the first attempt got right, so absence and emptiness are not the same thing.
     */
    const patch = buildTier2AddressPatch({ documents: { state: "Lagos" } });
    expect(patch).not.toHaveProperty("streetAddress");
    expect(patch).not.toHaveProperty("city");
    expect(Object.values(patch)).not.toContain("");
  });

  it("refuses a state that is not a Nigerian state", () => {
    expect(buildTier2AddressPatch({ documents: { state: "Wakanda" } })).not.toHaveProperty("state");
  });

  it("refuses an LGA that belongs to a different state, and keeps the state", () => {
    /*
     * The case that makes this worth checking: several LGA names repeat across states.
     * Surulere is in both Lagos and Oyo, so a pair can be individually valid and jointly
     * wrong. Dropping the LGA must not also discard a good state.
     */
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

    // A value with no source, or a source with no value, is the ambiguity the column exists
    // to remove — so an invalid code contributes nothing at all.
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
    /*
     * The dangerous case. `users.address` is the string 9PSB `open_wallet` was given for
     * this customer's existing wallet, possibly after a correction. Recomposing it would
     * replace a value the bank accepted with one it has never seen, and the card issuer
     * reads the structured columns rather than this one — so there is no upside to weigh
     * against that.
     */
    const patch = buildTier2AddressPatch({
      documents: residence,
      existingAddress: "12 Old Street, Ikeja, Lagos",
    });
    expect(patch).not.toHaveProperty("address");
    // The structured columns are still written — only the derived line is protected.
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
    /*
     * Bound to the `/api/kyc/nin` handler rather than searched for globally, and to the
     * write that happens regardless of the provider's verdict — a patch applied only on
     * SUCCESS would leave a declined customer to type their address again after correcting
     * one field.
     */
    const handler = routes.slice(routes.indexOf('app.post("/api/kyc/nin"'));
    const body = handler.slice(0, handler.indexOf('app.post("/api/kyc/address"'));
    expect(body).toContain("buildTier2AddressPatch({");
    expect(body).toContain("...addressPatch,");
    // The current address is read and passed in — that argument is what protects it.
    expect(body).toMatch(/existingAddress:/);
  });

  it("brings the card sync forward instead of leaving the customer to the next sweep", () => {
    const handler = routes.slice(routes.indexOf('app.post("/api/kyc/nin"'));
    const body = handler.slice(0, handler.indexOf('app.post("/api/kyc/address"'));
    expect(body).toContain("retryCardKycNow");
  });

  it("does not smuggle the postcode into the 9PSB call", () => {
    /*
     * The route builds `documents: { ...(req.body?.documents ?? {}), idType, idNumber }`.
     * A `postalCode` added to that spread is the mistake this asserts against, and it would
     * be invisible in the client tests because the client sends the field correctly.
     */
    const handler = routes.slice(routes.indexOf('app.post("/api/kyc/nin"'));
    /*
     * Bounded to the END of the call, not to a fixed number of characters. A fixed window
     * read past the closing `});` into the address block that follows — which mentions
     * `postalCode` legitimately — and failed for the wrong reason. A window that can
     * over-read is also a window that can PASS for the wrong reason on a different day.
     */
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
    // Two copies of "what a Nigerian postcode looks like" is how they drift apart, and this
    // is the value the card issuer refuses submissions over.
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
    /*
     * No money moves and no spending capability changes — it writes one address component,
     * the same one the profile form writes ungated. A PIN here would make correcting an
     * address harder than spending money, and gates that are not about authorisation are how
     * customers learn to enter their PIN whenever anything asks.
     */
    expect(routes).toContain('app.post("/api/cards/postal-code", isAuthenticated, async');
    expect(body).not.toContain("requirePinForDebit");
  });
});

describe("nothing in the server derives a postcode", () => {
  it("has no state-to-postcode table", () => {
    /*
     * The rejected shortcut, asserted as absent rather than merely undocumented. The two
     * values from the original proposal are searched for as literals because a fallback map
     * would almost certainly contain them.
     */
    for (const file of ["kyc/tier2Address.ts", "cards/kycSync.ts"]) {
      const source = codeOnly(read(file));
      expect(source, `${file} must not hardcode a postcode`).not.toMatch(/["']100001["']/);
      expect(source, `${file} must not hardcode a postcode`).not.toMatch(/["']900001["']/);
    }
  });

  it("keeps the card KYC sync passing an absent postcode through as absent", () => {
    /*
     * `buildVerifiedProfile` must not default one in. The issuer naming the missing field is
     * what surfaces the gap as a single fixable thing rather than an opaque refusal.
     */
    const sync = codeOnly(read("cards/kycSync.ts"));
    expect(sync).toContain("postalCode: postalCode || undefined");
  });
});

describe("the card KYC sweep runs often enough to not feel like a wait", () => {
  it("is a one-minute interval", () => {
    /*
     * This sweep's interval IS the delay between finishing Tier 2 and being able to create a
     * card, so it is a product decision rather than an ops one. At five minutes a customer who
     * verified and went straight to Cards waited minutes with nothing wrong and nothing to do.
     */
    const app = codeOnly(read("app.ts"));
    const job = app.slice(app.indexOf('scheduleCronJob("card-kyc-sync"'));
    expect(job.slice(0, 120)).toContain("60_000");
    expect(job.slice(0, 120)).not.toContain("5 * 60_000");
  });
});

describe("only Tier 2 can create a card, and it is decided in one place", () => {
  it("the threshold is FULL_KYC_TIER = 2", () => {
    /*
     * Read from source rather than imported. `cards/kycSync.ts` opens a database connection
     * at module load, so importing it here fails with "No database configured" — the
     * constant is not worth a test-only DB.
     */
    expect(codeOnly(read("cards/kycSync.ts"))).toMatch(/export const FULL_KYC_TIER = 2;/);
  });

  it("the eligibility check is what enforces it", () => {
    const sync = codeOnly(read("cards/kycSync.ts"));
    const fn = sync.slice(sync.indexOf("export async function cardEligibilityFor"));
    expect(fn.slice(0, 2500)).toContain("KYC_TIER_REQUIRED");
    expect(fn.slice(0, 2500)).toMatch(/kycTier < requiredTier/);
  });

  it("the create route does not re-implement the tier check", () => {
    /*
     * It used to, and the duplicate is why `kyc_bypass_attempt` could be recorded twice and
     * why two thresholds could drift. `cardEligibilityFor` asks the tier question and the one
     * the route could not — whether the ISSUER has cleared the customer.
     */
    const routes = codeOnly(read("routes/routes.ts"));
    const handler = routes.slice(routes.indexOf('app.post("/api/cards/create"'));
    const body = handler.slice(0, 4000);
    expect(body).toContain("cardEligibilityFor");
    expect(body).not.toMatch(/kycTier\s*<\s*2/);
  });
});
