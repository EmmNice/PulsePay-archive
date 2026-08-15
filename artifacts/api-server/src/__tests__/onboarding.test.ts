/**
 * Staged onboarding: the rules that decide where a customer goes next.
 *
 * ## What these pin
 *
 * 1. EXISTING CUSTOMERS ARE NOT DRAGGED BACK THROUGH ONBOARDING. `onboarding_step`
 *    defaults to 'ACCOUNT'; without the backfill every existing customer would
 *    wake up at step one of a flow they finished months ago.
 * 2. THE STEP ORDER IS SERVER-ENFORCED. A client can post the steps in any order.
 * 3. A BVN-SOURCED DATE OF BIRTH IS NEVER OVERWRITTEN by a typed one — that would
 *    break the BVN match on every later provider call, silently.
 * 4. PHONE VERIFICATION FOLLOWS THE PROVIDER. Hard-requiring it with no SMS
 *    provider configured would lock out every new customer, because `sendSms()`
 *    returns silently without a key.
 * 5. THE NEXT ACTION IS RESOLVED IN ONE PLACE, so the dashboard cannot show "no
 *    account, no error, no call to action" all at once — which is what it did.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  ONBOARDING_STEPS,
  stepIndex,
  normaliseStep,
  onboardingComplete,
  validateDateOfBirth,
  buildOnboardingStatus,
} = await import("../onboarding.js");
const { normalizeNgPhone, isPlausibleEmail, CURRENT_TERMS_VERSION } = await import("../localAuth.js");

/** A user row shaped like the real one, defaulting to a fresh registration. */
function user(over: Record<string, unknown> = {}) {
  return {
    onboardingStep: "VERIFY",
    isVerified: false,
    phoneVerified: false,
    phone: "08012345678",
    dateOfBirth: null,
    dateOfBirthSource: null,
    gender: null,
    streetAddress: null,
    city: null,
    state: null,
    lga: null,
    kycTier: 0,
    bvnVerified: false,
    ninVerified: false,
    identityStatus: null,
    kycStatus: null,
    kycRejectionReason: null,
    walletAccountReference: null,
    walletProvisioningError: null,
    ...over,
  };
}

let savedTermii: string | undefined;
beforeEach(() => {
  savedTermii = process.env.TERMII_API_KEY;
});
afterEach(() => {
  if (savedTermii === undefined) delete process.env.TERMII_API_KEY;
  else process.env.TERMII_API_KEY = savedTermii;
});

describe("the step machine", () => {
  it("orders the steps", () => {
    // Three stages that take input, plus the flag that unlocks the dashboard.
    // PERSONAL and ADDRESS were merged: five short fields did not justify two
    // screens, and COMPLETE takes no input at all.
    expect(ONBOARDING_STEPS).toEqual(["ACCOUNT", "VERIFY", "PROFILE", "COMPLETE"]);
    expect(stepIndex("ACCOUNT")).toBeLessThan(stepIndex("VERIFY"));
    expect(stepIndex("VERIFY")).toBeLessThan(stepIndex("PROFILE"));
    expect(stepIndex("PROFILE")).toBeLessThan(stepIndex("COMPLETE"));
  });

  it("maps the pre-merge steps forward instead of dropping customers to stage one", () => {
    /*
     * Someone part-way through onboarding has PERSONAL or ADDRESS on their row.
     * Without the alias map, stepIndex would not recognise the value, return 0,
     * and send a customer who had already verified both contacts back to the
     * beginning — losing their place for no reason.
     */
    expect(normaliseStep("PERSONAL")).toBe("PROFILE");
    expect(normaliseStep("ADDRESS")).toBe("PROFILE");
    expect(stepIndex("PERSONAL")).toBe(stepIndex("PROFILE"));
    expect(stepIndex("ADDRESS")).toBe(stepIndex("PROFILE"));
    // And a legacy step is still not "finished".
    expect(onboardingComplete("ADDRESS")).toBe(false);
  });

  it("treats an unknown or missing step as the beginning, not as complete", () => {
    // Failing open here would let an un-onboarded customer generate an account.
    expect(stepIndex(null)).toBe(0);
    expect(stepIndex(undefined)).toBe(0);
    expect(stepIndex("NONSENSE")).toBe(0);
    expect(onboardingComplete(null)).toBe(false);
    expect(onboardingComplete("NONSENSE")).toBe(false);
    expect(onboardingComplete("ADDRESS")).toBe(false);
    expect(onboardingComplete("COMPLETE")).toBe(true);
  });
});

