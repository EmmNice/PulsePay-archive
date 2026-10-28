import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  PROVIDER_URL_FALLBACKS,
  looksLikeSandboxUrl,
  providerUrlWarnings,
  resolveProviderBaseUrl,
} from "../env";
import { PROVIDER_HOSTS, assertProviderUsable } from "../payment/config/providerEnvironment";

const codeOnly = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/^\s*\*.*$/gm, " ");

const PAYMENT_CONFIG = codeOnly(
  readFileSync(join(__dirname, "..", "payment", "config", "PaymentConfig.ts"), "utf8"),
);

describe("the fallback table matches what the code really does", () => {
  it("agrees with PROVIDER_HOSTS, which is now where the fallbacks live", () => {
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
    expect(PAYMENT_CONFIG).not.toMatch(/SWERV_BASE_URL\s*\?\?/);
    expect(PAYMENT_CONFIG).not.toMatch(/SUREGIFTS_BASE_URL\s*\?\?/);
  });

  it("no longer lists VTpass, which is no longer integrated", () => {
    expect(Object.keys(PROVIDER_URL_FALLBACKS)).not.toContain("VTPASS_BASE_URL");
    expect(PAYMENT_CONFIG).not.toMatch(/VTPASS_BASE_URL/);
  });

  it("any REMAINING `?? \"http…\"` default in PaymentConfig is still represented in the table", () => {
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
    expect(swerv).toMatch(/talking to a test system/);
  });

  it("stays silent for an unset variable whose fallback is a live host", () => {
    const warnings = providerUrlWarnings({ NODE_ENV: "production" } as NodeJS.ProcessEnv);
    expect(warnings.some((w) => w.includes("FLW_BASE_URL"))).toBe(false);
  });

  it("stays silent for an unset variable with no fallback at all", () => {
    const warnings = providerUrlWarnings({ NODE_ENV: "production" } as NodeJS.ProcessEnv);
    expect(warnings.some((w) => w.includes("PSB_VAS_BASE_URL"))).toBe(false);
  });

  it("still reports a SET sandbox url, and a SET plaintext url", () => {
    const warnings = providerUrlWarnings({
      NODE_ENV: "production",
      SWERV_BASE_URL: "https://api.swervpay.co/api/v1",
      SUREGIFTS_BASE_URL: "https://onlinebusiness.suregifts.com",
      PSB_BASE_URL: "http://102.216.128.75:9090",
      FLW_BASE_URL: "http://api.flutterwave.com",
    } as unknown as NodeJS.ProcessEnv);
    expect(warnings.some((w) => /PSB_BASE_URL/.test(w) && /sandbox or local host/.test(w))).toBe(true);
    expect(warnings.some((w) => /FLW_BASE_URL/.test(w) && /plaintext/.test(w))).toBe(true);
    expect(warnings.some((w) => w.includes("SWERV_BASE_URL"))).toBe(false);
  });

  it("reports the production configuration as it actually stands today", () => {
    const warnings = providerUrlWarnings({
      NODE_ENV: "production",
      PSB_BASE_URL: "http://102.216.128.75:9090",
    } as unknown as NodeJS.ProcessEnv);
    expect(warnings.length).toBeGreaterThanOrEqual(3);
    expect(warnings.some((w) => w.includes("PSB_BASE_URL"))).toBe(true);
    expect(warnings.some((w) => w.includes("SWERV_BASE_URL"))).toBe(true);
    expect(warnings.some((w) => w.includes("SUREGIFTS_BASE_URL"))).toBe(true);
    expect(warnings.some((w) => w.includes("VTPASS_BASE_URL"))).toBe(false);
  });
});

describe("providerUrlWarnings and assertProviderUsable agree", () => {
  const live = (extra: Record<string, string> = {}) =>
    ({ NODE_ENV: "production", PROVIDER_ENV: "live", ...extra }) as unknown as NodeJS.ProcessEnv;

  it("does not call an unset host a sandbox when the declaration makes it live", () => {
    const warnings = providerUrlWarnings(live());
    expect(warnings.some((w) => w.includes("SWERV_BASE_URL"))).toBe(false);
    expect(warnings.some((w) => w.includes("SUREGIFTS_BASE_URL"))).toBe(false);
  });

  it("agrees with assertProviderUsable for every declaration-governed provider", () => {
    const env = live();
    const warnings = providerUrlWarnings(env);

    for (const [key, spec] of Object.entries(PROVIDER_HOSTS)) {
      let accepted = true;
      try {
        assertProviderUsable(key as keyof typeof PROVIDER_HOSTS, env);
      } catch {
        accepted = false;
      }
      const claimedSandbox = warnings.some(
        (w) => w.includes(spec.envVar) && /sandbox/i.test(w),
      );
      expect(
        accepted && claimedSandbox,
        `${key}: assertProviderUsable accepted it while providerUrlWarnings called it a sandbox`,
      ).toBe(false);
    }
  });

  it("still keeps the warning under the DEFAULT declaration, where unset really is sandbox", () => {
    const warnings = providerUrlWarnings({ NODE_ENV: "production" } as unknown as NodeJS.ProcessEnv);
    expect(warnings.some((w) => w.includes("SWERV_BASE_URL") && /sandbox/i.test(w))).toBe(true);
    expect(warnings.some((w) => w.includes("SUREGIFTS_BASE_URL") && /sandbox/i.test(w))).toBe(true);
  });

  it("still refuses an EXPLICIT sandbox host under a live declaration", () => {
    const env = live({ SWERV_BASE_URL: "https://sandbox.swervpay.co/api/v1" });
    const warnings = providerUrlWarnings(env);
    const swerv = warnings.find((w) => w.includes("SWERV_BASE_URL"));

    expect(swerv).toBeDefined();
    expect(swerv).toMatch(/sandbox/i);
    expect(swerv).toContain("REFUSED");
    expect(() => assertProviderUsable("swerv", env)).toThrow(/sandbox host/i);
  });

  it("still says nothing reassuring about an unset PSB_BASE_URL", () => {
    expect(PROVIDER_URL_FALLBACKS.PSB_BASE_URL).toBeNull();
    expect(providerUrlWarnings(live()).some((w) => w.includes("PSB_BASE_URL"))).toBe(false);

    const before = process.env.PROVIDER_ENV;
    process.env.PROVIDER_ENV = "live";
    try {
      expect(() =>
        resolveProviderBaseUrl("PSB_BASE_URL", undefined, "http://102.216.128.75:9090"),
      ).toThrow(/is not set/i);
      expect(() =>
        resolveProviderBaseUrl("PSB_BASE_URL", "http://102.216.128.75:9090", ""),
      ).toThrow(/plaintext|sandbox/i);
    } finally {
      if (before === undefined) delete process.env.PROVIDER_ENV;
      else process.env.PROVIDER_ENV = before;
    }
  });
});
