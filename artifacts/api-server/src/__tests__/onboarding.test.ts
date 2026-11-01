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
    expect(ONBOARDING_STEPS).toEqual(["ACCOUNT", "VERIFY", "PROFILE", "COMPLETE"]);
    expect(stepIndex("ACCOUNT")).toBeLessThan(stepIndex("VERIFY"));
    expect(stepIndex("VERIFY")).toBeLessThan(stepIndex("PROFILE"));
    expect(stepIndex("PROFILE")).toBeLessThan(stepIndex("COMPLETE"));
  });

  it("maps the pre-merge steps forward instead of dropping customers to stage one", () => {
    expect(normaliseStep("PERSONAL")).toBe("PROFILE");
    expect(normaliseStep("ADDRESS")).toBe("PROFILE");
    expect(stepIndex("PERSONAL")).toBe(stepIndex("PROFILE"));
    expect(stepIndex("ADDRESS")).toBe(stepIndex("PROFILE"));
    expect(onboardingComplete("ADDRESS")).toBe(false);
  });

  it("treats an unknown or missing step as the beginning, not as complete", () => {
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
    const s = buildOnboardingStatus(
      user({ onboardingStep: "COMPLETE", isVerified: true, dateOfBirth: null, gender: null, streetAddress: null }),
    );
    expect(s.complete).toBe(true);
    expect(s.missing).toEqual([]);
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

describe("phone verification is required whenever a code can be sent", () => {
  it("is required when Termii is configured", () => {
    process.env.TERMII_API_KEY = "configured";
    const s = buildOnboardingStatus(user({ isVerified: true }));
    expect(s.contact.phoneRequired).toBe(true);
    expect(s.missing.some((m) => /phone/i.test(m))).toBe(true);
  });

  it("is skipped while no SMS provider is configured, so sign-up is not blocked by a code nobody sent", () => {
    delete process.env.TERMII_API_KEY;
    const s = buildOnboardingStatus(user({ isVerified: true }));
    expect(s.contact.phoneRequired).toBe(false);
    expect(s.missing.some((m) => /phone/i.test(m))).toBe(false);
  });

  it("still reports the true verification state either way", () => {
    delete process.env.TERMII_API_KEY;
    const s = buildOnboardingStatus(user({ isVerified: true, phoneVerified: false }));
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
    expect(src).not.toMatch(/SET[^;]*phone_verified\s*=\s*true/);
  });
});

describe("signup no longer destroys a pending registration", () => {
  it("resumes instead of deleting the user and their wallets", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "localAuth.ts"), "utf8");
    const signup = src.slice(src.indexOf('app.post("/api/auth/signup"'), src.indexOf('app.post("/api/auth/verify-otp"'));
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