describe("date of birth validation", () => {
  it("accepts a plausible adult date", () => {
    const r = validateDateOfBirth("1994-03-17");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBe("1994-03-17");
  });

  it("requires YYYY-MM-DD, because that is what the provider boundary converts from", () => {
    for (const bad of ["17/03/1994", "1994-3-17", "March 17 1994", "", "not-a-date"]) {
      expect(validateDateOfBirth(bad).ok, bad).toBe(false);
    }
  });

  it("rejects a date that does not exist", () => {
    // Date() would roll 2023-02-30 forward to March and accept it.
    const r = validateDateOfBirth("2023-02-30");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/does not exist/);
  });

  it("refuses a minor", () => {
    const tooYoung = new Date();
    tooYoung.setUTCFullYear(tooYoung.getUTCFullYear() - 17);
    const r = validateDateOfBirth(tooYoung.toISOString().slice(0, 10));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/at least 18/);
  });

  it("counts age from the calendar, so a birthday later this year does not count", () => {
    const now = new Date();
    // Exactly 18 years ago, plus a day — still 17.
    const almost = new Date(Date.UTC(now.getUTCFullYear() - 18, now.getUTCMonth(), now.getUTCDate() + 1));
    expect(validateDateOfBirth(almost.toISOString().slice(0, 10)).ok).toBe(false);
    const justTurned = new Date(Date.UTC(now.getUTCFullYear() - 18, now.getUTCMonth(), now.getUTCDate()));
    expect(validateDateOfBirth(justTurned.toISOString().slice(0, 10)).ok).toBe(true);
  });

  it("rejects an implausibly old date", () => {
    expect(validateDateOfBirth("1850-01-01").ok).toBe(false);
  });
});

describe("Nigerian phone normalisation", () => {
  it("accepts the forms Nigerians actually type, and canonicalises them", () => {
    expect(normalizeNgPhone("08012345678")).toBe("08012345678");
    expect(normalizeNgPhone("0801 234 5678")).toBe("08012345678");
    expect(normalizeNgPhone("+2348012345678")).toBe("08012345678");
    expect(normalizeNgPhone("2348012345678")).toBe("08012345678");
    expect(normalizeNgPhone("8012345678")).toBe("08012345678");
    expect(normalizeNgPhone("+234 (0) 801-234-5678")).toBe("08012345678");
  });

  it("rejects what the old code accepted verbatim", () => {
    /*
     * Phone was stored with no validation at all, so "0801" and "" were valid
     * customer phone numbers — and 9PSB needs a real one to open a wallet, so it
     * surfaced much later as an unexplained provisioning failure.
     */
    for (const bad of ["0801", "", "   ", "abcdefghijk", "0601234567", "080123456789", null, undefined]) {
      expect(normalizeNgPhone(bad), String(bad)).toBeNull();
    }
  });

  it("rejects a landline-style prefix", () => {
    expect(normalizeNgPhone("01234567890")).toBeNull();
  });
});

describe("email plausibility", () => {
  it("accepts real addresses and rejects obvious rubbish", () => {
    expect(isPlausibleEmail("ada@example.com")).toBe(true);
    expect(isPlausibleEmail("ada.obi+tag@mail.co.uk")).toBe(true);
    expect(isPlausibleEmail("ada@example")).toBe(false);
    expect(isPlausibleEmail("ada example.com")).toBe(false);
    expect(isPlausibleEmail("@example.com")).toBe(false);
    expect(isPlausibleEmail("")).toBe(false);
  });
});

