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

const flags = (over: Partial<ProviderFlags> = {}): ProviderFlags => ({ ...FLAGS, ...over });

const blockingChecks = (r: ReturnType<typeof computeReadiness>) =>
  r.missing.filter((m) => m.blocking).map((m) => m.check);

const missingFor = (r: ReturnType<typeof computeReadiness>, check: string) =>
  r.missing.find((m) => m.check === check);

describe("the Swerv webhook secret is reported, because withdrawals settle on it", () => {
  it("is missing and BLOCKING when the secret is unset", () => {
    const r = computeReadiness({} as NodeJS.ProcessEnv, flags({ swervEnabled: true }));

    expect(r.checks.swervWebhookSecret.configured).toBe(false);
    expect(blockingChecks(r)).toContain("swervWebhookSecret");
  });

  it("names the variable an operator must actually set", () => {
    const r = computeReadiness({} as NodeJS.ProcessEnv, flags());
    expect(missingFor(r, "swervWebhookSecret")?.envVars).toEqual(["SWERV_WEBHOOK_SECRET"]);
  });

  it("says what breaks in terms of the customer's money, not the mechanism", () => {
    const r = computeReadiness({} as NodeJS.ProcessEnv, flags());
    const breaks = missingFor(r, "swervWebhookSecret")?.breaks ?? "";
    expect(breaks).toMatch(/withdrawal/i);
    expect(breaks).toMatch(/card is debited and the wallet is never credited/i);
  });

  it("clears once the secret is set", () => {
    const r = computeReadiness(
      { SWERV_WEBHOOK_SECRET: "shh" } as NodeJS.ProcessEnv,
      flags({ swervEnabled: true }),
    );
    expect(r.checks.swervWebhookSecret.configured).toBe(true);
    expect(blockingChecks(r)).not.toContain("swervWebhookSecret");
  });

  it("does not also demand the signing key, which guards no money", () => {
    const r = computeReadiness({ SWERV_WEBHOOK_SECRET: "shh" } as NodeJS.ProcessEnv, flags());
    expect(missingFor(r, "swervWebhookSecret")).toBeUndefined();
  });

  it("is reported symmetrically with its Flutterwave twin", () => {
    const r = computeReadiness({} as NodeJS.ProcessEnv, flags());
    expect(blockingChecks(r)).toContain("flutterwaveWebhookSecret");
    expect(blockingChecks(r)).toContain("swervWebhookSecret");
  });
});

