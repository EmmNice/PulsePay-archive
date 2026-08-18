import { describe, expect, it } from 'vitest';
import {
  referralDisplay,
  referralShareLink,
  referralShareMessage,
  rewardsEarnedLabel,
  tokensLabel,
} from '../referralsLogic';

describe('referralDisplay', () => {
  it('normalises a full payload', () => {
    const d = referralDisplay({
      referralCode: 'PULSE123',
      freeTransferTokens: 3,
      stats: { completed: 2, pending: 1, totalTokensEarned: 6 },
      shareLink: 'https://x',
    });
    expect(d).toEqual({
      code: 'PULSE123',
      tokens: 3,
      completed: 2,
      pending: 1,
      totalTokensEarned: 6,
      hasCode: true,
    });
  });

  it('defaults every number to 0 and hasCode to false on an empty payload', () => {
    const d = referralDisplay(undefined);
    expect(d).toEqual({ code: '', tokens: 0, completed: 0, pending: 0, totalTokensEarned: 0, hasCode: false });
  });

  it('ignores non-numeric / null stat values', () => {
    const d = referralDisplay({ referralCode: '  AB1 ', freeTransferTokens: null, stats: { pending: null } as never });
    expect(d.code).toBe('AB1');
    expect(d.tokens).toBe(0);
    expect(d.pending).toBe(0);
    expect(d.hasCode).toBe(true);
  });
});

describe('referralShareLink', () => {
  it('prefers the server-supplied shareLink', () => {
    expect(referralShareLink({ shareLink: 'https://pulsepay.com.ng/r/abc' }, 'ABC')).toBe('https://pulsepay.com.ng/r/abc');
  });
  it('derives a signup link when none is supplied', () => {
    expect(referralShareLink({}, 'ABC 1')).toBe('https://pulsepay.com.ng/signup?ref=ABC%201');
    expect(referralShareLink(null, 'ABC')).toBe('https://pulsepay.com.ng/signup?ref=ABC');
  });
});

describe('referralShareMessage', () => {
  it('includes the code and link', () => {
    const msg = referralShareMessage('ABC', 'https://x/y');
    expect(msg).toContain('ABC');
    expect(msg).toContain('https://x/y');
  });
});

describe('labels', () => {
  it('pluralises tokens and handles zero', () => {
    expect(tokensLabel(0)).toBe('No tokens yet');
    expect(tokensLabel(1)).toBe('1 token');
    expect(tokensLabel(3)).toBe('3 tokens');
  });
  it('pluralises rewards and handles zero', () => {
    expect(rewardsEarnedLabel(0)).toBe('No rewards yet');
    expect(rewardsEarnedLabel(1)).toBe('1 reward earned');
    expect(rewardsEarnedLabel(5)).toBe('5 rewards earned');
  });
});
