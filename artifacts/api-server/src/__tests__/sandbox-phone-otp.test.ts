import { describe, it, expect, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { sandboxPhoneCode, phoneVerificationEnforced, DEFAULT_SANDBOX_PHONE_CODE } =
  await import("../contactVerification.js");
const { computeReadiness } = await import("../readiness.js");

const NO_PROVIDERS = {
  psbWaasEnabled: false, psbVasEnabled: false, psbInboundEnabled: false,
  cardIssuerEnabled: false, flutterwaveEnabled: false,
} as any;

const report = (over: Record<string, string | undefined>) =>
  computeReadiness({ ...process.env, ...over } as NodeJS.ProcessEnv, NO_PROVIDERS);

const ORIGINAL_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("phone verification is unconditional", () => {
  it("is required whether or not an SMS provider exists", () => {
    delete process.env.TERMII_API_KEY;
    expect(phoneVerificationEnforced()).toBe(true);
    process.env.TERMII_API_KEY = "live-key";
    expect(phoneVerificationEnforced()).toBe(true);
  });
});

describe("sandbox phone code — activation", () => {
  it("defaults to a six-digit code when there is no SMS provider", () => {
    delete process.env.TERMII_API_KEY;
    delete process.env.SANDBOX_PHONE_OTP;
    expect(sandboxPhoneCode()).toBe(DEFAULT_SANDBOX_PHONE_CODE);
    expect(DEFAULT_SANDBOX_PHONE_CODE).toMatch(/^\d{6}$/);
  });

  it("is overridden by an explicitly set six-digit value", () => {
    delete process.env.TERMII_API_KEY;
    process.env.SANDBOX_PHONE_OTP = "654321";
    expect(sandboxPhoneCode()).toBe("654321");
  });

  it("DISARMS ITSELF the moment a real SMS provider is configured", () => {
    process.env.SANDBOX_PHONE_OTP = "123456";
    process.env.TERMII_API_KEY = "live-termii-key";
    expect(sandboxPhoneCode()).toBeNull();
  });

  it("treats a blank or whitespace Termii key as unconfigured", () => {
    process.env.SANDBOX_PHONE_OTP = "123456";
    process.env.TERMII_API_KEY = "   ";
    expect(sandboxPhoneCode()).toBe("123456");
  });

  it("falls back to the default rather than disabling verification on a bad value", () => {
    delete process.env.TERMII_API_KEY;
    for (const bad of ["", "   ", "abcd", "12", "1234567", "12a4", "0x12"]) {
      process.env.SANDBOX_PHONE_OTP = bad;
      expect(sandboxPhoneCode(), `${JSON.stringify(bad)} should fall back`).toBe(
        DEFAULT_SANDBOX_PHONE_CODE,
      );
    }
  });

  it("accepts SIX digits only — a shorter code cannot be typed into the web form", () => {
    delete process.env.TERMII_API_KEY;

    process.env.SANDBOX_PHONE_OTP = "123456";
    expect(sandboxPhoneCode()).toBe("123456");

    for (const tooShort of ["1234", "12345"]) {
      process.env.SANDBOX_PHONE_OTP = tooShort;
      expect(sandboxPhoneCode(), `${tooShort} is not enterable in a 6-box form`).toBe(
        DEFAULT_SANDBOX_PHONE_CODE,
      );
    }
  });

  it("is the same length as a real code, so it works wherever a real one does", () => {
    expect(DEFAULT_SANDBOX_PHONE_CODE).toHaveLength(6);
  });
});

describe("sandbox phone code — visibility", () => {
  it("is reported by readiness while it is active", () => {
    delete process.env.TERMII_API_KEY;
    const r = report({ SANDBOX_PHONE_OTP: "123456", TERMII_API_KEY: undefined });
    expect(r.fabricatedDataSwitches.sandboxPhoneOtpActive).toBe(true);
    expect(r.fabricatedDataSwitches.anyActive).toBe(false);
  });

  it("stops being reported once Termii is configured", () => {
    const r = report({ SANDBOX_PHONE_OTP: "123456", TERMII_API_KEY: "live-termii-key" });
    expect(r.fabricatedDataSwitches.sandboxPhoneOtpActive).toBe(false);
  });

  it("is reported active whenever no SMS provider exists, configured or not", () => {
    const r = report({ SANDBOX_PHONE_OTP: undefined, TERMII_API_KEY: undefined });
    expect(r.fabricatedDataSwitches.sandboxPhoneOtpActive).toBe(true);
  });
});

describe("sandbox phone code — scope", () => {
  it("is applied to the PHONE channel only, in the verification path", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "../contactVerification.ts"), "utf8");

    expect(src).toContain('const sandboxCode = opts.channel === "PHONE" ? sandboxPhoneCode() : null;');
    expect(src).toContain('logSecurityEvent("phone_verified_via_sandbox_code"');
  });

  it("still requires a code row to exist for that number", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "../contactVerification.ts"), "utf8");
    const noCode = src.indexOf('code: "NO_CODE"');
    const expired = src.indexOf('code: "EXPIRED"');
    const attempts = src.indexOf('code: "TOO_MANY_ATTEMPTS"');
    const shortcut = src.indexOf("const sandboxCode =");
    expect(noCode).toBeLessThan(shortcut);
    expect(expired).toBeLessThan(shortcut);
    expect(attempts).toBeLessThan(shortcut);
  });

  it("is graded high severity so it reaches the alerting path", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "../securityTelemetry.ts"), "utf8");
    expect(src).toContain('phone_verified_via_sandbox_code: "high"');
  });
});

describe("issueCode never claims an SMS was sent when none was", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const src = fs.readFileSync(path.resolve(__dirname, "../contactVerification.ts"), "utf8");

  it("asks whether SMS is DELIVERABLE, not whether verification is REQUIRED", () => {
    expect(src).toContain("if (!smsDeliverable()) {");
    expect(src).not.toMatch(/if \(!phoneVerificationEnforced\(\)\)\s*\{/);
  });

  it("returns sent:false when there is no provider, sandbox code or not", () => {
    const branch = src.slice(src.indexOf("if (!smsDeliverable()) {"), src.indexOf("const smsResult ="));
    expect(branch).toContain("return { sent: false, destination, masked, undeliverable: false, expiresAt, sandboxCode: sandbox }");
    expect(branch).toContain("return { sent: false, destination, masked, undeliverable: true, expiresAt }");
    expect(branch).not.toContain("sent: true");
  });

  it("reports the un-completable state to provider diagnostics", () => {
    const branch = src.slice(src.indexOf("if (!smsDeliverable()) {"), src.indexOf("const smsResult ="));
    expect(branch).toContain('recordProviderFailure("sms", "sendVerificationCode"');
  });

  it("inspects the SMS result when a provider IS configured", () => {
    expect(src).toContain("const smsResult = await sendSms(destination, smsOtp(code, \"10 mins\"));");
    expect(src).toContain("sent: smsResult.ok,");
    expect(src).toContain("undeliverable: !smsResult.ok,");
  });
});

describe("sendSms reports what happened", () => {
  it("returns a result rather than void", async () => {
    const { sendSms } = await import("../sms.js");
    delete process.env.TERMII_API_KEY;
    const r = await sendSms("08031234567", "test");
    expect(r.ok).toBe(false);
    expect(r.skipped).toBe("not_configured");
  });

  it("still does not throw, because ~30 alert call sites depend on that", async () => {
    const { sendSms } = await import("../sms.js");
    delete process.env.TERMII_API_KEY;
    await expect(sendSms("08031234567", "test")).resolves.toBeDefined();
  });
});
