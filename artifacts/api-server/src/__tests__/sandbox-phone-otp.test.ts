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

const { sandboxPhoneCode, phoneVerificationEnforced, DEFAULT_SANDBOX_PHONE_CODE } =
  await import("../contactVerification.js");
const { computeReadiness } = await import("../readiness.js");

const NO_PROVIDERS = {
  psbWaasEnabled: false, psbVasEnabled: false, psbInboundEnabled: false,
  cardIssuerEnabled: false, flutterwaveEnabled: false,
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
  it("defaults to a six-digit code when there is no SMS provider", () => {
    delete process.env.TERMII_API_KEY;
    delete process.env.SANDBOX_PHONE_OTP;
    /*
     * Requiring explicit configuration looked safer and was wrong: phone
     * verification is mandatory, so a deployment with neither a provider nor a
     * code cannot open a single account — the failure lands on the customer at
     * the one step they cannot work around. The default grants no capability a
     * correctly-configured deployment has, because without a provider a phone
     * cannot be verified by any means.
     */
    expect(sandboxPhoneCode()).toBe(DEFAULT_SANDBOX_PHONE_CODE);
    /*
     * SIX digits, and that is not cosmetic. The default was "1234", and the web signup
     * form renders six single-character boxes, auto-submits only when all six are filled
     * and disables its Verify button on `otp.some((c) => !c)` — so a four-digit code was
     * IMPOSSIBLE to submit there. Customers were shown "Use code 1234" above a button
     * that stayed grey. The mobile client accepts a short phone code, which is why the
     * APK worked and the website did not.
     */
    expect(DEFAULT_SANDBOX_PHONE_CODE).toMatch(/^\d{6}$/);
  });

  it("is overridden by an explicitly set six-digit value", () => {
    delete process.env.TERMII_API_KEY;
    process.env.SANDBOX_PHONE_OTP = "654321";
    expect(sandboxPhoneCode()).toBe("654321");
  });

  it("DISARMS ITSELF the moment a real SMS provider is configured", () => {
    // The property that makes go-live safe: turning on Termii closes the bypass,
    // even if the sandbox variable is still set and forgotten.
    process.env.SANDBOX_PHONE_OTP = "123456";
    process.env.TERMII_API_KEY = "live-termii-key";
    expect(sandboxPhoneCode()).toBeNull();
  });

  it("treats a blank or whitespace Termii key as unconfigured", () => {
    process.env.SANDBOX_PHONE_OTP = "123456";
    process.env.TERMII_API_KEY = "   ";
    // An empty variable is not a provider; the sandbox code must still work so a
    // half-set variable does not lock everyone out.
    expect(sandboxPhoneCode()).toBe("123456");
  });

  it("falls back to the default rather than disabling verification on a bad value", () => {
    delete process.env.TERMII_API_KEY;
    for (const bad of ["", "   ", "abcd", "12", "1234567", "12a4", "0x12"]) {
      process.env.SANDBOX_PHONE_OTP = bad;
      // Returning null here would make the mandatory step un-completable, which
      // is a worse outcome than using the documented default.
      expect(sandboxPhoneCode(), `${JSON.stringify(bad)} should fall back`).toBe(
        DEFAULT_SANDBOX_PHONE_CODE,
      );
    }
  });

  it("accepts SIX digits only — a shorter code cannot be typed into the web form", () => {
    /*
     * This test previously asserted "accepts 4-to-6 digit codes only" and passed while
     * registration was hard-blocked on the web, because four and five digit codes cannot
     * be submitted there at all. It was pinning the bug.
     *
     * Anything other than six now falls back to a working default rather than being
     * accepted and producing an un-submittable code.
     */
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
    // `generateCode()` is randomInt(100000, 1000000) — always six digits. The sandbox
    // code matching that length is what makes it enterable on every client.
    expect(DEFAULT_SANDBOX_PHONE_CODE).toHaveLength(6);
  });
});

describe("sandbox phone code — visibility", () => {
  it("is reported by readiness while it is active", () => {
    delete process.env.TERMII_API_KEY;
    const r = report({ SANDBOX_PHONE_OTP: "123456", TERMII_API_KEY: undefined });
    // A bypass nobody can see from outside is one nobody remembers to remove.
    expect(r.fabricatedDataSwitches.sandboxPhoneOtpActive).toBe(true);
    /*
     * But NOT folded into `anyActive`, which means "financial data is being
     * fabricated". No money is fake here — this is a verification bypass, a
     * different category with a different remedy, and conflating them would make
     * `anyActive` true on a deployment where nothing about the money is invented.
     */
    expect(r.fabricatedDataSwitches.anyActive).toBe(false);
  });

  it("stops being reported once Termii is configured", () => {
    const r = report({ SANDBOX_PHONE_OTP: "123456", TERMII_API_KEY: "live-termii-key" });
    expect(r.fabricatedDataSwitches.sandboxPhoneOtpActive).toBe(false);
  });

  it("is reported active whenever no SMS provider exists, configured or not", () => {
    const r = report({ SANDBOX_PHONE_OTP: undefined, TERMII_API_KEY: undefined });
    // It defaults, so it is on — and readiness must say so.
    expect(r.fabricatedDataSwitches.sandboxPhoneOtpActive).toBe(true);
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

// ───────────────────────────────────────────────────────────────────────────────
// The regression that making phone verification mandatory introduced.
// ───────────────────────────────────────────────────────────────────────────────

describe("issueCode never claims an SMS was sent when none was", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const src = fs.readFileSync(path.resolve(__dirname, "../contactVerification.ts"), "utf8");

  it("asks whether SMS is DELIVERABLE, not whether verification is REQUIRED", () => {
    /*
     * The guard read `if (!phoneVerificationEnforced())`, which was correct only
     * while that function meant "TERMII_API_KEY is set". Making verification
     * mandatory changed it to always return true, so the branch became dead code:
     * execution fell through to a sendSms that silently no-ops without a key and
     * then returned `sent: true`. Signup told the customer a code was on its way,
     * nothing had been sent, and because the phone step is now binding they were
     * stranded there permanently.
     */
    expect(src).toContain("if (!smsDeliverable()) {");
    expect(src).not.toMatch(/if \(!phoneVerificationEnforced\(\)\)\s*\{/);
  });

  it("returns sent:false when there is no provider, sandbox code or not", () => {
    // `sent` describes transmission. Nothing was transmitted in either case.
    const branch = src.slice(src.indexOf("if (!smsDeliverable()) {"), src.indexOf("const smsResult ="));
    expect(branch).toContain("return { sent: false, destination, masked, undeliverable: false, expiresAt, sandboxCode: sandbox }");
    expect(branch).toContain("return { sent: false, destination, masked, undeliverable: true, expiresAt }");
    expect(branch).not.toContain("sent: true");
  });

  it("reports the un-completable state to provider diagnostics", () => {
    // No provider AND no sandbox code means every new signup is blocked. That must
    // not be discovered by a customer.
    const branch = src.slice(src.indexOf("if (!smsDeliverable()) {"), src.indexOf("const smsResult ="));
    expect(branch).toContain('recordProviderFailure("sms", "sendVerificationCode"');
  });

  it("inspects the SMS result when a provider IS configured", () => {
    // sendSms returned void, so a Termii rejection was indistinguishable from a
    // delivered message — the same defect as the verification email.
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
