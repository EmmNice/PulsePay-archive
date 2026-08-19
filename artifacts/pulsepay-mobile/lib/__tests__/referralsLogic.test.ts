/**
 * Referral presentation logic.
 *
 * ## The defects these pin
 *
 * 1. THE SCREEN PROMISED THE WRONG REWARD. Copy said "earn free transfers" and
 *    "You earn 3 free transfers" — three tokens to the referrer only. The reward
 *    is ₦500 cash to BOTH sides. Nothing here may reintroduce token wording.
 * 2. IT SAID REWARDS ARE CREDITED "AUTOMATICALLY". Payout is a two-step process:
 *    a referral is `earned` when the friend qualifies and `paid` when it is
 *    released. A customer sitting in `earned` was being told, in effect, that
 *    nothing had happened. `reviewNotice` is the fix and must never read like a
 *    failure.
 * 3. THE AMOUNT WAS HARDCODED IN THE COPY. It now comes from the server so an
 *    operator can change `referral_cash_reward_ngn` without shipping an app, and
 *    the fallback only applies when the API omits it.
 */

import { describe, it, expect } from 'vitest';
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
} from '../referralsLogic';

const full: ReferralInfo = {
  referralCode: 'PP7X9K2M',
  freeTransferTokens: 3,
  rewardPerSideNgn: 500,
  fundingThresholdNgn: 1000,
  stats: { pending: 2, earned: 1, paid: 3, rejected: 1, earnedNgn: 500, paidNgn: 1500 },
  shareLink: 'https://pulsepay.com.ng/signup?ref=PP7X9K2M',
};

describe('referralDisplay', () => {
  it('reads every figure from the payload', () => {
    const d = referralDisplay(full);
    expect(d.code).toBe('PP7X9K2M');
    expect(d.hasCode).toBe(true);
    expect(d.rewardPerSideNgn).toBe(500);
    expect(d.fundingThresholdNgn).toBe(1000);
    expect(d.pending).toBe(2);
    expect(d.earned).toBe(1);
    expect(d.paid).toBe(3);
    expect(d.rejected).toBe(1);
    expect(d.earnedNgn).toBe(500);
    expect(d.paidNgn).toBe(1500);
    expect(d.totalRewardNgn).toBe(2000);
  });

  it('is safe on an empty or absent payload', () => {
    for (const input of [undefined, null, {}]) {
      const d = referralDisplay(input as ReferralInfo | undefined | null);
      expect(d.code).toBe('');
      expect(d.hasCode).toBe(false);
      expect(d.paidNgn).toBe(0);
      expect(d.earnedNgn).toBe(0);
      expect(d.totalRewardNgn).toBe(0);
    }
  });

  it('falls back to the documented amounts only when the server omits them', () => {
    const d = referralDisplay({ referralCode: 'PPAAAAAA' });
    expect(d.rewardPerSideNgn).toBe(FALLBACK_REWARD_NGN);
    expect(d.fundingThresholdNgn).toBe(FALLBACK_FUNDING_THRESHOLD_NGN);
    // A server-supplied amount always wins — this is what makes the reward
    // operator-configurable without an app release.
    expect(referralDisplay({ rewardPerSideNgn: 750 }).rewardPerSideNgn).toBe(750);
  });

  it('ignores nonsense figures rather than rendering NaN or negatives', () => {
    const d = referralDisplay({
      referralCode: '  PPTRIM12  ',
      rewardPerSideNgn: Number.NaN,
      fundingThresholdNgn: 0,
      stats: { pending: null, earned: -4, paidNgn: Number.POSITIVE_INFINITY, earnedNgn: -1 } as any,
    });
    expect(d.code).toBe('PPTRIM12');
    expect(d.rewardPerSideNgn).toBe(FALLBACK_REWARD_NGN);
    expect(d.fundingThresholdNgn).toBe(FALLBACK_FUNDING_THRESHOLD_NGN);
    expect(d.pending).toBe(0);
    expect(d.earned).toBe(0);
    expect(d.paidNgn).toBe(0);
    expect(d.earnedNgn).toBe(0);
  });
});

describe('formatNgn', () => {
  it('shows whole naira without decimals and kobo with them', () => {
    expect(formatNgn(500)).toBe('₦500');
    expect(formatNgn(1500)).toBe('₦1,500');
    expect(formatNgn(1250.5)).toBe('₦1,250.50');
    expect(formatNgn(0)).toBe('₦0');
  });

  it('does not emit NaN', () => {
    expect(formatNgn(Number.NaN)).toBe('₦0');
  });
});

