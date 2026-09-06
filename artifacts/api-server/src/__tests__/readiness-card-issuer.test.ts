/**
 * Readiness has to describe card issuing, not one vendor's credential.
 *
 * ## The defect, observed in production
 *
 * `ALLAWEE_API_KEY` was removed from the deployment — correctly, because Allawee is in
 * `RETIRED_PROVIDERS` and `providerConfigured` refuses it whatever its key says. Readiness
 * immediately reported:
 *
 *     features.virtualCards: false
 *     missing: [{ check: "allawee", envVars: ["ALLAWEE_API_KEY"], blocking: true }]
 *     blockingCount: 1
 *
 * Both lines were misleading. `features.virtualCards` was literally `configured.allawee`, and
 * `swerv` — the current USD issuer — appeared ZERO times in `readiness.ts` against twelve
 * mentions of `allawee`. So the report:
 *
 *   1. named a RETIRED provider's credential as the blocking thing to go and fix. Re-adding
 *      that key would have changed nothing.
 *   2. would have said exactly the same on a deployment issuing cards perfectly through
 *      Swerv, because it never asked about Swerv.
 *   3. would have said `virtualCards: true` for an Allawee-only deployment, even though
 *      issuance through a retired provider fails.
 *
 * A readiness report that points at the wrong variable is worse than one that says nothing:
 * it sends whoever is holding the incident somewhere there is no fix.
 *
 * ## The shape of the fix
 *
 * Two per-issuer checks that describe credentials and do NOT block, plus one `cardIssuing`
 * rollup that describes the feature and does. `features.virtualCards` reads the rollup.
 */
import { describe, it, expect } from "vitest";

import { computeReadiness, type ProviderFlags } from "../readiness";

/** Everything off. Individual tests turn on only what they are about. */
const FLAGS: ProviderFlags = {
  psbWaasEnabled: false,
  psbVasEnabled: false,
  psbVasDebitAccountConfigured: false,
  vtpassEnabled: false,
  allaweeEnabled: false,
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

describe("features.virtualCards follows the feature, not Allawee", () => {
  it("is true when Swerv alone is configured", () => {
    // The production case the old code got wrong: Swerv issuing, Allawee key deliberately gone.
    const r = computeReadiness(env(), flags({ swervEnabled: true }));
    expect(r.features.virtualCards).toBe(true);
  });

  it("is true when Allawee alone is configured", () => {
    // Preserved so this change cannot be read as dropping Allawee support outright — the
    // retirement is enforced by providerConfigured, which is a separate concern from whether
    // a credential is present.
    const r = computeReadiness(env(), flags({ allaweeEnabled: true }));
    expect(r.features.virtualCards).toBe(true);
  });

  it("is false only when NEITHER issuer is configured", () => {
    const r = computeReadiness(env(), flags({}));
    expect(r.features.virtualCards).toBe(false);
  });
});

describe("neither issuer's key blocks on its own", () => {
  it("a missing Allawee key is not blocking when Swerv is configured", () => {
    /*
     * The exact production report this fixes. `ALLAWEE_API_KEY` may legitimately be absent
     * forever now, and naming it as the blocker sent an operator to re-add a credential for a
     * provider that is refused regardless.
     */
    const r = computeReadiness(env(), flags({ swervEnabled: true }));

    expect(blockingChecks(r)).not.toContain("allawee");
    expect(blockingChecks(r)).not.toContain("cardIssuing");
    expect(r.missing.find((m) => m.check === "allawee")?.blocking).toBe(false);
  });

  it("a missing Swerv credential is not blocking when Allawee is configured", () => {
    const r = computeReadiness(env(), flags({ allaweeEnabled: true }));

    expect(blockingChecks(r)).not.toContain("swerv");
    expect(blockingChecks(r)).not.toContain("cardIssuing");
  });

  it("but losing BOTH raises exactly one blocking gap, on the rollup", () => {
    /*
     * The report must still fail loudly when card issuing is genuinely dead — it just says so
     * once, about the feature, instead of twice about two vendors' credentials.
     */
    const r = computeReadiness(env(), flags({}));

    expect(blockingChecks(r)).toContain("cardIssuing");
    expect(blockingChecks(r).filter((c) => ["allawee", "swerv", "cardIssuing"].includes(c))).toEqual(
      ["cardIssuing"],
    );
  });

  it("the blocking gap names Swerv's variables, since Swerv is the current issuer", () => {
    // Pointing at ALLAWEE_API_KEY here would recreate the original defect in a new place.
    const r = computeReadiness(env(), flags({}));
    const gap = r.missing.find((m) => m.check === "cardIssuing");

    expect(gap?.envVars).toContain("SWERV_BUSINESS_ID");
    expect(gap?.envVars).toContain("SWERV_SECRET_KEY");
    expect(gap?.envVars).not.toContain("ALLAWEE_API_KEY");
  });
});

describe("Swerv is measured at all, which it previously was not", () => {
  it("appears as its own check", () => {
    const r = computeReadiness(env(), flags({ swervEnabled: true }));
    expect(r.checks.swerv).toEqual({ configured: true });
  });

  it("reports unconfigured when its credentials are absent", () => {
    const r = computeReadiness(env(), flags({ allaweeEnabled: true }));
    expect(r.checks.swerv).toEqual({ configured: false });
  });

  it("describes Allawee as retired, so nobody tries to revive it", () => {
    /*
     * The wording matters more than usual here: an operator seeing `allawee: configured: false`
     * with no further context would reasonably try to restore the key. The `breaks` text is the
     * only place the report can say that would not help.
     */
    const r = computeReadiness(env(), flags({ swervEnabled: true }));
    const entry = r.missing.find((m) => m.check === "allawee");
    expect(entry?.breaks).toMatch(/retired/i);
  });
});
