import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  FALLBACK_FUNDING_THRESHOLD_NGN,
  FALLBACK_REWARD_NGN,
  formatNgn,
  howItWorksSteps,
  paidTotalLabel,
  payoutExplainer,
  qualifyingCriteria,
  referralDisplay,
  referralShareLink,
  referralShareMessage,
  reviewNotice,
  rewardHeadline,
  type ReferralInfo,
} from "@workspace/money-rules";

const SRC = join(__dirname, "..");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

const referralCard = read("components/ReferralCard.tsx");
const rewardsPage = read("pages/Rewards.tsx");
const signupPage = read("pages/Signup.tsx");
const adminPage = read("pages/Admin.tsx");

const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("customer-facing copy no longer promises free transfers", () => {
  it("ReferralCard does not advertise free transfers or tokens", () => {
    const code = stripComments(referralCard);
    expect(code).not.toMatch(/free transfers?/i);
    expect(code).not.toMatch(/earn free/i);
    expect(code).not.toMatch(/3 free/);
    expect(code).not.toContain("Share your code, earn free transfers");
    expect(code).not.toContain("You earn 3 free transfers");
  });

  it("Rewards page does not claim rewards are applied automatically", () => {
    const code = stripComments(rewardsPage);
    expect(code).not.toMatch(/free transfers? are applied automatically/i);
    expect(code).not.toMatch(/free transfers?/i);
  });

  it("both surfaces derive their copy from the shared logic module", () => {
    for (const [name, source] of [["ReferralCard", referralCard], ["Rewards", rewardsPage]] as const) {
      expect(source, `${name} should use the shared referral rules`).toMatch(/from "@workspace\/money-rules"/);
    }
    expect(stripComments(referralCard)).not.toMatch(/₦500/);
    expect(stripComments(rewardsPage)).not.toMatch(/₦500/);
  });

  it("the card shows the customer's real naira totals, not a hardcoded count", () => {
    expect(referralCard).toMatch(/paidTotalLabel/);
    expect(referralCard).toMatch(/info\.paidNgn/);
    expect(referralCard).toMatch(/info\.earnedNgn/);
    expect(stripComments(referralCard)).not.toMatch(/You earn \d/);
  });

  it("the card tells a customer awaiting review that it has not failed", () => {
    expect(referralCard).toMatch(/reviewNotice/);
    expect(referralCard).toMatch(/data-testid="text-referral-review-notice"/);
  });

  it("the Rewards page explains the review step", () => {
    expect(rewardsPage).toMatch(/payoutExplainer/);
    expect(payoutExplainer(500, 1000)).toMatch(/reviewed before they are credited/i);
  });
});

