import { describe, it, expect } from 'vitest';

import { checkAffordability } from '../affordability';

describe('a balance that is not known blocks nothing', () => {
  it.each([undefined, null, NaN, Infinity, -Infinity])('treats %s as unknown', (balance) => {
    const result = checkAffordability(20750, balance as number | null | undefined);
    expect(result.known).toBe(false);
    expect(result.affordable).toBe(true);
    expect(result.shortfall).toBe(0);
  });

  it('treats an unstateable total as unknown too', () => {
    for (const payable of [undefined, null, NaN, Infinity]) {
      const result = checkAffordability(payable as number | null | undefined, 7310);
      expect(result.known).toBe(false);
      expect(result.affordable).toBe(true);
    }
  });
});

describe('the reported case', () => {
  it('refuses ₦20,750 against a ₦7,310 balance and names the shortfall', () => {
    const result = checkAffordability(20750, 7310);
    expect(result.known).toBe(true);
    expect(result.affordable).toBe(false);
    expect(result.shortfall).toBe(13440);
  });

  it('allows the ₦6,000 package the same wallet could afford', () => {
    const result = checkAffordability(6000, 7310);
    expect(result.affordable).toBe(true);
    expect(result.shortfall).toBe(0);
  });
});

describe('the boundary', () => {
  it('allows spending the balance down to exactly zero', () => {
    expect(checkAffordability(7310, 7310).affordable).toBe(true);
  });

  it('refuses one kobo more than the balance', () => {
    const result = checkAffordability(7310.01, 7310);
    expect(result.affordable).toBe(false);
    expect(result.shortfall).toBeCloseTo(0.01, 10);
  });

  it('does not decide a kobo-exact case on floating-point luck', () => {
    expect(checkAffordability(0.1 + 0.2, 0.3).affordable).toBe(true);
    expect(checkAffordability(1000.1 + 2000.2, 3000.3).affordable).toBe(true);
  });

  it('never reports a shortfall of zero when it refuses', () => {
    for (const [payable, balance] of [
      [7310.01, 7310],
      [20750, 7310],
      [0.02, 0.01],
      [1_000_000, 0],
    ]) {
      const result = checkAffordability(payable, balance);
      expect(result.affordable).toBe(false);
      expect(result.shortfall).toBeGreaterThan(0);
    }
  });
});

describe('degenerate totals', () => {
  it('does not refuse a zero or negative total', () => {
    expect(checkAffordability(0, 0).affordable).toBe(true);
    expect(checkAffordability(-5, 0).affordable).toBe(true);
  });

  it('refuses any positive total against an empty wallet', () => {
    const result = checkAffordability(100, 0);
    expect(result.affordable).toBe(false);
    expect(result.shortfall).toBe(100);
  });
});
