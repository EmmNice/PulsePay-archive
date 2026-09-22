/**
 * Readiness has to report the two failures that were invisible from outside the container.
 *
 * Both were found the same way: by querying `/api/diag/readiness` on the live deployment
 * (commit 5d7c1f7) while investigating two customer reports, and finding that it said everything
 * was fine.
 *
 * ## 1. A card withdrawal that could never settle
 *
 * > "I try to withdraw from my card to my wallet and it didn't go through"
 *
 * Card withdrawals settle from the Swerv `card.transaction` webhook, and `verifySharedSecret` fails
 * CLOSED — with `SWERV_WEBHOOK_SECRET` unset, `handleSwervWebhook` answers **401 to every delivery**,
 * so no withdrawal can ever be confirmed. The card is debited and the wallet is never credited.
 *
 * `flutterwaveWebhookSecret` had been a blocking check all along, with the reasoning written out:
 * "card funding never settles". The identical failure on the withdrawal side had **no check at all**,
 * so a deployment where every card withdrawal was silently unsettleable reported
 * `blockingCount: 0`.
 *
 * ## 2. A production deployment serving sandbox prices
 *
 * The live report contained, simultaneously:
 *
 *     providerUrlWarnings: ["PSB_BASE_URL points at what looks like a sandbox or local host"]
 *     checks: { psbVas: { configured: true }, ... }   // 20 of these, all true
 *     blockingCount: 0
 *     bills.recentVends: cable 5/5 "refunded"
 *
 * The warning was prose beside a report that declared itself healthy. It is not a degraded mode:
 * `billerCatalogue.ts` builds the whole cable and electricity catalogue from 9PSB's VAS host, so
 * every price a customer SEES and every amount their wallet is DEBITED comes from the sandbox — and
 * VTpass then refuses the fallback, because its ±₦1 price guard exists precisely to stop PulsePay
 * debiting for one package and vending another. Hence 100% refunds while reporting ready.
 *
 * `fabricatedDataSwitches` already treats "is anything here fake right now?" as a question that must
 * be answerable in one unauthenticated request. A sandbox provider host is the same class of fact,
 * and was the one instance of it left as a warning string.
 */
import { describe, it, expect } from "vitest";

import { computeReadiness, type ProviderFlags } from "../readiness";

/** Everything off. Individual tests turn on only what they are about. */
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
    /*
     * The lesson from the card-issuer report next door: a readiness entry that points at the wrong
     * variable is worse than one that says nothing, because it sends whoever is holding the incident
     * somewhere there is no fix.
     */
    const r = computeReadiness({} as NodeJS.ProcessEnv, flags());
    expect(missingFor(r, "swervWebhookSecret")?.envVars).toEqual(["SWERV_WEBHOOK_SECRET"]);
  });

  it("says what breaks in terms of the customer's money, not the mechanism", () => {
    const r = computeReadiness({} as NodeJS.ProcessEnv, flags());
    const breaks = missingFor(r, "swervWebhookSecret")?.breaks ?? "";
    expect(breaks).toMatch(/withdrawal/i);
    // The specific consequence, because "webhooks are rejected" does not convey the loss.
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
    /*
     * `SWERV_WEBHOOK_SIGNING_KEY` verifies only the contactless-activation event. Requiring it here
     * would block a deployment for a feature that moves nothing.
     */
    const r = computeReadiness({ SWERV_WEBHOOK_SECRET: "shh" } as NodeJS.ProcessEnv, flags());
    expect(missingFor(r, "swervWebhookSecret")).toBeUndefined();
  });

  it("is reported symmetrically with its Flutterwave twin", () => {
    /*
     * The asymmetry IS the defect being fixed: one settlement webhook was blocking and the other was
     * absent. Asserted as a pair so removing either one fails.
     */
    const r = computeReadiness({} as NodeJS.ProcessEnv, flags());
    expect(blockingChecks(r)).toContain("flutterwaveWebhookSecret");
    expect(blockingChecks(r)).toContain("swervWebhookSecret");
  });
});

