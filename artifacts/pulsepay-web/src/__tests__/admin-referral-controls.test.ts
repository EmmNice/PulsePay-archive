import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB = join(import.meta.dirname, "..");
const API = join(import.meta.dirname, "..", "..", "..", "api-server", "src");

const admin = readFileSync(join(WEB, "pages", "Admin.tsx"), "utf8");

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
    expect(referralTab).toContain('testid: "input-referral-reward"');
    expect(referralTab).toContain('testid: "input-referral-threshold"');
    expect(referralTab).toContain('testid: "input-referral-budget"');
    expect(referralTab).toContain("data-testid={field.testid}");
  });

  it("only offers Save once the value has actually changed", () => {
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
    expect(admin).not.toMatch(/\{referralData\.tokensAwarded/);
    expect(admin).not.toMatch(/\{referralData\.budgetCap/);
    expect(admin).not.toContain("budgetCap ?? 10000}");
  });

  it("no longer counts the legacy status as the number of completed referrals", () => {
    expect(admin).not.toContain('filter((r: any) => r.status === "completed")');
  });
});

describe("the Access Control checkboxes show the customer's real permissions", () => {
  it("hydrates the permission state from the loaded customer", () => {
    expect(admin).toContain("canBuyAirtime: detailUser.canBuyAirtime !== false");
    expect(admin).toContain("canUseWallet: detailUser.canUseWallet !== false");
  });

  it("treats an absent value as allowed, matching the schema default", () => {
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
    expect(milestone).toContain("referral.referrerId");
    expect(milestone).toContain("if (!referrer?.bvnVerified) return;");
    expect(milestone).toContain("if (referrer.isSuspended) return;");
    expect(milestone).toContain("if (!referee?.bvnVerified) return;");
  });

  it("re-checks from the referrer's side, so a referral cannot be stranded", () => {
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
  const pricingTab = pricingTabRaw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  it("renders the referral overview that was previously removed", () => {
    expect(pricingTab).toContain('data-testid="referral-overview"');
    expect(pricingTab).toContain("Referral Programme");
  });

  it("binds every figure to referralData.summary, not to fields that don't exist", () => {
    expect(pricingTab).not.toContain("tokensAwarded");
    expect(pricingTab).not.toContain("budgetCap ");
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
    expect(pricingTab).not.toMatch(/budgetCap[^N]/);
  });
});
