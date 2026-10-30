import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { sandboxPhoneCode, phoneVerificationEnforced } =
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

describe("phone verification is required only when a code can reach the customer", () => {
  it("is skipped in production with no SMS provider (no Termii yet)", () => {
    const saved = { ...process.env };
    delete process.env.TERMII_API_KEY;
    process.env.NODE_ENV = "production";
    delete process.env.ALLOW_TEST_MODE;
    expect(phoneVerificationEnforced()).toBe(false);
    Object.assign(process.env, saved);
  });

  it("is required when the sandbox code is active outside production", () => {
    const saved = { ...process.env };
    delete process.env.TERMII_API_KEY;
    process.env.NODE_ENV = "test";
    process.env.ALLOW_TEST_MODE = "true";
    process.env.SANDBOX_PHONE_OTP = "123456";
    expect(phoneVerificationEnforced()).toBe(true);
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  it("returns by itself once SMS is deliverable", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "contactVerification.ts"), "utf8");
    expect(src).toContain("return smsDeliverable() || sandboxPhoneCode() !== null;");
  });

  it("moves customers stuck at the phone step on, at sign-in and on every profile read", () => {
    const auth = readFileSync(join(import.meta.dirname, "..", "localAuth.ts"), "utf8");
    expect(auth.match(/releaseSkippedPhoneStep\(/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    const src = readFileSync(join(import.meta.dirname, "..", "contactVerification.ts"), "utf8");
    const fn = src.slice(src.indexOf("export async function releaseSkippedPhoneStep"));
    expect(fn).toMatch(/if \(phoneVerificationEnforced\(\) \|\| user\.onboardingStep !== "VERIFY" \|\| !user\.isVerified\) return user;/);
  });
});

describe("sandbox phone code — activation", () => {
  const enableSandbox = () => {
    process.env.NODE_ENV = "test";
    process.env.ALLOW_TEST_MODE = "true";
    delete process.env.TERMII_API_KEY;
  };

  it("requires an explicit six-digit value and explicit non-production test mode", () => {
    enableSandbox();
    delete process.env.SANDBOX_PHONE_OTP;
    expect(sandboxPhoneCode()).toBeNull();
    process.env.SANDBOX_PHONE_OTP = "654321";
    expect(sandboxPhoneCode()).toBe("654321");
  });

  it("is refused on production and hosted deployments", () => {
    process.env.SANDBOX_PHONE_OTP = "123456";
    process.env.ALLOW_TEST_MODE = "true";
    process.env.NODE_ENV = "production";
    expect(sandboxPhoneCode()).toBeNull();

    delete process.env.NODE_ENV;
    process.env.ECS_CONTAINER_METADATA_URI_V4 = "http://169.254.170.2/v4/task";
    expect(sandboxPhoneCode()).toBeNull();

    for (const nodeEnv of ["test", "development"]) {
      process.env.NODE_ENV = nodeEnv;
      expect(sandboxPhoneCode(), nodeEnv).toBeNull();
    }
  });

  it("disarms itself when SMS is configured or the explicit value is invalid", () => {
    enableSandbox();
    process.env.SANDBOX_PHONE_OTP = "123456";
    process.env.TERMII_API_KEY = "live-termii-key";
    expect(sandboxPhoneCode()).toBeNull();

    delete process.env.TERMII_API_KEY;
    for (const bad of ["", "   ", "abcd", "12", "1234567", "12a4", "0x12"]) {
      process.env.SANDBOX_PHONE_OTP = bad;
      expect(sandboxPhoneCode(), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("sandbox phone code — visibility", () => {
  it("is reported by readiness while it is active", () => {
    delete process.env.TERMII_API_KEY;
    const r = report({
      NODE_ENV: "test",
      ALLOW_TEST_MODE: "true",
      SANDBOX_PHONE_OTP: "123456",
      TERMII_API_KEY: undefined,
    });
    expect(r.fabricatedDataSwitches.sandboxPhoneOtpActive).toBe(true);
    expect(r.fabricatedDataSwitches.anyActive).toBe(true);
  });

  it("stops being reported once Termii is configured", () => {
    const r = report({ SANDBOX_PHONE_OTP: "123456", TERMII_API_KEY: "live-termii-key" });
    expect(r.fabricatedDataSwitches.sandboxPhoneOtpActive).toBe(false);
  });

  it("is inactive when no explicit sandbox code is configured", () => {
    const r = report({ SANDBOX_PHONE_OTP: undefined, TERMII_API_KEY: undefined });
    expect(r.fabricatedDataSwitches.sandboxPhoneOtpActive).toBe(false);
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