describe("a sandbox provider host is blocking in production", () => {
  const SANDBOX = "https://sandbox.9psb.com.ng/vas";
  const LIVE = "https://api.9psb.com.ng/vas";

  /** Everything the production deployment sets that matters to this check. */
  const prodEnv = (over: Record<string, string> = {}): NodeJS.ProcessEnv =>
    ({ NODE_ENV: "production", SWERV_WEBHOOK_SECRET: "shh", ...over }) as NodeJS.ProcessEnv;

  it("reproduces the live report: a sandbox URL used to block nothing", () => {
    /*
     * This is the exact live state, asserted as the thing that must now fail. `providerUrlWarnings`
     * has always produced the prose; what was missing was any consequence.
     */
    const r = computeReadiness(prodEnv({ PSB_BASE_URL: SANDBOX }), flags({ psbVasEnabled: true }));

    expect(r.providerUrlWarnings.length).toBeGreaterThan(0);
    expect(
      r.checks.providerHostsLive.configured,
      "a production deployment pointing at a sandbox must not report its hosts as live",
    ).toBe(false);
    expect(blockingChecks(r)).toContain("providerHostsLive");
  });

  it("the boolean and the prose cannot disagree", () => {
    /*
     * Both derive from `providerUrlWarnings`. A second, independent sandbox heuristic is exactly how
     * a report comes to print a warning while its own check says configured.
     */
    for (const url of [SANDBOX, "http://plaintext.example.com", LIVE]) {
      const r = computeReadiness(prodEnv({ PSB_VAS_BASE_URL: url }), flags());
      expect(r.checks.providerHostsLive.configured).toBe(r.providerUrlWarnings.length === 0);
    }
  });

  it("passes when every provider host is live", () => {
    /*
     * `SWERV_BASE_URL` and `VTPASS_BASE_URL` must now be set explicitly for this to pass, and that is
     * the point of the change rather than an inconvenience: both have bare sandbox defaults in
     * `PaymentConfig` that never reach `resolveProviderBaseUrl`'s production refusal, so leaving them
     * unset is a deployment talking to a test system. Production had exactly that for Swerv.
     */
    const r = computeReadiness(
      prodEnv({
        PSB_BASE_URL: LIVE,
        PSB_VAS_BASE_URL: LIVE,
        SWERV_BASE_URL: "https://api.swervpay.co/api/v1",
        VTPASS_BASE_URL: "https://vtpass.com",
        // And the gift-card host, which has a sandbox default for the same reason.
        SUREGIFTS_BASE_URL: "https://onlinebusiness.suregifts.com",
      }),
      flags({ psbVasEnabled: true }),
    );
    expect(r.providerUrlWarnings).toEqual([]);
    expect(r.checks.providerHostsLive.configured).toBe(true);
    expect(blockingChecks(r)).not.toContain("providerHostsLive");
  });

  it("blocks when the card issuer's URL is merely absent", () => {
    /*
     * The production state as found. Nothing was set to a sandbox — the variable was simply missing,
     * and the code supplied `https://sandbox.swervpay.co/api/v1` for it. Before this change readiness
     * reported `providerHostsLive` as the single PSB warning and never mentioned cards.
     */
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
      // The warning is still reported — it is informative everywhere, just not fatal.
      expect(r.providerUrlWarnings.length).toBeGreaterThan(0);
    }
  });

  it("still blocks on a hosted deployment that has had NODE_ENV cleared", () => {
    /*
     * Railway does not set NODE_ENV for you. `railway.toml` pins it, but an operator can clear it in
     * the dashboard, and the whole point of this check is the deployment where nobody is watching.
     * The platform marker is the backstop.
     */
    const r = computeReadiness(
      { RAILWAY_ENVIRONMENT: "production", PSB_BASE_URL: SANDBOX } as NodeJS.ProcessEnv,
      flags(),
    );
    expect(r.checks.providerHostsLive.configured).toBe(false);
    expect(blockingChecks(r)).toContain("providerHostsLive");
  });

  it("names every URL an operator might have to correct", () => {
    const r = computeReadiness(prodEnv({ PSB_BASE_URL: SANDBOX }), flags());
    /*
     * Derived from `PROVIDER_URL_FALLBACKS` rather than hand-listed, so a provider added with a
     * sandbox default cannot be omitted. `VTPASS_BASE_URL` was missing from the hand-written list
     * while defaulting to `https://sandbox.vtpass.com` — the provider that serves every airtime,
     * data, cable and electricity vend was not being checked at all.
     */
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
    /*
     * The reason this is easy to dismiss: nothing looks broken. The bills are debited and refunded,
     * which reads as a provider having a bad day rather than as PulsePay quoting invented prices.
     */
    const breaks = missingFor(
      computeReadiness(prodEnv({ PSB_BASE_URL: SANDBOX }), flags()),
      "providerHostsLive",
    )?.breaks ?? "";
    expect(breaks).toMatch(/sandbox/i);
    expect(breaks).toMatch(/debited and refunded/i);
  });
});
