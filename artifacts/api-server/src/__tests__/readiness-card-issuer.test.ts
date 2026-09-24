import { describe, it, expect } from "vitest";

import { computeReadiness, type ProviderFlags } from "../readiness";

const FLAGS: ProviderFlags = {
  psbWaasEnabled: false,
  psbVasEnabled: false,
  psbVasDebitAccountConfigured: false,
  vtpassEnabled: false,
  swervEnabled: false,
  flutterwaveEnabled: false,
  emailConfigured: false,
  inboundEmailConfigured: false,
  emailProvider: null,
  emailProviderProblem: null,
  smsConfigured: false,
  expoPushConfigured: false,
  androidAppLinksConfigured: false,
  appleUniversalLinksConfigured: false,
  documentStorageDurable: false,
  aiConfigured: false,
} as ProviderFlags;

const flags = (over: Partial<ProviderFlags>): ProviderFlags => ({ ...FLAGS, ...over });
const env = (): NodeJS.ProcessEnv => ({}) as NodeJS.ProcessEnv;

const blockingChecks = (r: ReturnType<typeof computeReadiness>) =>
  r.missing.filter((m) => m.blocking).map((m) => m.check);

describe("features.virtualCards follows the feature, not a vendor", () => {
  it("is true when the configured issuer has its credentials", () => {
    const r = computeReadiness(env(), flags({ swervEnabled: true }));
    expect(r.features.virtualCards).toBe(true);
  });

  it("is false when NO issuer is configured", () => {
    const r = computeReadiness(env(), flags({}));
    expect(r.features.virtualCards).toBe(false);
  });

  it("is derived from the rollup, not from a named vendor's flag", () => {
    for (const swervEnabled of [true, false]) {
      const r = computeReadiness(env(), flags({ swervEnabled }));
      expect(r.features.virtualCards).toBe(r.checks.cardIssuing.configured);
    }
  });
});

describe("an issuer's own credentials do not block", () => {
  it("a configured issuer raises no blocking card gap at all", () => {
    const r = computeReadiness(env(), flags({ swervEnabled: true }));

    expect(blockingChecks(r)).not.toContain("swerv");
    expect(blockingChecks(r)).not.toContain("cardIssuing");
  });

  it("an unconfigured issuer is reported, but not as blocking on its own", () => {
    const r = computeReadiness(env(), flags({}));

    expect(r.missing.find((m) => m.check === "swerv")?.blocking).toBe(false);
  });

  it("losing every issuer raises exactly one blocking gap, on the rollup", () => {
    const r = computeReadiness(env(), flags({}));

    expect(blockingChecks(r)).toContain("cardIssuing");
    expect(blockingChecks(r).filter((c) => ["swerv", "cardIssuing"].includes(c))).toEqual([
      "cardIssuing",
    ]);
  });

  it("the blocking gap names the CURRENT issuer's variables", () => {
    const r = computeReadiness(env(), flags({}));
    const gap = r.missing.find((m) => m.check === "cardIssuing");

    expect(gap?.envVars).toContain("SWERV_BUSINESS_ID");
    expect(gap?.envVars).toContain("SWERV_SECRET_KEY");
  });

  it("names no removed provider's credential anywhere in the report", () => {
    const r = computeReadiness(env(), flags({}));
    const everyVar = r.missing.flatMap((m) => m.envVars).join(" ");

    expect(everyVar).not.toMatch(/ALLAWEE/i);
  });
});

describe("the current issuer is measured at all, which it previously was not", () => {
  it("appears as its own check", () => {
    const r = computeReadiness(env(), flags({ swervEnabled: true }));
    expect(r.checks.swerv).toEqual({ configured: true });
  });

  it("reports unconfigured when its credentials are absent", () => {
    const r = computeReadiness(env(), flags({}));
    expect(r.checks.swerv).toEqual({ configured: false });
  });

  it("has no check for a provider that no longer exists", () => {
    expect(Object.keys(computeReadiness(env(), flags({})).checks)).not.toContain("allawee");
  });
});
