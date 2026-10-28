import { afterEach, describe, expect, it } from "vitest";

import {
  PROVIDER_HOSTS,
  assertProviderUsable,
  declaredProviderEnvironment,
  providerEnvironmentReport,
  resolveProviderHost,
} from "../providerEnvironment";

const env = (over: Record<string, string> = {}) => over as unknown as NodeJS.ProcessEnv;

afterEach(() => {
  delete process.env.PROVIDER_ENV;
});

describe("the declaration", () => {
  it("defaults to sandbox when unset, because forgetting must be the safe direction", () => {
    expect(declaredProviderEnvironment(env())).toBe("sandbox");
  });

  it("only an explicit \"live\" means live", () => {
    expect(declaredProviderEnvironment(env({ PROVIDER_ENV: "live" }))).toBe("live");
    expect(declaredProviderEnvironment(env({ PROVIDER_ENV: "LIVE" }))).toBe("live");
    expect(declaredProviderEnvironment(env({ PROVIDER_ENV: " live " }))).toBe("live");
    for (const v of ["production", "prod", "yes", "true", "1", "sandbox", ""]) {
      expect(declaredProviderEnvironment(env({ PROVIDER_ENV: v })), v).toBe("sandbox");
    }
  });
});

describe("resolution — the key swap", () => {
  it("sandbox is unchanged from the behaviour that shipped, so nothing breaks today", () => {
    expect(resolveProviderHost("swerv", env()).url).toBe("https://sandbox.swervpay.co/api/v1");
    expect(resolveProviderHost("suregifts", env()).url).toBe("https://staging-onlinebusiness.suregifts.com");
  });

  it("declaring live switches every provider to its live host with no other change", () => {
    const live = env({ PROVIDER_ENV: "live" });
    expect(resolveProviderHost("swerv", live).url).toBe("https://api.swervpay.co/api/v1");
    expect(resolveProviderHost("suregifts", live).url).toBe("https://onlinebusiness.suregifts.com");
    expect(providerEnvironmentReport(live).consistent).toBe(true);
  });

  it("an explicit URL still wins, so a moved host or a local stub needs no code change", () => {
    const r = resolveProviderHost("swerv", env({ SWERV_BASE_URL: "http://localhost:9999/api/v1" }));
    expect(r.url).toBe("http://localhost:9999/api/v1");
    expect(r.overridden).toBe(true);
  });

  it("trailing slashes cannot produce a double-slashed path", () => {
    expect(
      resolveProviderHost("suregifts", env({ SUREGIFTS_BASE_URL: "https://onlinebusiness.suregifts.com/" })).url,
    ).toBe("https://onlinebusiness.suregifts.com");
  });
});

describe("fail closed — a live declaration served by a sandbox host", () => {
  it("refuses the call rather than sending real money to a test system", () => {
    const bad = env({ PROVIDER_ENV: "live", SWERV_BASE_URL: "https://sandbox.swervpay.co/api/v1" });
    expect(resolveProviderHost("swerv", bad).mismatched).toBe(true);
    expect(() => assertProviderUsable("swerv", bad)).toThrow(/sandbox host/i);
  });

  it("the error names the variable and both ways out", () => {
    const bad = env({
      PROVIDER_ENV: "live",
      SUREGIFTS_BASE_URL: "https://staging-onlinebusiness.suregifts.com",
    });
    let message = "";
    try {
      assertProviderUsable("suregifts", bad);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("SUREGIFTS_BASE_URL");
    expect(message).toContain("https://onlinebusiness.suregifts.com");
    expect(message).toContain("PROVIDER_ENV=sandbox");
  });

  it("does NOT refuse a sandbox host when sandbox is what was declared", () => {
    const ok = env({ SWERV_BASE_URL: "https://sandbox.swervpay.co/api/v1" });
    expect(resolveProviderHost("swerv", ok).mismatched).toBe(false);
    expect(() => assertProviderUsable("swerv", ok)).not.toThrow();
  });

  it("reports a mismatch for the specific provider, not the whole deployment", () => {
    const partial = env({ PROVIDER_ENV: "live", SWERV_BASE_URL: "https://sandbox.swervpay.co/api/v1" });
    const report = providerEnvironmentReport(partial);
    expect(report.consistent).toBe(false);
    expect(report.providers.swerv.mismatched).toBe(true);
    expect(report.providers.suregifts.mismatched).toBe(false);
    expect(() => assertProviderUsable("suregifts", partial)).not.toThrow();
  });
});

describe("the host table is complete and honest", () => {
  it("every provider declares both environments and its override variable", () => {
    for (const [name, spec] of Object.entries(PROVIDER_HOSTS)) {
      expect(spec.sandbox, `${name} has no sandbox host`).toMatch(/^https?:\/\//);
      expect(spec.live, `${name} has no live host`).toMatch(/^https?:\/\//);
      expect(spec.envVar, `${name} has no override variable`).toMatch(/_BASE_URL$/);
    }
  });

  it("Flutterwave shares a host, and that is recorded rather than hidden", () => {
    expect(PROVIDER_HOSTS.flutterwave.sandbox).toBe(PROVIDER_HOSTS.flutterwave.live);
    const live = env({ PROVIDER_ENV: "live" });
    expect(resolveProviderHost("flutterwave", live).mismatched).toBe(false);
  });

  it("no longer carries a VTpass host, since VTpass is no longer integrated", () => {
    expect(Object.keys(PROVIDER_HOSTS)).not.toContain("vtpass");
    expect(Object.keys(providerEnvironmentReport(env()).providers)).not.toContain("vtpass");
  });

  it("PaymentConfig reads its Swerv and Suregifts hosts from here, not from its own fallback", () => {
    const src = require("node:fs").readFileSync(
      require("node:path").join(__dirname, "..", "PaymentConfig.ts"),
      "utf8",
    );
    const code = src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
    expect(code).toMatch(/resolveProviderHost\("swerv"\)/);
    expect(code).toMatch(/resolveProviderHost\("suregifts"\)/);
    expect(code).not.toMatch(/SWERV_BASE_URL\s*\?\?/);
    expect(code).not.toMatch(/SUREGIFTS_BASE_URL\s*\?\?/);
    expect(code).not.toMatch(/vtpass/i);
  });
});
