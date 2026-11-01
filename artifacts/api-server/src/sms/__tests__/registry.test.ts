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
    expect(smsDeliverable()).toBe(false);
    process.env.TERMII_API_KEY = "live-key";
    expect(smsDeliverable()).toBe(true);
  });

  it("treats a blank or whitespace-only key as unconfigured", () => {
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

  it("treats the retired vtpass name as an ordinary unsupported provider", () => {
    process.env.SMS_PROVIDER = "vtpass";
    expect(ANNOUNCED_SMS_PROVIDERS).not.toContain("vtpass");
    expect(activeSmsProvider()).toBeNull();
    const problem = activeSmsProviderProblem()!;
    expect(problem).toContain('SMS_PROVIDER="vtpass" is not a supported SMS provider');
    expect(problem).toContain("termii");
    expect(problem).not.toMatch(/announced but not implemented/);
  });

  it("reports no problem when the configured provider resolves", () => {
    process.env.SMS_PROVIDER = "termii";
    expect(activeSmsProviderProblem()).toBeNull();
  });

  it("keeps the announced list disjoint from the supported list", () => {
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
    overrideSmsProvider({
      name: "stub",
      enabled: true,
      send: async () => ({ ok: true, provider: "stub" }),
    });
    process.env.SMS_PROVIDER = "stub";
    expect(smsDeliverable()).toBe(true);
    expect(process.env.TERMII_API_KEY).toBeUndefined();
  });
});

describe("the facade preserves the contract its callers rely on", () => {
  it("never throws, even when the provider does", async () => {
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
