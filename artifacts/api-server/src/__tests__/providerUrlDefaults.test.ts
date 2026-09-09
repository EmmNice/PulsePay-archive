/**
 * A provider base URL that is UNSET must be judged by what the code actually uses.
 *
 * ## The incident this comes from
 *
 * `providerUrlWarnings` opened with `if (!v) return;`. An unset variable was silently treated as
 * "nothing to warn about", which is only correct if unset means unused.
 *
 * For Swerv it did not. `PaymentConfig`'s getter is a bare
 * `process.env.SWERV_BASE_URL ?? "https://sandbox.swervpay.co/api/v1"` — it never goes through
 * `resolveProviderBaseUrl`, so it never gets that function's "refusing to start in production"
 * guard. `SWERV_BASE_URL` was unset in production, so every card call went to the SANDBOX.
 *
 * Confirmed against the live provider, not inferred: the production Swerv credentials authenticate
 * against `sandbox.swervpay.co` and return the customer's card with a balance matching our database
 * exactly, while `api.swervpay.co` answers "failed to authenticate". Meanwhile
 * `/api/diag/readiness` reported `swerv: configured true`, `cardIssuing: configured true`, and a
 * single warning naming only `PSB_BASE_URL`.
 *
 * That report was then used — by me — to conclude that the card path was correctly configured. A
 * check that cannot see a dangerous default is worse than no check, because it is trusted.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PROVIDER_URL_FALLBACKS, looksLikeSandboxUrl, providerUrlWarnings } from "../env";
import { PROVIDER_HOSTS } from "../payment/config/providerEnvironment";

/** Source only, so a docblock quoting a URL cannot satisfy an assertion about the code. */
const codeOnly = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/^\s*\*.*$/gm, " ");

const PAYMENT_CONFIG = codeOnly(
  readFileSync(join(__dirname, "..", "payment", "config", "PaymentConfig.ts"), "utf8"),
);

describe("the fallback table matches what the code really does", () => {
  /*
   * The table is a copy of knowledge that lives in `PaymentConfig`, kept separate because
   * `readiness.ts` must stay importable without the provider graph. A copy that can drift silently
   * would put us straight back to a check that misreports reality, so it is verified here.
   */
  it("agrees with PROVIDER_HOSTS, which is now where the fallbacks live", () => {
    /*
     * The URLs moved out of `PaymentConfig` into `providerEnvironment.ts`'s `PROVIDER_HOSTS`, so that
     * the base URL follows the DECLARED environment instead of a bare `??` sandbox default. This table
     * still has to describe what an UNSET variable produces, because that is the question readiness
     * asks — and with `PROVIDER_ENV` unset (the default) an unset variable produces the sandbox host.
     *
     * Two tables that must agree, cross-checked here rather than merged: `env.ts` cannot import
     * `providerEnvironment.ts` because that module imports `looksLikeSandboxUrl` from `env.ts`, and a
     * runtime cycle between a config module and the module that validates it is worse than a test.
     */
    for (const [key, spec] of Object.entries(PROVIDER_HOSTS)) {
      const recorded = PROVIDER_URL_FALLBACKS[spec.envVar];
      expect(
        recorded,
        `${spec.envVar} is in PROVIDER_HOSTS but missing from PROVIDER_URL_FALLBACKS, so readiness cannot see what an unset ${key} resolves to`,
      ).toBeDefined();
      expect(
        recorded,
        `${spec.envVar}: readiness thinks an unset variable gives ${recorded}, but PROVIDER_HOSTS says ${spec.sandbox}`,
      ).toBe(spec.sandbox);
    }
  });

  it("PaymentConfig no longer carries its own sandbox default for those providers", () => {
    // The defect itself: a bare `?? "https://sandbox…"` that never reached any production guard.
    expect(PAYMENT_CONFIG).not.toMatch(/SWERV_BASE_URL\s*\?\?/);
    expect(PAYMENT_CONFIG).not.toMatch(/VTPASS_BASE_URL\s*\?\?/);
  });

  it("any REMAINING `?? \"http…\"` default in PaymentConfig is still represented in the table", () => {
    /*
     * The direction that actually protects us. A new provider added with a bare sandbox default would
     * otherwise be invisible to readiness exactly as Swerv was.
     */
    const defaults = [...PAYMENT_CONFIG.matchAll(/process\.env\.(\w*BASE_URL)\s*\?\?\s*"([^"]*)"/g)];
    expect(defaults.length, "no provider base-URL defaults found — has PaymentConfig moved?").toBeGreaterThan(0);
    for (const [, name, value] of defaults) {
      expect(
        Object.keys(PROVIDER_URL_FALLBACKS),
        `${name} has a code default (${value || "empty string"}) but is missing from PROVIDER_URL_FALLBACKS`,
      ).toContain(name);
      if (value) {
        expect(PROVIDER_URL_FALLBACKS[name], `${name}'s recorded fallback disagrees with PaymentConfig`).toBe(value);
      }
    }
  });

  it("Swerv's fallback is in fact a sandbox host, which is the whole problem", () => {
    expect(looksLikeSandboxUrl(PROVIDER_URL_FALLBACKS.SWERV_BASE_URL!)).toBe(true);
  });
});

