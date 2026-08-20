/**
 * The referral programme's operator controls, and two admin-panel defects found while
 * building them.
 *
 * The operator asked to be able to switch the referral programme on and off and to change
 * the amount. Both are `bank_controls`, so they ride the existing super-admin-guarded,
 * validated, audit-logged `PATCH /api/admin/controls/:key` route rather than a new
 * endpoint — the important part is that the UI exists, is gated, and shows the true state.
 *
 * Source assertions, because these are React screens and this suite has no DOM to render
 * them into. What is pinned is structural: which control key each affordance writes, that
 * the switch is super-admin gated, and that two surfaces which displayed untrue numbers
 * are gone.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB = join(import.meta.dirname, "..");
const API = join(import.meta.dirname, "..", "..", "..", "api-server", "src");

const admin = readFileSync(join(WEB, "pages", "Admin.tsx"), "utf8");

/** The Referrals tab's JSX. */
const referralTab = (() => {
  const at = admin.indexOf('{tab === "referrals" && (');
  expect(at).toBeGreaterThan(-1);
  return admin.slice(at, admin.indexOf('{tab === "', at + 30));
})();

describe("the programme has a master switch", () => {
  it("writes the referral_enabled control", () => {
    expect(referralTab).toContain('key: "referral_enabled"');
    expect(referralTab).toContain('data-testid="toggle-referral-enabled"');
  });

  it("shows the true state rather than assuming it is on", () => {
    // `programmeEnabled === false` explicitly, so an undefined value while the summary is
    // still loading does not render a confident "OFF" for a running programme.
    expect(referralTab).toContain("referralSummary?.programmeEnabled === false");
    expect(referralTab).toContain('data-testid="text-referral-programme-state"');
  });

  it("is super-admin only, like every other control write", () => {
    const toggle = referralTab.slice(
      referralTab.indexOf('key: "referral_enabled"') - 400,
      referralTab.indexOf('data-testid="toggle-referral-enabled"') + 60,
    );
    expect(toggle).toContain("disabled={!isSuperAdmin");
  });

  it("explains what OFF actually does, including that codes keep working", () => {
    // An operator switching off a live promotion needs to know it does not delete
    // anything — the relationship is still recorded and settles if it is switched back on.
    expect(referralTab).toContain("nothing already earned can be paid");
    expect(referralTab).toContain("Codes still work");
  });

  it("is presented separately from auto-payout, which answers a different question", () => {
    expect(referralTab).toContain('key: "referral_auto_payout"');
    expect(referralTab).toContain("Automatic payout");
    expect(referralTab).toContain("Referral programme");
  });
});

describe("the amounts are editable", () => {
  it("offers the reward, the funding bar and the budget as inputs", () => {
    for (const key of [
      "referral_cash_reward_ngn",
      "referral_funding_threshold_ngn",
      "referral_cash_budget_cap_ngn",
    ]) {
      expect(referralTab, key).toContain(key);
    }
    // Declared in the field table and bound through it, so assert both halves rather
    // than a literal attribute that never appears in the source.
    expect(referralTab).toContain('testid: "input-referral-reward"');
    expect(referralTab).toContain('testid: "input-referral-threshold"');
    expect(referralTab).toContain('testid: "input-referral-budget"');
    expect(referralTab).toContain("data-testid={field.testid}");
  });

  it("only offers Save once the value has actually changed", () => {
    // Otherwise there is a button that re-submits the same number and logs an audit
    // entry for a change that did not happen.
    expect(referralTab).toContain("const dirty = field.draft !== null && field.draft !== currentText");
    expect(referralTab).toContain("if (!dirty) return;");
  });

  it("says that a change does not re-price rewards already earned", () => {
    expect(referralTab).toContain("Rewards already earned keep");
  });

  it("gates the inputs on super-admin too", () => {
    expect(referralTab).toContain("disabled={!isSuperAdmin}");
  });
});

