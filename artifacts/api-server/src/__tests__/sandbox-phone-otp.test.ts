/**
 * The sandbox phone code.
 *
 * This is a verification bypass, live on a production host, and it exists for one
 * reason: phone verification is now mandatory and Termii is not configured yet, so
 * without it nobody could complete a signup at all.
 *
 * These tests pin the three properties that stop it becoming permanent:
 *
 *   1. It requires an explicit opt-in — no default, so a missing variable fails
 *      closed rather than open.
 *   2. It DISARMS ITSELF at go-live. Setting TERMII_API_KEY is sufficient to close
 *      it; nobody has to remember to also unset the sandbox variable.
 *   3. It never applies to email, so one shared value cannot unlock both factors.
 *
 * If any of these break, the platform accepts a known code for a phone number
 * nobody has proven they own, silently and indefinitely.
 */
import { describe, it, expect, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { sandboxPhoneCode, phoneVerificationEnforced } = await import("../contactVerification.js");
const { computeReadiness } = await import("../readiness.js");

const NO_PROVIDERS = {
  psbWaasEnabled: false, psbVasEnabled: false, psbInboundEnabled: false,
  allaweeEnabled: false, flutterwaveEnabled: false,
} as any;

/** Readiness is a pure function of the env it is handed, so build one. */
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
  it("is inactive with no configuration at all", () => {
    delete process.env.TERMII_API_KEY;
    delete process.env.SANDBOX_PHONE_OTP;
    // No default. A forgotten variable must not open a bypass.
    expect(sandboxPhoneCode()).toBeNull();
  });

  it("is active only when explicitly set", () => {
    delete process.env.TERMII_API_KEY;
    process.env.SANDBOX_PHONE_OTP = "1234";
    expect(sandboxPhoneCode()).toBe("1234");
  });

  it("DISARMS ITSELF the moment a real SMS provider is configured", () => {
    // The property that makes go-live safe: turning on Termii closes the bypass,
    // even if the sandbox variable is still set and forgotten.
    process.env.SANDBOX_PHONE_OTP = "1234";
    process.env.TERMII_API_KEY = "live-termii-key";
    expect(sandboxPhoneCode()).toBeNull();
  });

  it("treats a blank or whitespace Termii key as unconfigured", () => {
    process.env.SANDBOX_PHONE_OTP = "1234";
    process.env.TERMII_API_KEY = "   ";
    // An empty variable is not a provider; the sandbox code must still work so a
    // half-set variable does not lock everyone out.
    expect(sandboxPhoneCode()).toBe("1234");
  });

  it("refuses a value that is not a short numeric code", () => {
    delete process.env.TERMII_API_KEY;
    for (const bad of ["", "   ", "abcd", "12", "1234567", "12a4", "1234 ", "0x12"]) {
      process.env.SANDBOX_PHONE_OTP = bad;
      const got = sandboxPhoneCode();
      // "1234 " trims to a valid code — that one is expected to pass.
      if (bad.trim() === "1234") expect(got).toBe("1234");
      else expect(got, `${JSON.stringify(bad)} should not be accepted`).toBeNull();
    }
  });

  it("accepts 4-to-6 digit codes only", () => {
    delete process.env.TERMII_API_KEY;
    for (const ok of ["1234", "12345", "123456"]) {
      process.env.SANDBOX_PHONE_OTP = ok;
      expect(sandboxPhoneCode()).toBe(ok);
    }
  });
});

describe("sandbox phone code — visibility", () => {
  it("is reported by readiness while it is active", () => {
    delete process.env.TERMII_API_KEY;
    const r = report({ SANDBOX_PHONE_OTP: "1234", TERMII_API_KEY: undefined });
    // A bypass nobody can see from outside is one nobody remembers to remove.
    expect(r.fabricatedDataSwitches.sandboxPhoneOtpActive).toBe(true);
    expect(r.fabricatedDataSwitches.anyActive).toBe(true);
  });

  it("stops being reported once Termii is configured", () => {
    const r = report({ SANDBOX_PHONE_OTP: "1234", TERMII_API_KEY: "live-termii-key" });
    expect(r.fabricatedDataSwitches.sandboxPhoneOtpActive).toBe(false);
  });

  it("is not reported when it was never configured", () => {
    const r = report({ SANDBOX_PHONE_OTP: undefined, TERMII_API_KEY: undefined });
    expect(r.fabricatedDataSwitches.sandboxPhoneOtpActive).toBe(false);
  });
});

describe("sandbox phone code — scope", () => {
  it("is applied to the PHONE channel only, in the verification path", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "../contactVerification.ts"), "utf8");

    // Email delivery works, so email codes stay real. One shared value must not
    // unlock both factors at once.
    expect(src).toContain('const sandboxCode = opts.channel === "PHONE" ? sandboxPhoneCode() : null;');
    // Every acceptance is recorded — otherwise an account verified this way is
    // indistinguishable afterwards from one verified properly.
    expect(src).toContain('logSecurityEvent("phone_verified_via_sandbox_code"');
  });

  it("still requires a code row to exist for that number", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "../contactVerification.ts"), "utf8");
    // The shortcut sits AFTER the no-code / expired / too-many-attempts checks, so
    // it shortens the loop rather than removing it: the customer must still have
    // requested a code for that number, and the attempt limit still applies.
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