describe("terms consent", () => {
  it("has a version to record against", () => {
    // A consent record without a version says the customer agreed to something,
    // but not to what.
    expect(CURRENT_TERMS_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("buildOnboardingStatus — what the customer is told to do next", () => {
  it("lists what is outstanding, in order", () => {
    const s = buildOnboardingStatus(user());
    expect(s.step).toBe("VERIFY");
    expect(s.complete).toBe(false);
    expect(s.missing[0]).toMatch(/email/i);
  });

  it("asks for personal details once contacts are verified", () => {
    process.env.TERMII_API_KEY = "configured";
    const s = buildOnboardingStatus(user({ isVerified: true, phoneVerified: true, onboardingStep: "PROFILE" }));
    expect(s.missing.some((m) => /date of birth/i.test(m))).toBe(true);
    expect(s.account.nextAction).toBe("COMPLETE_ONBOARDING");
  });

  it("asks nothing of a grandfathered customer who predates these steps", () => {
    /*
     * Existing customers are backfilled to COMPLETE and genuinely have no date of
     * birth or address on file. Listing those as missing is factually true and
     * operationally wrong — a client rendering the list would nag someone who
     * finished onboarding long before these steps existed.
     */
    const s = buildOnboardingStatus(
      user({ onboardingStep: "COMPLETE", isVerified: true, dateOfBirth: null, gender: null, streetAddress: null }),
    );
    expect(s.complete).toBe(true);
    expect(s.missing).toEqual([]);
    // The underlying facts are still reported, for anything that needs them.
    expect(s.personal.dateOfBirth).toBeNull();
    expect(s.address.street).toBeNull();
  });

  it("reports nothing outstanding for a fully onboarded customer", () => {
    const s = buildOnboardingStatus(
      user({
        onboardingStep: "COMPLETE", isVerified: true, phoneVerified: true,
        dateOfBirth: "1994-03-17", gender: "female",
        streetAddress: "12 Marina Street", city: "Lagos Island", state: "Lagos", lga: "Lagos Island",
      }),
    );
    expect(s.missing).toEqual([]);
    expect(s.complete).toBe(true);
  });

  it("masks the phone number rather than echoing it", () => {
    const s = buildOnboardingStatus(user());
    expect(s.contact.maskedPhone).toBe("080•••5678");
    expect(s.contact.maskedPhone).not.toContain("1234");
  });
});

describe("the single next action", () => {
  const onboarded = {
    onboardingStep: "COMPLETE", isVerified: true, phoneVerified: true,
    dateOfBirth: "1994-03-17", gender: "female",
    streetAddress: "12 Marina", city: "Ikeja", state: "Lagos", lga: "Ikeja",
  };

  it("sends an un-onboarded customer to finish onboarding, whatever their KYC state", () => {
    const s = buildOnboardingStatus(user({ onboardingStep: "PROFILE", kycTier: 1 }));
    expect(s.account.nextAction).toBe("COMPLETE_ONBOARDING");
  });

  it("asks an onboarded customer with no KYC to verify their identity", () => {
    const s = buildOnboardingStatus(user({ ...onboarded, kycTier: 0 }));
    expect(s.account.nextAction).toBe("VERIFY_IDENTITY");
  });

  it("offers Generate Account once Tier 1 is reached", () => {
    const s = buildOnboardingStatus(user({ ...onboarded, kycTier: 1, bvnVerified: true }));
    expect(s.account.nextAction).toBe("GENERATE_ACCOUNT");
  });

  it("offers a RETRY when provisioning failed, instead of hiding it", () => {
    /*
     * This is the case the dashboard handled worst: a Tier 1 customer whose
     * provisioning failed saw no account number, no KYC banner (it hides above
     * Tier 1) and no error — the API returned the reason and the client discarded
     * it with `if (!r.ok) return null`.
     */
    const s = buildOnboardingStatus(
      user({ ...onboarded, kycTier: 1, bvnVerified: true, walletProvisioningError: "9PSB: BVN mismatch" }),
    );
    expect(s.account.nextAction).toBe("RETRY_PROVISIONING");
    expect(s.account.provisioningError).toBe("9PSB: BVN mismatch");
  });

  it("asks for nothing once the account exists", () => {
    const s = buildOnboardingStatus(
      user({ ...onboarded, kycTier: 1, bvnVerified: true, walletAccountReference: "PPABC123" }),
    );
    expect(s.account.nextAction).toBe("NOTHING");
    expect(s.account.provisioned).toBe(true);
  });

  it("prefers the account over a stale error once provisioning has succeeded", () => {
    const s = buildOnboardingStatus(
      user({ ...onboarded, kycTier: 1, walletAccountReference: "PPABC123", walletProvisioningError: "old failure" }),
    );
    expect(s.account.nextAction).toBe("NOTHING");
  });
});

describe("phone verification is mandatory", () => {
  it("is required when Termii is configured", () => {
    process.env.TERMII_API_KEY = "configured";
    const s = buildOnboardingStatus(user({ isVerified: true }));
    expect(s.contact.phoneRequired).toBe(true);
    expect(s.missing.some((m) => /phone/i.test(m))).toBe(true);
  });

  it("is required even with no SMS provider configured", () => {
    /*
     * This used to be the opposite. Enforcement followed TERMII_API_KEY, because
     * hard-requiring a code that could never be delivered would have locked out
     * every new customer — sound reasoning, but it made an account-opening
     * standard depend on an environment variable, so one build enforced two
     * different rules depending on deployment.
     *
     * The delivery problem is now solved explicitly and visibly by
     * SANDBOX_PHONE_OTP instead of by relaxing the requirement.
     */
    delete process.env.TERMII_API_KEY;
    const s = buildOnboardingStatus(user({ isVerified: true }));
    expect(s.contact.phoneRequired).toBe(true);
    expect(s.missing.some((m) => /phone/i.test(m))).toBe(true);
  });

  it("still reports the true verification state either way", () => {
    delete process.env.TERMII_API_KEY;
    const s = buildOnboardingStatus(user({ isVerified: true, phoneVerified: false }));
    // Not required, but not pretended to be verified either.
    expect(s.contact.phoneVerified).toBe(false);
  });
});

describe("the migration must not drag existing customers back through onboarding", () => {
  it("backfills verified users to COMPLETE and unverified ones to VERIFY", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "migrate_onboarding.ts"), "utf8");
    expect(src).toMatch(/onboarding_step = 'COMPLETE'[\s\S]*is_verified = true/);
    expect(src).toMatch(/onboarding_step = 'VERIFY' WHERE is_verified = false/);
  });

  it("decides first-run BEFORE adding the column, or the backfill cannot tell old from new", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "migrate_onboarding.ts"), "utf8");
    const detect = src.indexOf("const firstRun");
    const addColumn = src.indexOf("ADD COLUMN IF NOT EXISTS ${col.name}");
    expect(detect).toBeGreaterThan(-1);
    expect(addColumn).toBeGreaterThan(-1);
    expect(detect, "first-run detection must precede the ALTER").toBeLessThan(addColumn);
  });

  it("does not claim existing customers verified a phone they were never asked for", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "migrate_onboarding.ts"), "utf8");
    // Grandfathering to COMPLETE is right; asserting phone_verified would be a lie
    // written into the compliance record.
    expect(src).not.toMatch(/SET[^;]*phone_verified\s*=\s*true/);
  });
});