describe("signup accepts an optional referral code", () => {
  it("declares the field as optional in the schema", () => {
    expect(signupPage).toMatch(/referralCode:\s*z\s*\.string\(\)[\s\S]{0,80}?\.optional\(\)/);
  });

  it("renders an input labelled optional", () => {
    expect(signupPage).toMatch(/data-testid="input-referral-code"/);
    expect(signupPage).toMatch(/Referral code \(optional\)/);
  });

  it("prefills from ?ref= so share links are not wasted", () => {
    expect(signupPage).toMatch(/URLSearchParams\(window\.location\.search\)\.get\("ref"\)/);
    expect(signupPage).toMatch(/form\.setValue\("referralCode"/);
  });

  it("omits an empty code from the request rather than sending an empty string", () => {
    expect(signupPage).toMatch(/trimmedReferral \? \{ referralCode: trimmedReferral \} : \{\}/);
  });

  it("does not gate submission on the referral code being valid", () => {
    expect(signupPage).not.toMatch(/referralCode:\s*z\s*\.string\(\)\.min\(/);
  });
});

describe("admin referrals surface", () => {
  it("registers the tab, in the tab list AND the sidebar group", () => {
    expect(adminPage).toMatch(/type AdminTab =[^;]*"referrals"/);
    expect(adminPage).toMatch(/\{ key: "referrals", label: "Referrals", icon: Gift/);
    expect(adminPage).toMatch(/label: "Finance", items: tabs\.filter\(t => \[[^\]]*"referrals"/);
    expect(adminPage).toMatch(/\{tab === "referrals" &&/);
  });

  it("offers code search, status filters, per-row actions and the auto-payout toggle", () => {
    expect(adminPage).toMatch(/data-testid="input-referral-code-search"/);
    expect(adminPage).toMatch(/data-testid="text-referral-owner-name"/);
    expect(adminPage).toMatch(/data-testid="toggle-referral-auto-payout"/);
    expect(adminPage).toMatch(/data-testid=\{`button-referral-approve-\$\{r\.id\}`\}/);
    expect(adminPage).toMatch(/data-testid=\{`button-referral-reject-\$\{r\.id\}`\}/);
    expect(adminPage).toMatch(/data-testid="button-referral-approve-all"/);
    for (const status of ["earned", "pending", "paid", "rejected"]) {
      expect(adminPage).toMatch(new RegExp(`"${status}"`));
    }
  });

  it("requires a rejection reason before it can be submitted", () => {
    expect(adminPage).toMatch(/disabled=\{!referralRejectReason\.trim\(\)/);
  });

  it("hits the referral endpoints, not a hand-rolled balance adjustment", () => {
    expect(adminPage).toMatch(/\/api\/admin\/referrals\/\$\{id\}\/approve/);
    expect(adminPage).toMatch(/\/api\/admin\/referrals\/\$\{id\}\/reject/);
    expect(adminPage).toMatch(/\/api\/admin\/referrals\/approve-batch/);
    expect(adminPage).toMatch(/\/api\/admin\/referrals\/search\?code=/);
  });
});

describe("referralDisplay", () => {
  const full: ReferralInfo = {
    referralCode: "PP7X9K2M",
    rewardPerSideNgn: 500,
    fundingThresholdNgn: 1000,
    stats: { pending: 2, earned: 1, paid: 3, earnedNgn: 500, paidNgn: 1500 },
    shareLink: "https://pulsepay.com.ng/signup?ref=PP7X9K2M",
  };

  it("reads every figure from the payload", () => {
    const d = referralDisplay(full);
    expect(d.code).toBe("PP7X9K2M");
    expect(d.hasCode).toBe(true);
    expect(d.rewardPerSideNgn).toBe(500);
    expect(d.earnedNgn).toBe(500);
    expect(d.paidNgn).toBe(1500);
    expect(d.totalRewardNgn).toBe(2000);
  });

  it("is safe on an absent payload", () => {
    for (const input of [undefined, null, {}]) {
      const d = referralDisplay(input as ReferralInfo | undefined | null);
      expect(d.hasCode).toBe(false);
      expect(d.paidNgn).toBe(0);
      expect(d.rewardPerSideNgn).toBe(FALLBACK_REWARD_NGN);
      expect(d.fundingThresholdNgn).toBe(FALLBACK_FUNDING_THRESHOLD_NGN);
    }
  });

  it("prefers the server amount so the operator can change it without a deploy", () => {
    expect(referralDisplay({ rewardPerSideNgn: 750 }).rewardPerSideNgn).toBe(750);
  });

  it("rejects nonsense figures rather than rendering NaN", () => {
    const d = referralDisplay({
      rewardPerSideNgn: Number.NaN,
      stats: { earned: -2, paidNgn: Number.POSITIVE_INFINITY } as never,
    });
    expect(d.rewardPerSideNgn).toBe(FALLBACK_REWARD_NGN);
    expect(d.earned).toBe(0);
    expect(d.paidNgn).toBe(0);
  });
});

describe("copy helpers", () => {
  it("formats naira with kobo only when needed", () => {
    expect(formatNgn(500)).toBe("₦500");
    expect(formatNgn(1250.5)).toBe("₦1,250.50");
    expect(formatNgn(Number.NaN)).toBe("₦0");
  });

  it("states cash for both sides", () => {
    expect(rewardHeadline(500)).toBe("₦500 for you, ₦500 for your friend");
    expect(rewardHeadline(750)).toBe("₦750 for you, ₦750 for your friend");
  });

  it("names both milestone conditions", () => {
    expect(qualifyingCriteria(1000)).toMatch(/BVN/);
    expect(qualifyingCriteria(1000)).toMatch(/₦1,000/);
  });

  it("reports naira paid, or says none yet", () => {
    expect(paidTotalLabel(1500)).toBe("₦1,500 paid to your wallet");
    expect(paidTotalLabel(0)).toBe("No rewards paid yet");
  });

  it("reassures rather than implying failure while awaiting review", () => {
    expect(reviewNotice({ earned: 0, earnedNgn: 0 })).toBeNull();
    const notice = reviewNotice({ earned: 2, earnedNgn: 1000 })!;
    expect(notice).toMatch(/2 rewards/);
    expect(notice).toMatch(/₦1,000/);
    expect(notice).toMatch(/not declined/i);
    expect(notice).not.toMatch(/failed|error/i);
  });

  it("never mentions free transfers or tokens anywhere", () => {
    const all = [
      rewardHeadline(500),
      qualifyingCriteria(1000),
      paidTotalLabel(1500),
      payoutExplainer(500, 1000),
      reviewNotice({ earned: 1, earnedNgn: 500 }) ?? "",
      ...howItWorksSteps(500, 1000),
    ].join(" ");
    expect(all).not.toMatch(/free transfer/i);
    expect(all).not.toMatch(/\btokens?\b/i);
  });

  it("derives a /signup share link, never the old 404ing /register", () => {
    const link = referralShareLink({}, "PPABC123");
    expect(link).toBe("https://pulsepay.com.ng/signup?ref=PPABC123");
    expect(link).not.toContain("/register");
  });

  it("advertises the cash reward in the share message", () => {
    const msg = referralShareMessage("PP7X9K2M", "https://x.test/s", 500);
    expect(msg).toMatch(/BOTH get ₦500/);
    expect(msg).not.toMatch(/free transfer|token/i);
  });
});

/*
 * "Web and mobile stay in step" is now structural: both import the referral rules from
 * @workspace/money-rules, so there is one module rather than two to compare.
 */
describe("web and mobile share one referral module", () => {
  const REPO = join(SRC, "..", "..", "..");

  it("neither app keeps its own copy", () => {
    expect(existsSync(join(REPO, "artifacts/pulsepay-web/src/lib/referralsLogic.ts"))).toBe(false);
    expect(existsSync(join(REPO, "artifacts/pulsepay-mobile/lib/referralsLogic.ts"))).toBe(false);
  });

  it("mobile's referral screen reads the same module", () => {
    const screen = readFileSync(join(REPO, "artifacts/pulsepay-mobile/app/referrals.tsx"), "utf8");
    expect(screen).toContain("from '@workspace/money-rules'");
  });
});