describe("surfaces that displayed untrue numbers are gone", () => {
  it("no longer renders the referral cards that read fields the API does not return", () => {
    /*
     * `referralData.tokensAwarded` and `referralData.budgetCap` are not in the response of
     * GET /api/admin/referrals, so "Tokens Awarded" always showed 0 and "Budget Cap"
     * always showed a hardcoded 10000 — with a progress bar computed from both.
     */
    // The rendered usage, not the word: the file still names those fields in a comment
    // explaining why the cards were removed, and that comment is worth keeping.
    expect(admin).not.toMatch(/\{referralData\.tokensAwarded/);
    expect(admin).not.toMatch(/\{referralData\.budgetCap/);
    expect(admin).not.toContain("budgetCap ?? 10000}");
  });

  it("no longer counts the legacy status as the number of completed referrals", () => {
    // The cash programme never writes `completed`, so that count was always 0.
    expect(admin).not.toContain('filter((r: any) => r.status === "completed")');
  });
});

describe("the Access Control checkboxes show the customer's real permissions", () => {
  /*
   * They were initialised to all-true and never hydrated, so every customer appeared
   * unrestricted — and pressing Save posted that, silently re-enabling every service for a
   * customer who had been restricted. The only fabricated data in the panel, wired to a
   * live endpoint.
   */
  it("hydrates the permission state from the loaded customer", () => {
    expect(admin).toContain("canBuyAirtime: detailUser.canBuyAirtime !== false");
    expect(admin).toContain("canUseWallet: detailUser.canUseWallet !== false");
  });

  it("treats an absent value as allowed, matching the schema default", () => {
    // The columns default to true; `!== false` is what makes a null read as allowed.
    const hydrate = admin.slice(admin.indexOf("const detailUser = userDetail?.user;"));
    expect(hydrate.slice(0, 1200)).toContain("!== false");
  });

  it("hydrates the restriction reason as well, so saving does not erase it", () => {
    expect(admin).toContain("setRestrictionReason(detailUser.restrictionReason ?? \"\")");
  });

  it("re-reads when the loaded customer changes", () => {
    const hydrate = admin.slice(admin.indexOf("const detailUser = userDetail?.user;"));
    expect(hydrate.slice(0, 1600)).toContain("detailUser?.id");
  });
});

describe("the server side of the switch", () => {
  const controls = readFileSync(join(API, "controls.ts"), "utf8");
  const referral = readFileSync(join(API, "referral.ts"), "utf8");
  const migration = readFileSync(join(API, "migrate_referral_cash.ts"), "utf8");

  it("declares referral_enabled as a control, so it is validated and audited for free", () => {
    expect(controls).toContain("referral_enabled: boolean;");
    expect(controls).toContain("referral_enabled: true,");
  });

  it("defaults and seeds it ON, so the deploy did not pause a live promotion", () => {
    expect(controls).toContain("referral_enabled: true,");
    expect(migration).toContain('["referral_enabled", "true"');
  });

  it("guards BOTH the earning path and the paying path", () => {
    // Guarding only the payout would keep promising rewards; guarding only the milestone
    // would still let an operator approve a queue that accrued before the pause.
    const milestone = referral.slice(referral.indexOf("export async function checkAndProcessMilestone"));
    expect(milestone.slice(0, 1200)).toContain("isReferralProgrammeEnabled()");
    const payout = referral.slice(referral.indexOf("export async function payReferral"));
    expect(payout.slice(0, 1400)).toContain("isReferralProgrammeEnabled()");
    expect(payout.slice(0, 1400)).toContain('fail(referralId, "PROGRAMME_DISABLED")');
  });

  it("requires both parties to qualify before either is credited", () => {
    const milestone = referral.slice(
      referral.indexOf("export async function checkAndProcessMilestone"),
      referral.indexOf("export async function recheckReferralsForReferrer"),
    );
    // The referrer's own verification, which was never checked before.
    expect(milestone).toContain("referral.referrerId");
    expect(milestone).toContain("if (!referrer?.bvnVerified) return;");
    expect(milestone).toContain("if (referrer.isSuspended) return;");
    // And the referee's, as before.
    expect(milestone).toContain("if (!referee?.bvnVerified) return;");
  });

  it("re-checks from the referrer's side, so a referral cannot be stranded", () => {
    // Every other trigger fires on the referee's activity, so without this a referral
    // waiting only on the referrer's BVN would sit pending forever.
    expect(referral).toContain("export async function recheckReferralsForReferrer");
    const routes = readFileSync(join(API, "routes", "routes.ts"), "utf8");
    expect(routes).toContain("recheckReferralsForReferrer(userId)");
  });

  it("tells the apps whether the programme is running", () => {
    const routes = readFileSync(join(API, "routes", "routes.ts"), "utf8");
    const endpoint = routes.slice(routes.indexOf('app.get("/api/user/referral"'));
    expect(endpoint.slice(0, 3000)).toContain("programmeEnabled");
  });
});

describe("the Pricing & Referrals tab shows a referral overview bound to real figures", () => {
  const pricingTabRaw = (() => {
    const at = admin.indexOf('{tab === "pricing" && isSuperAdmin && (');
    expect(at, "pricing tab not found").toBeGreaterThan(-1);
    return admin.slice(at, admin.indexOf("{tab === \"", at + 40));
  })();
  // Strip comments: the block explains the OLD bug and names the dead fields in prose,
  // and a negative assertion must test the code, not the explanation of what was removed.
  const pricingTab = pricingTabRaw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  it("renders the referral overview that was previously removed", () => {
    // The cards were deleted for reading fields the API never returns. They are back.
    expect(pricingTab).toContain('data-testid="referral-overview"');
    expect(pricingTab).toContain("Referral Programme");
  });

  it("binds every figure to referralData.summary, not to fields that don't exist", () => {
    // The old bug was reading tokensAwarded / budgetCap. Those must not return.
    expect(pricingTab).not.toContain("tokensAwarded");
    expect(pricingTab).not.toContain("budgetCap ");
    // The real, server-computed fields from getReferralSummary.
    for (const field of [
      "referralData?.summary",
      "budgetSpentNgn",
      "budgetCapNgn",
      "rewardPerSideNgn",
      "outstandingNgn",
      "totalPaidNgn",
      "programmeEnabled",
    ]) {
      expect(pricingTab, `overview should read ${field}`).toContain(field);
    }
  });

  it("computes the budget bar from spent/cap rather than a hardcoded denominator", () => {
    expect(pricingTab).toContain("(spent / cap)");
    // No stray hardcoded 10000 cap fallback.
    expect(pricingTab).not.toMatch(/budgetCap[^N]/);
  });
});
