/**
 * Readiness has to describe card issuing, not one vendor's credential.
 *
 * ## The defect, observed in production
 *
 * The previous card issuer's API key was removed from the deployment — correctly, because that
 * provider had retired and `providerConfigured` refused it whatever its key said. Readiness
 * immediately reported:
 *
 *     features.virtualCards: false
 *     missing: [{ check: "<retired vendor>", envVars: ["<ITS_API_KEY>"], blocking: true }]
 *     blockingCount: 1
 *
 * Both lines were misleading. `features.virtualCards` was literally that one vendor's flag, and
 * `swerv` — the current issuer — appeared ZERO times in `readiness.ts` against twelve mentions
 * of the retired one. So the report:
 *
 *   1. named a RETIRED provider's credential as the blocking thing to go and fix. Re-adding
 *      that key would have changed nothing.
 *   2. would have said exactly the same on a deployment issuing cards perfectly through
 *      Swerv, because it never asked about Swerv.
 *   3. would have said `virtualCards: true` for a retired-vendor-only deployment, even though
 *      issuance through a retired provider fails.
 *
 * A readiness report that points at the wrong variable is worse than one that says nothing:
 * it sends whoever is holding the incident somewhere there is no fix.
 *
 * ## The shape of the fix
 *
 * Per-issuer checks that describe CREDENTIALS and do not block, plus one `cardIssuing` rollup
 * that describes the FEATURE and does. `features.virtualCards` reads the rollup.
 *
 * ## Why this file survives the vendor's deletion
 *
 * The retired adapter was removed on 2026-09-07, so there is one issuer again and the obvious
 * move would be to collapse the rollup back into a single check and delete this suite. That
 * would restore the exact defect above the next time an issuer changes — which is a thing that
 * has now happened twice. The fold is what makes an issuer swap a one-line change, and these
 * tests are what keep it a fold.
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

const flags = (over: Partial<ProviderFlags>): ProviderFlags => ({ ...FLAGS, ...over });
const env = (): NodeJS.ProcessEnv => ({}) as NodeJS.ProcessEnv;

const blockingChecks = (r: ReturnType<typeof computeReadiness>) =>
  r.missing.filter((m) => m.blocking).map((m) => m.check);

describe("features.virtualCards follows the feature, not a vendor", () => {
  it("is true when the configured issuer has its credentials", () => {
    // The production case the old code got wrong: Swerv issuing, previous issuer's key gone.
    const r = computeReadiness(env(), flags({ swervEnabled: true }));
    expect(r.features.virtualCards).toBe(true);
  });

  it("is false when NO issuer is configured", () => {
    const r = computeReadiness(env(), flags({}));
    expect(r.features.virtualCards).toBe(false);
  });

  it("is derived from the rollup, not from a named vendor's flag", () => {
    /*
     * The property that actually prevented the defect, asserted directly rather than through a
     * two-issuer scenario that no longer exists: `features.virtualCards` and `checks.cardIssuing`
     * must be the same answer. If somebody re-points `virtualCards` at a specific issuer's flag,
     * they will agree today and diverge the moment a second issuer appears — which is precisely
     * how this broke last time.
     */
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
    /*
     * The distinction the original defect erased. A per-issuer credential check answers "is this
     * vendor usable"; only the rollup answers "can a customer get a card". Marking the former
     * blocking is what named a retired provider's key as the thing to fix.
     */
    const r = computeReadiness(env(), flags({}));

    expect(r.missing.find((m) => m.check === "swerv")?.blocking).toBe(false);
  });

  it("losing every issuer raises exactly one blocking gap, on the rollup", () => {
    /*
     * The report must still fail loudly when card issuing is genuinely dead — it just says so
     * once, about the feature, instead of once per vendor credential.
     */
    const r = computeReadiness(env(), flags({}));

    expect(blockingChecks(r)).toContain("cardIssuing");
    expect(blockingChecks(r).filter((c) => ["swerv", "cardIssuing"].includes(c))).toEqual([
      "cardIssuing",
    ]);
  });

  it("the blocking gap names the CURRENT issuer's variables", () => {
    // Naming a retired vendor's variable here is the original defect, in a new place.
    const r = computeReadiness(env(), flags({}));
    const gap = r.missing.find((m) => m.check === "cardIssuing");

    expect(gap?.envVars).toContain("SWERV_BUSINESS_ID");
    expect(gap?.envVars).toContain("SWERV_SECRET_KEY");
  });

  it("names no removed provider's credential anywhere in the report", () => {
    /*
     * A deployment may still carry the old key in its environment. Readiness must not mention
     * it: the whole failure mode was an operator being sent to restore a credential that
     * enables nothing. Asserted across every gap rather than one, so a re-added entry cannot
     * hide in a check this file does not name.
     */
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
    // The retired vendor's check is gone with its adapter. A stale entry would report a
    // permanently-unconfigured provider forever, which is noise an operator has to learn to
    // ignore — and gaps that get ignored are how a real one gets missed.
    expect(Object.keys(computeReadiness(env(), flags({})).checks)).not.toContain("allawee");
  });
});