describe("a sandbox provider host is blocking in production", () => {
  const SANDBOX = "https://sandbox.9psb.com.ng/vas";
  const LIVE = "https://api.9psb.com.ng/vas";

  const prodEnv = (over: Record<string, string> = {}): NodeJS.ProcessEnv =>
    ({ NODE_ENV: "production", SWERV_WEBHOOK_SECRET: "shh", ...over }) as NodeJS.ProcessEnv;

  it("reproduces the live report: a sandbox URL used to block nothing", () => {
    const r = computeReadiness(prodEnv({ PSB_BASE_URL: SANDBOX }), flags({ psbVasEnabled: true }));

    expect(r.providerUrlWarnings.length).toBeGreaterThan(0);
    expect(
      r.checks.providerHostsLive.configured,
      "a production deployment pointing at a sandbox must not report its hosts as live",
    ).toBe(false);
    expect(blockingChecks(r)).toContain("providerHostsLive");
  });

  it("the boolean and the prose cannot disagree", () => {
    for (const url of [SANDBOX, "http://plaintext.example.com", LIVE]) {
      const r = computeReadiness(prodEnv({ PSB_VAS_BASE_URL: url }), flags());
      expect(r.checks.providerHostsLive.configured).toBe(r.providerUrlWarnings.length === 0);
    }
  });

  it("passes when every provider host is live", () => {
    const r = computeReadiness(
      prodEnv({
        PSB_BASE_URL: LIVE,
        PSB_VAS_BASE_URL: LIVE,
        SWERV_BASE_URL: "https://api.swervpay.co/api/v1",
        VTPASS_BASE_URL: "https://vtpass.com",
        SUREGIFTS_BASE_URL: "https://onlinebusiness.suregifts.com",
      }),
      flags({ psbVasEnabled: true }),
    );
    expect(r.providerUrlWarnings).toEqual([]);
    expect(r.checks.providerHostsLive.configured).toBe(true);
    expect(blockingChecks(r)).not.toContain("providerHostsLive");
  });

  it("blocks when the card issuer's URL is merely absent", () => {
    const r = computeReadiness(
      prodEnv({ PSB_BASE_URL: LIVE, PSB_VAS_BASE_URL: LIVE, VTPASS_BASE_URL: "https://vtpass.com" }),
      flags({ psbVasEnabled: true }),
    );
    expect(r.checks.providerHostsLive.configured).toBe(false);
    expect(blockingChecks(r)).toContain("providerHostsLive");
    expect(r.providerUrlWarnings.join(" ")).toMatch(/SWERV_BASE_URL is NOT SET/);
  });

  it("does NOT nag outside production, where a sandbox URL is correct", () => {
    for (const nodeEnv of ["development", "test"]) {
      const r = computeReadiness(
        { NODE_ENV: nodeEnv, PSB_BASE_URL: SANDBOX } as NodeJS.ProcessEnv,
        flags(),
      );
      expect(r.checks.providerHostsLive.configured, `${nodeEnv} should not block`).toBe(true);
      expect(r.providerUrlWarnings.length).toBeGreaterThan(0);
    }
  });

  it("still blocks on a hosted deployment that has had NODE_ENV cleared", () => {
    const r = computeReadiness(
      { ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/task", PSB_BASE_URL: SANDBOX } as NodeJS.ProcessEnv,
      flags(),
    );
    expect(r.checks.providerHostsLive.configured).toBe(false);
    expect(blockingChecks(r)).toContain("providerHostsLive");
  });

  it("names every URL an operator might have to correct", () => {
    const r = computeReadiness(prodEnv({ PSB_BASE_URL: SANDBOX }), flags());
    expect(missingFor(r, "providerHostsLive")?.envVars).toEqual([
      "PSB_BASE_URL",
      "PSB_VAS_BASE_URL",
      "SWERV_BASE_URL",
      "FLW_BASE_URL",
      "VTPASS_BASE_URL",
      "SUREGIFTS_BASE_URL",
    ]);
  });

  it("explains the consequence, which is fabricated prices rather than an outage", () => {
    const breaks = missingFor(
      computeReadiness(prodEnv({ PSB_BASE_URL: SANDBOX }), flags()),
      "providerHostsLive",
    )?.breaks ?? "";
    expect(breaks).toMatch(/sandbox/i);
    expect(breaks).toMatch(/debited and refunded/i);
  });
});

describe("the permanent 9PSB VAS reference namespace survives fresh database sequences", () => {
  it("reports the namespace separately while credentials remain available for recovery", () => {
    for (const era of [undefined, "", "1A", "R8", "PULSE01", "PULSE0019", "A-BC1234"]) {
      const r = computeReadiness(
        { ...(era === undefined ? {} : { PSB_VAS_REFERENCE_ERA: era }) } as NodeJS.ProcessEnv,
        flags({
          psbVasEnabled: false,
          psbVasRecoveryEnabled: true,
          psbVasDebitAccountConfigured: true,
        }),
      );
      expect(r.checks.psbVas.configured, String(era)).toBe(true);
      expect(r.checks.psbVasReferenceEra.configured, String(era)).toBe(false);
      expect(r.features.bills, String(era)).toBe(false);
      expect(missingFor(r, "psbVasReferenceEra")?.breaks).toMatch(/permanent globally unique namespace/i);
      expect(blockingChecks(r)).toContain("psbVasReferenceEra");
    }
  });

  it("accepts a permanent namespace and does not demand one when no VAS credentials exist", () => {
    const enabled = computeReadiness(
      { PSB_VAS_REFERENCE_ERA: "n7q4k2x9" } as NodeJS.ProcessEnv,
      flags({
        psbVasEnabled: true,
        psbVasRecoveryEnabled: true,
        psbVasDebitAccountConfigured: true,
      }),
    );
    expect(enabled.checks.psbVasReferenceEra.configured).toBe(true);
    expect(enabled.features.bills).toBe(true);

    const disabled = computeReadiness(
      {} as NodeJS.ProcessEnv,
      flags({ psbVasEnabled: false, psbVasRecoveryEnabled: false }),
    );
    expect(disabled.checks.psbVasReferenceEra.configured).toBe(true);
  });
});