describe('reward copy', () => {
  it('states cash for BOTH sides, never free transfers', () => {
    const headline = rewardHeadline(500);
    expect(headline).toBe('₦500 for you, ₦500 for your friend');
    expect(headline).not.toMatch(/free transfer|token/i);
  });

  it('tracks a changed server amount', () => {
    expect(rewardHeadline(750)).toBe('₦750 for you, ₦750 for your friend');
  });

  it('names both milestone conditions', () => {
    const criteria = qualifyingCriteria(1000);
    expect(criteria).toMatch(/BVN/);
    expect(criteria).toMatch(/₦1,000/);
  });

  it('never mentions tokens or free transfers anywhere', () => {
    const allCopy = [
      rewardHeadline(500),
      qualifyingCriteria(1000),
      paidTotalLabel(1500),
      paidTotalLabel(0),
      payoutExplainer(500, 1000),
      reviewNotice({ earned: 1, earnedNgn: 500 }) ?? '',
      ...howItWorksSteps(500, 1000),
    ].join(' ');
    expect(allCopy).not.toMatch(/free transfer/i);
    expect(allCopy).not.toMatch(/\btokens?\b/i);
  });
});

describe('paidTotalLabel', () => {
  it('reports the real naira total, not a count', () => {
    expect(paidTotalLabel(1500)).toBe('₦1,500 paid to your wallet');
  });

  it('says nothing has been paid rather than "₦0 paid"', () => {
    expect(paidTotalLabel(0)).toBe('No rewards paid yet');
    expect(paidTotalLabel(-5)).toBe('No rewards paid yet');
  });
});

describe('reviewNotice', () => {
  it('is omitted entirely when nothing is awaiting review', () => {
    expect(reviewNotice({ earned: 0, earnedNgn: 0 })).toBeNull();
  });

  it('reassures rather than reading like a failure', () => {
    const notice = reviewNotice({ earned: 1, earnedNgn: 500 })!;
    expect(notice).toMatch(/₦500/);
    expect(notice).toMatch(/awaiting review/i);
    expect(notice).toMatch(/not declined/i);
    // The words a customer would read as "it did not work".
    expect(notice).not.toMatch(/failed|unsuccessful|error/i);
  });

  it('pluralises the reward count', () => {
    expect(reviewNotice({ earned: 1, earnedNgn: 500 })).toMatch(/1 reward /);
    expect(reviewNotice({ earned: 3, earnedNgn: 1500 })).toMatch(/3 rewards /);
  });
});

describe('howItWorksSteps', () => {
  it('describes three steps ending in cash, and warns payout is approved', () => {
    const steps = howItWorksSteps(500, 1000);
    expect(steps).toHaveLength(3);
    expect(steps[1]).toMatch(/BVN/);
    expect(steps[1]).toMatch(/₦1,000/);
    expect(steps[2]).toMatch(/₦500/);
    expect(steps[2]).toMatch(/approved/i);
  });
});

describe('payoutExplainer', () => {
  it('says both sides get paid, and that there may be a wait', () => {
    const text = payoutExplainer(500, 1000);
    expect(text).toMatch(/₦500 goes to you and ₦500 to your friend/);
    expect(text).toMatch(/reviewed before they are credited/i);
  });
});

describe('referralShareLink', () => {
  it('prefers the server-supplied link', () => {
    expect(referralShareLink(full, 'PP7X9K2M')).toBe('https://pulsepay.com.ng/signup?ref=PP7X9K2M');
  });

  it('derives a /signup link when the server omits one', () => {
    // /register was the old, 404-ing path — the sign-up route is /signup.
    const link = referralShareLink({}, 'PPABC123');
    expect(link).toBe('https://pulsepay.com.ng/signup?ref=PPABC123');
    expect(link).not.toContain('/register');
  });

  it('URL-encodes the code', () => {
    expect(referralShareLink({}, 'PP A&B')).toBe('https://pulsepay.com.ng/signup?ref=PP%20A%26B');
  });
});

describe('referralShareMessage', () => {
  it('advertises the cash reward for both parties', () => {
    const msg = referralShareMessage('PP7X9K2M', 'https://x.test/s', 500);
    expect(msg).toContain('PP7X9K2M');
    expect(msg).toContain('https://x.test/s');
    expect(msg).toMatch(/BOTH get ₦500/);
    expect(msg).not.toMatch(/free transfer|token/i);
  });
});
