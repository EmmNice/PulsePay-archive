/**
 * The SMS provider seam.
 * ─────────────────────────────────────────────────────────────────────────────
 * The point of this seam is that OTP, login alerts, KYC notices and credit alerts stop caring which
 * courier carries them. So what is pinned here is the two things that were previously impossible:
 * asking "can an SMS be delivered?" without naming a vendor, and switching vendor without editing
 * the signup flow.
 *
 * ## The failure mode these tests exist to prevent
 *
 * `sandboxPhoneCode()` disarms the fixed sandbox OTP the moment any provider reports `enabled`, and
 * phone verification is mandatory. So a provider that claims to be configured while its transport is
 * broken does not merely fail to send — it also removes the fallback, and nobody can sign up. That is
 * why `enabled` is tested as carefully as `send`, and why an unresolvable provider name must resolve
 * to NULL rather than quietly falling back to a working one.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  activeSmsProvider,
  activeSmsProviderName,
  activeSmsProviderProblem,
  getSmsProvider,
  listSmsProviders,
  overrideSmsProvider,
  resetSmsProviders,
  smsDeliverable,
} = await import("../registry");
const { smsConfig, SUPPORTED_SMS_PROVIDERS, ANNOUNCED_SMS_PROVIDERS } = await import("../config");
const { maskPhoneForLog, normaliseNigerianMsisdn } = await import("../phone");

const ENV_KEYS = ["SMS_PROVIDER", "TERMII_API_KEY", "SMS_SENDER_ID", "TERMII_BASE_URL"] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  resetSmsProviders();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetSmsProviders();
});

describe("configuration is read at call time, never snapshotted", () => {
  it("sees a key set after the module loaded", () => {
    /*
     * The bug this seam removes. `sms.ts` had `const TERMII_API_KEY = process.env.TERMII_API_KEY` at
     * the top, so `smsConfigured` could not change without a restart and no test could exercise the
     * unconfigured path — which is why a second, disagreeing `smsDeliverable()` had to exist.
     */
    expect(smsDeliverable()).toBe(false);
    process.env.TERMII_API_KEY = "live-key";
    expect(smsDeliverable()).toBe(true);
  });

  it("treats a blank or whitespace-only key as unconfigured", () => {
    // A blank env var is not configuration. Pinned because a deployment that sets the variable to ""
    // would otherwise disarm the sandbox OTP while being unable to send anything.
    process.env.TERMII_API_KEY = "   ";
    expect(smsDeliverable()).toBe(false);
    expect(smsConfig.termii.configured).toBe(false);
  });

  it("defaults the sender id but lets it be overridden", () => {
    expect(smsConfig.senderId).toBe("PulsePay");
    process.env.SMS_SENDER_ID = "PulseAlerts";
    expect(smsConfig.senderId).toBe("PulseAlerts");
  });

  it("defaults the provider to termii, so no deployment needs a new variable", () => {
    expect(smsConfig.providerName).toBe("termii");
    expect(activeSmsProviderName()).toBe("termii");
  });

  it("lowercases the provider name", () => {
    process.env.SMS_PROVIDER = "  TERMII  ";
    expect(smsConfig.providerName).toBe("termii");
    expect(activeSmsProvider()?.name).toBe("termii");
  });
});

describe("an unresolvable provider resolves to null, never to a fallback", () => {
  it("returns null for a name this build does not implement", () => {
    /*
     * A silent fallback would produce a deployment that believes it has switched provider while still
     * sending through the old one. For SMS there is a second consequence: the sandbox OTP would stay
     * disarmed, so phone verification would look healthy while pointing at the wrong courier.
     */
    process.env.SMS_PROVIDER = "carrier-pigeon";
    process.env.TERMII_API_KEY = "live-key";
    expect(activeSmsProvider()).toBeNull();
    expect(smsDeliverable(), "an unknown provider must not be deliverable").toBe(false);
  });

  it("explains an unsupported name and lists what is supported", () => {
    process.env.SMS_PROVIDER = "carrier-pigeon";
    const problem = activeSmsProviderProblem()!;
    expect(problem).toContain("carrier-pigeon");
    expect(problem).toContain("termii");
  });

  it("explains an ANNOUNCED-but-unimplemented name differently", () => {
    /*
     * `vtpass` is announced rather than supported, and the message has to say why: VTpass Messaging
     * is a separate product from their bills API, with its own dashboard and its own X-Token/X-Secret
     * pair, and its send endpoint is not published. An operator who sets this deserves that sentence
     * rather than "not a supported provider".
     */
    process.env.SMS_PROVIDER = "vtpass";
    const problem = activeSmsProviderProblem()!;
    expect(problem).toMatch(/announced but not implemented/);
    expect(problem).toMatch(/separate product/);
    expect(problem).toMatch(/X-Token/);
    expect(problem).toMatch(/SMS_PROVIDER=termii/);
  });

  it("reports no problem when the configured provider resolves", () => {
    process.env.SMS_PROVIDER = "termii";
    expect(activeSmsProviderProblem()).toBeNull();
  });

  it("keeps the announced list disjoint from the supported list", () => {
    // An entry in both would make `activeSmsProviderProblem` unreachable for it and the message wrong.
    for (const a of ANNOUNCED_SMS_PROVIDERS) {
      expect(SUPPORTED_SMS_PROVIDERS as readonly string[]).not.toContain(a);
    }
  });

  it("registers every supported name", () => {
    for (const name of SUPPORTED_SMS_PROVIDERS) {
      expect(getSmsProvider(name), `${name} is listed as supported but not registered`).toBeTruthy();
    }
    expect(listSmsProviders().length).toBe(SUPPORTED_SMS_PROVIDERS.length);
  });
});