describe("an unset variable is reported when its fallback is a sandbox", () => {
  it("warns loudly when SWERV_BASE_URL is absent", () => {
    const warnings = providerUrlWarnings({ NODE_ENV: "production" } as NodeJS.ProcessEnv);
    const swerv = warnings.find((w) => w.includes("SWERV_BASE_URL"));
    expect(swerv, "an unset SWERV_BASE_URL produced no warning — this is the exact blind spot").toBeTruthy();
    expect(swerv).toMatch(/NOT SET/);
    expect(swerv).toMatch(/sandbox\.swervpay\.co/);
    // It has to say what it MEANS, not just which variable is missing.
    expect(swerv).toMatch(/talking to a test system/);
  });

  it("stays silent for an unset variable whose fallback is a live host", () => {
    // FLW_BASE_URL defaults to api.flutterwave.com. Warning about that would be noise, and noise is
    // how the PSB warning got ignored for as long as it did.
    const warnings = providerUrlWarnings({ NODE_ENV: "production" } as NodeJS.ProcessEnv);
    expect(warnings.some((w) => w.includes("FLW_BASE_URL"))).toBe(false);
  });

  it("stays silent for an unset variable with no fallback at all", () => {
    // PSB_BASE_URL unset resolves to "" and the caller fails loudly on first use, which is already
    // reported by its own check rather than here.
    const warnings = providerUrlWarnings({ NODE_ENV: "production" } as NodeJS.ProcessEnv);
    expect(warnings.some((w) => w.includes("PSB_VAS_BASE_URL"))).toBe(false);
  });

  it("still reports a SET sandbox url, and a SET plaintext url", () => {
    // The original behaviour must survive: this is the warning that was already firing for PSB.
    const warnings = providerUrlWarnings({
      NODE_ENV: "production",
      SWERV_BASE_URL: "https://api.swervpay.co/api/v1",
      VTPASS_BASE_URL: "https://vtpass.com",
      PSB_BASE_URL: "http://102.216.128.75:9090",
      /*
       * The sandbox branch wins for this value, not the plaintext one: `102.216.128.75` is itself a
       * SANDBOX_HOST_MARKER, so the checks are ordered sandbox-first and the plaintext `else if`
       * never runs. Asserting "plaintext" here failed, which is the assertion being wrong rather
       * than the code — the live readiness report has always said "sandbox or local host" for it.
       */
      FLW_BASE_URL: "http://api.flutterwave.com",
    } as unknown as NodeJS.ProcessEnv);
    expect(warnings.some((w) => /PSB_BASE_URL/.test(w) && /sandbox or local host/.test(w))).toBe(true);
    expect(warnings.some((w) => /FLW_BASE_URL/.test(w) && /plaintext/.test(w))).toBe(true);
    // And a correctly-set live Swerv url produces nothing.
    expect(warnings.some((w) => w.includes("SWERV_BASE_URL"))).toBe(false);
  });

  it("reports the production configuration as it actually stands today", () => {
    /*
     * The real production environment, reproduced from the Railway variables: PSB_BASE_URL set to a
     * plaintext IP, SWERV_BASE_URL absent. Both must be reported — before this change only the first
     * was, and `blockingCount` was 1 when it should have been 2.
     */
    const warnings = providerUrlWarnings({
      NODE_ENV: "production",
      PSB_BASE_URL: "http://102.216.128.75:9090",
    } as unknown as NodeJS.ProcessEnv);
    expect(warnings.length).toBeGreaterThanOrEqual(3);
    expect(warnings.some((w) => w.includes("PSB_BASE_URL"))).toBe(true);
    expect(warnings.some((w) => w.includes("SWERV_BASE_URL"))).toBe(true);
    // The third, which nothing was watching: bills.
    expect(warnings.some((w) => w.includes("VTPASS_BASE_URL"))).toBe(true);
  });
});
