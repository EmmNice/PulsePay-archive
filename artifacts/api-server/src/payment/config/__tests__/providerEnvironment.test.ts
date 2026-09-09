/**
 * Going live must be a KEY SWAP, and a live declaration must never be served by a sandbox.
 *
 * ## Why this exists
 *
 * Sandbox was previously selected by accident and by intent through the same mechanism — an unset
 * `SWERV_BASE_URL` or `VTPASS_BASE_URL` meant "use sandbox" — so the two were indistinguishable. A
 * production deployment talked to `sandbox.swervpay.co` for its entire life while readiness reported
 * every card check as configured.
 *
 * Validating against sandbox first is the correct order and is not what changed. What changed is that
 * the choice is now DECLARED, so it can be reported, and so a `live` declaration fails closed.
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  PROVIDER_HOSTS,
  assertProviderUsable,
  declaredProviderEnvironment,
  providerEnvironmentReport,
  resolveProviderHost,
} from "../providerEnvironment";

/** A bare environment, so a stray real variable cannot make a test pass. */
const env = (over: Record<string, string> = {}) => over as unknown as NodeJS.ProcessEnv;

afterEach(() => {
  delete process.env.PROVIDER_ENV;
});

describe("the declaration", () => {
  it("defaults to sandbox when unset, because forgetting must be the safe direction", () => {
    /*
     * The failure mode of the opposite default is real customer money moved by code that was never
     * validated. Forgetting to declare should cost nothing.
     */
    expect(declaredProviderEnvironment(env())).toBe("sandbox");
  });

  it("only an explicit \"live\" means live", () => {
    expect(declaredProviderEnvironment(env({ PROVIDER_ENV: "live" }))).toBe("live");
    expect(declaredProviderEnvironment(env({ PROVIDER_ENV: "LIVE" }))).toBe("live");
    expect(declaredProviderEnvironment(env({ PROVIDER_ENV: " live " }))).toBe("live");
    // Anything else is sandbox — including plausible-looking near-misses.
    for (const v of ["production", "prod", "yes", "true", "1", "sandbox", ""]) {
      expect(declaredProviderEnvironment(env({ PROVIDER_ENV: v })), v).toBe("sandbox");
    }
  });
});

describe("resolution — the key swap", () => {
  it("sandbox is unchanged from the behaviour that shipped, so nothing breaks today", () => {
    // This is the assertion that makes the change safe to deploy against the running system.
    expect(resolveProviderHost("swerv", env()).url).toBe("https://sandbox.swervpay.co/api/v1");
    expect(resolveProviderHost("vtpass", env()).url).toBe("https://sandbox.vtpass.com");
  });

  it("declaring live switches every provider to its live host with no other change", () => {
    /*
     * The requirement in one test: set PROVIDER_ENV=live, swap the keys, done. No per-provider URL to
     * remember — which is exactly the step that was missed for Swerv and VTPass.
     */
    const live = env({ PROVIDER_ENV: "live" });
    expect(resolveProviderHost("swerv", live).url).toBe("https://api.swervpay.co/api/v1");
    expect(resolveProviderHost("vtpass", live).url).toBe("https://vtpass.com");
    expect(providerEnvironmentReport(live).consistent).toBe(true);
  });

  it("an explicit URL still wins, so a moved host or a local stub needs no code change", () => {
    const r = resolveProviderHost("swerv", env({ SWERV_BASE_URL: "http://localhost:9999/api/v1" }));
    expect(r.url).toBe("http://localhost:9999/api/v1");
    expect(r.overridden).toBe(true);
  });

  it("trailing slashes cannot produce a double-slashed path", () => {
    expect(resolveProviderHost("vtpass", env({ VTPASS_BASE_URL: "https://vtpass.com/" })).url).toBe(
      "https://vtpass.com",
    );
  });
});

describe("fail closed — a live declaration served by a sandbox host", () => {
  it("refuses the call rather than sending real money to a test system", () => {
    const bad = env({ PROVIDER_ENV: "live", SWERV_BASE_URL: "https://sandbox.swervpay.co/api/v1" });
    expect(resolveProviderHost("swerv", bad).mismatched).toBe(true);
    expect(() => assertProviderUsable("swerv", bad)).toThrow(/sandbox host/i);
  });

  it("the error names the variable and both ways out", () => {
    /*
     * An operator reading this at 2am needs the fix, not a diagnosis. It must say which variable, what
     * to set it to, and that declaring sandbox is a legitimate alternative if validation is ongoing.
     */
    const bad = env({ PROVIDER_ENV: "live", VTPASS_BASE_URL: "https://sandbox.vtpass.com" });
    let message = "";
    try {
      assertProviderUsable("vtpass", bad);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("VTPASS_BASE_URL");
    expect(message).toContain("https://vtpass.com");
    expect(message).toContain("PROVIDER_ENV=sandbox");
  });

  it("does NOT refuse a sandbox host when sandbox is what was declared", () => {
    // The entire point: sandbox is a legitimate, supported position while an integration is validated.
    const ok = env({ SWERV_BASE_URL: "https://sandbox.swervpay.co/api/v1" });
    expect(resolveProviderHost("swerv", ok).mismatched).toBe(false);
    expect(() => assertProviderUsable("swerv", ok)).not.toThrow();
  });

  it("reports a mismatch for the specific provider, not the whole deployment", () => {
    // One misconfigured provider must not stop the others from being usable or reportable.
    const partial = env({ PROVIDER_ENV: "live", SWERV_BASE_URL: "https://sandbox.swervpay.co/api/v1" });
    const report = providerEnvironmentReport(partial);
    expect(report.consistent).toBe(false);
    expect(report.providers.swerv.mismatched).toBe(true);
    expect(report.providers.vtpass.mismatched).toBe(false);
    expect(() => assertProviderUsable("vtpass", partial)).not.toThrow();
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
    /*
     * Test versus live is decided by the secret key prefix, not the URL, so a host comparison cannot
     * detect a mismatch for Flutterwave. Recorded explicitly so the table is a complete answer to
     * "where does each provider point", and excluded from the mismatch check on purpose.
     */
    expect(PROVIDER_HOSTS.flutterwave.sandbox).toBe(PROVIDER_HOSTS.flutterwave.live);
    const live = env({ PROVIDER_ENV: "live" });
    expect(resolveProviderHost("flutterwave", live).mismatched).toBe(false);
  });

  it("PaymentConfig reads its Swerv and VTpass hosts from here, not from its own fallback", () => {
    /*
     * The regression that matters. If either getter grows a bare `?? "https://sandbox…"` again, the
     * declaration stops being authoritative and we are back to sandbox-by-accident.
     */
    const src = require("node:fs").readFileSync(
      require("node:path").join(__dirname, "..", "PaymentConfig.ts"),
      "utf8",
    );
    const code = src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
    expect(code).toMatch(/resolveProviderHost\("swerv"\)/);
    expect(code).toMatch(/resolveProviderHost\("vtpass"\)/);
    expect(code).not.toMatch(/SWERV_BASE_URL\s*\?\?/);
    expect(code).not.toMatch(/VTPASS_BASE_URL\s*\?\?/);
  });
});