describe("deliverability is a property of the capability, not of a vendor", () => {
  it("is false when the provider resolves but holds no credentials", () => {
    process.env.SMS_PROVIDER = "termii";
    expect(activeSmsProvider()).toBeTruthy();
    expect(smsDeliverable()).toBe(false);
  });

  it("follows whichever provider is active", async () => {
    /*
     * The whole point. A second courier becomes deliverable without a single edit to
     * contactVerification.ts, localAuth.ts or readiness.ts.
     */
    overrideSmsProvider({
      name: "stub",
      enabled: true,
      send: async () => ({ ok: true, provider: "stub" }),
    });
    process.env.SMS_PROVIDER = "stub";
    expect(smsDeliverable()).toBe(true);
    // And with no Termii key anywhere.
    expect(process.env.TERMII_API_KEY).toBeUndefined();
  });
});

describe("the facade preserves the contract its callers rely on", () => {
  it("never throws, even when the provider does", async () => {
    /*
     * Four callers treat SMS as fire-and-forget alerting, and an alert failure must not roll back the
     * payment it was describing. A provider is contractually forbidden from throwing, but a bug there
     * must not become a reversed transfer.
     */
    overrideSmsProvider({
      name: "explodes",
      enabled: true,
      send: async () => {
        throw new Error("boom");
      },
    });
    process.env.SMS_PROVIDER = "explodes";
    const { sendSms } = await import("../../sms");
    await expect(sendSms("08031234567", "hello")).resolves.toEqual({ ok: false, error: "boom" });
  });

  it("reports an unconfigured provider as skipped, not as an error", async () => {
    // `sendVerificationCode` distinguishes these: "no provider" is an operator problem and
    // "provider refused" is an incident. Collapsing them hides a silently-unconfigured sender.
    process.env.SMS_PROVIDER = "termii";
    const { sendSms } = await import("../../sms");
    expect(await sendSms("08031234567", "hello")).toEqual({ ok: false, skipped: "not_configured" });
  });

  it("reports an unresolvable provider as skipped too, rather than silently sending", async () => {
    process.env.SMS_PROVIDER = "carrier-pigeon";
    const { sendSms } = await import("../../sms");
    expect(await sendSms("08031234567", "hello")).toEqual({ ok: false, skipped: "not_configured" });
  });

  it("passes the finished body through untouched", async () => {
    // Templates belong to the domain layer; a courier must not reformat an OTP.
    const seen: string[] = [];
    overrideSmsProvider({
      name: "capture",
      enabled: true,
      send: async (m) => {
        seen.push(m.body);
        return { ok: true, provider: "capture" };
      },
    });
    process.env.SMS_PROVIDER = "capture";
    const { sendSms, smsOtp } = await import("../../sms");
    await sendSms("08031234567", smsOtp("123456", "10 mins"));
    expect(seen[0]).toBe(smsOtp("123456", "10 mins"));
  });

  it("no longer exports the import-time smsConfigured snapshot", async () => {
    // Two names for one question is how they drift apart, which is exactly what happened before.
    const mod: Record<string, unknown> = await import("../../sms");
    expect(Object.keys(mod)).not.toContain("smsConfigured");
    expect(Object.keys(mod)).toContain("smsDeliverable");
  });
});

describe("phone handling is shared, so two providers cannot disagree", () => {
  it("normalises a Nigerian local number to international form", () => {
    expect(normaliseNigerianMsisdn("08031234567")).toBe("2348031234567");
  });

  it("leaves an already-international number alone", () => {
    expect(normaliseNigerianMsisdn("2348031234567")).toBe("2348031234567");
    expect(normaliseNigerianMsisdn("+234 803 123 4567")).toBe("2348031234567");
  });

  it("masks a number to first three and last three digits", () => {
    expect(maskPhoneForLog("08031234567")).toBe("080•••567");
  });

  it("refuses to reveal anything about a number too short to mask", () => {
    expect(maskPhoneForLog("12345")).toBe("•••");
    expect(maskPhoneForLog("")).toBe("•••");
  });
});