describe("signup no longer destroys a pending registration", () => {
  it("resumes instead of deleting the user and their wallets", async () => {
    /*
     * The old branch ran `DELETE FROM wallets` then deleted the users row. With a
     * five-step flow that is destructive: a customer who abandoned at the address
     * step and came back would lose their verified email, verified phone and
     * personal details, and restart at step one.
     */
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "localAuth.ts"), "utf8");
    const signup = src.slice(src.indexOf('app.post("/api/auth/signup"'), src.indexOf('app.post("/api/auth/verify-otp"'));
    // Comments are stripped: the docblock explaining the removal legitimately
    // quotes the statement it removed.
    const code = signup.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((l) => l.split("//")[0]).join("\n");
    expect(code).not.toMatch(/DELETE FROM wallets/);
    expect(code).not.toMatch(/db\.delete\(users\)/);
    expect(signup).toMatch(/resumed = true/);
  });

  it("enforces terms acceptance server-side and records the version and IP", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "localAuth.ts"), "utf8");
    const signup = src.slice(src.indexOf('app.post("/api/auth/signup"'), src.indexOf('app.post("/api/auth/verify-otp"'));
    expect(signup).toMatch(/termsAccepted !== true/);
    expect(signup).toMatch(/TERMS_NOT_ACCEPTED/);
    expect(signup).toMatch(/termsAcceptedAt/);
    expect(signup).toMatch(/termsVersion/);
    expect(signup).toMatch(/termsAcceptedIp/);
  });

  it("issues a separate code per channel rather than texting the email code", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "localAuth.ts"), "utf8");
    const signup = src.slice(src.indexOf('app.post("/api/auth/signup"'), src.indexOf('app.post("/api/auth/verify-otp"'));
    expect(signup).toMatch(/channel: "EMAIL"/);
    expect(signup).toMatch(/channel: "PHONE"/);
    // The old single-code delivery must be gone.
    expect(signup).not.toMatch(/sendSms\(phone, smsOtp\(code\)\)/);
  });
});

describe("a BVN-verified date of birth is authoritative", () => {
  it("the identity success path records BVN provenance, but not for a simulated grant", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "routes", "routes.ts"), "utf8");
    expect(src).toMatch(/simulatedGrant \? \{\} : \{ dateOfBirthSource: "BVN" \}/);
  });

  it("the onboarding handler refuses to overwrite a BVN date with a typed one", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "onboarding.ts"), "utf8");
    expect(src).toMatch(/keepVerifiedDob/);
    expect(src).toMatch(/dateOfBirthSource === "BVN"/);
  });
});

describe("account generation requires finished onboarding", () => {
  it("refuses with the list of what is missing instead of failing at the provider", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "routes", "routes.ts"), "utf8");
    const route = src.slice(src.indexOf('app.post("/api/virtual-account/create"'));
    expect(route).toMatch(/ONBOARDING_INCOMPLETE/);
    expect(route).toMatch(/missing: status\.missing/);
  });
});
